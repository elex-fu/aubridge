import assert from "node:assert/strict";

export async function verifyProxyHistoryRecovery({start,btn,record,shot,chat,until}) {
  const h=await start("proxy-history-recovery");
  await h.authorize();
  const grant=await h.admin("client-connections",{id:"history-recovery",name:"请求记录恢复"});
  const response=await chat(h,grant.secret,"sonnet");
  assert.equal(response.status,200);await response.arrayBuffer();
  const requestId=response.headers.get("x-aubridge-request-id");
  assert.ok(requestId);
  await until(async()=> (await h.admin("gateway?request_id="+encodeURIComponent(requestId))).requests?.length===1,"initial history receipt");
  const {page}=h,errors=[];
  page.on("pageerror",error=>errors.push(error.name));
  await page.addInitScript(()=>{
    const fetchOriginal=window.fetch,timeoutOriginal=AbortSignal.timeout.bind(AbortSignal);
    window.historyMode="pass";window.historyAborts=0;
    AbortSignal.timeout=ms=>timeoutOriginal(ms===8000&&window.historyMode.includes("hang")?200:ms);
    window.fetch=async(input,init)=>{
      const url=new URL(String(input),location.href);
      if(url.pathname!=="/admin/gateway"||(init?.method&&init.method!=="GET"))return fetchOriginal(input,init);
      const mode=window.historyMode;
      if(mode==="hang"||(mode==="pages-hang-older"&&url.searchParams.has("before"))) {
        return new Promise((_,reject)=>{
          const abort=()=>{window.historyAborts++;reject(init.signal.reason);};
          if(init.signal.aborted)abort();else init.signal.addEventListener("abort",abort,{once:true});
        });
      }
      const result=(model,agent="history-recovery",next=null)=>{
        const template=window.lastHistoryPage,row=template.requests[0];
        return new Response(JSON.stringify({...template,history_status:"available",requests:[{
          ...row,request_id:"fixture-"+model,model,served_model:model,agent,
        }],next}),{status:200,headers:{"Content-Type":"application/json"}});
      };
      if(mode.startsWith("pages"))return url.searchParams.has("before")
        ? result("second-page-model") : result("first-page-model","history-recovery","older-page");
      if(mode==="unavailable")return new Response(JSON.stringify({...window.lastHistoryPage,
        history_status:"unavailable",requests:[],next:null,serving:false}),{status:200,headers:{"Content-Type":"application/json"}});
      if(mode==="late"&&url.searchParams.get("agent")==="old-read") {
        // This late transport deliberately ignores cancellation to exercise response ownership.
        return new Promise(resolve=>{window.finishOldHistory=()=>resolve(result("obsolete-filter-result","old-read"));});
      }
      if(mode==="switch"&&url.searchParams.get("agent")==="current-read")return result("current-filter-result","current-read");
      const value=await fetchOriginal(input,init);
      if(value.ok)window.lastHistoryPage=await value.clone().json();
      return value;
    };
  });
  await h.open();
  // A stalled native subscription must not prevent the independent history read.
  await page.evaluate(()=>{window.__TAURI__.event={listen:()=>new Promise(()=>{})};});
  await btn(page,"代理").click();
  const proxy=page.locator(".proxy-page"),history=proxy.getByRole("region",{name:"请求记录",exact:true});
  const rows=history.locator(".request-row");
  await rows.filter({hasText:"sonnet"}).waitFor();

  await page.evaluate(()=>{window.historyMode="hang";});
  await btn(history,"刷新").click();
  assert.equal(await rows.count(),1,"refresh must retain the previous receipt");
  await history.getByText(/历史请求读取失败.*读取超过 8 秒/).waitFor();
  await proxy.getByText("网关当前状态待核实",{exact:true}).waitFor();
  assert.equal(await btn(proxy,"暂停新请求").isDisabled(),true);
  await history.getByText(/当前显示上次读取的记录/).waitFor();
  assert.ok(await page.evaluate(()=>window.historyAborts>=1));
  await page.evaluate(()=>{window.historyMode="pass";});
  await btn(history,"重试").click();
  await proxy.getByText("网关运行中",{exact:true}).waitFor();
  assert.equal(await rows.count(),1);
  assert.equal(await history.getByText(/历史请求读取失败/).count(),0);

  // Pagination and unavailable-history responses use explicit UI transport fixtures.
  await page.evaluate(()=>{window.historyMode="pages-hang-older";});
  await btn(history,"刷新").click();
  await rows.filter({hasText:"first-page-model"}).waitFor();
  await btn(history,"加载更早").click();
  await history.getByText(/历史请求读取失败.*读取超过 8 秒/).waitFor();
  assert.equal(await rows.count(),1);
  await page.evaluate(()=>{window.historyMode="pages";});
  await btn(history,"重试").click();
  await rows.filter({hasText:"second-page-model"}).waitFor();
  assert.equal(await rows.count(),2,"retry must append the missing page once");
  await page.evaluate(()=>{window.historyMode="unavailable";});
  await btn(history,"刷新").click();
  await history.getByText(/历史请求读取失败/).waitFor();
  assert.equal(await rows.count(),2,"an unavailable ledger must retain the previous rows");
  await proxy.getByText("新请求已暂停",{exact:true}).waitFor();

  await page.evaluate(()=>{window.historyMode="late";});
  await btn(proxy,"筛选请求").click();
  const filters=proxy.getByRole("region",{name:"筛选请求",exact:true});
  await filters.getByLabel("客户端 ID",{exact:true}).fill("old-read");
  await btn(filters,"应用筛选").click();
  await page.waitForFunction(()=>typeof window.finishOldHistory==="function");
  await history.getByText(/当前显示上次读取的记录（条件：全部请求）/).waitFor();
  await btn(proxy,"筛选请求").click();
  await filters.getByLabel("客户端 ID",{exact:true}).fill("current-read");
  await page.evaluate(()=>{window.historyMode="switch";});
  await btn(filters,"应用筛选").click();
  await rows.filter({hasText:"current-filter-result"}).waitFor();
  await page.evaluate(async()=>{
    window.finishOldHistory();
    await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
  });
  assert.equal(await rows.count(),1);
  assert.equal(await rows.filter({hasText:"obsolete-filter-result"}).count(),0);
  await history.getByText("当前条件：客户端：current-read",{exact:true}).waitFor();
  assert.equal(h.count(),1,"history reads and retries must not dispatch inference");
  assert.deepEqual(errors,[]);
  await page.setViewportSize({width:760,height:530});
  await shot(page,"proxy-history-recovered");
  record("proxy_history_recovery",{retained_on_timeout:true,pagination_retry:true,
    unavailable_retains_rows:true,late_filter_response_ignored:true,native_subscription_independent:true,
    unknown_gateway_status_on_transport_failure:true,model_dispatches:1,
    pagination_and_unavailable_transport_fixtures:true,timeout_test_ms:200,production_timeout_ms:8000});
}
