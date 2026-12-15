import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {execFileSync} from "node:child_process";

const date = offset => {
  const now = new Date();
  now.setDate(now.getDate() + offset);
  return [now.getFullYear(),String(now.getMonth()+1).padStart(2,"0"),String(now.getDate()).padStart(2,"0")].join("-");
};

export async function verifyAppReceiptExports({start,chat,btn,until,record,shot}) {
  const host = await start("receipt-exports");
  const p = host.page;
  await host.authorize();
  const name = "=SUM(3,4),同名核对";
  const left = await host.admin("client-connections", {id:"receipt-lookup-left",name});
  const right = await host.admin("client-connections", {id:"receipt-lookup-right",name});
  const created = [];
  async function send(grant, status) {
    const res = await chat(host,grant.secret,"aubridge");
    assert.equal(res.status,status);
    created.push(res.headers.get("x-aubridge-request-id"));
    await res.arrayBuffer();
  }
  const id = left.connection.id, budget = "client-connections/"+id+"/budget";
  async function cap(value) {
    const old = await host.admin(budget);
    await host.admin(budget,{expected_revision:old.revision,policy:{...old.policy,daily_calls:value}});
  }
  await cap(0);
  await send(left,429);
  await until(async () => (await host.admin("gateway?client_id="+id)).requests?.length===1,"first receipt persisted");
  const matches = fs.readdirSync(host.home,{recursive:true}).filter(f=>path.basename(f)==="ledger.sqlite");
  assert.equal(matches.length,1);
  const db = fs.realpathSync(path.join(host.home,matches[0]));
  assert.ok(db.startsWith(fs.realpathSync(host.home)+path.sep));
  const changed = execFileSync("/usr/bin/sqlite3",["-cmd",".timeout 5000",db,`UPDATE decisions SET ts=unixepoch('now','localtime','start of day','-12 hours','utc') WHERE client_id='receipt-lookup-left' AND outcome='client-call-limit'; SELECT changes();`],{encoding:"utf8"});
  assert.equal(changed.trim(),"1");
  for (let i=0;i<21;i++) await send(left,429);
  await cap(null);
  await send(left,200);
  const zero = path.join(host.home,"test-zero-usage");
  fs.writeFileSync(zero,"");
  try { await send(left,200); } finally { fs.unlinkSync(zero); }
  await send(right,200);
  await until(async () => {
    const today = (await host.admin("client-connections?calendar=true")).calendar_usage.today;
    return today.find(r=>r.id===id)?.requests===23 && today.find(r=>r.id===right.connection.id)?.requests===1;
  },"all samples persisted");
  await host.open(); await btn(p,"按应用看用量").click();
  const row = app => p.locator("tr.app-usage-row").filter({has:p.getByText(app,{exact:true})});
  await row(id).waitFor();
  const search = p.getByLabel("查找应用用量");
  await search.fill(name.toLowerCase());
  await p.getByText("找到 2 / 2 个应用").waitFor();
  await p.getByLabel("显示对账编号").check();
  const alias = (await row(id).getByText(/^对账编号 app-/).innerText()).split(" ").at(-1);
  await search.fill("对账编号 "+alias.toUpperCase());
  await p.getByText("找到 1 / 2 个应用").waitFor();
  await row(id).waitFor();
  async function download(label) {
    const pending=p.waitForEvent("download");
    await btn(p,label).click();
    const result=await pending;
    const filename=result.suggestedFilename();
    const target=path.join(host.home,"Downloads",filename);
    await result.saveAs(target);
    const csv=fs.readFileSync(target,"utf8");
    for(const secret of [name,id,right.connection.id,left.secret,right.secret,host.session.admin_token,...created]) {
      assert.ok(secret && !csv.includes(secret),"export contains a private fixture field");
    }
    assert.ok(!csv.includes("Reply HELLO.") && !csv.includes("HELLO"));
    return {filename,target,rows:csv.trimEnd().split("\r\n").slice(1).map(r=>r.split(","))};
  }
  const apps=await download("导出应用用量 CSV");
  assert.equal(apps.rows.length,1); assert.equal(apps.rows[0][2],alias);
  await shot(p,"receipt-lookup");
  await search.fill("does-not-exist");
  await p.getByText(/当前日期范围未找到匹配应用/).waitFor();
  assert.equal((await download("导出应用用量 CSV")).rows.length,0);
  await btn(p,"清除查找").click();
  await search.fill(id.toUpperCase());
  await row(id).waitFor(); assert.equal(await p.locator("tr.app-usage-row").count(),1);
  record("app_usage_lookup",{by_name:2,by_alias:1,by_connection:1,empty_csv_rows:0,filtered_csv_rows:1});

  const from = p.getByLabel("开始日期（包含）"), to = p.getByLabel("结束日期（不含）");
  async function apply(fromDay, toDay) {
    await from.fill(date(fromDay)); await to.fill(date(toDay)); await btn(p,"查看这个范围").click();
  }
  for (const [first,last] of [[1,0],[-32,0]]) {
    await apply(first,last);
    await p.getByRole("alert").filter({hasText:"1–31"}).waitFor();
    assert.ok(await btn(p,"导出应用用量 CSV").isDisabled());
  }
  await apply(-10,-9);
  await p.getByText(/所选时间内暂无已登记应用的回执/).waitFor();
  const empty=await download("导出应用用量 CSV");
  assert.equal(empty.rows.length,0); assert.ok(empty.filename.includes(date(-10)+"_"+date(-9)));
  await apply(-1,1);
  await row(id).getByText("24 次 · 2 次成功",{exact:true}).waitFor();
  await btn(row(id),"查看应用请求").click();
  const panel=p.getByRole("region",{name:"此应用的范围回执"}), filter=panel.getByLabel("请求结果");
  const exportName="导出匹配回执 CSV";
  await filter.selectOption("failed"); await btn(panel,"下一页请求").click();
  await until(async()=>await panel.locator("li button").count()===2,"two refused receipts on second page");
  const failed=await download(exportName);
  assert.equal(failed.rows.length,22);
  for (const cols of failed.rows) {
    assert.deepEqual(cols.slice(0,3),[date(-1),date(1),alias]);
    assert.match(cols[4],/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    assert.deepEqual(cols.slice(5),["次数上限拦截","",""]);
  }
  assert.ok(failed.rows.at(-1)[3].startsWith(date(-1)));
  await shot(p,"filtered-receipt-export");
  await filter.selectOption("ok");
  const ok=await download(exportName);
  assert.deepEqual(ok.rows.map(r=>r.slice(5)).sort(),[["成功","0","0"],["成功","11","3"]]);
  await filter.selectOption("cancelled");
  assert.equal((await download(exportName)).rows.length,0);
  await filter.selectOption("");
  assert.equal((await download(exportName)).rows.length,24);
  await apply(0,1); await row(id).getByText("23 次 · 2 次成功",{exact:true}).waitFor();
  await btn(row(id),"查看应用请求").click(); await filter.selectOption("failed");
  const today=await download(exportName);
  assert.equal(today.rows.length,21); assert.ok(today.rows.every(r=>r[3].startsWith(date(0))));
  if(process.env.AUBRIDGE_UI_EVIDENCE_DIR) {
    for (const file of [failed,ok,today]) fs.copyFileSync(file.target,path.join(process.env.AUBRIDGE_UI_EVIDENCE_DIR,file.filename));
  }
  record("filtered_receipt_export",{custom_range:true,invalid_ranges:2,empty_range_rows:0,shown_on_second_page:2,
    exported_failed:22,today_failed:21,success:2,all:24,cancelled:0,unknown_blank:true,known_zero:true,scope_and_privacy:true});
}
