import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { verifyReceiptSupportPrivacy } from "./receipt-support-privacy.mjs";

const models = {quota:"private-quota-model", fallback:"private-secondary-model", stream:"private-stream-model"};
const fixtureName = "私有诊断应用示例";
const key = "fixture-vendor-private-key";
const prompt = "synthetic-private-prompt";
const privateBody = "synthetic-private-error-details";
const testId = "receipt-source-app";
const sources = ["sample-quota", "sample-route-a", "sample-route-b", "sample-stream"];

function prepareOldInstall(home) {
  // Match the supported pre-registry upgrade fixture in ledger::client_connections.
  const dir = path.join(home, ".aubridge");
  fs.mkdirSync(dir, {recursive:true});
  execFileSync("/usr/bin/sqlite3", [path.join(dir, "ledger.sqlite"),
    "CREATE TABLE quota_points(provider TEXT,window TEXT,at INTEGER,left REAL,resets_at INTEGER,PRIMARY KEY(provider,window,at));"]);
}

async function checkCurrent({p,host,actual,grant,detail,pick,shot,record,calls,failedCandidates}) {
  const limits=detail.getByRole("region",{name:"来源限流与额度",exact:true});
  const localLimits=detail.getByRole("region",{name:"本机应用用量保护",exact:true});
  const snapshot=detail.getByRole("region",{name:"回执关联来源"});
  const button=(root,name)=>root.getByRole("button",{name,exact:true});
  const snapshotReads=[];
  let inferenceRequests=0;
  p.on("request",req=>{
    const url=new URL(req.url());
    if(url.origin!==host.session.endpoint)return;
    if(url.pathname==="/admin/providers") snapshotReads.push(url.searchParams.get("sample"));
    if(url.pathname.startsWith("/v1/") && req.method()==="POST")inferenceRequests++;
  });
  const budgetPath="client-connections/"+testId+"/budget";
  const initialBudget=await host.admin(budgetPath);
  const dispatches=host.count();
  const origin=new URL(p.url()).origin;
  await p.context().grantPermissions(["clipboard-read","clipboard-write","local-network-access"],{origin});
  async function copied(row) {
    await button(detail,"复制脱敏诊断").click();
    await button(detail,"已复制").waitFor();
    const value=await p.evaluate(()=>navigator.clipboard.readText());
    const parsed=JSON.parse(value);
    assert.equal(parsed.request_id,row.request_id);
    assert.equal(parsed.outcome,row.outcome);
    assert.deepEqual(parsed.attempts.map(a=>a.http_status),row.attempts.map(a=>a.status));
    assert.deepEqual(parsed.skipped?.map(entry=>entry.reason),row.skipped?.map(entry=>entry.reason));
    for (const privateValue of [fixtureName,testId,grant.secret,key,prompt,privateBody,
      ...sources,...Object.values(models),"private-upstream-request-canary",host.session.endpoint,host.session.admin_token]) {
      assert.ok(!value.includes(privateValue),"diagnostic contained a private fixture field");
    }
    return parsed;
  }
  async function inspect(id) {
    const inspectButton=button(limits,"查看来源快照 · "+id);
    await inspectButton.click();
    await snapshot.getByRole("heading",{name:"来源快照 · "+id,exact:true}).waitFor();
    await snapshot.getByRole("heading",{name:"当前本机来源状态",exact:true}).waitFor();
    await snapshot.getByText(id,{exact:true}).waitFor();
    const currentRoutes=snapshot.getByRole("region",{name:id+" 的路由状态",exact:true});
    await currentRoutes.getByText(/后可重试/).waitFor();
    await button(snapshot,"返回原请求").click();
    assert.ok(await inspectButton.evaluate(el=>el===document.activeElement));
  }
  const diagnosis = detail.getByRole("group",{name:"回执诊断"});
  await pick(actual.quota.request_id);
  await diagnosis.getByText("模型来源",{exact:true}).waitFor();
  await diagnosis.getByText(/HTTP 429/).waitFor();
  await limits.getByText(/第 1 次尝试 · HTTP 429 · 账号额度耗尽/).waitFor();
  await limits.getByText(/核对额度和重置时间/).waitFor();
  assert.equal(await localLimits.count(),0);
  await limits.scrollIntoViewIfNeeded();
  await shot(p,"receipt-upstream-quota");
  await inspect(sources[0]);
  await copied(actual.quota);

  await pick(actual.cooldown.request_id);
  await diagnosis.getByText("本机网关",{exact:true}).waitFor();
  await limits.getByText(/当时跳过此候选 · 账号额度耗尽，未发出这次尝试/).waitFor();
  assert.equal(await limits.getByText(/HTTP 429/).count(),0);
  await copied(actual.cooldown);

  await pick(actual.fallback.request_id);
  await diagnosis.getByText("已自动恢复",{exact:true}).waitFor();
  await limits.getByText("本次已成功，部分来源当时受限",{exact:true}).waitFor();
  await limits.getByText(failedCandidates[1].source,{exact:true}).waitFor();
  assert.equal(await limits.getByRole("button").count(),1);
  const initialSize=p.viewportSize();
  for(const width of [initialSize.width,620]) {
    await p.setViewportSize({...initialSize,width});
    assert.ok(await limits.evaluate(panel=>{
      const children=[...panel.children].map(element=>element.getBoundingClientRect());
      return panel.scrollWidth<=panel.clientWidth+1 && children.every((box,i)=>i===0 || box.top>=children[i-1].bottom-1);
    }),"receipt guidance must read top to bottom without horizontal overflow");
  }
  await p.setViewportSize(initialSize);
  await limits.scrollIntoViewIfNeeded();
  await shot(p,"receipt-success-after-limit");
  await inspect(failedCandidates[0].source);
  await copied(actual.fallback);

  await pick(actual.stream.request_id);
  await diagnosis.getByText("模型来源",{exact:true}).waitFor();
  await limits.getByText(/回复途中受限 · 账号限流/).waitFor();
  assert.equal(await limits.getByText(/HTTP 429/).count(),0);
  const stream=await copied(actual.stream);
  assert.equal(stream.attempts[0].http_status,200);
  assert.equal(stream.attempts[0].stream_limit_reason,"account-rate-limit");

  await pick(actual.local.request_id);
  await diagnosis.getByText("本机网关",{exact:true}).waitFor();
  await localLimits.getByText(/在转发前拦下了这次请求/).waitFor();
  assert.equal(await limits.count(),0);
  assert.equal((await copied(actual.local)).attempts.length,0);
  await verifyReceiptSupportPrivacy(p);
  assert.deepEqual((await host.admin(budgetPath)).policy,initialBudget.policy);
  assert.equal((await host.admin(budgetPath)).revision,initialBudget.revision);
  assert.equal(host.count(),dispatches);
  assert.equal(calls.length,4);
  assert.equal(inferenceRequests,0);
  assert.ok(snapshotReads.filter(value=>value==="0").length>=2);
  assert.ok(snapshotReads.every(value=>value==="0"));
  record("source_receipt_ui",{source_quota:true,skipped_separate_from_attempts:true,success_after_429:true,
    local_protection:true,committed_stream_error_classified:true,source_snapshots_opened:2,returned_focus:true,clipboard_checked:7,
    readable_guidance_widths:[initialSize.width,620],
    unchanged_local_policy:true,ui_inference_posts:inferenceRequests,ui_upstream_dispatches:0});
}

// Optional wall-clock check. Exercise the real desktop transport, recurring
// upstream comments and both response formats, without advancing Tokio time.
export async function verifyStreamProgress({start,record}) {
  const host=await start("stream-progress",prepareOldInstall);
  const calls=[];
  const server=http.createServer(async(req,res)=>{
    let data="";
    for await (const chunk of req) data+=chunk;
    const {model}=JSON.parse(data);
    calls.push(model);
    res.setHeader("content-type","text/event-stream");
    res.write('data: {"choices":[{"index":0,"delta":{"content":"partial reply"}}]}\n\n');
    const timer=setInterval(()=>res.write(": upstream heartbeat\n\n"),2000);
    res.on("close",()=>clearInterval(timer));
  });
  server.listen(0,"127.0.0.1");
  await once(server,"listening");
  try {
    const models=["heartbeat-chat","heartbeat-messages"];
    for(const id of ["progress-first","progress-second"]){
      await host.admin("providers",{id,models,key,base:"http://127.0.0.1:"+server.address().port+"/"+id+"/v1"});
    }
    assert.equal((await host.admin("client-connections")).mode,"compat");
    const exercise=async(path,model)=>{
      const start=performance.now();
      const response=await fetch(host.session.endpoint+path,{
        method:"POST",signal:AbortSignal.timeout(120000),
        headers:{"Content-Type":"application/json",Authorization:"Bearer aubridge"},
        body:JSON.stringify({model,stream:true,max_tokens:16,messages:[{role:"user",content:prompt}]})
      });
      assert.equal(response.status,200);
      const id=response.headers.get("x-aubridge-request-id");
      assert(id);
      const body=await response.text();
      const elapsed=Math.round(performance.now()-start);
      assert.match(body,/partial reply/);
      assert.match(body,path==="/v1/messages"?/event: error[\s\S]*message_stop/:/upstream_stream_error[\s\S]*\[DONE\]/);
      assert(elapsed>=89000 && elapsed<110000,"unexpected stream duration "+elapsed);
      const receipts=await host.admin("gateway?request_id="+encodeURIComponent(id));
      const row=receipts.requests.find(r=>r.request_id===id);
      assert.equal(row?.outcome,"stream-error");
      assert.equal(row.attempts.length,1);
      assert.equal(row.attempts[0].reason,"stream-stalled");
      return {path,elapsed_ms:elapsed,attempts:row.attempts.length,reason:row.attempts[0].reason};
    };
    const results=await Promise.all([exercise("/v1/chat/completions",models[0]),exercise("/v1/messages",models[1])]);
    assert.deepEqual([...calls].sort(),models);
    record("heartbeat_recovery",{results,upstream_requests:calls.length,automatic_replays:0});
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

export async function verifyReceiptSourceDiagnostics({start, record, shot, until, baseline = false}) {
  const host = await start("source-receipts", prepareOldInstall);
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let data = "";
    for await (const chunk of req) data += chunk;
    const body = JSON.parse(data);
    const firstFallback = body.model === models.fallback && !calls.some(c => c.model === models.fallback);
    const quota = body.model === models.quota;
    calls.push({model:body.model, source:req.url.split("/")[1]});
    res.setHeader("content-type","application/json");
    res.setHeader("x-request-id","private-upstream-request-canary");
    if (body.model === models.stream) {
      res.setHeader("content-type","text/event-stream");
      res.setHeader("retry-after","400");
      const events=[{choices:[{index:0,delta:{content:"partial reply"}}]},
        {error:{status:429,code:"rate_limit_exceeded",scope:"account",message:privateBody}}];
      res.end(events.map(event=>"data: "+JSON.stringify(event)+"\n\n").join(""));
    } else if (quota || firstFallback) {
      res.statusCode = 429; res.setHeader("retry-after","400");
      res.end(JSON.stringify({error:{message:(quota ? "account_quota_exhausted " : "rate limit ") + privateBody}}));
    } else {
      res.end(JSON.stringify({object:"chat.completion", id:"reply-fixture", model:body.model,
        choices:[{index:0, message:{role:"assistant",content:"HELLO"},finish_reason:"stop"}],
        usage:{prompt_tokens:4,completion_tokens:1,total_tokens:5}}));
    }
  });
  server.listen(0, "127.0.0.1"); await once(server,"listening");
  try {
    const origin = "http://127.0.0.1:" + server.address().port;
    for (const id of sources) {
      const model=id===sources[0] ? models.quota : id===sources[3] ? models.stream : models.fallback;
      await host.admin("providers",{id,base:origin+"/"+id+"/v1",models:[model],key});
    }
    const send = async (token, model) => {
      const stream=model===models.stream;
      const result = await host.req(stream?"/v1/messages":"/v1/chat/completions", token, {model,messages:[{role:"user",content:prompt}],max_tokens:16,stream});
      const requestId=result.headers.get("x-aubridge-request-id");
      assert.match(requestId || "",/^req_[0-9a-f]+_[0-9a-f]+_[0-9a-f]+$/);
      await result.arrayBuffer();
      return {id:requestId,status:result.status};
    };
    const list = (await host.admin("client-connections")).mode;
    assert.equal(list,"compat");
    const quota = await send("aubridge",models.quota);
    assert.equal(quota.status,429);
    const cooldown = await send("aubridge",models.quota);
    assert.equal(cooldown.status,429);
    const fallback = await send("aubridge",models.fallback);
    assert.equal(fallback.status,200);
    const stream=await send("aubridge",models.stream);
    assert.equal(stream.status,200);
    assert.equal(calls.length,4);
    const failedCandidates = calls.filter(c=>c.model===models.fallback);
    assert.equal(failedCandidates.length,2);
    assert.notEqual(failedCandidates[0].source,failedCandidates[1].source);
    const grant=await host.admin("client-connections",{id:testId,name:fixtureName});
    const budgetRoute="client-connections/"+testId+"/budget";
    const before=await host.admin(budgetRoute);
    await host.authorize();
    await host.admin(budgetRoute,{expected_revision:before.revision,policy:{...before.policy,daily_calls:0}});
    const local=await send(grant.secret,"sonnet");
    assert.equal(local.status,429);
    const receipt = params => host.admin("gateway?"+new URLSearchParams(params));
    await until(async ()=>(await receipt({client_id:testId, request_id:local.id})).requests.length===1,"local cap receipt");
    // An upgraded compatibility request has no client association. Replay the genuine traces
    // under the disposable client's history without altering their attempts, skips or outcomes.
    const db=fs.realpathSync(path.join(host.home,".aubridge","ledger.sqlite"));
    assert.ok(db.startsWith(fs.realpathSync(host.home)+path.sep));
    const ids=[quota.id,cooldown.id,fallback.id,stream.id];
    const selected=ids.map(id=>"'"+id+"'").join(",");
    const count=execFileSync("/usr/bin/sqlite3",["-cmd",".timeout 5000",db,
      "UPDATE decisions SET client_id='"+testId+"' WHERE client_id IS NULL AND request_id IN ("+selected+"); SELECT changes();"],{encoding:"utf8"});
    assert.equal(count.trim(),"4");
    const actual={};
    for(const [label,r] of Object.entries({quota,cooldown,fallback,stream,local})) {
      const row=(await receipt({client_id:testId,request_id:r.id})).requests[0];
      assert.equal(row.request_id,r.id); actual[label]=row;
    }
    assert.equal(actual.quota.attempts[0].status,429);
    assert.equal(actual.quota.attempts[0].reason,"account-quota-exhausted");
    assert.equal(actual.cooldown.attempts.length,0);
    assert.ok(actual.cooldown.skipped.some(s=>s.id===sources[0] && s.reason==="account-quota-exhausted"));
    assert.equal(actual.fallback.outcome,"ok");
    assert.deepEqual(actual.fallback.attempts.map(a=>a.status),[429,200]);
    assert.equal(actual.local.outcome,"client-call-limit");
    assert.equal(actual.local.attempts.length,0);
    assert.equal(actual.stream.outcome,"stream-error");
    assert.equal(actual.stream.attempts[0].status,200);
    assert.equal(actual.stream.attempts[0].reason,"stream-error");
    if(!baseline) assert.equal(actual.stream.attempts[0].stream_limit_reason,"account-rate-limit");
    record("source_receipt_fixture",{upstream_requests:calls.length,
      replayed_unmodified_compatibility_traces:4, live_registered_app_limit:true,
      quota_outcome:actual.quota.outcome,fallback_outcome:actual.fallback.outcome,quota_reason:actual.quota.attempts[0].reason,
      skipped_attempts:0,fallback_statuses:[429,200],stream_classification:actual.stream.attempts[0].stream_limit_reason || null,
      app_limit_status:local.status});

    const p=host.page;
    await host.open();
    const card=p.locator(".client-registry li").filter({has:p.getByText(fixtureName,{exact:true})});
    await card.getByRole("button",{name:/^查看连接/}).click();
    const dialog=p.getByRole("dialog");
    const detail=dialog.getByRole("region",{name:"本次调用详情"});
    const pick=async id=>{
      await dialog.getByLabel("按请求 ID 查找").fill(id);
      await dialog.getByRole("button",{name:"查找",exact:true}).click();
      await detail.getByRole("heading",{name:"本次用量",exact:true}).waitFor();
      await detail.getByText(id,{exact:true}).waitFor();
    };
    if(baseline) {
      for(const [label,id] of Object.entries({failed:quota.id,fallback:fallback.id,stream:stream.id,local:local.id})) {
        await pick(id);
        const text=await detail.innerText();
        record("baseline_"+label,{source_attempt_429_visible:text.includes("HTTP 429"),has_source_snapshot_button:
          await detail.getByRole("button",{name:/查看来源快照/}).count()>0,has_support_copy:
          await detail.getByRole("button",{name:"复制脱敏诊断"}).count()>0,has_generic_source_link:text.includes("查看模型源与费用")});
      }
      return;
    }
    await checkCurrent({p,host,actual,grant,detail,pick,shot,record,calls,failedCandidates});
  } finally {
    server.closeAllConnections(); await new Promise(resolve=>server.close(resolve));
  }
}
