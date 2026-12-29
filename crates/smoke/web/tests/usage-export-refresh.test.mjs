import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const element = (type, props, ...children) => ({ type, props: { ...props, children } });
const text = node => node == null || typeof node === "boolean" ? "" : typeof node !== "object" ? String(node) :
  Array.isArray(node) ? node.map(text).join("") : text(node.props?.children);
const nodes = node => node == null || typeof node !== "object" ? [] : Array.isArray(node) ? node.flatMap(nodes) :
  [node, ...nodes(node.props?.children)];
const deferred = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no; }); return { promise, resolve, reject }; };

async function world() {
  let now = new Date(2026, 2, 8, 23, 59).getTime();
  class Clock extends Date { constructor(...args) { super(...(args.length ? args : [now])); } static now() { return now; } }
  let index = 0, dirty = false, mounted = true, tree, lateUpdates = 0;
  const slots = [], effects = [], reads = [], saves = [], timers = new Map();
  let timerId = 0, readMode = "ready", saveMode = "saved";
  const pendingReads = [], pendingSaves = [];
  const hooks = {
    useState(initial) {
      const i = index++; if (!(i in slots)) slots[i] = typeof initial === "function" ? initial() : initial;
      return [slots[i], next => { if (!mounted) { lateUpdates++; return; } const value = typeof next === "function" ? next(slots[i]) : next;
        if (!Object.is(value, slots[i])) { slots[i] = value; dirty = true; } }];
    },
    useRef(initial) { const i = index++; return slots[i] ??= { current: initial }; },
    useId() { return "fixture"; },
    useEffect(effect, deps) {
      const i = index++, previous = slots[i];
      if (!previous || deps.some((value, j) => !Object.is(value, previous.deps[j]))) {
        slots[i] = { deps, cleanup: previous?.cleanup }; effects.push(() => { slots[i].cleanup?.(); slots[i].cleanup = effect(); });
      }
    },
  };
  const price = () => ({ priced: 0, valued: 0, usd: null, partial_valued: 0, fallback_valued: 0 });
  function reportFor(url) {
    const query = new URL(url, "http://localhost").searchParams;
    const range = { start: query.get("start"), end: query.get("end") };
    const metrics = { requests: { total: 2, ok: 1, failed: 0, cancelled: 1, success_rate: 1,
      attempt_known_requests: 2, retried_requests: 0, duration: { known: 1, missing: 0, p50_ms: 10, p95_ms: 10 } },
    usage: { records: 3, reported: 2, partial: 1, estimated: 0,
      input: { tokens: 9, known: 2, missing: 1 }, reported_input: { tokens: 11, known: 2, missing: 1 },
      output: { tokens: null, known: 0, missing: 3 }, cache: { read_tokens: 8, write_tokens: null },
      prices: { directory: price(), declared: price(), legacy: price(), benchmark: price() } } };
    return { window: { ...range, timezone: "local", scope: "retained_ledger", observed_at: now / 1000, in_progress: true },
      summary: metrics, applications: [], groups: { agents: [], providers: [], models: [] },
      days: [{ date: range.start, metrics }], comparison: null };
  }
  const fetchJson = url => {
    reads.push(url);
    if (readMode === "error") return Promise.reject(new Error("fixture read failed"));
    if (readMode === "pending") { const pending = deferred(); pendingReads.push({ ...pending, url }); return pending.promise; }
    return Promise.resolve(reportFor(url));
  };
  const window = { __TAURI_INTERNALS__: {}, __TAURI__: { core: { invoke(command, args) {
    assert.equal(command, "save_report_csv"); saves.push(args);
    if (saveMode === "pending") { const pending = deferred(); pendingSaves.push(pending); return pending.promise; }
    return Promise.resolve(saveMode === "saved");
  } } }, setTimeout(fn, ms) { const id = ++timerId; timers.set(id, { fn, ms }); return id; }, clearTimeout(id) { timers.delete(id); } };
  const modules = {}, context = vm.createContext({ element, Fragment: "fragment", window, Date: Clock, URL, URLSearchParams,
    AbortController, AbortSignal, Promise, Error, requestAnimationFrame: () => {} });
  function load(name, file) {
    const exports = {};
    const source = ts.transpileModule(fs.readFileSync(new URL("../src/" + file, import.meta.url), "utf8"), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        jsx: ts.JsxEmit.React, jsxFactory: "element", jsxFragmentFactory: "Fragment" },
    }).outputText;
    const require = path => path === "react" ? hooks : path === "./api" ? { fetchJson } : modules[path] ?? {};
    vm.runInContext(`(function(exports, require) { ${source}\n})`, context)(exports, require);
    modules[name] = exports;
  }
  load("./analytics-types", "analytics-types.ts"); load("./usage-analytics-model", "usage-analytics-model.ts");
  load("./report-csv", "report-csv.ts"); load("./Analytics", "Analytics.tsx"); load("./UsageAnalytics", "UsageAnalytics.tsx");
  const render = () => { index = 0; dirty = false; tree = modules["./UsageAnalytics"].UsageAnalytics({ onViewRequest() {} }); while (effects.length) effects.shift()(); };
  async function flush() { for (let i = 0; i < 40; i++) { await Promise.resolve(); if (dirty && mounted) render(); } }
  const button = label => { const matches = nodes(tree).filter(n => n.type === "button" && text(n) === label); assert.equal(matches.length, 1, "button " + label); return matches[0]; };
  const click = label => { const target = button(label); assert.ok(!target.props.disabled, label + " disabled"); return target.props.onClick(); };
  render(); await flush();
  return { reads, saves, pendingReads, pendingSaves, timers, flush, click, button, reportFor,
    readMode(value) { readMode = value; }, saveMode(value) { saveMode = value; }, nextDay() { now = new Date(2026, 2, 9, 0, 1).getTime(); },
    get text() { return text(tree); }, get lateUpdates() { return lateUpdates; },
    setCustom(start, end) { click("自定义"); render(); const inputs = nodes(tree).filter(n => n.type === "input" && n.props.type === "date");
      inputs[0].props.onChange({ target: { value: start } }); inputs[1].props.onChange({ target: { value: end } }); render(); },
    applyCustom() { nodes(tree).find(n => n.type === "form").props.onSubmit({ preventDefault() {} }); },
    unmount() { mounted = false; for (const slot of slots) slot?.cleanup?.(); },
  };
}

test("refresh recomputes a selected preset after local midnight", async () => {
  for (const preset of ["今天", "近 7 天", "近 30 天"]) {
    const w = await world(); w.click(preset); await w.flush();
    const before = new URL(w.reads.at(-1), "http://localhost").searchParams;
    w.nextDay(); w.click("刷新"); await w.flush();
    const after = new URL(w.reads.at(-1), "http://localhost").searchParams;
    assert.notEqual(after.get("start"), before.get("start"));
    assert.equal(after.get("end"), "2026-03-10"); w.unmount();
  }
});

test("custom ranges stay fixed and unapplied dates cannot be exported", async () => {
  const w = await world(); w.setCustom("2026-03-01", "2026-03-02"); await w.flush();
  assert.equal(w.button("导出日汇总 CSV").props.disabled, true);
  w.applyCustom(); await w.flush(); w.nextDay(); w.click("刷新"); await w.flush();
  assert.match(w.reads.at(-1), /start=2026-03-01&end=2026-03-03/);
  assert.equal(w.button("导出日汇总 CSV").props.disabled, false); w.unmount();
});

test("CSV exports the successful report snapshot with independent usage and unknown values", async () => {
  const w = await world(); await w.click("导出日汇总 CSV"); await w.flush();
  assert.equal(w.saves.length, 1); assert.match(w.saves[0].fileName, /2026-03-02_2026-03-09/);
  const [headers, row] = w.saves[0].contents.trim().split("\r\n").map(line => line.split(","));
  const values = Object.fromEntries(headers.map((header, i) => [header, row[i]]));
  assert.equal(values.requests, "2"); assert.equal(values.usage_records, "3");
  assert.equal(values.input_tokens, "11"); assert.equal(values.output_tokens, "");
  assert.equal(values.success_rate, "1"); assert.match(w.text, /已保存/); w.unmount();
});

test("pending and failed refreshes cannot export a retained old report", async () => {
  const w = await world(); w.readMode("pending"); w.click("刷新"); await w.flush();
  assert.equal(w.button("导出日汇总 CSV").props.disabled, true);
  w.pendingReads[0].reject(new Error("fixture")); await w.flush();
  assert.equal(w.button("导出日汇总 CSV").props.disabled, true); assert.equal(w.saves.length, 0);
  w.readMode("ready"); w.click("刷新"); await w.flush(); assert.equal(w.button("导出日汇总 CSV").props.disabled, false); w.unmount();
});

test("native save wait is bounded, cancellable and does not repeat a write", async () => {
  for (const ending of ["cancel", "timeout", "unmount"]) {
    const w = await world(); w.saveMode("pending"); const saving = w.click("导出日汇总 CSV"); await w.flush();
    assert.equal(w.button("导出日汇总 CSV").props.disabled, true);
    if (ending === "cancel") w.click("停止等待导出");
    if (ending === "timeout") { const timer = [...w.timers.values()].find(t => t.ms === 60000); assert.ok(timer); timer.fn(); }
    if (ending === "unmount") w.unmount();
    await w.flush(); await saving;
    if (ending !== "unmount") assert.match(w.text, /仍可能.*保存|保存.*仍可能/);
    const beforeLate = w.text; w.pendingSaves[0].resolve(true); await w.flush();
    assert.equal(w.text, beforeLate); assert.equal(w.saves.length, 1); assert.equal(w.lateUpdates, 0); w.unmount();
  }
});

test("an export click after midnight refreshes the preset before allowing a save", async () => {
  const w = await world(); w.click("今天"); await w.flush(); w.nextDay();
  await w.click("导出日汇总 CSV"); await w.flush();
  assert.equal(w.saves.length, 0); assert.match(w.reads.at(-1), /start=2026-03-09&end=2026-03-10/); w.unmount();
});

test("changing dates isolates a late native save from the next export", async () => {
  const w = await world(); w.saveMode("pending");
  const first = w.click("导出日汇总 CSV"); await w.flush();
  w.click("今天"); await w.flush(); await first;
  const second = w.click("导出日汇总 CSV"); await w.flush();
  w.pendingSaves[0].resolve(true); await w.flush();
  assert.equal(w.button("导出日汇总 CSV").props.disabled, true);
  assert.doesNotMatch(w.text, /已保存/);
  w.pendingSaves[1].resolve(true); await w.flush(); await second;
  assert.match(w.text, /已保存 2026-03-08 — 2026-03-08/);
  assert.equal(w.saves.length, 2); assert.equal(w.lateUpdates, 0); w.unmount();
});
