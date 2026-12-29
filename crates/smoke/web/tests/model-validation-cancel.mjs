import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";

// Execute the actual component handlers and API with deterministic hooks and
// transports. This proves cancellation/state behavior, not native UI rendering.
const sources = Object.fromEntries(["AppModelAdvice", "ModelCheckEvidence", "api"].map(name => [name,
  ts.transpileModule(fs.readFileSync(new URL("../src/" + name + (name === "api" ? ".ts" : ".tsx"), import.meta.url), "utf8"), {
    compilerOptions: {target:ts.ScriptTarget.ES2022, module:ts.ModuleKind.CommonJS,
      jsx:ts.JsxEmit.React, jsxFactory:"element", jsxFragmentFactory:"Fragment"},
  }).outputText,
]));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
};
const element = (type, props, ...children) => ({type, props:{...props, children}});
const text = node => node == null || typeof node === "boolean" ? "" :
  typeof node !== "object" ? String(node) : Array.isArray(node) ? node.map(text).join("") : text(node.props.children);
const nodes = node => node == null || typeof node !== "object" ? [] :
  Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props.children)];

function hooksHost() {
  const instances = new Map();
  let current, root, props, tree, dirty = false, mounted = false, lateUpdates = 0;
  const hooks = {
    useState(initial) {
      const instance = current, index = instance.index++;
      if (!(index in instance.slots)) instance.slots[index] = {value:initial};
      return [instance.slots[index].value, next => {
        if (!instance.mounted) { lateUpdates++; return; }
        const previous = instance.slots[index].value;
        const value = typeof next === "function" ? next(previous) : next;
        if (!Object.is(previous, value)) { instance.slots[index].value = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = current.index++;
      return current.slots[index] ??= {current:initial};
    },
    useEffect(effect, deps) {
      const index = current.index++, previous = current.slots[index];
      if (!previous || deps.some((value, i) => !Object.is(previous.deps[i], value))) {
        current.slots[index] = {deps, cleanup:previous?.cleanup, effect};
      }
    },
  };
  function dispose(instance) {
    instance.mounted = false;
    for (const slot of instance.slots) slot.cleanup?.();
  }
  function render() {
    dirty = false;
    const active = new Set();
    function visit(node, path) {
      if (node == null || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((child, index) => visit(child, path + "/" + index));
      if (typeof node.type === "function") {
        let instance = instances.get(path);
        if (!instance || instance.type !== node.type) {
          if (instance) dispose(instance);
          instance = {type:node.type, slots:[], index:0, mounted:true};
          instances.set(path, instance);
        }
        active.add(path); current = instance; instance.index = 0;
        return visit(node.type(node.props), path + "/render");
      }
      return {...node, props:{...node.props, children:visit(node.props.children, path + "/children")}};
    }
    tree = visit(element(root, props), "root");
    for (const [path, instance] of instances) if (!active.has(path)) { dispose(instance); instances.delete(path); }
    for (const instance of instances.values()) for (const slot of instance.slots) if (slot.effect) {
      slot.cleanup?.(); const effect = slot.effect; delete slot.effect; slot.cleanup = effect();
    }
  }
  return {
    hooks,
    mount(component, nextProps) { root = component; props = nextProps; mounted = true; render(); },
    setProps(nextProps) { props = {...props, ...nextProps}; render(); },
    unmount() { for (const instance of instances.values()) dispose(instance); instances.clear(); mounted = false; },
    async flush() { for (let i = 0; i < 80; i++) { await Promise.resolve(); if (mounted && dirty) render(); } },
    get tree() { return tree; },
    get lateUpdates() { return lateUpdates; },
    button(label) {
      const matches = nodes(tree).filter(node => node.type === "button" && text(node) === label);
      assert.equal(matches.length, 1, "expected button: " + label + " in " + text(tree));
      return matches[0];
    },
    click(label) { const button = this.button(label); assert.ok(!button.props.disabled, label + " must be enabled"); return button.props.onClick(); },
  };
}

async function world() {
  const host = hooksHost(), calls = [], timeouts = [], navigated = [], nativePending = [], modelPending = [];
  let mode = "ready", nativeMode = "ready", lastReceipt, nativeCalls = 0, previewPending;
  const choice = {model:"fixture-model", provider:"fixture-source", kind:"free_tier"};
  const preview = {...choice, ticket:"one-use-fixture", tools:false, structured:false, prompt:"Fixture prompt", max_tokens:16, expires_in:120};
  const endpoint = "http://127.0.0.1:43210/";
  const window = {setTimeout:() => 1, clearTimeout:() => {}, __TAURI__:{core:{invoke:command => {
    assert.equal(command, "gateway_access"); nativeCalls++;
    if (nativeMode === "hang") { const pending = deferred(); nativePending.push(pending); return pending.promise; }
    return Promise.resolve({endpoint, admin_token:"synthetic-admin"});
  }}}};
  const makeReceipt = requestId => ({request_id:requestId, at:1, provider:choice.provider, model:choice.model,
    protocol:"anthropic", tools:false, state:"verified", identity:"same", current:true, scope:"basic"});
  const fetch = async (input, init) => {
    init.signal?.throwIfAborted();
    const path = new URL(input).pathname;
    calls.push({path, method:init.method ?? "GET", signal:init.signal});
    if (path.endsWith("/recommendations")) return Response.json({revision:1, budget_revision:1,
      checked_at:1, remaining_calls:10, choices:[choice]});
    if (path.endsWith("/model-check")) {
      if (mode === "preview-body") {
        previewPending = deferred();
        const response = Response.json(preview); response.json = () => previewPending.promise; return response;
      }
      return Response.json(preview);
    }
    if (path.endsWith("/model-evidence")) return Response.json(lastReceipt ? {status:"found", check:lastReceipt} : {status:"no-check"});
    assert.equal(path, "/v1/aubridge/verify-model");
    assert.equal(init.method, "POST");
    assert.equal(JSON.parse(init.body).confirm, true);
    const requestId = "req_fixture_" + (modelPending.length + 1), pending = deferred();
    const response = Response.json({state:"verified", identity:"same", input_tokens:2, output_tokens:1},
      {headers:{"x-aubridge-request-id":requestId}});
    modelPending.push({pending, response, requestId});
    if (mode === "response-loss") { lastReceipt = makeReceipt(requestId); throw new TypeError("synthetic response lost"); }
    if (mode === "headers-hang") return pending.promise;
    if (mode === "body-hang") { response.json = () => pending.promise; return response; }
    lastReceipt = makeReceipt(requestId); return response;
  };
  const modules = {};
  const globals = {element, Fragment:"fragment", window, fetch, URL, URLSearchParams, Headers, Response,
    AbortController, TypeError, AbortSignal:{any:signals => AbortSignal.any(signals), timeout:ms => {
      const controller = new AbortController(); timeouts.push({ms, controller}); return controller.signal;
    }}};
  const dependencies = {
    react:host.hooks, "./CopyButton":{CopyBtn:() => null}, "./format":{fmtTime:String, fmtRouteReason:String},
    "./SourcePicker":{sourceName:String}, "./TaskStudy":{completedTask:() => {}},
    "./ModelAliases":{useAliases:() => ({aliases:new Map()})}, "./ModelAssistant.css":{},
  };
  for (const name of ["api", "ModelCheckEvidence", "AppModelAdvice"]) {
    const exports = {};
    vm.runInNewContext(sources[name], {...globals, exports, require:name => {
      const dependency = dependencies[name] ?? modules[name.slice(2)];
      assert.ok(dependency, "unexpected import: " + name); return dependency;
    }}, {filename:name});
    modules[name] = exports;
  }
  const props = {id:"fixture-client", endpoint, issued:"abk1_" + "a".repeat(64),
    onReceipt:id => navigated.push(id), onHistory:() => navigated.push("history"), onObserve:() => navigated.push("observe")};
  host.mount(modules.AppModelAdvice.AppModelAdvice, props); await host.flush();
  return {host, calls, timeouts, navigated, nativePending, modelPending,
    get nativeCalls() { return nativeCalls; }, get previewPending() { return previewPending; },
    mode(value) { mode = value; },
    holdNative() { modules.api.resetGatewayAccess(); nativeMode = "hang"; },
    releaseNative() { nativeMode = "ready"; for (const pending of nativePending) pending.resolve({endpoint, admin_token:"synthetic-admin"}); },
    completeModel(index) {
      const request = modelPending[index]; lastReceipt = makeReceipt(request.requestId);
      request.pending.resolve(mode === "headers-hang" ? request.response : {state:"verified", identity:"same"});
    },
    reopen() { host.mount(modules.AppModelAdvice.AppModelAdvice, props); },
    async prepare() { await host.click("预览验证"); await host.flush(); },
    posts(path) { return calls.filter(call => call.method === "POST" && call.path.endsWith(path)).length; },
  };
}

// Cancelling while the native admin credential is pending must prevent the
// preview POST, even when the native reply eventually arrives.
{
  const w = await world(); w.holdNative();
  const preparing = w.host.click("预览验证"); await w.host.flush();
  assert.equal(w.nativePending.length, 1);
  w.host.click("停止等待"); await w.host.flush(); await preparing;
  assert.match(text(w.host.tree), /已停止等待预览，尚未调用模型/);
  w.releaseNative(); await w.host.flush();
  assert.equal(w.posts("/model-check"), 0); assert.equal(w.posts("/verify-model"), 0);
  await w.prepare(); assert.ok(w.host.button("确认验证 1 次"));
  assert.equal(w.nativeCalls, 3, "cancelled native generation must allow a fresh explicit preview");
  w.host.unmount();
}

{
  const w = await world(); w.holdNative();
  const preparing = w.host.click("预览验证"); await w.host.flush();
  w.host.unmount(); await w.host.flush(); await preparing;
  w.releaseNative(); await w.host.flush();
  assert.equal(w.host.lateUpdates, 0);
  assert.equal(w.posts("/model-check"), 0); assert.equal(w.posts("/verify-model"), 0);
}

// Preview response bodies may ignore abort; cancel still settles the handler
// and cannot restore a stale preview later.
{
  const w = await world(); w.mode("preview-body");
  const preparing = w.host.click("预览验证"); await w.host.flush();
  w.host.click("停止等待"); await w.host.flush(); await preparing;
  w.previewPending.resolve({ticket:"late-preview"}); await w.host.flush();
  assert.match(text(w.host.tree), /已停止等待预览/);
  assert.equal(w.posts("/model-check"), 1); assert.equal(w.posts("/verify-model"), 0);
  w.host.unmount();
}

for (const mode of ["headers-hang", "body-hang"]) for (const ending of ["cancel", "timeout", "unmount", "switch"]) {
  const w = await world(); await w.prepare(); w.mode(mode);
  const verifying = w.host.click("确认验证 1 次");
  await w.host.click("确认验证 1 次"); // A double click before React's next render.
  await w.host.flush();
  const request = w.calls.find(call => call.path.endsWith("/verify-model"));
  assert.ok(request); assert.equal(request.signal.aborted, false);
  if (ending === "cancel") w.host.click("停止等待");
  if (ending === "timeout") w.timeouts.findLast(item => item.ms === 70000).controller.abort(new DOMException("fixture timeout", "TimeoutError"));
  if (ending === "unmount") w.host.unmount();
  if (ending === "switch") w.host.setProps({id:"other-client"});
  await w.host.flush(); await verifying;
  assert.equal(request.signal.aborted, true);
  if (ending === "cancel" || ending === "timeout") {
    assert.match(text(w.host.tree), /尚未确认结果.*避免重复验证/);
    assert.doesNotMatch(text(w.host.tree), /等待原应用消息/);
    w.host.click(mode === "body-hang" ? "查看本次验证回执" : "查看已有回执");
    assert.deepEqual(w.navigated, [mode === "body-hang" ? "req_fixture_1" : "history"]);
  }
  const beforeLate = text(w.host.tree);
  w.completeModel(0); await w.host.flush();
  assert.equal(text(w.host.tree), beforeLate, "late response must not change the cancelled/current view");
  assert.equal(w.host.lateUpdates, 0, "late response must not update an unmounted component");
  assert.equal(w.posts("/verify-model"), 1, "only the explicit request may dispatch");
  w.host.unmount();
  // Reopening only reads persisted evidence, then opens the existing receipt.
  w.reopen(); await w.host.flush();
  assert.match(text(w.host.tree), /历史基础检查.*对话检查通过/);
  w.host.click("查看验证回执");
  assert.equal(w.navigated.at(-1), "req_fixture_1");
  assert.equal(w.posts("/verify-model"), 1, "receipt recovery must not replay inference");
  w.host.unmount();
}

// An older ignored abort must not finish or clear a newer explicit operation.
{
  const w = await world(); await w.prepare(); w.mode("body-hang");
  const first = w.host.click("确认验证 1 次"); await w.host.flush();
  w.host.click("停止等待"); await w.host.flush(); await first;
  await w.prepare();
  const second = w.host.click("确认验证 1 次"); await w.host.flush();
  w.completeModel(0); await w.host.flush();
  assert.ok(w.host.button("停止等待"));
  assert.ok(w.host.button("正在验证…").props.disabled);
  assert.doesNotMatch(text(w.host.tree), /对话验证通过/);
  w.completeModel(1); await w.host.flush(); await second;
  assert.match(text(w.host.tree), /对话验证通过.*req_fixture_2/);
  assert.equal(w.posts("/verify-model"), 2, "two explicit confirmations must produce exactly two requests");
  w.host.unmount();
}

// Preserve the existing response-lost recovery path and normal verified result.
for (const mode of ["response-loss", "ready"]) {
  const w = await world(); await w.prepare(); w.mode(mode);
  await w.host.click("确认验证 1 次"); await w.host.flush();
  if (mode === "response-loss") {
    assert.match(text(w.host.tree), /尚未确认结果.*避免重复验证/);
    w.host.click("查看已有回执"); assert.deepEqual(w.navigated, ["history"]);
    assert.doesNotMatch(text(w.host.tree), /等待原应用消息/);
  } else assert.ok(w.host.button("等待原应用消息"));
  w.host.click("查看验证回执"); assert.equal(w.navigated.at(-1), "req_fixture_1");
  assert.equal(w.posts("/verify-model"), 1); w.host.unmount();
}

console.log(JSON.stringify({native_preview_cancel:true, preview_body_cancel:true, verification_cases:8,
  manual_cancel:true, timeout:true, unmount_abort:true, native_unmount_abort:true, identity_switch_abort:true,
  late_results_isolated:true, request_id_preserved:true, response_loss_recovery:true,
  newer_operation_preserved:true, double_click_blocked:true, existing_receipt_recovered:true,
  automatic_model_replays:0, native_ui_exercised:false}));
