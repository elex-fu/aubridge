import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Run the real preview component and API against controlled bridge/network
// waits. This checks cancellation and state ownership, not native rendering.
const compile = file => ts.transpileModule(fs.readFileSync(file, "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
    jsx: ts.JsxEmit.React, jsxFactory: "element", jsxFragmentFactory: "Fragment" },
}).outputText;
const component = compile(process.env.MODELS_SOURCE || new URL("../src/Models.tsx", import.meta.url));
const api = compile(new URL("../src/api.ts", import.meta.url));
const element = (type, props, ...children) => ({type, props: {...props, children}});
const text = node => node == null || typeof node === "boolean" ? "" : typeof node !== "object" ? String(node)
  : Array.isArray(node) ? node.map(text).join("") : text(node.props.children);
const nodes = node => node == null || typeof node !== "object" ? [] : Array.isArray(node)
  ? node.flatMap(nodes) : [node, ...nodes(node.props.children)];
const deferred = () => { let resolve; const promise = new Promise(yes => { resolve = yes; }); return {promise, resolve}; };

async function world(initialMode) {
  let mode = initialMode, index = 0, tree, dirty = false, mounted = true, lateUpdates = 0, timerId = 0;
  const slots = [], timers = new Map(), calls = [], bridges = [], readiness = [];
  let props = {name: "sonnet", tools: false, clientAccess: "registered", clientId: "fixture-app",
    onReady: value => readiness.push(value)};
  const hooks = {
    useState(initial) {
      const slot = slots[index++] ??= {value: initial};
      return [slot.value, value => {
        if (!mounted) { lateUpdates++; return; }
        const next = typeof value === "function" ? value(slot.value) : value;
        if (!Object.is(next, slot.value)) { slot.value = next; dirty = true; }
      }];
    },
    useRef(initial) { return slots[index++] ??= {current: initial}; },
    useEffect(effect, deps) {
      const at = index++, previous = slots[at];
      if (!previous || deps.some((value, i) => !Object.is(value, previous.deps[i]))) {
        slots[at] = {deps, effect, cleanup: previous?.cleanup};
      }
    },
  };
  const answer = model => ({model, serving: true, candidates: mode === "empty" ? [] : [{id: "local-fixture", model, kind: "subscription"}], skipped: []});
  const window = {
    setTimeout(callback, ms) { const id = ++timerId; timers.set(id, {callback, ms}); return id; },
    clearTimeout(id) { timers.delete(id); },
    __TAURI__: {core: {invoke(command) {
      assert.equal(command, "gateway_access");
      if (mode === "native") { const d = deferred(); bridges.push(d); return d.promise; }
      return Promise.resolve({endpoint: "http://127.0.0.1:43210", admin_token: "fixture-only"});
    }}},
  };
  const fetch = async (url, init) => {
    const parsed = new URL(url);
    assert.equal(parsed.pathname, "/admin/routing/preview");
    assert.equal(init.method ?? "GET", "GET", "previews must not mutate or invoke models");
    assert.equal(init.cache, "no-store");
    assert.ok(init.signal);
    const d = deferred(), data = answer(parsed.searchParams.get("model"));
    const call = {url: parsed, signal: init.signal, pending: d, mode, data}; calls.push(call);
    if (mode === "headers") return d.promise;
    const response = Response.json(data);
    if (mode === "body") response.json = () => d.promise;
    if (mode === "invalid") return Response.json({...data, model: "other-model"});
    return response;
  };
  const globals = {element, Fragment: "fragment", window, fetch, URL, URLSearchParams, Headers, Response,
    AbortController, DOMException, TypeError, Error};
  const apiExports = {};
  vm.runInNewContext(api, {...globals, exports: apiExports}, {filename: "api"});
  const componentExports = {};
  vm.runInNewContext(component, {...globals, exports: componentExports, require(name) {
    if (name === "react") return hooks;
    if (name === "./api") return apiExports;
    if (name === "./format") return {fmtRouteReason: String, fmtTime: String};
    return {};
  }}, {filename: "Models"});
  function render() {
    index = 0; dirty = false; tree = componentExports.RoutePreviewResult(props);
    for (const slot of slots) if (slot.effect) {
      slot.cleanup?.(); const effect = slot.effect; delete slot.effect; slot.cleanup = effect();
    }
  }
  const host = {
    calls, timers, readiness,
    get text() { return text(tree); },
    get lateUpdates() { return lateUpdates; },
    mode(value) { mode = value; },
    async flush() { for (let i = 0; i < 70; i++) { await Promise.resolve(); if (mounted && dirty) render(); } },
    async timeout() {
      const timer = [...timers.values()].find(value => value.ms === 8000);
      assert.ok(timer, "preview must have an eight-second read budget");
      timer.callback(); await this.flush();
    },
    async click(label) {
      const button = nodes(tree).find(node => node.type === "button" && text(node) === label);
      assert.ok(button, "missing " + label + " in " + this.text);
      assert.ok(!button.props.disabled); button.props.onClick(); await this.flush();
    },
    async setProps(next) { props = {...props, ...next}; render(); await this.flush(); },
    async finish(index) {
      const call = calls[index]; call.pending.resolve(call.mode === "headers" ? Response.json(call.data) : call.data);
      await this.flush();
    },
    async finishNative() {
      for (const d of bridges) d.resolve({endpoint: "http://127.0.0.1:43210", admin_token: "fixture-only"});
      await this.flush();
    },
    unmount() { mounted = false; for (const slot of slots) slot.cleanup?.(); },
  };
  render(); await host.flush(); return host;
}

let cases = 0;
for (const phase of ["native", "headers", "body"]) {
  const w = await world(phase);
  assert.match(w.text, /正在读取候选/);
  await w.timeout();
  assert.match(w.text, /超过 8 秒/);
  assert.doesNotMatch(w.text, /正在读取候选/);
  if (w.calls.length) assert.equal(w.calls[0].signal.aborted, true);
  assert.equal(w.readiness.at(-1), null);
  const textAfterTimeout = w.text;
  if (phase === "native") await w.finishNative(); else await w.finish(0);
  assert.equal(w.text, textAfterTimeout, "late timeout completion must not restore a plan");
  w.mode("ready"); await w.click("重试预览");
  assert.match(w.text, /当前有可尝试的模型/);
  assert.equal(w.readiness.at(-1), true);
  assert.equal(w.timers.size, 0);
  w.unmount(); cases++;
}

for (const phase of ["native", "headers", "body"]) {
  const w = await world(phase);
  await w.click("停止等待");
  assert.match(w.text, /已停止等待路由预览，未发送模型请求/);
  assert.doesNotMatch(w.text, /正在读取候选|读取路由预览失败/);
  const after = w.text;
  if (phase === "native") await w.finishNative(); else await w.finish(0);
  assert.equal(w.text, after);
  assert.equal(w.timers.size, 0);
  w.unmount(); cases++;
}

{
  const w = await world("body");
  assert.equal(w.calls[0].url.searchParams.get("client_id"), "fixture-app");
  assert.equal(w.calls[0].url.searchParams.get("client_access"), "registered");
  await w.setProps({name: "haiku", tools: true, clientAccess: "registered_free_only", clientId: "second-app"});
  assert.equal(w.calls[0].signal.aborted, true);
  assert.equal(w.calls[1].url.searchParams.get("tools"), "true");
  assert.equal(w.calls[1].url.searchParams.get("client_access"), "registered_free_only");
  assert.equal(w.calls[1].url.searchParams.get("client_id"), "second-app");
  await w.finish(0); assert.match(w.text, /正在读取候选/);
  await w.click("停止等待"); // Old completion must not clear the current stop control.
  assert.equal(w.calls[1].signal.aborted, true);
  await w.finish(1); assert.match(w.text, /已停止等待/);
  w.mode("ready"); await w.click("重试预览");
  assert.match(w.text, /haiku/); assert.doesNotMatch(w.text, /sonnet/);
  w.unmount(); cases++;
}

{
  const w = await world("body");
  w.unmount(); assert.equal(w.calls[0].signal.aborted, true);
  await w.finish(0); assert.equal(w.lateUpdates, 0); assert.equal(w.timers.size, 0); cases++;
}

{
  const w = await world("invalid");
  assert.match(w.text, /预览数据不完整/); assert.equal(w.readiness.at(-1), null);
  w.mode("ready"); await w.click("重试预览");
  assert.equal(w.readiness.at(-1), true); assert.equal(w.calls.length, 2);
  w.unmount(); cases++;
}

{
  const w = await world("empty");
  assert.match(w.text, /可以先领取应用凭据/);
  await w.setProps({emptyAdvice: "有可用模型后才能确认自动连接；当前没有写入应用配置。"});
  assert.match(w.text, /有可用模型后才能确认自动连接/);
  assert.doesNotMatch(w.text, /可以先领取应用凭据/);
  assert.equal(w.readiness.at(-1), false);
  w.unmount(); cases++;
}

console.log(JSON.stringify({passed: cases, bounded_native_headers_body: true, manual_stop: true,
  late_responses_isolated: true, request_scope_preserved: true, unmount_abort: true,
  mutation_requests: 0, model_calls: 0, native_ui_exercised: false}));
