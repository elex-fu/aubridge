import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

const element = (type, props, ...children) => ({ type, props: { ...props, children } });
const content = node => node == null || typeof node === "boolean" ? "" : typeof node !== "object" ? String(node) : Array.isArray(node) ? node.map(content).join("") : content(node.props.children);
const nodes = node => node == null || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props.children)];
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b; }); return { promise, resolve, reject }; };

function hooksHost() {
  const slots = []; let index = 0, component, props, tree, dirty = false, mounted = true, lateUpdates = 0;
  const hooks = {
    useState(initial) {
      const slot = index++;
      if (!(slot in slots)) slots[slot] = { value: typeof initial === "function" ? initial() : initial };
      return [slots[slot].value, next => {
        if (!mounted) { lateUpdates++; return; }
        const value = typeof next === "function" ? next(slots[slot].value) : next;
        if (!Object.is(value, slots[slot].value)) { slots[slot].value = value; dirty = true; }
      }];
    },
    useRef(initial) { return slots[index++] ??= { current: initial }; },
    useCallback(fn, deps) { const slot = index++; if (!slots[slot] || deps.some((x, i) => !Object.is(x, slots[slot].deps[i]))) slots[slot] = { value: fn, deps }; return slots[slot].value; },
    useEffect(effect, deps) {
      const slot = index++, old = slots[slot];
      if (!old || !deps || deps.some((x, i) => !Object.is(x, old.deps?.[i]))) slots[slot] = { deps, effect, cleanup: old?.cleanup };
    },
  };
  hooks.useLayoutEffect = hooks.useEffect;
  const render = () => {
    dirty = false; index = 0; tree = component(props);
    for (const slot of slots) if (slot.effect) { slot.cleanup?.(); const effect = slot.effect; delete slot.effect; slot.cleanup = effect(); }
  };
  return {
    hooks,
    mount(fn, initial) { component = fn; props = initial; render(); },
    update(next) { props = { ...props, ...next }; render(); },
    async flush() { for (let i = 0; i < 100; i++) { await Promise.resolve(); if (mounted && dirty) render(); } },
    unmount() { mounted = false; for (const slot of slots) slot.cleanup?.(); },
    get tree() { return tree; }, get lateUpdates() { return lateUpdates; },
    child(name) { const matches = nodes(tree).filter(n => n.type?.name === name); assert.equal(matches.length, 1, name + " in " + content(tree)); return matches[0]; },
    button(label) { const matches = nodes(tree).filter(n => n.type === "button" && (content(n) === label || n.props["aria-label"] === label)); assert.equal(matches.length, 1, label + " in " + content(tree)); return matches[0]; },
    click(label) { const button = this.button(label); assert.ok(!button.props.disabled); return button.props.onClick(); },
  };
}

function loadComponent(file, host, api, extra = {}) {
  const timers = new Map(), deadlines = []; let timerId = 0;
  const imported = new Map();
  const watch = { focus: null, update() {}, target() {} };
  const modules = {
    "react": host.hooks,
    "./api": api,
    "./UsageWatch": { useWatch: () => watch },
    "./agent-flow": {
      agentStep: () => ({ action: "检测 CLI 与版本", target: "discovery", status: "未检测", tone: "muted" }),
      cliPreparation: () => ({ message: "尚未检测" }), cliInstallations: {},
    },
    "./connection-draft": { readManualDraft: () => null, writeManualDraft: () => true },
    ...extra,
  };
  const require = name => {
    if (modules[name]) return modules[name];
    if (!imported.has(name)) imported.set(name, new Proxy({}, { get: (_, key) => {
      const fn = function () {}; Object.defineProperty(fn, "name", { value: String(key) }); return fn;
    } }));
    return imported.get(name);
  };
  const exports = {};
  const text = fs.readFileSync(new URL("../src/" + file, import.meta.url), "utf8") + (file === "Agents.tsx" ? "\nexport { AgentEditor, DisconnectView };" : "");
  const compiled = ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: "element", jsxFragmentFactory: "Fragment" } }).outputText;
  const browserSignal = { any: values => AbortSignal.any(values), timeout(ms) { const controller = new AbortController(); deadlines.push({ ms, controller }); return controller.signal; } };
  vm.runInNewContext(compiled, {
    exports, require, element, Fragment: "fragment", AbortController, AbortSignal: browserSignal, DOMException, Promise, Error, URLSearchParams, Map, Set, Date,
    window: { setInterval(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearInterval: id => timers.delete(id),
      setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id),
      addEventListener() {}, removeEventListener() {}, requestAnimationFrame() {} },
    document: { hidden: false, addEventListener() {}, removeEventListener() {} },
  });
  return { exports, expire(ms) { for (const deadline of deadlines.splice(0)) if (deadline.ms === ms) deadline.controller.abort(new DOMException("Timed out", "TimeoutError")); }, timers };
}

const agent = { id: "claude-code", name: "Claude Code", access: "registered", wired: false, detected: true, drift: "replaced", hint: null, model: "example", token: null };
const agents = { configured: true, registered_only: false, agents: [agent], models: ["aubridge"] };
const providers = { providers: [{ id: "example", ready: true }] };
const settings = { cost_intent: "confirmed_free_only" };
const gateway = { endpoint: "http://localhost:3427", serving: true };
const registry = { mode: "registered", connections: [], budgets: {}, latest_receipts: {} };
const responseFor = path => path === "/admin/agents" ? agents : path.startsWith("/admin/providers") ? providers : path.startsWith("/admin/gateway") ? gateway : settings;

function agentsWorld(mode = "ready") {
  const host = hooksHost(), calls = [], moves = [];
  const api = {
    fetchJson(path, init) {
      const d = deferred(); calls.push({ path, signal: init.signal, ...d });
      init.signal.addEventListener("abort", () => d.reject(init.signal.reason), { once: true });
      if (mode === "ready") d.resolve(responseFor(path));
      return d.promise;
    },
  };
  const component = loadComponent("Agents.tsx", host, api);
  host.mount(component.exports.Agents, { toolsOnly: false, active: true, setErr() {}, go: page => moves.push(page), onOpenSource() {} });
  return { host, calls, moves, ...component, setMode(value) { mode = value; } };
}

test("source context times out, exposes retry, and awaited retry uses fresh results", async () => {
  const w = agentsWorld("hang"); await w.host.flush();
  assert.equal(w.calls.length, 3); w.expire(8000); await w.host.flush();
  assert.ok(w.calls.every(call => call.signal.aborted));
  assert.equal(w.host.child("ClientConnections").props.readFailed, true);
  assert.match(content(w.host.tree), /读取超时/); assert.equal(w.host.button("重新读取").props.disabled, false);
  w.setMode("ready"); await w.host.child("ClientConnections").props.onRefresh(); await w.host.flush();
  assert.equal(w.host.child("ClientConnections").props.readFailed, false);
  assert.equal(w.host.child("ClientConnections").props.providers[0].id, "example");
  w.host.unmount();
});

test("new source reads cancel their predecessors and leaving cancels the active batch", async () => {
  const w = agentsWorld("hang"); await w.host.flush();
  const first = w.calls.slice();
  w.setMode("ready"); await w.host.child("ClientConnections").props.onRefresh(); await w.host.flush();
  assert.ok(first.every(call => call.signal.aborted));
  assert.equal(w.host.child("ClientConnections").props.readFailed, false);
  w.setMode("hang"); const outstanding = w.host.child("ClientConnections").props.onRefresh().catch(error => error);
  await w.host.flush(); const active = w.calls.slice(-3); w.host.update({ active: false }); await w.host.flush();
  assert.ok(active.every(call => call.signal.aborted)); assert.equal((await outstanding).name, "AbortError");
  w.host.unmount(); for (const call of active) call.resolve(responseFor(call.path)); await w.host.flush();
  assert.equal(w.host.lateUpdates, 0);
});

test("configuration recovery opens the named tool without requiring CLI discovery", async () => {
  const w = agentsWorld(); await w.host.flush();
  w.host.child("ClientConnections").props.onTools("claude-code"); await w.host.flush();
  w.host.update({ toolsOnly: true }); await w.host.flush();
  assert.deepEqual(w.moves, ["tools"]);
  const editor = w.host.child("AgentEditor");
  assert.equal(editor.props.agent.id, "claude-code"); assert.equal(editor.props.active, true);
  assert.equal(editor.props.entry.target, "connection"); assert.equal(editor.props.failed, false);
  assert.equal(w.host.button("Claude Code：连接与配置").props.disabled, false);
  assert.ok(w.calls.every(call => call.path !== "/admin/agents/claude-code/discovery"));
  w.host.unmount();
});

test("returning to the same tool's configuration leaves an earlier validation panel", async () => {
  const host = hooksHost(), world = loadComponent("Agents.tsx", host, {});
  host.mount(world.exports.AgentEditor, { agent, models: [], providers, gateway, settings, active: true, entry: { target: "discovery", sequence: 1 }, refreshRevision: 0 });
  await host.flush();
  host.update({ entry: { target: "connection", sequence: 2 } }); await host.flush();
  const panel = nodes(host.tree).find(node => node.props["aria-label"] === "Claude Code 连接与模型");
  assert.equal(panel.props.hidden, false); host.unmount();
});

function clientWorld() {
  const host = hooksHost(), sourceReads = [];
  const world = loadComponent("ClientConnections.tsx", host, { fetchJson: async () => registry, gatewayEndpoint: async () => gateway.endpoint, resetGatewayAccess() {} });
  host.mount(world.exports.ClientConnections, { active: true, view: "home", providers: providers.providers, settings, onRefresh: () => { const d = deferred(); sourceReads.push(d); return d.promise; } });
  return { host, sourceReads };
}

test("connection reconciliation waits for sources as well as the registry", async () => {
  const w = clientWorld(); await w.host.flush();
  let settled = false;
  const result = w.host.child("ApplicationHome").props.onRefresh().then(value => { settled = true; return value; });
  await w.host.flush(); assert.equal(settled, false); assert.equal(w.sourceReads.length, 1);
  w.sourceReads[0].resolve(); assert.equal(await result, registry); w.host.unmount();
});

test("a source read failure rejects reconciliation even if registry reading succeeds", async () => {
  const w = clientWorld(); await w.host.flush();
  const result = w.host.child("ApplicationHome").props.onRefresh();
  const rejected = assert.rejects(result, /source unavailable/);
  w.sourceReads[0].reject(new Error("source unavailable")); await rejected;
  w.host.unmount(); await w.host.flush(); assert.equal(w.host.lateUpdates, 0);
});

const driftedCodex = { ...agent, id: "codex", name: "Codex", drift: "port-changed", wired: false };
const removalPreview = { changes: [{ field: "aubridge.config.toml", action: "remove" }], blocked: false };

test("registered port drift offers a removal preview instead of the rejected legacy enable action", async () => {
  const host = hooksHost(), world = loadComponent("Agents.tsx", host, {});
  let previews = 0, toggles = 0;
  host.mount(world.exports.AgentEditor, { agent: driftedCodex, models: [], providers, gateway, settings, active: true,
    configured: true, entry: { target: "connection", sequence: 1 }, refreshRevision: 0,
    onReconnect() { previews++; }, onToggle() { toggles++; } });
  await host.flush();
  host.click("预览移除并重新接入");
  assert.equal(previews, 1); assert.equal(toggles, 0);
  assert.ok(!nodes(host.tree).some(node => node.type === "button" && content(node) === "按当前网关重新连接"));
  assert.ok(host.button("重新读取连接状态"));
  host.unmount();
});

test("Codex removal preview explains profile parameter loss and blocks unsafe removal", () => {
  const host = hooksHost(), world = loadComponent("Agents.tsx", host, {});
  host.mount(world.exports.DisconnectView, { agent: driftedCodex, preview: { ...removalPreview, blocked: true }, reconnect: true });
  assert.match(content(host.tree), /自定义模型和高级参数也会移除/);
  assert.match(content(host.tree), /默认 config.toml 不变/);
  assert.equal(host.button("确认移除，保留原连接").props.disabled, true);
  host.unmount();
});

async function repairWorld({ uncertain = false, blocked = false } = {}) {
  const host = hooksHost(), calls = [], moves = [], busy = [], errors = [];
  let current = driftedCodex;
  const api = {
    supportsWiring: () => true,
    async fetchJson(path) {
      calls.push({ method: "GET", path });
      if (path.endsWith("/disconnect-preview")) return { ...removalPreview, blocked };
      if (path === "/admin/agents") return { ...agents, registered_only: true, agents: [current] };
      return responseFor(path);
    },
    async postJson(path, body) {
      calls.push({ method: "POST", path, body });
      if (uncertain) throw new Error("connection lost");
      current = { ...driftedCodex, access: "unavailable", drift: "unwired" };
      return {};
    },
  };
  const world = loadComponent("Agents.tsx", host, api);
  host.mount(world.exports.Agents, { toolsOnly: true, active: true, setErr: value => errors.push(value),
    go: value => moves.push(value), onBusyChange: value => busy.push(value), onOpenSource() {} });
  await host.flush(); host.click("Codex：连接与配置"); await host.flush();
  host.child("AgentEditor").props.onReconnect(); await host.flush();
  return { host, calls, moves, busy, errors, removed() { current = { ...driftedCodex, access: "unavailable", drift: "unwired" }; } };
}

test("managed repair removes only after confirmation and returns home without automatic reconnect", async () => {
  const w = await repairWorld();
  assert.equal(w.calls.filter(call => call.method === "POST").length, 0);
  const editor = w.host.child("AgentEditor");
  assert.equal(editor.props.reconnectPreview, true);
  await editor.props.onConfirmDisconnect(); await w.host.flush();
  const writes = w.calls.filter(call => call.method === "POST");
  assert.equal(writes.length, 1); assert.equal(writes[0].path, "/admin/agents/codex/enable");
  assert.equal(writes[0].body.on, false); assert.deepEqual(writes[0].body.preview, removalPreview);
  assert.equal(w.busy.at(-1), false); assert.deepEqual(w.moves, []);
  w.host.click("返回首页继续重新接入"); assert.deepEqual(w.moves, ["agents"]);
  assert.equal(w.calls.filter(call => call.path.endsWith("/connect")).length, 0);
  w.host.unmount();
});

test("uncertain removal blocks resubmission and navigation until read-only reconciliation", async () => {
  const w = await repairWorld({ uncertain: true });
  await w.host.child("AgentEditor").props.onConfirmDisconnect(); await w.host.flush();
  let editor = w.host.child("AgentEditor");
  assert.equal(editor.props.disconnectUnknown, true); assert.equal(w.busy.at(-1), true);
  await editor.props.onConfirmDisconnect(); editor.props.onCancelDisconnect(); await w.host.flush();
  assert.equal(w.host.child("AgentEditor").props.disconnectUnknown, true);
  assert.equal(w.calls.filter(call => call.method === "POST").length, 1);
  w.removed(); await editor.props.onReconcileDisconnect(); await w.host.flush();
  assert.equal(w.calls.filter(call => call.method === "POST").length, 1);
  assert.equal(w.busy.at(-1), false);
  w.host.click("返回首页继续重新接入"); assert.deepEqual(w.moves, ["agents"]);
  w.host.unmount();
});

test("an unsafe managed removal preview cannot submit", async () => {
  const w = await repairWorld({ blocked: true });
  assert.equal(w.host.child("AgentEditor").props.preview.blocked, true);
  await w.host.child("AgentEditor").props.onConfirmDisconnect(); await w.host.flush();
  assert.equal(w.calls.filter(call => call.method === "POST").length, 0);
  w.host.unmount();
});
