import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { checkAppCsv, verifyQuotaCalendar } from "./app-usage-reconciliation.mjs";

// This is the first and only refusal in the disposable profile at this point.
// Replaying it at yesterday's local noon gives the date controls a real boundary.
function moveFirstRefusalToYesterday(home) {
  const files = fs.readdirSync(home, { recursive: true }).filter(file => path.basename(file) === "ledger.sqlite");
  assert.equal(files.length, 1);
  const ledger = fs.realpathSync(path.join(home, files[0]));
  assert.ok(ledger.startsWith(fs.realpathSync(home) + path.sep));
  const result = execFileSync("/usr/bin/sqlite3", [ledger, `
    PRAGMA busy_timeout = 5000;
    UPDATE decisions SET ts = strftime('%s', 'now', 'localtime', 'start of day', '-12 hours', 'utc')
      WHERE client_id = 'stats-count' AND outcome = 'client-call-limit';
    SELECT changes();`], { encoding: "utf8" });
  assert.equal(result.trim().split("\n").at(-1), "1");
}

export async function verifyAppUsageHistory({ start, chat, btn, until, record, shot }) {
  const host = await start("stats");
  const page = host.page;
  await page.setViewportSize({ width: 800, height: 480 });
  await host.authorize();

  const apps = {};
  for (const [id, name] of [
    ["stats-count", "=SUM(7,8),同名笔记"], ["stats-tokens", "=SUM(7,8),同名笔记"],
    ["stats-unknown", "未知用量"], ["stats-zero", "零用量"],
  ]) {
    apps[id] = await host.admin("client-connections", { id, name });
  }
  async function setCap(id, max) {
    const url = "client-connections/" + id + "/budget";
    const old = await host.admin(url);
    await host.admin(url, { expected_revision: old.revision, policy: { ...old.policy, daily_calls: max } });
  }
  async function send(id, status) {
    const response = await chat(host, apps[id].secret, "aubridge");
    assert.equal(response.status, status);
    const body = await response.json();
    if (status === 429) assert.equal(body.error.code, "client-call-limit");
    const requestId = response.headers.get("x-aubridge-request-id");
    assert.ok(requestId);
    return requestId;
  }

  await setCap("stats-count", 0);
  await setCap("stats-unknown", 0);
  const yesterday = await send("stats-count", 429);
  await until(async () => {
    const history = await host.admin("gateway?client_id=stats-count&request_id=" + encodeURIComponent(yesterday));
    return history.requests?.some(row => row.request_id === yesterday);
  }, "first refusal persisted before moving its date");
  moveFirstRefusalToYesterday(host.home);

  const denied = [];
  for (let i = 0; i < 21; i++) denied.push(await send("stats-count", 429));
  const unknown = await send("stats-unknown", 429);
  await setCap("stats-count", null);
  const success = await send("stats-count", 200);
  for (let i = 0; i < 3; i++) await send("stats-tokens", 200);
  const zeroUsage = path.join(host.home, "test-zero-usage");
  fs.writeFileSync(zeroUsage, "");
  try { await send("stats-zero", 200); }
  finally { fs.unlinkSync(zeroUsage); }
  await until(async () => {
    const { calendar_usage } = await host.admin("client-connections?calendar=true");
    return calendar_usage.today.find(row => row.id === "stats-count")?.requests === 22 &&
      calendar_usage.today.find(row => row.id === "stats-zero")?.requests === 1;
  }, "new receipts settled in today's report");

  await host.open();
  await btn(page, "按应用看用量").click();
  const rows = page.locator("tr.app-usage-row");
  const row = id => rows.filter({ has: page.getByText(id, { exact: true }) });
  const order = () => rows.locator("th code").allTextContents();
  await row("stats-count").getByText("22 次 · 1 次成功", { exact: true }).waitFor();
  await row("stats-tokens").getByText("3 次 · 3 次成功", { exact: true }).waitFor();
  assert.equal((await order())[0], "stats-count");
  await btn(page, "已报告 token 最多").click();
  const tokenOrder = await order();
  assert.deepEqual(tokenOrder, ["stats-tokens", "stats-count", "stats-zero", "stats-unknown"]);
  const displayedTotals = await Promise.all(tokenOrder.map(async id => {
    const cell = row(id).getByRole("cell").nth(1);
    return (await cell.innerText()).split("\n")[0];
  }));
  assert.deepEqual(displayedTotals, ["42", "14", "0", "未知"]);
  await row("stats-count").getByText("21 条缺少完整用量").waitFor();
  await row("stats-tokens").scrollIntoViewIfNeeded();
  await shot(page, "app-token-ranking");
  await btn(page, "回执最多").click();
  assert.equal((await order())[0], "stats-count");
  await btn(page, "已报告 token 最多").click();
  record("app_usage_ranking", { same_names: true, by_receipts: [22, 3], by_tokens: [42, 14, 0, null] });
  const todayCounts = {
    "stats-count":["22","1","11","3","14","21"], "stats-tokens":["3","3","33","9","42","0"],
    "stats-zero":["1","1","0","0","0","0"], "stats-unknown":["1","0","","","","1"],
  };
  const todayRefs = await checkAppCsv({host,apps,btn,shot,record,expectedCounts:todayCounts,period:"today"});

  const scope = page.getByRole("region", { name: "此应用的范围回执" });
  const filter = scope.getByLabel("请求结果");
  const matches = scope.locator("li button");
  await btn(row("stats-count"), "查看应用请求").click();
  await filter.selectOption("failed");
  await until(async () => {
    const labels = await matches.allTextContents();
    return labels.length === 20 && labels.every(text => text.includes("本应用已达到请求次数上限"));
  }, "20 refusals on the first filtered page");
  const firstPage = await matches.allTextContents();
  await btn(scope, "下一页请求").click();
  await until(async () => await matches.count() === 1, "one refusal on page two");
  const second = await matches.first().innerText();
  const listedIds = [...firstPage, second].map(label => denied.find(id => label.includes(id)));
  assert.deepEqual(new Set(listedIds), new Set(denied));
  const secondId = listedIds.at(-1);
  await shot(page, "app-failed-page-2");
  await matches.first().click();
  const detail = scope.getByRole("region", { name: "本次调用详情" });
  await detail.getByText(secondId, { exact: true }).waitFor();
  await btn(detail, "调整此应用上限").waitFor();
  await shot(page, "app-denied-detail");

  await btn(scope, "返回本应用请求").click();
  await matches.filter({ hasText: secondId }).waitFor();
  assert.equal(await matches.count(), 1);
  await filter.selectOption("ok");
  await matches.filter({ hasText: success }).waitFor();
  assert.equal(await matches.count(), 1);
  assert.equal(await btn(scope, "上一页请求").count(), 0);
  await filter.selectOption("cancelled");
  await scope.getByText("该应用在所选日期内没有符合此结果的回执。").waitFor();
  await btn(scope, "返回应用用量").click();
  assert.deepEqual(await order(), tokenOrder);
  await btn(row("stats-unknown"), "查看应用请求").click();
  assert.equal(await filter.inputValue(), "");
  await matches.filter({ hasText: unknown }).waitFor();
  assert.equal(await matches.count(), 1);

  await btn(page, "最近 7 天").click();
  await row("stats-count").getByText("23 次 · 1 次成功", { exact: true }).waitFor();
  const weekRefs = await checkAppCsv({host,apps,btn,shot,record,period:"week",
    expectedCounts:{...todayCounts,"stats-count":["23","1","11","3","14","22"]}});
  assert.deepEqual(weekRefs,todayRefs);
  await btn(row("stats-count"), "查看应用请求").click();
  await filter.selectOption("failed");
  await until(async () => await matches.count() === 20, "first multi-day page");
  await btn(scope, "下一页请求").click();
  await matches.filter({ hasText: yesterday }).waitFor();
  assert.equal(await matches.count(), 2);
  record("app_usage_filtered_history", { today_pages: [20, 1], successful: 1, cancelled: 0,
    exact_denial_repair: true, previous_page_restored: true, switched_app_resets_filter: true,
    seven_day_pages: [20, 2], older_receipt_in_range: true });
  await verifyQuotaCalendar({host,btn,shot,record});
}
