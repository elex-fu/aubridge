import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

export async function verifyLocalCalendarPresets({start, chat, btn, until, record, shot}) {
  const host = await start("local-calendar-periods");
  const page = host.page;
  await host.authorize();
  const appId = "calendar-boundary";
  const grant = await host.admin("client-connections", {id:appId, name:"月末用量核对"});
  const budgetPath = "client-connections/" + appId + "/budget";
  const budget = await host.admin(budgetPath);
  await host.admin(budgetPath, {expected_revision:budget.revision, policy:{...budget.policy, daily_calls:0}});

  // Replay real denials in the private ledger across a 31-day month ending on Sunday.
  const samples = ["2026-05-01 09:00:00", "2026-05-24 23:59:59", "2026-05-25 00:00:00",
    "2026-05-31 12:00:00", "2026-06-01 00:00:00"];
  const updates = [];
  for (const sample of samples) {
    const response = await chat(host, grant.secret, "aubridge");
    assert.equal(response.status, 429);
    assert.equal((await response.json()).error.code, "client-call-limit");
    const id = response.headers.get("x-aubridge-request-id");
    assert.match(id, /^req_[a-f0-9_]+$/);
    updates.push(`UPDATE decisions SET ts=unixepoch('${sample}','utc') WHERE client_id='${appId}' AND request_id='${id}'; SELECT changes();`);
  }
  await until(async () => (await host.admin("gateway?client_id=" + appId)).requests?.length === samples.length,
    "all calendar fixture receipts persisted");
  const ledgers = fs.readdirSync(host.home, {recursive:true}).filter(f => path.basename(f) === "ledger.sqlite");
  assert.equal(ledgers.length, 1);
  const db = fs.realpathSync(path.join(host.home, ledgers[0]));
  assert.ok(db.startsWith(fs.realpathSync(host.home) + path.sep));
  const changed = execFileSync("/usr/bin/sqlite3", ["-cmd", ".timeout 5000", db,
    "BEGIN IMMEDIATE;\n" + updates.join("\n") + "\nCOMMIT;"], {encoding:"utf8"});
  assert.deepEqual(changed.trim().split("\n"), samples.map(() => "1"));

  await page.clock.install({time:new Date(2026,4,31,23,0,0)});
  await host.open();
  await btn(page, "按应用看用量").click();
  const presets = page.locator(".analytics-range-presets");
  const row = page.locator("tr.app-usage-row").filter({hasText:appId});
  const checks = [];
  async function verifyRange(label, from, end, count) {
    await row.getByText(`${count} 次 · 0 次成功`, {exact:true}).waitFor();
    assert.equal(await btn(presets, label).getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByLabel("开始日期（包含）").inputValue(), from);
    assert.equal(await page.getByLabel("结束日期（不含）").inputValue(), end);
    const download = page.waitForEvent("download");
    await btn(page, "导出应用用量 CSV").click();
    const file = await download;
    assert.equal(file.suggestedFilename(), `aubridge-apps-${from}_${end}.csv`);
    const [header, data, extra] = fs.readFileSync(await file.path(), "utf8").trimEnd().split("\r\n");
    assert.ok(header.includes("结束日期（不含）"));
    assert.equal(extra, undefined);
    const cells = data.split(",");
    assert.deepEqual([cells[0], cells[1], cells[3]], [from,end,String(count)]);
    if (process.env.AUBRIDGE_UI_EVIDENCE_DIR)
      await file.saveAs(path.join(process.env.AUBRIDGE_UI_EVIDENCE_DIR, file.suggestedFilename()));
    checks.push({label,from,end,table_and_csv_receipts:count});
  }

  await verifyRange("今日","2026-05-31","2026-06-01",1);
  await btn(presets,"本周").click();
  await verifyRange("本周","2026-05-25","2026-06-01",2);
  await btn(presets,"本月").click();
  await verifyRange("本月","2026-05-01","2026-06-01",4);
  await shot(page,"calendar-may31");
  await page.clock.fastForward(60 * 60_000 + 1000);
  await verifyRange("本月","2026-06-01","2026-06-02",1);
  await btn(presets,"本周").click();
  await verifyRange("本周","2026-06-01","2026-06-02",1);
  await shot(page,"calendar-monday-june1");
  // Resume the same weekly view after a suspended device skipped its midnight timer.
  await page.clock.setSystemTime(new Date(2026,5,8,10,0,0));
  await page.evaluate(() => window.dispatchEvent(new Event("focus")));
  await page.getByText(/所选时间内暂无已登记应用的回执/).waitFor();
  assert.equal(await btn(presets,"本周").getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByLabel("开始日期（包含）").inputValue(), "2026-06-08");
  assert.equal(await page.getByLabel("结束日期（不含）").inputValue(), "2026-06-09");
  record("local_calendar_presets", {local_monday_week:true, includes_today:true, calendar_month_max_days:31,
    automatic_month_rollover:true, automatic_week_rollover_on_focus:true, checks});
}
