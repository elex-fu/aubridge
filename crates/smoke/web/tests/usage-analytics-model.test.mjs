import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

function compile(name, replacements = {}) {
  let source = fs.readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
  for (const [from, to] of Object.entries(replacements)) source = source.replaceAll(JSON.stringify(from), JSON.stringify(to));
  const result = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }, reportDiagnostics: true });
  assert.deepEqual(result.diagnostics, []);
  return "data:text/javascript;base64," + Buffer.from(result.outputText).toString("base64");
}
const model = await import(compile("usage-analytics-model.ts", { "./analytics-types": compile("analytics-types.ts") }));
const tokens = (value, known = value === null ? 0 : 1, missing = value === null ? 1 : 0) => ({ tokens: value, known, missing });
const metrics = (input, output, extra = {}) => ({ requests: { total: 1 }, usage: { records: 1, partial: 0, input: tokens(input), output: tokens(output), ...extra } });

test("reported input plus output is used without adding separate cache tokens", () => {
  const result = model.usageTokens(metrics(10, 3, { reported_input: tokens(11), cache: { read_tokens: 8, write_tokens: 9 } }));
  assert.deepEqual(result, { value: 14, partial: false });
});

test("unknown and partial usage stay distinct from known zero and an empty ledger", () => {
  assert.deepEqual(model.usageTokens(metrics(null, null)), { value: null, partial: true });
  assert.deepEqual(model.usageTokens(metrics(null, 3)), { value: 3, partial: true });
  assert.deepEqual(model.usageTokens(metrics(0, 0)), { value: 0, partial: false });
  assert.deepEqual(model.usageTokens({ requests: { total: 0 }, usage: { records: 0, partial: 0, input: tokens(null), output: tokens(null) } }), { value: 0, partial: false });
  assert.deepEqual(model.usageTokens(metrics(11, 3, { reported_input: tokens(11, 1, 1) })), { value: 14, partial: true });
});

test("success rate never treats a cancelled-only window as zero percent success", () => {
  assert.equal(model.usageSuccess({ total: 0, cancelled: 0, success_rate: null }), "暂无请求");
  assert.equal(model.usageSuccess({ total: 2, cancelled: 2, success_rate: null }), "无有效样本");
  assert.equal(model.usageSuccess({ total: 4, cancelled: 2, success_rate: .5 }), "50.0%");
});

test("request filters preserve the local calendar window and exact identifiers", () => {
  const query = new URLSearchParams(model.usageRequestQuery({ start: "2026-03-08", end: "2026-03-09" }, {
    ...model.emptyUsageFilters, client_id: " app&1 ", model: "provider/model+a", outcome: "cancelled", session_id: "a?b",
  }));
  assert.equal(query.get("start"), "2026-03-08");
  assert.equal(query.get("end"), "2026-03-09");
  assert.equal(query.get("client_id"), "app&1");
  assert.equal(query.get("model"), "provider/model+a");
  assert.equal(query.get("session_id"), "a?b");
  assert.equal(query.get("outcome"), "cancelled");
  assert.equal(query.has("provider"), false);
});

test("unknown group, remaining groups, and missing request path are not conflated", () => {
  assert.equal(model.analyticsGroupName({ key: null, other: false }), "未记录 / 未确认");
  assert.equal(model.analyticsGroupName({ key: null, other: true }), "其余分组");
  assert.equal(model.requestProtocol(undefined), "未记录");
  assert.equal(model.requestProtocol("/v1/messages"), "Messages");
  assert.equal(model.requestProtocol("/v1/messages/count_tokens"), "Messages");
  assert.equal(model.requestProtocol("/v1/responses/compact"), "Responses");
  assert.equal(model.requestProtocol("/v1beta/models/gemini-test:generateContent"), "Gemini");
  assert.equal(model.requestProtocol("/v1/aubridge/verify-model"), "模型验证");
  assert.equal(model.requestProtocol("   "), "未记录");
});

test("model matching mode emits the exact server field and keeps protocol unknown explicit", () => {
  for (const field of ["model", "requested_model", "served_model"]) {
    const query = new URLSearchParams(model.usageRequestQuery({ start: "2026-03-08", end: "2026-03-09" }, {
      ...model.emptyUsageFilters, model: "m", model_field: field, protocol: "unknown",
    }));
    assert.equal(query.get(field), "m");
    assert.equal(query.has("model_field"), false);
    assert.equal(query.get("protocol"), "unknown");
    for (const other of ["model", "requested_model", "served_model"].filter(item => item !== field)) assert.equal(query.has(other), false);
  }
});

test("exact model and session identities retain significant surrounding whitespace", () => {
  const query = new URLSearchParams(model.usageRequestQuery({ start: "2026-03-08", end: "2026-03-09" }, {
    ...model.emptyUsageFilters, model: " actual ", model_field: "served_model", agent: " tool ", session_id: " session ",
  }));
  assert.equal(query.get("served_model"), " actual ");
  assert.equal(query.get("agent"), " tool ");
  assert.equal(query.get("session_id"), " session ");
});

test("missing or whitespace-altered agents cannot drill into a broader gateway filter", () => {
  for (const agent of [null, "", " ", " tool", "tool "]) assert.equal(model.sessionAgentSelectable(agent), false);
  assert.equal(model.sessionAgentSelectable("tool"), true);
});

test("a response for another date range or a malformed day never replaces the requested report", () => {
  const value = metrics(11, 3, { cache: {}, prices: { directory: {}, declared: {}, legacy: {}, benchmark: {} } });
  value.requests.duration = {};
  const range = { start: "2026-03-08", end: "2026-03-09" };
  const report = { window: { ...range, timezone: "local", scope: "retained_ledger", observed_at: 1234 }, summary: value,
    applications: [], groups: { agents: [], providers: [], models: [] }, days: [{ date: "2026-03-08", metrics: value }] };
  assert.equal(model.usageReportMatches(report, range), true);
  assert.equal(model.usageReportMatches(report, { start: "2026-03-07", end: "2026-03-08" }), false);
  assert.equal(model.usageReportMatches({ ...report, days: [{ date: "2026-03-09", metrics: value }] }, range), false);
  assert.equal(model.usageReportMatches({ ...report, days: [...report.days, ...report.days] }, range), false);
  assert.equal(model.usageReportMatches({ ...report, groups: { ...report.groups, models: [{ key: "m", other: false }] } }, range), false);
});
