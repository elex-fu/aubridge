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
      if (!old || deps.some((x, i) => !Object.is(x, old.deps[i]))) slots[slot] = { deps, effect, cleanup: old?.cleanup };
    },
  };
  const render = () => {
    dirty = false; index = 0; tree = component(props);
    for (const slot of slots) if (slot.effect) { slot.cleanup?.(); const effect = slot.effect; delete slot.effect; slot.cleanup = effect(); }
  };
  return {
    hooks,
    mount(fn, initial) { component = fn; props = initial; render(); },
    async flush() { for (let i = 0; i < 80; i++) { await Promise.resolve(); if (mounted && dirty) render(); } },
    unmount() { mounted = false; for (const slot of slots) slot.cleanup?.(); },
    get tree() { return tree; }, get lateUpdates() { return lateUpdates; },
    button(label) { const list = nodes(tree).filter(n => n.type === "button" && content(n) === label); assert.equal(list.length, 1, label + " in " + content(tree)); return list[0]; },
    click(label) { const button = this.button(label); assert.ok(!button.props.disabled); button.props.onClick(); },
  };
}

const provider = identity => ({ id: "claude-cli", paused: false, source_health: { cost: { subscription_eligible: true, connection_identity: identity } } });
const settings = (intent = "confirmed_free_only", identity = "old") => ({ cost_intent: intent, subscription_authorizations: intent === "free_then_subscription" ? [{ provider: "claude-cli", basis: "personal_channel", connection_identity: identity }] : [], active_client_connections: 2 });

async function world({ panel = false, writeMode = "hang", readMode = "ready" } = {}) {
  const host = hooksHost(), calls = [], timers = new Map(), pending = [], busy = [];
  let nextTimer = 0, saved = 0, reconciled = 0, actual = settings(), sources = [provider("old")];
  const api = {
    postJson(path, body, signal) {
      calls.push({ method: "POST", path, body, signal });
      if (writeMode === "loss") return Promise.reject(new TypeError("response lost"));
      if (writeMode === "success") return Promise.resolve({ ok: true });
      const d = deferred(); pending.push(d); return d.promise;
    },
    fetchJson(path, init) {
      calls.push({ method: "GET", path, signal: init?.signal });
      if (readMode === "error") return Promise.reject(new TypeError("read failed"));
      if (readMode === "hang") { const d = deferred(); pending.push(d); return d.promise; }
      return Promise.resolve(path.startsWith("/admin/providers") ? { providers: sources } : actual);
    },
  };
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync(new URL("../src/CostIntent.tsx", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: "element", jsxFragmentFactory: "Fragment" },
  }).outputText;
  vm.runInNewContext(compiled, { exports, element, Fragment: "fragment", AbortController, AbortSignal, Promise, Error,
    window: { setTimeout: (fn, ms) => { const id = ++nextTimer; timers.set(id, { fn, ms }); return id; }, clearTimeout: id => timers.delete(id) },
    require: name => name === "react" ? host.hooks : api,
  });
  host.mount(panel ? exports.CostIntentPanel : exports.CostIntentEditor, {
    settings: settings(), providers: [provider("old")], editing: panel,
    onSaved: () => saved++, onReconciled: () => reconciled++, onBusyChange: value => busy.push(value),
  });
  await host.flush();
  return { host, calls, pending, busy, get saved() { return saved; }, get reconciled() { return reconciled; },
    mode: (write, read) => { if (write) writeMode = write; if (read) readMode = read; },
    actual: (value, nextSources) => { actual = value; if (nextSources) sources = nextSources; },
    expire(ms) { for (const [id, timer] of [...timers]) if (timer.ms === ms) { timers.delete(id); timer.fn(); } },
    posts: () => calls.filter(call => call.method === "POST"),
  };
}

test("hung save times out, retains navigation lock and ignores a late response without replay", async () => {
  const w = await world(); w.host.click("保存费用选择"); await w.host.flush();
  assert.equal(w.busy.at(-1), true); w.expire(12000); await w.host.flush();
  assert.equal(w.busy.at(-1), true); assert.match(content(w.host.tree), /更改可能已生效/);
  assert.equal(w.host.button("重新核对费用选择").props.disabled, false);
  assert.equal(w.host.button("保存费用选择").props.disabled, true); assert.equal(w.posts().length, 1);
  w.pending[0].resolve({ ok: true }); await w.host.flush();
  assert.equal(w.saved, 0); assert.equal(w.posts().length, 1); w.host.unmount();
});

test("lost save response reconciles actual settings and fresh identity with GETs only", async () => {
  const w = await world({ writeMode: "loss" }); w.host.click("保存费用选择"); await w.host.flush();
  w.actual(settings("free_then_subscription", "new"), [provider("new")]);
  w.host.click("重新核对费用选择"); await w.host.flush();
  assert.equal(w.posts().length, 1); assert.equal(w.saved, 0); assert.equal(w.reconciled, 1);
  assert.equal(w.busy.at(-1), false);
  assert.match(content(w.host.tree), /已重新核对当前费用选择/); assert.match(content(w.host.tree), /当前：免费优先/);
  assert.equal(nodes(w.host.tree).find(n => n.type === "input" && n.props.type === "checkbox").props.checked, true);
  assert.equal(w.host.button("保存费用选择").props.disabled, false);
  w.mode("success"); w.host.click("保存费用选择"); await w.host.flush();
  assert.equal(w.posts().length, 2); assert.equal(w.posts()[1].body.subscription_authorizations[0].connection_identity, "new");
  assert.equal(w.saved, 1); w.host.unmount();
});

test("reconciliation timeout preserves unknown state and allows a bounded read retry", async () => {
  const w = await world({ writeMode: "loss" }); w.host.click("保存费用选择"); await w.host.flush();
  w.mode(null, "hang"); w.host.click("重新核对费用选择"); await w.host.flush(); w.expire(8000); await w.host.flush();
  assert.match(content(w.host.tree), /上次保存结果仍未确认/); assert.equal(w.busy.at(-1), true);
  assert.equal(w.host.button("保存费用选择").props.disabled, true); assert.equal(w.posts().length, 1);
  w.mode(null, "ready"); w.host.click("重新核对费用选择"); await w.host.flush();
  assert.equal(w.host.button("保存费用选择").props.disabled, false); assert.equal(w.busy.at(-1), false); assert.equal(w.posts().length, 1); w.host.unmount();
});

test("unmount aborts an outstanding save without late updates or callback", async () => {
  const w = await world(); w.host.click("保存费用选择"); await w.host.flush();
  w.host.unmount(); await w.host.flush(); w.pending[0].resolve({ ok: true }); await w.host.flush();
  assert.equal(w.posts()[0].signal.aborted, true); assert.equal(w.saved, 0);
  assert.equal(w.host.lateUpdates, 0); assert.equal(w.busy.at(-1), false);
});

test("initial panel read times out and a late old result cannot replace the retry", async () => {
  const w = await world({ panel: true, readMode: "hang" }); w.expire(8000); await w.host.flush();
  assert.match(content(w.host.tree), /费用选择暂不可读取/);
  w.mode(null, "ready"); w.host.click("重新读取费用选择"); await w.host.flush();
  w.pending[0].resolve(settings("free_then_subscription")); await w.host.flush();
  const editor = nodes(w.host.tree).find(n => typeof n.type === "function");
  assert.equal(editor.props.settings.cost_intent, "confirmed_free_only"); w.host.unmount();
  assert.equal(w.host.lateUpdates, 0);
});

test("panel retains reconciled settings and provider identity when replacing its editor", async () => {
  const w = await world({ panel: true });
  const previous = nodes(w.host.tree).find(n => typeof n.type === "function");
  previous.props.onReconciled(settings("free_then_subscription", "new"), [provider("new")]);
  await w.host.flush();
  const current = nodes(w.host.tree).find(n => typeof n.type === "function");
  assert.equal(current.props.settings.cost_intent, "free_then_subscription");
  assert.equal(current.props.providers[0].source_health.cost.connection_identity, "new");
  assert.equal(w.calls.length, 1); assert.equal(w.posts().length, 0); w.host.unmount();
});

test("application write lock blocks navigation and a second source editor until reconciliation", async () => {
  const host = hooksHost();
  const Components = Object.fromEntries(["Agents", "Providers", "Models", "Plugins", "Proxy", "Settings", "TaskStudy", "ModelChanges", "WatchBanner", "UsageAnalytics", "UsageRequestDetail", "SymbolIcon"].map(name => [name, () => null]));
  const exports = {};
  const compiled = ts.transpileModule(fs.readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React, jsxFactory: "element", jsxFragmentFactory: "Fragment" },
  }).outputText;
  vm.runInNewContext(compiled, { exports, element, Fragment: "fragment", HTMLElement: class {},
    document: { activeElement: null }, window: { requestAnimationFrame: fn => fn() },
    require: name => name === "react" ? host.hooks : { ...Components, default: "icon.svg", useWatchState: () => ({}), WatchContext: { Provider: "watch" }, DialogErrorContext: { Provider: "dialog" } },
  });
  host.mount(exports.App, {});
  const agents = () => nodes(host.tree).find(node => node.type === Components.Agents);
  agents().props.onBusyChange(true); await host.flush();
  assert.equal(host.button("设置").props.disabled, true);
  agents().props.onPrerequisites(undefined, true); await host.flush();
  assert.equal(nodes(host.tree).some(node => node.type === Components.Providers), false);
  assert.equal(agents().props.active, true);
  agents().props.onBusyChange(false); await host.flush();
  assert.equal(host.button("设置").props.disabled, false);
  agents().props.onPrerequisites(undefined, true); await host.flush();
  assert.equal(nodes(host.tree).some(node => node.type === Components.Providers), true);
  host.unmount();
});
