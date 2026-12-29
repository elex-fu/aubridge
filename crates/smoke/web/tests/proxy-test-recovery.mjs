import assert from "node:assert/strict";
import fs from "node:fs";
import { pathToFileURL } from "node:url";

// This browser scenario uses a normal named application key in the test-only
// bridge. It does not claim to exercise the native, in-memory ui-test identity.
export async function verifyProxyTestRecovery({start,btn,record,shot}) {
  const host = await start("proxy-test-recovery");
  await host.authorize();
  const grant = await host.admin("client-connections", {
    id:"proxy-test-fixture", name:"代理测试恢复夹具", allowed_models:["sonnet"],
  });
  const {page} = host;
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  await host.open();
  await page.evaluate(secret => {
    const core = window.__TAURI__.core, originalInvoke = core.invoke;
    const originalFetch = window.fetch, originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    window.proxyNativeHang = true;
    window.proxyModelsHang = false;
    window.proxyPosts = 0;
    AbortSignal.timeout = ms => originalTimeout(ms === 8000 &&
      (window.proxyNativeHang || window.proxyModelsHang) ? 200 : ms);
    core.invoke = (command, ...args) => command === "gateway_test_token"
      ? window.proxyNativeHang ? new Promise(() => {}) : Promise.resolve(secret)
      : originalInvoke(command, ...args);
    window.fetch = async (input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname === "/v1/models" && window.proxyModelsHang) {
        return new Promise((_, reject) => {
          const abort = () => reject(init.signal.reason);
          if (init.signal.aborted) abort();
          else init.signal.addEventListener("abort", abort, {once:true});
        });
      }
      const response = await originalFetch(input, init);
      if (url.pathname === "/v1/messages" && init?.method === "POST") {
        window.proxyPosts++;
        if (window.proxyLoseResponse) {
          window.proxyLoseResponse = false;
          await response.arrayBuffer();
          throw new TypeError("synthetic lost response after dispatch");
        }
        if (window.proxyLoseBody) {
          window.proxyLoseBody = false;
          response.json = async () => { throw new TypeError("synthetic body read loss"); };
        }
      }
      return response;
    };
  }, grant.secret);
  await btn(page,"代理").click();
  await page.getByText("网关运行中",{exact:true}).waitFor();
  await btn(page,"测试模型").click();
  const pane = page.getByRole("region",{name:"测试模型",exact:true});
  await pane.getByText(/读取超过 8 秒/).waitFor();
  assert.equal(await btn(pane,"刷新目录").isEnabled(),true);
  assert.equal(host.count(),0);
  await page.evaluate(() => { window.proxyNativeHang = false; });
  await btn(pane,"刷新目录").click();
  await pane.getByLabel("对外模型").selectOption("sonnet");
  assert.equal(await btn(pane,"开始测试").isEnabled(),true);
  await page.evaluate(() => { window.proxyModelsHang = true; });
  await btn(pane,"刷新目录").click();
  await btn(pane,"取消读取").click();
  await pane.getByText(/已取消目录读取/).waitFor();
  assert.equal(await btn(pane,"刷新目录").isEnabled(),true);
  await page.evaluate(() => { window.proxyModelsHang = false; });
  await btn(pane,"刷新目录").click();
  await btn(pane,"开始测试").waitFor();

  const testWithLoss = async flag => {
    await page.evaluate(name => { window[name] = true; }, flag);
    const posted = page.waitForResponse(response => response.url().endsWith("/v1/messages") &&
      response.request().method() === "POST");
    await btn(pane,"开始测试").click();
    const response = await posted;
    assert.equal(response.status(),200);
    await pane.getByText("未确认",{exact:true}).waitFor();
    assert.equal(await pane.getByText("本次失败",{exact:true}).count(),0);
    return response.headers()["x-aubridge-request-id"];
  };
  const firstId = await testWithLoss("proxyLoseResponse");
  const firstHistory = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === "/admin/gateway" && url.searchParams.get("agent") === "ui-test";
  });
  await btn(pane,"查看已有请求记录").click();
  assert.equal(new URL((await firstHistory).url()).searchParams.has("request_id"),false);
  assert.equal(host.count(),1);
  // Verify where the named fixture actually wrote; do not relabel it ui-test.
  const firstReceipt = await host.admin("gateway?request_id="+encodeURIComponent(firstId));
  assert.ok(firstReceipt.requests.some(row => row.request_id === firstId));
  await btn(page,"测试模型").click();
  const secondId = await testWithLoss("proxyLoseBody");
  await pane.getByText(secondId,{exact:true}).waitFor();
  await page.setViewportSize({width:760,height:530});
  await shot(page,"proxy-test-unconfirmed-request-id");
  const secondHistory = page.waitForRequest(request => {
    const url = new URL(request.url());
    return url.pathname === "/admin/gateway" && url.searchParams.get("agent") === "ui-test" &&
      url.searchParams.get("request_id") === secondId;
  });
  await btn(pane,"查看本次请求记录").click();
  await secondHistory;
  assert.equal(host.count(),2);
  assert.equal(await page.evaluate(() => window.proxyPosts),2);
  assert.deepEqual(errors,[]);
  record("proxy_test_recovery",{
    native_token_wait_bounded:true, directory_cancel_recovers:true,
    lost_response_unconfirmed:true, request_id_preserved:true,
    history_filters_checked:true, explicit_test_posts:2, automatic_replays:0,
    inference_identity:"named application fixture", native_ui_test_identity_exercised:false,
    fault_read_timeout_ms:200, production_read_timeout_ms:8000,
  });
}

// Pure transport checks: no browser, native application, network, or real key.
export async function verifyProxyTestApiRecovery() {
  const ts = await import("typescript");
  const source = fs.readFileSync(new URL("../src/api.ts",import.meta.url),"utf8");
  const compiled = ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.ESNext}}).outputText;
  const api = await import("data:text/javascript;base64,"+Buffer.from(compiled).toString("base64"));
  const oldWindow = Object.getOwnPropertyDescriptor(globalThis,"window"), oldFetch = globalThis.fetch;
  let mode = "access-hang", requests = 0, bridgeCalls = 0, accessCalls = 0;
  const nativeRequests = [];
  const bounded = async promise => {
    let timer;
    try {
      return await Promise.race([promise,new Promise((_,reject) => {
        timer = setTimeout(() => reject(new Error("native refresh did not recover")),200);
      })]);
    } finally { clearTimeout(timer); }
  };
  const fullReply = {type:"message",role:"assistant",model:"sonnet",stop_reason:"end_turn",content:[{type:"text",text:"OK"}]};
  try {
    Object.defineProperty(globalThis,"window",{configurable:true,value:{__TAURI__:{core:{invoke:async command => {
      bridgeCalls++;
      if (command === "gateway_access") {
        accessCalls++;
        if (mode === "access-hang") return new Promise(() => {});
        if (mode === "access-deferred") return new Promise((resolve,reject) => nativeRequests.push({resolve,reject}));
        return {endpoint:"http://127.0.0.1:43210/",admin_token:"synthetic-admin"};
      }
      if (command === "gateway_test_token") return mode === "token-hang" ? new Promise(() => {}) : "synthetic-test-key";
      throw new Error("unexpected command");
    }}}}});
    globalThis.fetch = async (input,init) => {
      init?.signal?.throwIfAborted();
      requests++;
      if (mode === "admin-write-loss" && init?.method === "POST") throw new TypeError("synthetic write response loss");
      if (new URL(input).pathname.startsWith("/admin/")) return Response.json({ready:true});
      if (String(input).endsWith("/v1/models")) return Response.json({data:[{id:"sonnet"}]});
      if (mode === "response-loss") throw new TypeError("synthetic response loss");
      const response = Response.json(fullReply,{headers:{"x-aubridge-request-id":"req_synthetic_1","x-aubridge-provider":"synthetic-source"}});
      if (mode === "body-loss") response.json = async () => { throw new TypeError("synthetic body loss"); };
      if (mode === "body-hang") response.json = () => new Promise((_,reject) => {
        const abort = () => reject(init.signal.reason);
        if (init.signal.aborted) abort();
        else init.signal.addEventListener("abort",abort,{once:true});
      });
      return response;
    };
    for (const pendingBridge of ["access-hang","token-hang"]) {
      mode = pendingBridge;
      api.resetGatewayAccess();
      const controller = new AbortController();
      const before = requests;
      const read = api.fetchTestModels(controller.signal);
      controller.abort();
      await assert.rejects(read,error => error.name === "AbortError");
      assert.equal(requests,before);
      mode = "ready";
      assert.deepEqual(await api.fetchTestModels(new AbortController().signal),["sonnet"]);
    }
    for (const cancelKind of ["abort","timeout"]) {
      mode = "access-hang";
      api.resetGatewayAccess();
      const controller = new AbortController();
      const signal = cancelKind === "timeout" ? AbortSignal.timeout(10) : controller.signal;
      const before = requests;
      const read = api.fetchJson("/admin/gateway",{signal});
      if (cancelKind === "abort") controller.abort();
      await bounded(assert.rejects(read,error => error.name === (cancelKind === "timeout" ? "TimeoutError" : "AbortError")));
      assert.equal(requests,before,"cancelled native reads must not dispatch HTTP");
      mode = "ready";
      assert.deepEqual(await bounded(api.fetchJson("/admin/gateway",{signal:AbortSignal.timeout(100)})),{ready:true});
    }

    // A cancelled token read must retain an already-resolved gateway session.
    const resolvedAccessCalls = accessCalls;
    mode = "token-hang";
    const tokenController = new AbortController();
    const tokenRead = api.fetchTestModels(tokenController.signal);
    await Promise.resolve();
    tokenController.abort();
    await assert.rejects(tokenRead,error => error.name === "AbortError");
    mode = "ready";
    assert.deepEqual(await api.fetchJson("/admin/gateway"),{ready:true});
    assert.equal(accessCalls,resolvedAccessCalls,"cancelling a token read must preserve a resolved session");

    // Two callers share generation one; cancelling the second caller after a
    // refresh has begun must not evict generation two, even if one later fails.
    api.resetGatewayAccess();
    mode = "access-deferred";
    const firstController = new AbortController(), secondController = new AbortController();
    const firstRead = api.fetchJson("/admin/gateway",{signal:firstController.signal});
    const secondRead = api.fetchJson("/admin/gateway",{signal:secondController.signal});
    assert.equal(nativeRequests.length,1);
    firstController.abort();
    await assert.rejects(firstRead,error => error.name === "AbortError");
    const newRead = api.fetchJson("/admin/gateway");
    assert.equal(nativeRequests.length,2);
    secondController.abort();
    await assert.rejects(secondRead,error => error.name === "AbortError");
    nativeRequests[0].reject(new Error("old native read failed"));
    await Promise.resolve();
    const sharedNewRead = api.fetchJson("/admin/gateway");
    assert.equal(nativeRequests.length,2,"old callers must not clear the new pending session");
    nativeRequests[1].resolve({endpoint:"http://127.0.0.1:43211/",admin_token:"synthetic-new-admin"});
    assert.deepEqual(await bounded(Promise.all([newRead,sharedNewRead])),[{ready:true},{ready:true}]);
    assert.deepEqual(await bounded(api.fetchJson("/admin/gateway")),{ready:true});
    assert.equal(nativeRequests.length,2,"a late failure must not evict the newer resolved session");
    mode = "admin-write-loss";
    const beforeWrite = requests;
    await assert.rejects(api.postJson("/admin/settings",{synthetic:true}),TypeError);
    assert.equal(requests,beforeWrite+1,"lost write responses must not be replayed");
    mode = "response-loss";
    const beforeLoss = requests;
    await assert.rejects(api.testProxyModel("sonnet",new AbortController().signal),TypeError);
    assert.equal(requests,beforeLoss+1);
    mode = "body-loss";
    let capturedId;
    const lost = await api.testProxyModel("sonnet",new AbortController().signal,id => { capturedId = id; });
    assert.equal(lost.state,"unconfirmed");
    assert.equal(lost.requestId,"req_synthetic_1");
    assert.equal(capturedId,lost.requestId);
    mode = "body-hang";
    const controller = new AbortController();
    capturedId = undefined;
    const waiting = api.testProxyModel("sonnet",controller.signal,id => { capturedId = id; controller.abort(); });
    await assert.rejects(waiting,error => error.name === "AbortError");
    assert.equal(capturedId,"req_synthetic_1");
    const aborted = new AbortController();
    aborted.abort();
    const beforeAborted = {requests,bridgeCalls};
    await assert.rejects(api.testProxyModel("sonnet",aborted.signal),error => error.name === "AbortError");
    assert.deepEqual({requests,bridgeCalls},beforeAborted);
    return {native_access_cancel_recovers:true,native_token_cancel_recovers:true,
      admin_native_cancel_recovers:true,admin_native_timeout_recovers:true,
      resolved_session_retained:true,old_generation_preserves_new_session:true,admin_write_not_replayed:true,
      response_loss_not_replayed:true,body_loss_unconfirmed:true,request_id_survives_cancel:true};
  } finally {
    globalThis.fetch = oldFetch;
    if (oldWindow) Object.defineProperty(globalThis,"window",oldWindow);
    else delete globalThis.window;
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  console.log(JSON.stringify(await verifyProxyTestApiRecovery()));
}
