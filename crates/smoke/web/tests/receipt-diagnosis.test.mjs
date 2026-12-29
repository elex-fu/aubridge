import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

function compile(name, replacements = {}) {
  let source = fs.readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
  for (const [from, to] of Object.entries(replacements)) source = source.replaceAll(JSON.stringify(from), JSON.stringify(to));
  const result = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }, reportDiagnostics: true,
  });
  assert.deepEqual(result.diagnostics, []);
  return "data:text/javascript;base64," + Buffer.from(result.outputText).toString("base64");
}

const { diagnoseReceipt, projectTrace, receiptDuration } = await import(compile("receipt-diagnosis.ts", { "./format": compile("format.ts") }));
const receipt = overrides => ({ ts: 1, model: "sonnet", agent: "fixture-app", provider: "fixture-source",
  outcome: "cancelled", attempts: [{ id: "fixture-source", status: 200, chosen: true }], ...overrides });

test("cancellation without recorded first content does not attribute cancellation, delivery or billing", () => {
  for (const first_content_ms of [undefined, null]) {
    const result = diagnoseReceipt(receipt({ first_content_ms }));
    assert.equal(result.area, "请求已取消");
    assert.match(result.fact, /首段就绪时间未记录.*无法据此判断是否已生成/);
    assert.match(result.advice, /原应用.*回复.*等待超时.*用量/);
    assert.match(result.advice, /不能确定取消方或是否计费/);
    assert.doesNotMatch(result.fact + result.advice, /未生成|没有计费|零计费|客户端已取消|再发一条/);
    assert.match(result.advice, /请勿直接重复发送/);
  }
});

test("cancellation after first content preserves recorded evidence, including zero milliseconds", () => {
  for (const first_content_ms of [0, 1250]) {
    const result = diagnoseReceipt(receipt({ first_content_ms }));
    assert.match(result.fact, /取消前已记录首段有效内容就绪/);
    assert.ok(result.fact.includes(receiptDuration(first_content_ms)));
    assert.match(result.fact, /不代表原应用已收到完整回复/);
    assert.match(result.advice, /用量.*不能确定取消方或是否计费/);
  }
});

for (const [reason, fact, action] of [
  ["first-content-timeout", /首段有效内容超时/, /响应速度与等待超时/],
  ["network-error", /通信时发生网络错误/, /网络、代理和来源地址/],
  ["stream-error", /回复读取或处理未正常完成/, /来源状态与接口兼容性/],
  ["response-timeout", /响应完成超时/, /响应速度与等待超时/],
]) {
  test(reason + " explains a terminal outcome or the final attempt without suggesting a blind replay", () => {
    const inputs = [receipt({ outcome: reason, attempts: [] }),
      receipt({ outcome: "failed", attempts: [{ id: "fixture-source", status: 0, reason }] })];
    for (const row of inputs) {
      const result = diagnoseReceipt(row);
      assert.equal(result.area, "模型来源");
      assert.match(result.fact, fact);
      assert.match(result.advice, action);
      assert.match(result.advice, /先核对原应用.*用量/);
      assert.doesNotMatch(result.advice, /再发一条/);
    }
  });
}

test("a successful fallback keeps success and a recorded stream limit keeps its more specific diagnosis", () => {
  const success = diagnoseReceipt(receipt({ outcome: "ok", attempts: [
    { id: "slow-source", reason: "first-content-timeout", chosen: false },
    { id: "fixture-source", status: 200, chosen: true },
  ] }));
  assert.equal(success.area, "已自动恢复");
  assert.match(success.advice, /无需重复发送/);
  const limit = diagnoseReceipt(receipt({ outcome: "stream-error", attempts: [
    { id: "fixture-source", status: 200, reason: "stream-error", stream_limit_reason: "account-rate-limit" },
  ] }));
  assert.match(limit.fact, /回复途中报告限制/);
});

test("old and incomplete attempt data does not promote an earlier failure to the terminal cause", () => {
  for (const attempts of [undefined, "legacy trace", [{ id: "first", reason: "network-error" }, null]]) {
    const result = diagnoseReceipt(receipt({ outcome: "failed", attempts }));
    assert.equal(result.area, "需要更多信息");
  }
  const old = projectTrace(receipt({ attempts: "legacy trace" }));
  assert.equal(old.legacy, "legacy trace");
  assert.equal(old.attempts, null);
});

test("recorded times stay distinct from missing times and malformed attempts remain unavailable", () => {
  assert.equal(receiptDuration(undefined), "未记录");
  assert.equal(receiptDuration(null), "未记录");
  assert.equal(receiptDuration(0), "0 ms");
  assert.equal(receiptDuration(1250), "1.3 s");
  assert.equal(projectTrace(receipt({ attempts: [null] })).unavailable, true);
  const trace = projectTrace(receipt({ attempts: [{ id: "source", duration_ms: 25, chosen: true, reason: "ok", status: 200 }] }));
  assert.equal(trace.attempts[0].duration_ms, 25);
  assert.equal(trace.attempts[0].chosen, true);
});
