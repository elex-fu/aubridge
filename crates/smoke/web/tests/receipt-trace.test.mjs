import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const modules = {};
for (const name of ["format.ts", "receipt-diagnosis.ts", "Proxy.tsx"]) {
  const source = fs.readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
  const compiled = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX },
    reportDiagnostics: true,
  });
  assert.deepEqual(compiled.diagnostics, []);
  const exports = {};
  vm.runInNewContext(compiled.outputText, { exports, Date, Map, Number, Array,
    require: id => id === "react" || id === "react/jsx-runtime" ? require(id) : modules[id] ?? {},
  }, { filename: name });
  modules["./" + name.replace(/\.tsx?$/, "")] = exports;
}
const { diagnoseReceipt, projectTrace } = modules["./receipt-diagnosis"];
const { RequestTrace } = modules["./Proxy"];
const receipt = overrides => ({ ts: 1, model: "model", agent: "app", provider: "source-a", outcome: "ok",
  attempts: [], skipped: [], ...overrides });
const failed = { id: "source-a", chosen: false, status: 429 };
const success = { id: "source-a", chosen: true, status: 200 };
const html = row => renderToStaticMarkup(React.createElement(RequestTrace, { decision: row }));

test("same-source retry is not described as bypassing another source", () => {
  const finding = diagnoseReceipt(receipt({ attempts: [failed, success] }));
  assert.equal(finding.area, "已自动恢复");
  assert.match(finding.fact, /同一来源.*重试/);
  assert.doesNotMatch(finding.fact, /绕过|其他来源/);
  assert.match(finding.advice, /无需重复发送/);
});

test("a complete selected-source record distinguishes switching sources", () => {
  const finding = diagnoseReceipt(receipt({ attempts: [{ ...failed, id: "source-b" }, success] }));
  assert.match(finding.fact, /其他来源/);
  assert.doesNotMatch(finding.fact, /同一来源/);
});

test("missing, ambiguous or damaged source evidence cannot assert a recovery path", () => {
  for (const overrides of [
    { provider: "", attempts: [failed, success] },
    { attempts: [failed, { ...success, chosen: false }] },
    { attempts: [failed, success, { ...success, id: "source-b" }] },
    { attempts: [failed, null, success] },
    { attempts: [success, failed] },
  ]) {
    const finding = diagnoseReceipt(receipt(overrides));
    assert.match(finding.fact, /完成/);
    assert.doesNotMatch(finding.fact, /已绕过|已改用|同一来源重试/);
  }
});

test("partial attempt data keeps original positions and marks incomplete history", () => {
  const row = receipt({ attempts: [null, { ignored: true }, success] });
  const trace = projectTrace(row);
  assert.equal(trace.attempts.length, 1);
  assert.equal(trace.attempts[0].recorded_index, 3);
  assert.equal(trace.unavailable, true);
  assert.equal(trace.partial, true);
  const rendered = html(row);
  assert.match(rendered, /第 3 次尝试/);
  assert.match(rendered, /value="3"/);
  assert.match(rendered, /部分轨迹缺失/);
  assert.doesNotMatch(rendered, /第 1 次尝试/);
});

test("damaged skipped candidates are described as readable records, not complete totals", () => {
  const row = receipt({ attempts: [success], skipped: [null, { id: "source-b", reason: "circuit-open" }] });
  const trace = projectTrace(row);
  assert.equal(trace.skipped[0].recorded_index, 2);
  assert.equal(trace.partial, true);
  assert.match(html(row), /可读取.*1.*个候选/);
});

test("legacy and wholly missing traces remain distinct from partial traces", () => {
  const broken = receipt({ attempts: [null] });
  assert.equal(projectTrace(broken).unavailable, true);
  assert.equal(projectTrace(broken).partial, false);
  assert.match(html(broken), /轨迹暂不可用/);
  const legacy = receipt({ attempts: "old trace" });
  assert.equal(projectTrace(legacy).legacy, "old trace");
  assert.match(html(legacy), /old trace/);
  assert.doesNotMatch(html(receipt({ attempts: undefined })), /第 1 次尝试|0 ms/);
});
