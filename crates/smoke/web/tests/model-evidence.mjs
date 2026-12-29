import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

export async function verifyModelEvidence({start,btn,record,shot}) {
  const h=await start("model-evidence");
  const {page,admin,req}=h;
  const model="sonnet", app="client-connections/evidence-app", errors=[];
  page.on("pageerror",error=>errors.push(error.name));
  const marker=(name,enabled=true)=>{
    const file=path.join(h.home,"test-"+name);
    if(enabled)fs.writeFileSync(file,"");else fs.unlinkSync(file);
  };
  await h.authorize();
  const grant=await admin("client-connections",{id:"evidence-app",name:"来源核对演练",allowed_models:[model]});
  const other=await admin("client-connections",{id:"evidence-other",name:"独立应用",allowed_models:[model]});
  const evidence=query=>admin(app+"/model-evidence?"+new URLSearchParams(query));
  const prepare=async(structured=false)=>{
    const advice=await admin(app+"/recommendations");
    assert.equal(advice.choices.length,1,advice.block);
    return admin(app+"/model-check",{...advice.choices[0],tools:false,structured,revision:advice.revision,budget_revision:advice.budget_revision});
  };
  const verify=async(structured=false)=>{
    const preview=await prepare(structured);
    const response=await req("/v1/aubridge/verify-model",grant.secret,{ticket:preview.ticket,confirm:true,allow_subscription:true});
    return {id:response.headers.get("x-aubridge-request-id"),result:await response.json()};
  };
  const send=async()=>{
    const response=await req("/v1/chat/completions",grant.secret,{model,messages:[{role:"user",content:"Reply HELLO"}],max_tokens:32});
    assert.equal(response.status,200);await response.arrayBuffer();
    return response.headers.get("x-aubridge-request-id");
  };
  record("evidence_step","check recording");
  const before=await send();
  assert.equal((await evidence({request_id:before})).status,"no-check");
  const first=await verify();
  assert.equal(first.result.state,"verified");
  const checked=await evidence({model});
  assert.equal(checked.check.provider,"claude-cli");
  assert.equal(checked.check.current,true);
  assert.equal(checked.check.protocol,"anthropic");
  assert.equal(checked.check.scope,"basic");
  assert.equal((await evidence({request_id:before})).status,"no-check","later check must not certify an earlier call");
  assert.equal((await admin("client-connections/evidence-other/model-evidence?model="+model)).status,"no-check");
  assert.equal((await admin("client-connections/evidence-other/model-evidence?request_id="+first.id)).status,"not-found");
  assert.equal((await req("/admin/"+app+"/model-evidence?model="+model,other.secret)).ok,false);
  const same=await send();
  assert.equal((await evidence({request_id:same})).relation,"same-route");
  record("evidence_step","account change");
  marker("other-account");
  await admin("providers/claude-cli/pause",{paused:false});
  assert.equal((await evidence({model})).check.current,false);
  const changed=await send();
  assert.equal((await evidence({request_id:changed})).relation,"changed-route");
  // Persisted receipt fixtures cover a second source without relaxing source authorization.
  // The real CLI requests above separately exercise recording and credential changes.
  const switched="req_fixture_other_source";
  const db=path.join(h.home,".aubridge","ledger.sqlite");
  assert.ok(fs.realpathSync(db).startsWith(fs.realpathSync(h.home)+path.sep));
  const sqlQuote=value=>"'"+String(value).replaceAll("'","''")+"'";
  const insertReceipt=(sourceId,newId,{status=200,outcome="ok",provider="evidence-b"}={})=>{
    const original=JSON.parse(execFileSync("/usr/bin/sqlite3",["-cmd",".timeout 5000",db,
      "SELECT attempts FROM decisions WHERE request_id="+sqlQuote(sourceId)],{encoding:"utf8"}));
    const attempts=original.map(a=>({...a,id:provider,chosen:status===200,status,reason:status===200?"ok":"upstream-error",route_binding:"fixture-other-binding",model_check:null}));
    execFileSync("/usr/bin/sqlite3",["-cmd",".timeout 5000",db,
      "INSERT INTO decisions (request_id,client_id,ts,model,agent,provider,served_model,outcome,request_path,purpose,attempts) "+
      "SELECT "+sqlQuote(newId)+",client_id,ts,model,agent,"+sqlQuote(provider)+",served_model,"+sqlQuote(outcome)+",request_path,purpose,"+
      sqlQuote(JSON.stringify(attempts))+" FROM decisions WHERE request_id="+sqlQuote(sourceId)]);
  };
  insertReceipt(changed,switched);
  assert.equal((await evidence({request_id:switched})).relation,"different-source");
  record("evidence_step","receipt navigation");
  const count=h.count();
  await h.open();
  const dialog=page.getByRole("dialog");
  const open=async()=>{
    await page.locator(".client-registry li").filter({hasText:"来源核对演练"}).getByRole("button",{name:/^查看连接/}).click();
    await btn(dialog,"连接与 Key").click();
  };
  await open();
  await btn(dialog,"核对最近回执").click();
  const detail=dialog.getByRole("region",{name:"本次调用详情"});
  await detail.getByText("实际来源与验证来源不同",{exact:true}).waitFor();
  await btn(detail,"查看验证回执").click();
  await detail.getByText(first.id,{exact:true}).waitFor();
  await btn(dialog,"连接与 Key").click();
  await btn(dialog,"核对最近回执").click();
  await detail.getByText(switched,{exact:true}).waitFor();
  await page.setViewportSize({width:760,height:530});
  assert.ok(await detail.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
  await shot(page,"model-evidence-source-change");
  assert.equal(h.count(),count,"reading evidence must not dispatch");
  await btn(dialog,"连接与 Key").click();
  const advice=dialog.getByRole("region",{name:"为此应用推荐"});
  await advice.getByLabel("推荐用途").selectOption("structured");
  record("evidence_step","structured sample");
  marker("structured");
  await btn(advice,"预览验证").click();
  await advice.getByText(/单个样本通过不代表/).waitFor();
  await advice.getByRole("checkbox").check();
  await advice.locator("input[type=password]").fill(grant.secret);
  const posted=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/v1/aubridge/verify-model"));
  await btn(advice,"确认验证 1 次").click();
  const response=await posted, result=await response.json();
  assert.equal(result.state,"verified");assert.equal(result.scope,"structured-sample");
  await btn(advice,"查看本次验证回执").click();
  await detail.getByText(response.headers()["x-aubridge-request-id"],{exact:true}).waitFor();
  await detail.getByText("历史任务样本检查",{exact:true}).waitFor();
  await detail.getByText(/不能推算其他任务的准确率/).waitFor();
  await shot(page,"model-evidence-structured-sample");
  await btn(dialog,"关闭").click();
  marker("wrong");
  const wrong=await verify(true);
  assert.equal(wrong.result.state,"inconclusive");
  assert.equal((await evidence({model})).check.state,"inconclusive");
  assert.equal((await evidence({request_id:switched})).check.request_id,first.id);
  record("evidence_step","failed check");
  marker("failure");
  const failed=await verify(true);
  const failedEvidence=await evidence({model});
  assert.equal(failedEvidence.check.request_id,failed.id);
  assert.equal(failedEvidence.check.state,"failed");
  assert.equal(failedEvidence.check.provider,"claude-cli");
  assert.equal(failedEvidence.check.scope,"structured-sample");
  const sourceFailure="req_fixture_source_failure";
  insertReceipt(changed,sourceFailure,{status:503,outcome:"failed"});
  record("evidence_step","repair navigation");
  await page.reload();await open();
  await btn(dialog,"调用回执").click();
  await dialog.getByRole("button",{name:new RegExp(sourceFailure)}).click();
  await detail.getByRole("group",{name:"回执诊断"}).getByText(/HTTP 503/).waitFor();
  await btn(detail,"检查故障来源").click();
  await page.getByRole("heading",{name:"模型源",exact:true}).waitFor();
  assert.deepEqual(errors,[]);
  record("model_evidence",{same_source:true,changed_cli_account:true,different_source_receipt_fixture:true,
    prior_calls_not_relabelled:true,other_app_excluded:true,reading_dispatches:0,
    receipt_navigation:true,source_repair_navigation:true,structured_pass:true,structured_wrong:"inconclusive",
    failed_check_keeps_source_and_task:true,cli_requests:h.count()});
}
