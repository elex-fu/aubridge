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

const compile = file => ts.transpileModule(fs.readFileSync(new URL("../src/" + file, import.meta.url), "utf8"), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: "element", jsxFragmentFactory: "Fragment" },
}).outputText;
const taskModel = {};
vm.runInNewContext(compile("application-task.ts"), { exports: taskModel, URL, Error, Set, crypto });
const endpoint = "http://localhost:3427";
const free = { cost_intent: "confirmed_free_only", subscription_authorizations: [] };
const paid = { cost_intent: "free_then_subscription", subscription_authorizations: [{ provider: "claude-cli", connection_identity: "fixture", basis: "personal_channel" }] };
const source = { id: "claude-cli", ready: true, paused: false, routing_disabled: false,
  source_health: { credential: { usable: true, present: true }, cost: { connection_identity: "fixture", subscription_eligible: true } } };
const tool = (id = "codex", extra = {}) => ({ id, name: id, status: "new", connection_id: null, preview_id: "preview-" + id, launch_command: id, ...extra });
const row = (extra = {}) => ({ id: "existing", kind: "codex", name: "Codex", revision: 2, archived: false, paused: false, disabled_at: null, expires_at: null, free_only: false, allowed_models: null, ...extra });

async function world({ tools = [tool()], rows = [], selected = tools[0] } = {}) {
  const host = hooksHost(), calls = [], refreshes = [], busy = [], data = new Map();
  let nextSettings = free;
  const registry = { mode: "registered", connections: rows, latest_receipts: {}, budgets: {}, calendar_usage: { today: [], month: [] } };
  const progress = { version: 1, id: "task", kind: "connect", phase: "prepare", name: selected.name, agentId: selected.id,
    clientId: selected.connection_id ?? undefined, operation: "idle", paused: false, after: 1, baselineIds: [] };
  data.set(taskModel.taskStorageKey(endpoint), taskModel.serializeTask(progress));
  const localStorage = { getItem: key => data.get(key) ?? null, setItem: (key, value) => data.set(key, value), removeItem: key => data.delete(key) };
  const component = {};
  const stubs = new Map();
  const require = name => {
    if (name === "react") return host.hooks;
    if (name === "./application-task") return taskModel;
    if (name === "./api") return {
      async fetchJson(path) { calls.push({ method: "GET", path }); assert.equal(path, "/admin/agents/installed"); return { agents: tools }; },
      async postJson(path) { calls.push({ method: "POST", path }); return { ...selected, status: "connected", connection_id: "new-connection" }; },
    };
    if (name === "./client-access") return { clientStatus: value => value.disabled_at ? "已停用" : value.paused ? "已暂停" : "已授权" };
    if (name === "./ClientReceipts") return { readHistory: async () => ({ requests: [] }) };
    if (name === "./ConnectionHome") return { appSignal: () => ({priority: 0}), currentReceipt: () => null };
    if (name === "./SourcePicker") return { sourceName: value => value };
    if (!stubs.has(name)) stubs.set(name, new Proxy({}, { get: (_, key) => { const fn = function () {}; Object.defineProperty(fn, "name", { value: String(key) }); return fn; } }));
    return stubs.get(name);
  };
  vm.runInNewContext(compile("ApplicationHome.tsx"), { exports: component, require, element, Fragment: "fragment", localStorage,
    AbortController, AbortSignal, DOMException, Promise, Error, Date, URLSearchParams, Set, Map,
    window: { setTimeout() { return 1; }, clearTimeout() {}, setInterval() { return 1; }, clearInterval() {}, requestAnimationFrame() {} },
  });
  host.mount(component.ApplicationHome, { active: true, endpoint, registry, settings: free, providers: [source], serving: true, readFailed: false, reading: false,
    onBusyChange: value => busy.push(value), onSources() {}, onTools() {}, onManage() {}, onUsage() {},
    onRefresh: async () => { const d = deferred(); refreshes.push(d); await d.promise; host.update({ settings: nextSettings }); return registry; },
  });
  await host.flush();
  return { host, calls, refreshes, busy, data, registry,
    settings(value) { nextSettings = value; host.update({ settings: value }); },
    nextSettings(value) { nextSettings = value; },
    route() { return host.child("RoutePreviewResult"); },
    async ready(value) { host.child("RoutePreviewResult").props.onReady(value); await host.flush(); },
  };
}

test("no route keeps automatic connection unwritten and offers an in-task cost correction", async () => {
  const w = await world();
  assert.equal(w.route().props.name, "aubridge"); assert.equal(w.route().props.tools, true);
  assert.equal(w.route().props.clientAccess, "registered");
  await w.ready(false);
  assert.equal(w.host.button("核对配置预览").props.disabled, true);
  const reads = w.calls.length;
  w.host.button("核对配置预览").props.onClick(); await w.host.flush();
  assert.equal(w.calls.length, reads); assert.equal(w.calls.some(call => call.method === "POST"), false);
  w.host.click("调整费用范围"); await w.host.flush();
  assert.ok(w.host.child("CostIntentEditor"));
  w.host.unmount();
});

test("cost correction awaits refreshed settings and scan before accepting a new route", async () => {
  const w = await world(); const oldRoute = w.route();
  await w.ready(false); w.host.click("调整费用范围"); await w.host.flush();
  w.nextSettings(paid); w.host.child("CostIntentEditor").props.onSaved(); await w.host.flush();
  assert.equal(w.host.child("CostIntentEditor").props.disabled, true);
  assert.equal(w.refreshes.length, 1); assert.equal(w.busy.at(-1), true);
  w.refreshes[0].resolve(); await w.host.flush();
  assert.notEqual(w.route().props.key, oldRoute.props.key);
  assert.equal(w.host.button("核对配置预览").props.disabled, true);
  oldRoute.props.onReady(true); await w.host.flush();
  assert.equal(w.host.button("核对配置预览").props.disabled, true, "old scope must not authorize the new preview");
  await w.ready(true); w.host.click("核对配置预览"); await w.host.flush();
  assert.equal(w.host.button("确认连接 codex").props.disabled, false);
  assert.equal(w.calls.some(call => call.method === "POST"), false);
  w.host.unmount();
});

test("changing fee authorization invalidates an already confirmed configuration preview", async () => {
  const w = await world(); await w.ready(true); w.host.click("核对配置预览"); await w.host.flush();
  assert.equal(w.host.button("确认连接 codex").props.disabled, false);
  w.settings(paid); await w.host.flush();
  assert.equal(w.host.button("核对配置预览").props.disabled, true);
  assert.equal(w.calls.some(call => call.method === "POST"), false);
  w.host.unmount();
});

test("pending first registration is not sent as a registered route identity", async () => {
  const pending = await world({ tools: [tool("codex", { status: "resume", connection_id: "pending" })] });
  assert.equal(pending.route().props.clientId, undefined); pending.host.unmount();
  const existing = await world({ tools: [tool("codex", { status: "reconnect", connection_id: "existing" })], rows: [row()] });
  assert.equal(existing.route().props.clientId, "existing"); existing.host.unmount();
  const paused = await world({ tools: [tool("codex", { status: "resume", connection_id: "existing" })], rows: [row({ paused: true })] });
  assert.equal(paused.route().props.clientId, undefined); paused.host.unmount();
});

test("selecting a different application cannot reuse the previous route readiness", async () => {
  const w = await world({ tools: [tool(), tool("opencode")] }); await w.ready(true);
  w.host.click("重新选择应用"); await w.host.flush();
  const option = nodes(w.host.tree).find(n => n.type === "button" && content(n).includes("opencode") && n.props.className === "application-choice");
  assert.ok(option); option.props.onClick(); await w.host.flush();
  assert.equal(w.host.button("核对配置预览").props.disabled, true);
  w.host.unmount();
});
