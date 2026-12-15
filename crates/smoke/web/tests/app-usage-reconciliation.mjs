import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function checkAppCsv({host, apps, btn, expectedCounts, shot, record, period}) {
  const page = host.page;
  const start = await page.getByLabel("开始日期（包含）").inputValue();
  const end = await page.getByLabel("结束日期（不含）").inputValue();
  const download = page.waitForEvent("download");
  await btn(page, "导出应用用量 CSV").click();
  const file = await download;
  assert.equal(file.suggestedFilename(), `aubridge-apps-${start}_${end}.csv`);
  const saved = path.join(host.home, "Downloads", file.suggestedFilename());
  await file.saveAs(saved);
  const csv = fs.readFileSync(saved, "utf8");
  assert.ok(csv.startsWith("\uFEFF开始日期（含）,结束日期（不含）,对账编号,回执数,成功回执数,已报告输入 token,已报告输出 token,已报告 token 合计,用量不完整回执数\r\n"));
  const rows = csv.trimEnd().split("\r\n").slice(1).map(line => line.split(","));
  assert.equal(rows.length, 4);
  const ids = new Set();
  const references = {};
  for (const [id,grant] of Object.entries(apps)) {
    assert.ok(!csv.includes(grant.secret) && !csv.includes(grant.connection.name) && !csv.includes(id));
    const element = page.locator(".app-usage-row").filter({has: page.getByText(id, {exact:true})});
    const label = await element.getByText(/^对账编号 app-/).innerText();
    const reportId = label.split(" ").at(-1);
    assert.match(reportId, /^app-[0-9a-f]{20}$/);
    ids.add(reportId);
    references[id] = reportId;
    const row = rows.find(cols => cols[2] === reportId);
    assert.deepEqual(row, [start,end,reportId,...expectedCounts[id]]);
    assert.ok(row.every(cell => !/^[=+@\-\s]/.test(cell)));
  }
  assert.equal(ids.size, 4);
  const visibleOrder = await page.locator("tr.app-usage-row small").filter({hasText:/^对账编号 app-/}).allTextContents();
  assert.deepEqual(rows.map(cols => cols[2]),visibleOrder.map(text => text.split(" ").at(-1)));
  assert.ok(!csv.includes(host.session.admin_token) && !csv.includes("req_"));
  if (process.env.AUBRIDGE_UI_EVIDENCE_DIR) {
    fs.copyFileSync(saved, path.join(process.env.AUBRIDGE_UI_EVIDENCE_DIR, `app-usage-${period}.csv`));
  }
  if (period === "today") {
    await page.getByLabel("显示对账编号").uncheck();
    assert.equal(await page.getByText(/^对账编号 app-/).count(), 0);
    await page.getByLabel("显示对账编号").check();
    const from = page.getByLabel("开始日期（包含）");
    await from.fill(end);
    assert.ok(await btn(page,"导出应用用量 CSV").isDisabled());
    assert.ok(await btn(page,"导出日汇总 CSV").isDisabled());
    await page.getByText("日期已修改，请先点「查看这个范围」再导出。").waitFor();
    await from.fill(start);
    await page.locator("tr.app-usage-row").first().scrollIntoViewIfNeeded();
    await shot(page,"app-csv-local-lookup");
  }
  record("app_csv_" + period, {downloaded:true, dates:[start,end], distinct_aliases:4,
    excludes_names_ids_keys:true, unknown_blank:true, reported_zero:"0", stable_by_connection:references});
  return references;
}

export async function verifyQuotaCalendar({host, btn, shot, record}) {
  const {page, home} = host;
  const endpoint = "client-connections/stats-zero/budget";
  const initial = await host.admin(endpoint);
  await host.admin(endpoint, {expected_revision:initial.revision,policy:{...initial.policy,daily_calls:3,monthly_calls:5}});
  // Replay one real successful receipt between local and UTC midnight when those differ.
  const now = new Date(), localStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const utcStart = Math.floor(now.getTime() / 86400000) * 86400;
  const ts = Math.floor((localStart + utcStart) / 2);
  const bucket = Math.floor(ts / 86400) * 86400;
  const files = fs.readdirSync(home, {recursive:true}).filter(f => path.basename(f) === "ledger.sqlite");
  assert.equal(files.length, 1);
  const db = fs.realpathSync(path.join(home,files[0]));
  assert.ok(db.startsWith(fs.realpathSync(home) + path.sep));
  const changed = execFileSync("/usr/bin/sqlite3", ["-cmd",".timeout 5000",db,`
    BEGIN IMMEDIATE;
    UPDATE decisions SET ts=${ts} WHERE client_id='stats-zero' AND outcome='ok'; SELECT changes();
    UPDATE usage SET ts=${ts} WHERE rowid IN (SELECT usage_rowid FROM usage_details WHERE request_id IN
      (SELECT request_id FROM decisions WHERE client_id='stats-zero')); SELECT changes();
    UPDATE client_budget_daily SET day=${bucket} WHERE client='stats-zero'; SELECT changes();
    COMMIT;`], {encoding:"utf8"}).trim().split("\n");
  assert.deepEqual(changed, ["1","1","1"]);
  const today = Number(ts >= localStart), charged = Number(ts >= utcStart);
  const budget = await host.admin(endpoint);
  assert.equal(budget.day.calls, charged);
  assert.equal(budget.day.remaining_calls, 3 - charged);
  await btn(page, "返回应用连接").click();
  await btn(page, "刷新连接状态").click();
  const card = page.locator(".client-registry li").filter({has:page.getByText("零用量", {exact:true})});
  await card.getByRole("button", {name:/用量明细/}).click();
  const day = card.getByRole("group", {name:"日限额周期",exact:true});
  await card.getByRole("group", {name:"今日",exact:true}).getByText(`${today} 次回执 · ${today} 次成功`).waitFor();
  await day.getByText(`已计入限额 ${charged} 次`).waitFor();
  const reset = await page.evaluate(ts => new Date(ts*1000).toLocaleString("zh-CN", {
    month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit",
  }), budget.day.reset_at);
  await day.getByText(`还可发 ${3-charged} 次 · ${reset} 重置`).waitFor();
  await day.getByText(/每日 UTC 00:00 重置/).waitFor();
  const month = card.getByRole("group", {name:"月限额周期",exact:true});
  await month.getByText(`已计入限额 ${budget.month.calls} 次`).waitFor();
  await month.getByText(/每月 1 日 UTC 00:00 重置/).waitFor();
  await card.scrollIntoViewIfNeeded(); await shot(page,"app-calendar-and-quota");
  record("app_quota_calendar", {local_today:today,utc_day_charged:charged,remaining:3-charged,
    local_and_utc_midnight_differ:localStart!==utcStart,reset_displayed_in_local_time:reset,
    utc_reset_at: new Date(budget.day.reset_at*1000).toISOString()});
}
