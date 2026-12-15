import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function verifyAppFailureReasons({start, chat, btn, until, record, shot}) {
  const host = await start("failure-reasons");
  await host.authorize();
  const name="同名回执核对", id="scope-failures";
  const grant=await host.admin("client-connections",{id,name,allowed_models:["sonnet"]});
  const other=await host.admin("client-connections",{id:"other-scope",name,allowed_models:["sonnet"]});
  async function send(g,model,code) {
    const res=await chat(host,g.secret,model);
    assert.equal(res.status,code); await res.arrayBuffer();
    const rid=res.headers.get("x-aubridge-request-id");
    assert.ok(rid); return rid;
  }
  await send(grant,"sonnet",200);
  const deniedModel=await send(grant,"haiku",403);
  await send(other,"haiku",403);
  const budget="client-connections/"+id+"/budget", policy=await host.admin(budget);
  await host.admin(budget,{expected_revision:policy.revision,policy:{...policy.policy,daily_calls:1}});
  const special = [];
  for(let i=0;i<6;i++) special.push(await send(grant,"sonnet",429));
  const refused = [];
  for(let i=0;i<21;i++) refused.push(await send(grant,"sonnet",429));
  await until(async()=> (await host.admin("client-connections?calendar=true")).calendar_usage.today.find(x=>x.id===id)?.requests===29,"fixture receipts settled");
  const candidates=fs.readdirSync(host.home,{recursive:true}).filter(f=>path.basename(f)==="ledger.sqlite");
  assert.equal(candidates.length,1);
  const db=fs.realpathSync(path.join(host.home,candidates[0]));assert.ok(db.startsWith(fs.realpathSync(host.home)+path.sep));
  // Preserve genuine request identities while replaying older, cancelled and unrecognized outcomes.
  for (const rid of special) assert.match(rid,/^req_[0-9a-z_]+$/);
  const sql=`BEGIN IMMEDIATE;
    UPDATE decisions SET ts=unixepoch('now','localtime','start of day','-12 hours','utc') WHERE client_id='scope-failures' AND request_id='${special[0]}'; SELECT changes();
    UPDATE decisions SET outcome='future-test-result' WHERE client_id='scope-failures' AND request_id='${special[1]}'; SELECT changes();
    UPDATE decisions SET outcome=NULL WHERE client_id='scope-failures' AND request_id='${special[2]}'; SELECT changes();
    UPDATE decisions SET outcome='cancelled' WHERE client_id='scope-failures' AND request_id='${special[3]}'; SELECT changes();
    UPDATE decisions SET outcome='rate_limit_exceeded' WHERE client_id='scope-failures' AND request_id='${special[4]}'; SELECT changes();
    UPDATE decisions SET outcome='rate-limited' WHERE client_id='scope-failures' AND request_id='${special[5]}'; SELECT changes();
    COMMIT;`;
  assert.equal(execFileSync("/usr/bin/sqlite3",["-cmd",".timeout 5000",db,sql],{encoding:"utf8"}).trim(),"1\n1\n1\n1\n1\n1");

  const p=host.page; await host.open(); await btn(p,"按应用看用量").click();
  const row=key=>p.locator("tr.app-usage-row").filter({has:p.getByText(key,{exact:true})});
  await btn(row(id),"查看应用请求").click();
  const panel=p.getByRole("region",{name:"此应用的范围回执"}), reasons=panel.getByRole("region",{name:"失败与拒绝原因"});
  const list=panel.locator("li button");
  const cap=btn(reasons,"次数上限拦截（21 条）"), unknown=btn(reasons,"其他或未识别结果（2 条）"), model=btn(reasons,"模型范围拦截（1 条）");
  await cap.waitFor(); await unknown.waitFor(); await model.waitFor();
  const rate=btn(reasons,"上游限流（2 条）");await rate.waitFor();
  assert.equal(await reasons.getByRole("button").count(),4);
  await shot(p,"failure-counts");
  await cap.click(); await until(async()=>await list.count()===20,"first filtered page");
  await btn(panel,"下一页请求").click();
  await until(async()=>await list.count()===1 && (await list.first().innerText()).includes(refused[0]),"oldest scoped denial");
  async function save(label,expected) {
    const download=p.waitForEvent("download");await btn(panel,"导出匹配回执 CSV").click();
    const file=await download;
    const dest=path.join(host.home,"Downloads",file.suggestedFilename());await file.saveAs(dest);
    const data=fs.readFileSync(dest,"utf8");
    for(const privateValue of [grant.secret,other.secret,id,"future-test-result",deniedModel,...refused]) assert.ok(!data.includes(privateValue));
    const rows=data.trimEnd().split("\r\n").slice(1).map(line=>line.split(","));
    assert.equal(rows.length,expected);assert.ok(rows.every(r=>r[5]===label));
    if(process.env.AUBRIDGE_UI_EVIDENCE_DIR) fs.copyFileSync(dest,path.join(process.env.AUBRIDGE_UI_EVIDENCE_DIR,file.suggestedFilename()));
  }
  await save("次数上限拦截",21); await shot(p,"failure-export-page-2");
  await model.click(); await list.filter({hasText:deniedModel}).waitFor();assert.equal(await list.count(),1);
  await list.first().click();await panel.getByText(deniedModel,{exact:true}).waitFor();
  await btn(panel,"返回本应用请求").click();await list.filter({hasText:deniedModel}).waitFor();
  await save("模型范围拦截",1);
  await unknown.click();await until(async()=>await list.count()===2,"only unknown outcomes");
  for(const rid of special.slice(1,3))await list.filter({hasText:rid}).waitFor();
  await save("其他或未识别结果",2);
  await rate.click();await until(async()=>await list.count()===2 && (await list.allTextContents()).some(text=>text.includes(special[4])),"normalized rate-limit receipts");
  await save("上游限流",2);
  const selection=panel.getByLabel("请求结果");await selection.selectOption("ok");
  await until(async()=>await list.count()===1 && (await list.first().innerText()).includes("成功"),"switch clears reason");
  await selection.selectOption("failed");await cap.waitFor();assert.equal(await cap.getAttribute("aria-pressed"),"false");
  await btn(p,"最近 7 天").click();await btn(row(id),"查看应用请求").click();
  await btn(reasons,"次数上限拦截（22 条）").waitFor();
  await btn(panel,"返回应用用量").click();await btn(row("other-scope"),"查看应用请求").click();
  await btn(reasons,"模型范围拦截（1 条）").waitFor();assert.equal(await reasons.getByRole("button").count(),1);
  const today=await p.getByLabel("开始日期（包含）").inputValue(),end=await p.getByLabel("结束日期（不含）").inputValue();
  const params=new URLSearchParams({client_id:id,start:today,end,outcome:"ok",failure_reason:"unrecognized"});
  for(const url of ["gateway","analytics/app-receipts"]) {
    const r=await host.req("/admin/"+url+"?"+params,host.session.admin_token);
    assert.equal(r.status,400);
  }
  record("app_failure_reasons",{today_call_limit:21,week_call_limit:22,model:1,unknown:2,
    other_apps_excluded:true,successful_and_cancelled_excluded:true,filtered_pages:[20,1],
    exported_by_reason:[21,1,2,2],normalized_rate_limit:2,unknown_code_and_null_covered:true,invalid_filter_combination:400});
}
