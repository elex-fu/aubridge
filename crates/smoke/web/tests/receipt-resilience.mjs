import assert from "node:assert/strict";

export async function verifyReceiptResilience({start,btn,record,shot,chat}) {
  const h=await start("receipt-resilience");
  await h.authorize();
  const {page,admin}=h;
  const errors=[];page.on("pageerror",e=>errors.push(e.name));
  await page.addInitScript(()=>{
    const fetchOriginal=window.fetch, timeoutOriginal=AbortSignal.timeout.bind(AbortSignal);
    window.hangHistory=false;window.historyAborts=0;
    // Shorten only the deliberate stalled-read case. No production timer is changed.
    AbortSignal.timeout=ms=>timeoutOriginal(ms===8000&&window.hangHistory?200:ms);
    window.fetch=(input,init)=>{
      const url=new URL(String(input),location.href);
      if(window.hangHistory&&url.pathname==="/admin/gateway"&&url.searchParams.has("client_id")&&!url.searchParams.has("request_id")) {
        return new Promise((_,reject)=>{
          const abort=()=>{window.historyAborts++;reject(init.signal.reason);};
          if(init.signal.aborted)abort();else init.signal.addEventListener("abort",abort,{once:true});
        });
      }
      return fetchOriginal(input,init);
    };
  });
  await h.open();
  const d=page.getByRole("dialog");
  await btn(page,"连接其他应用").click();
  await d.getByLabel("应用名称").fill("首次失败后恢复");
  const created=page.waitForResponse(r=>r.request().method()==="POST"&&r.url().endsWith("/admin/client-connections"));
  await btn(d,"创建应用访问凭据").click();
  const grant=await (await created).json();
  await admin("client-connections/"+grant.connection.id+"/models",{mode:"selected",expected_revision:grant.connection.revision,models:["sonnet"]});
  const denied=await chat(h,grant.secret,"haiku");
  assert.equal(denied.status,403);await denied.arrayBuffer();
  await d.getByText(/仍在等待后续消息/).waitFor();
  assert.equal(h.count(),0);
  const success=await chat(h,grant.secret,"sonnet");
  assert.equal(success.status,200);await success.arrayBuffer();
  const requestId=success.headers.get("x-aubridge-request-id");
  await d.getByText(/已收到成功回执/).waitFor();
  assert.equal(h.count(),1,"receipt polling must not dispatch a model request");
  await btn(d,"我已填入应用").click();
  await btn(d,"调用回执").click();
  const receipts=d.getByRole("region",{name:"应用调用回执"});
  await receipts.getByRole("button",{name:new RegExp(requestId)}).waitFor();
  await page.evaluate(()=>{window.hangHistory=true;});
  await btn(receipts,"刷新回执").click();
  await receipts.getByText("调用历史暂不可读取，请重新刷新。",{exact:true}).waitFor();
  assert.ok(await page.evaluate(()=>window.historyAborts>=1));
  assert.equal(await receipts.getByText("正在读取回执…",{exact:true}).count(),0);
  assert.equal(await btn(receipts,"刷新回执").isDisabled(),false);
  await page.evaluate(()=>{window.hangHistory=false;});
  await btn(receipts,"刷新回执").click();
  await receipts.getByRole("button",{name:new RegExp(requestId)}).waitFor();
  assert.equal(await receipts.getByText("调用历史暂不可读取，请重新刷新。",{exact:true}).count(),0);
  assert.equal(h.count(),1);
  await page.setViewportSize({width:760,height:530});
  await shot(page,"receipt-read-recovered");
  assert.deepEqual(errors,[]);
  record("receipt_resilience",{first_failure_then_success:true,manual_read_timeout_recovers:true,
    model_dispatches:1,read_timeout_test_ms:200,production_read_timeout_ms:8000});
}
