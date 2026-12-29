import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";

const code = ts.transpileModule(fs.readFileSync(new URL("../src/ApplicationHome.tsx", import.meta.url), "utf8") + "\nexport { inspectRecovery };", {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.React },
}).outputText;
const row = { id: "app", name: "Codex", kind: "codex", allowed_models: null, archived: false };
const provider = (id, present) => ({ id, ready: false, source_health: { credential: { present, usable: false, required: true } } });
const known = [provider("claude-cli", true), provider("chatgpt", false), provider("kimi", false)];
const ready = [{ id: "claude-cli", ready: true, paused: false,
  source_health: { credential: { present: true, usable: true, required: true } } }, ...known.slice(1)];
const missing = [{ id: "chatgpt", model: "gpt", reason: "missing-credential" }, { id: "kimi", model: "kimi", reason: "missing-credential" }];
async function diagnose(skipped, providers = known, lastSource = "claude-cli", { candidates = [], history, failure } = {}) {
  const exports = {}, requests = [];
  vm.runInNewContext(code, { exports, URLSearchParams, Set, Math, Number, require: name => {
    if (name === "./api") return { fetchJson: async path => { requests.push(path); return { model: "aubridge", serving: true, candidates, skipped }; } };
    if (name === "./client-access") return { clientStatus: () => "已授权" };
    if (name === "./SourcePicker") return { sourceName: id => id === "claude-cli" ? "Claude Code" : id };
    if (name === "./format") return { fmtTime: ts => `time:${ts}`, fmtRouteReason: String };
    if (name === "./ClientReceipts") return { readHistory: () => {
      if (history) return history;
      throw new Error("A blocked route must not be treated as ready to observe");
    } };
    if (name === "./receipt-diagnosis") return { diagnoseReceipt: receipt => {
      assert.equal(receipt, history.requests[0]);
      return failure;
    } };
    return {};
  } });
  const data = { budgets: { app: { block: null } }, latest_receipts: lastSource ? { app: { provider: lastSource } } : {} };
  const result = await exports.inspectRecovery(row, data, providers, new AbortController().signal);
  assert.equal(requests.length, 1);
  if (!candidates.length) assert.equal(result.canObserve, undefined, "no-route diagnostics cannot confirm recovery readiness");
  return result;
}

test("an actual connected source cooling down outranks unrelated missing credentials", async () => {
  const result = await diagnose([...missing,
    { id: "claude-cli", model: "sonnet", reason: "circuit-open", retry_at: 240 },
    { id: "claude-cli", model: "opus", reason: "circuit-open", retry_at: 260 },
    { id: "claude-cli", model: "haiku", reason: "circuit-open", retry_at: 250 },
  ], ready, null);
  assert.equal(result.finding.area, "模型来源正在冷却");
  assert.equal(result.source, "claude-cli"); assert.equal(result.action, "source");
  assert.match(result.finding.fact, /Claude Code.*临时冷却/);
  assert.match(result.finding.advice, /time:240/);
  assert.equal(result.label, "查看 Claude Code 状态");
  assert.doesNotMatch(result.finding.fact + result.label, /登录|kimi|chatgpt/);
});

test("a stored credential identifies the connected source even without a recent receipt", async () => {
  const result = await diagnose([...missing, { id: "claude-cli", model: "sonnet", reason: "circuit-open", retry_at: 240 }], known, null);
  assert.equal(result.finding.area, "模型来源正在冷却"); assert.equal(result.source, "claude-cli");
});

test("receipt evidence can identify cooling when source context is missing without opening a missing source", async () => {
  const result = await diagnose([...missing, { id: "claude-cli", model: "sonnet", reason: "circuit-open", retry_at: 240 }], null);
  assert.equal(result.finding.area, "模型来源正在冷却"); assert.equal(result.action, "source");
  assert.equal(result.source, undefined); assert.equal(result.label, "查看来源状态");
  assert.match(result.finding.fact, /Claude Code/);
});

test("a connected source with rejected credentials still gets its specific login recovery", async () => {
  const result = await diagnose([...missing, { id: "claude-cli", model: "sonnet", reason: "credential-rejected" }]);
  assert.equal(result.finding.area, "来源凭据需要处理"); assert.equal(result.source, "claude-cli");
  assert.equal(result.label, "处理 Claude Code 登录");
});

test("an unrelated unconfigured source does not turn a real scope issue into a login issue", async () => {
  const result = await diagnose([...missing, { id: "claude-cli", model: "sonnet", reason: "cost-subscription-not-authorized" }]);
  assert.equal(result.finding.area, "来源与使用范围"); assert.equal(result.action, "scope");
});

test("unrelated circuit state cannot override the connected source credential rejection", async () => {
  const result = await diagnose([{ id: "chatgpt", model: "gpt", reason: "circuit-open", retry_at: 240 },
    { id: "claude-cli", model: "sonnet", reason: "credential-rejected" }]);
  assert.equal(result.finding.area, "来源凭据需要处理"); assert.equal(result.source, "claude-cli");
});

test("cooldown without a retry timestamp stays actionable without inventing a time", async () => {
  const result = await diagnose([{ id: "claude-cli", model: "sonnet", reason: "circuit-open" }, ...missing]);
  assert.equal(result.finding.area, "模型来源正在冷却"); assert.match(result.finding.advice, /请稍后重新检查/);
  assert.doesNotMatch(result.finding.advice, /time:|NaN/);
});

test("a ready route shows the previous failure as history and still awaits a new application reply", async () => {
  const failure = { area: "模型来源", fact: "可用来源正在恢复，网关已暂停重复尝试。", advice: "请稍后再试。无需更换应用 Key。", section: 2 };
  const result = await diagnose(missing, ready, "claude-cli", {
    candidates: [{ id: "claude-cli", model: "sonnet" }],
    history: { requests: [{ request_id: "previous-failed-request", request_path: "/v1/responses", ts: 100, outcome: "provider-recovering", provider: "claude-cli", attempts: [] }] },
    failure,
  });
  assert.equal(result.finding.area, "本机预检可继续");
  assert.match(result.finding.fact, /当前路由允许尝试/);
  assert.match(result.finding.advice, /上次失败.*是否恢复仍需核对原应用的新回复/);
  assert.doesNotMatch(result.finding.fact + result.finding.advice, /已暂停重复尝试/);
  assert.equal(result.previousFailure, failure);
  assert.equal(result.canObserve, true);
  assert.equal(result.action, "source"); assert.equal(result.source, "claude-cli");
  assert.equal(result.request, "previous-failed-request"); assert.equal(result.label, "查看上次失败的来源");
});
