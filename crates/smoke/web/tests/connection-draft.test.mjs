import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import ts from "typescript";

function compile(name, replacements = {}) {
  let source = fs.readFileSync(new URL("../src/" + name, import.meta.url), "utf8");
  for (const [from, to] of Object.entries(replacements)) source = source.replaceAll(JSON.stringify(from), JSON.stringify(to));
  return "data:text/javascript;base64," + Buffer.from(ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 },
  }).outputText).toString("base64");
}
const profileUrl = compile("ProtectionProfile.ts");
const profile = await import(profileUrl);
const draft = await import(compile("connection-draft.ts", { "./ProtectionProfile": profileUrl }));
const sample = () => ({ id: "2d74e024-d582-4435-a23c-8efaf50809a1", name: "Cherry Studio", protection: profile.everyday(7), section: 2 });

test("manual draft restores choices and omits credentials from the serialized shape", () => {
  const value = sample();
  value.protection.limits.daily_calls = "12";
  const encoded = draft.serializeManualDraft({ ...value, secret: "DO-NOT-SAVE", preview_id: "STALE-PREVIEW" });
  assert.ok(encoded);
  assert.equal(encoded.includes("DO-NOT-SAVE"), false);
  assert.equal(encoded.includes("STALE-PREVIEW"), false);
  assert.deepEqual(draft.parseManualDraft(encoded), value);
  assert.equal(draft.serializeManualDraft({ ...value, name: "Bearer DO-NOT-SAVE" }), null);
  assert.equal(draft.parseManualDraft('{"version":2}'), null);
  assert.equal(draft.parseManualDraft("broken"), null);
});

test("only the gateway reported previous address migrates a draft", () => {
  const map = new Map();
  globalThis.localStorage = { getItem: k => map.get(k) ?? null, setItem: (k, v) => map.set(k, v), removeItem: k => map.delete(k) };
  const previous = "http://127.0.0.1:5010", current = "http://127.0.0.1:5011";
  assert.equal(draft.writeManualDraft(previous, sample()), true);
  assert.equal(draft.readManualDraft(current), null);
  assert.deepEqual(draft.readManualDraft(current, previous + "/v1"), sample());
  assert.equal(draft.readManualDraft(previous), null);
  assert.equal(draft.writeManualDraft(current, null), true);
  assert.equal(draft.readManualDraft(current), null);
});

test("storage denial and invalid limits report failure rather than pretending to save", () => {
  globalThis.localStorage = { getItem: () => { throw Error("denied"); }, setItem: () => { throw Error("denied"); } };
  assert.equal(draft.writeManualDraft("http://127.0.0.1:5011", sample()), false);
  assert.equal(draft.readManualDraft("http://127.0.0.1:5011"), null);
  const invalid = sample(); invalid.protection.limits.daily_calls = "-1";
  assert.equal(draft.serializeManualDraft(invalid), null);
});
