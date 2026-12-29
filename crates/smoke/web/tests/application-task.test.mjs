import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

const source = fs.readFileSync(new URL("../src/application-task.ts", import.meta.url), "utf8");
const compiled = ts.transpileModule(source, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 }, reportDiagnostics: true,
});
assert.deepEqual(compiled.diagnostics, []);
const model = await import("data:text/javascript;base64," + Buffer.from(compiled.outputText).toString("base64"));

const task = (extra = {}) => ({
  version: 1, id: "task-1", kind: "connect", phase: "verify", name: "Codex", agentId: "codex",
  clientId: "client-1", clientRevision: 4, after: 101, baselineIds: ["old-1"], operation: "idle", paused: false,
  ...extra,
});
const receipt = (extra = {}) => ({
  request_id: "new-1", client_id: "client-1", ts: 102, outcome: "ok", provider: "source-1", request_path: "/v1/responses", ...extra,
});

test("progress serialization persists only bounded metadata and uncertain writes remain uncertain", () => {
  const stored = JSON.parse(model.serializeTask(task({
    operation: "pending", preview_id: "preview-secret", key: "credential-secret", config: "private config",
  })));
  assert.equal(stored.operation, "unknown");
  assert.equal("preview_id" in stored, false);
  assert.equal("key" in stored, false);
  assert.equal("config" in stored, false);
  assert.deepEqual(model.parseTask(JSON.stringify(stored)), stored);
  assert.deepEqual(model.parseTask(task({ baselineIds: ["old-1", "old-1"] })).baselineIds, ["old-1"]);
});

test("invalid or unbounded stored progress is rejected without partially restoring a task", () => {
  for (const value of [null, [], "{", " ", "x".repeat(40_000), task({ version: 2 }), task({ id: "" }),
    task({ kind: "other" }), task({ phase: "apply" }), task({ name: "x".repeat(161) }), task({ agentId: "untrusted" }),
    task({ after: NaN }), task({ after: Infinity }), task({ after: -1 }), task({ baselineIds: Array(101).fill("id") }),
    task({ baselineIds: [1] }), task({ operation: "finished" }), task({ paused: "true" }),
    task({ clientId: "" }), task({ clientRevision: 1.5 }), task({ clientRevision: -1 }), task({ completedRequest: false })]) {
    assert.equal(model.parseTask(value), null);
  }
  assert.throws(() => model.serializeTask(task({ after: Infinity })));
});

test("credential-shaped application names are replaced without losing progress", () => {
  for (const name of ["工作 abk1_example", "Bearer example", "测试 bearer example", "sk-example", "个人 sk-example"]) {
    const serialized = model.serializeTask(task({ name }));
    const restored = model.parseTask(serialized);
    assert.equal(restored.name, "应用");
    assert.equal(restored.clientId, "client-1");
    assert.equal(serialized.includes(name), false);
    assert.equal(model.parseTask(task({ name })).name, "应用");
  }
  assert.equal(model.parseTask(task({ name: "risk-analysis" })).name, "risk-analysis");
});

test("gateway progress keys normalize equivalent addresses while separating actual destinations", () => {
  assert.equal(model.taskStorageKey(" HTTP://LOCALHOST:80/ "), model.taskStorageKey("http://localhost"));
  assert.equal(model.taskStorageKey("http://localhost/base/"), model.taskStorageKey("http://localhost/base"));
  assert.notEqual(model.taskStorageKey("http://localhost:7441"), model.taskStorageKey("http://localhost:7442"));
  assert.notEqual(model.taskStorageKey("http://localhost/a"), model.taskStorageKey("http://localhost/b"));
  assert.notEqual(model.taskStorageKey("https://localhost"), model.taskStorageKey("http://localhost"));
  assert.equal(model.taskStorageKey("http://localhost/?token=hidden#secret"), model.taskStorageKey("http://localhost"));
  assert.throws(() => model.taskStorageKey(""));
  assert.throws(() => model.taskStorageKey("file:///private/data"));
  assert.throws(() => model.taskStorageKey("http://user:secret@localhost"));
});

test("new tasks retain same-second replies and never start with write authority", () => {
  const first = model.newApplicationTask("connect", 100_100);
  assert.equal(first.after, 100);
  assert.equal(first.phase, "choose");
  assert.equal(first.operation, "idle");
  assert.equal(first.paused, false);
  assert.equal(model.newApplicationTask("recover", 100_000).phase, "recovery");
  assert.notEqual(first.id, model.newApplicationTask("connect", 100_100).id);
  assert.throws(() => model.newApplicationTask("connect", NaN));
  const quick = receipt({ ts: 100 });
  assert.equal(model.taskReceipt({ ...first, clientId: "client-1" }, [quick]), quick);
});

test("verification requires this connection and a new business request after the saved boundary", () => {
  const ignored = [receipt({ client_id: "client-2" }), receipt({ ts: 100 }), receipt({ request_id: "old-1" }),
    receipt({ request_id: "" }), receipt({ request_path: "/v1/aubridge/verify-model" }), receipt({ request_path: undefined }),
    receipt({ request_path: "/admin/providers" }), receipt({ request_path: "/v1/models" }), receipt({ request_path: "/v1/messages/count_tokens" })];
  assert.equal(model.taskReceipt(task(), ignored), undefined);
  assert.equal(model.taskReceipt(task({ clientId: undefined }), [receipt()]), undefined);
  const current = receipt({ ts: 101 });
  assert.equal(model.taskReceipt(task(), [...ignored, current]), current);
  assert.equal(model.taskReceipt(task(), [receipt({ provider: "" })]), undefined);
  for (const request_path of ["/v1/messages", "/v1/chat/completions", "/v1/responses", "/v1beta/models/gemini:generateContent", "/v1/models/gemini:streamGenerateContent"]) {
    assert.ok(model.taskReceipt(task(), [receipt({ request_path })]));
  }
});

test("the newest failed result is retained instead of being masked by an older success", () => {
  const failed = receipt({ request_id: "new-2", ts: 104, outcome: "no-candidate", provider: "" });
  assert.equal(model.taskReceipt(task(), [receipt(), failed]), failed);
  assert.equal(model.taskReceipt(task(), [failed, receipt()]), failed);
  const uncertain = receipt({ request_id: "new-3", ts: 105, provider: null });
  assert.equal(model.taskReceipt(task(), [uncertain, failed, receipt()]), undefined);
});

test("local scan results support legacy metadata but reject malformed supported tools", () => {
  const tool = { id: "codex", name: "Codex", status: "new", preview_id: "p1", launch_command: "codex --profile aubridge" };
  const parsed = model.validInstalledApplications({ agents: [tool, { id: "future-tool" }] });
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].connection_id, null);
  assert.equal(parsed[0].review_reason, null);
  assert.equal(model.validInstalledApplications({ agents: [{ ...tool, connection_id: "client-1", secret: "hidden" }] })[0].secret, undefined);
  for (const value of [{}, { agents: null }, { agents: [null] }, { agents: [tool, tool] },
    { agents: [{ ...tool, status: "unknown" }] }, { agents: [{ ...tool, connection_id: 2 }] },
    { agents: [{ ...tool, preview_id: {} }] }, { agents: [{ ...tool, launch_command: "x".repeat(4097) }] }]) {
    assert.throws(() => model.validInstalledApplications(value));
  }
});

test("optional server observation metadata only retains finite valid values", () => {
  const tool = { id: "codex", name: "Codex", status: "connected", preview_id: null, launch_command: null };
  const [current] = model.validInstalledApplications({ agents: [{
    ...tool, observed_at: 102, connection_revision: 4, connection_rotated_at: 100,
  }] });
  assert.equal(current.observed_at, 102);
  assert.equal(current.connection_revision, 4);
  assert.equal(current.connection_rotated_at, 100);
  const [missing] = model.validInstalledApplications({ agents: [{
    ...tool, observed_at: Infinity, connection_revision: 1.5, connection_rotated_at: NaN,
  }] });
  assert.equal("observed_at" in missing, false);
  assert.equal("connection_revision" in missing, false);
  assert.equal("connection_rotated_at" in missing, false);
  const [empty] = model.validInstalledApplications({ agents: [{
    ...tool, connection_revision: null, connection_rotated_at: null,
  }] });
  assert.equal(empty.connection_revision, null);
  assert.equal(empty.connection_rotated_at, null);
});
