// Exercise the source setup UI against a disposable Mac gateway and Keychain.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";
import { runDraftSource, verifySourceRepair } from "./source-draft.mjs";
import { runSourceReadiness } from "./source-readiness.mjs";

assert.equal(process.platform, "darwin");
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const binary = fs.realpathSync(process.env.AUBRIDGE_DESKTOP_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(repo, "target"), "debug/smoke"));
const ui = fs.realpathSync(process.env.AUBRIDGE_UI_DIR ?? path.join(repo, "crates/smoke/ui"));
const out = process.env.AUBRIDGE_UI_EVIDENCE_DIR;
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aub-source-setup-")));
const env = {
  HOME: home, CFFIXED_USER_HOME: home, XDG_CONFIG_HOME: path.join(home, ".config"),
  XDG_DATA_HOME: path.join(home, ".local/share"), LANG: "en_US.UTF-8", PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  HTTP_PROXY: "http://127.0.0.1:1", HTTPS_PROXY: "http://127.0.0.1:1", ALL_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost,::1",
};
const keychain = (...args) => spawnSync("/usr/bin/security", args, { env, encoding: "utf8" });
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
const report = { custom_sources: [] };
let browser, desktop, stage = "start isolated environment";
function record() {
  if (!out) return;
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "source-setup-result.json"), JSON.stringify(report, null, 2) + "\n");
}
const cases = [
  { protocol: "chat", suffix: "/chat/completions" },
  { protocol: "anthropic", suffix: "/messages" },
  { protocol: "responses", suffix: "/responses" },
];
function streamFor(protocol) {
  if (protocol === "responses") return fs.readFileSync(path.join(repo, "crates/translate/tests/fixtures/codex_text.sse"));
  if (protocol === "chat") {
    return [
      { id: "local", model: "source-test", choices: [{ index: 0, delta: { content: "OK" }, finish_reason: null }] },
      { id: "local", model: "source-test", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
    ].map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n";
  }
  return [
    { type: "message_start", message: { id: "local", model: "source-test", role: "assistant", content: [], usage: {input_tokens: 1} } },
    { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
    { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: {output_tokens: 1} },
    { type: "message_stop" },
  ].map(value => "event: " + value.type + "\ndata: " + JSON.stringify(value) + "\n\n").join("");
}
const received = [];
const appKeyExample = "abk1_" + "d".repeat(64);
let chatKey = "local-test-chat";
let denyAccess = false;
const catalogReads = [];
let signalSlowRead;
let finishSlowRead;
const slowReadStarted = new Promise(resolve => { signalSlowRead = resolve; });
const slowReadRelease = new Promise(resolve => { finishSlowRead = resolve; });
const local = createServer(async (request, response) => {
  if (request.method === "GET" && request.url.endsWith("/models")) {
    const ok = request.headers.authorization === "Bearer local-catalog-credential";
    catalogReads.push({path: request.url, authenticated: ok});
    if (request.url === "/v1/slow/models") {
      signalSlowRead();
      await slowReadRelease;
    }
    response.writeHead(ok ? 200 : 401, {"Content-Type":"application/json"}).end(JSON.stringify(ok ?
      {data:[{id:"source-first"},{id:"source-second"},{id:"source-second"}]} : {}));
    return;
  }
  const test = cases.find(c => request.url === "/v1" + c.suffix);
  if (!test || request.method !== "POST") { response.writeHead(404).end(); return; }
  let raw = "";
  for await (const part of request) raw += part;
  const body = JSON.parse(raw);
  const key = test.protocol === "chat" ? chatKey : "local-test-" + test.protocol;
  const authenticated = test.protocol === "anthropic" ? request.headers["x-api-key"] === key : request.headers.authorization === "Bearer " + key;
  received.push({ path: request.url, authenticated, model: body.model });
  if (!authenticated || denyAccess) {
    response.writeHead(authenticated ? 403 : 401, {"Content-Type": "application/json"}).end(JSON.stringify({error: {message: authenticated ? "Access forbidden" : "Invalid API key"}})); return;
  }
  response.writeHead(200, {"Content-Type": "text/event-stream"}).end(streamFor(test.protocol));
});

try {
  const listed = keychain("list-keychains", "-d", "user");
  assert.equal(listed.status, 0); assert.equal(listed.stdout.trim(), "");
  assert.notEqual(keychain("default-keychain", "-d", "user").status, 0);
  const dir = path.join(home, "Library/Keychains"); fs.mkdirSync(dir, {recursive: true});
  assert.equal(keychain("create-keychain", "-p", "", path.join(dir, "login.keychain")).status, 0);
  const active = keychain("default-keychain", "-d", "user");
  assert.equal(active.status, 0); assert.equal(path.dirname(fs.realpathSync(active.stdout.trim().replaceAll('"', ""))), dir);
  local.listen(0, "127.0.0.1"); await once(local, "listening");
  const base = "http://127.0.0.1:" + local.address().port + "/v1";
  const cli = path.join(home, "fixture-claude"); fs.copyFileSync(new URL("./budget-upstream.py", import.meta.url), cli); fs.chmodSync(cli, 0o700);
  desktop = spawn(binary, [], { cwd: home, env: {...env, AUBRIDGE_CLAUDE_BIN: cli}, stdio: "ignore" });
  const sessionFile = path.join(home, ".aubridge/gateway-session.json");
  let session;
  for (let n = 0; n < 150 && !session; n++) {
    assert.equal(desktop.exitCode, null, "desktop exited before writing the isolated session");
    try { session = JSON.parse(fs.readFileSync(sessionFile)); } catch { await delay(200); }
  }
  assert.ok(session); assert.equal(new URL(session.endpoint).hostname, "127.0.0.1");
  const provider = async id => {
    const r = await fetch(session.endpoint + "/admin/providers?sample=0", {headers: {Authorization: "Bearer " + session.admin_token}});
    assert.equal(r.status, 200); return (await r.json()).providers.find(p => p.id === id);
  };
  browser = await chromium.launch({channel: "chrome", headless: true});
  const ctx = await browser.newContext({locale: "zh-CN", viewport: {width: 1024, height: 768}});
  const origin = "http://tauri.localhost";
  await ctx.grantPermissions(["local-network-access"], {origin});
  await ctx.addInitScript(data => {
    window.__TAURI__ = {core: {invoke: async cmd => {
      if (cmd === "gateway_access") return data;
      throw Error("unsupported native command");
    }}};
  }, session);
  const page = await ctx.newPage(); page.setDefaultTimeout(12000);
  await page.route(origin + "/**", route => {
    const asset = new URL(route.request().url()).pathname;
    return asset === "/" || /^\/assets\/[\w.-]+$/.test(asset) ? route.fulfill({path:path.join(ui, asset === "/" ? "index.html" : asset)}) : route.abort();
  });
  const writes = [];
  let providerWrites = 0;
  page.on("request", r => {
    if (new URL(r.url()).pathname === "/admin/keys" && r.method() === "POST") writes.push(Boolean(r.postDataJSON().verify_replacement));
    if (new URL(r.url()).pathname === "/admin/providers" && r.method() === "POST") providerWrites++;
  });
  const shot = async name => { if (out) { record(); await page.screenshot({path: path.join(out, name + ".png")}); } };
  await page.goto(origin);
  await button(page, "模型源").click(); await button(page, "添加模型源").click(); await button(page, "OpenRouter").click();
  stage = "reject app credential before transport";
  const keyField = page.getByLabel("openrouter 的 API Key", {exact: true});
  await keyField.fill("abk1_" + "b".repeat(64));
  await page.getByRole("alert").filter({hasText: "这是 Aubridge 给聊天应用的访问凭据"}).waitFor();
  assert.ok(await button(page, "验证并保存").isDisabled()); assert.ok(await button(page, "保存").isDisabled());
  assert.deepEqual(writes, []); assert.equal((await provider("openrouter")).key_set, false);
  await shot("misplaced-key");
  stage = "failed first vendor verification and explicit save";
  await keyField.fill("offline-synthetic-vendor-key"); await button(page, "验证并保存").click();
  await page.getByRole("alert").filter({hasText: "无法连接厂商。本次未保存"}).waitFor();
  assert.deepEqual(writes, [true]); assert.equal((await provider("openrouter")).key_set, false);
  await shot("failed-verification");
  await button(page, "保存").click(); await page.getByText(/厂商 Key 已保存在系统钥匙串/).waitFor();
  assert.deepEqual(writes, [true, false]); assert.equal((await provider("openrouter")).key_source, "saved");
  report.first_vendor_key = { app_key_rejected_locally: true, first_verification: "blocked vendor network, key remained absent", explicit_save: "private macOS keychain", live_vendor_verified: false };
  record();
  await button(page, "返回厂商列表").click();
  for (const [index, test] of cases.entries()) {
    stage = test.protocol + " custom endpoint";
    if (index) await button(page, "添加模型源").click();
    await button(page, "手动添加自定义来源").click();
    const form = page.getByRole("form", {name: "添加模型源"});
    const id = "test-" + test.protocol;
    await form.getByLabel("源 ID", {exact: true}).fill(id);
    await form.getByLabel("来源类别", {exact: true}).selectOption("subscription");
    await form.getByLabel("模型 ID", {exact: true}).fill("source-test");
    await form.getByLabel("API Key", {exact: true}).fill("local-test-" + test.protocol);
    const address = form.getByLabel("上游地址", {exact: true});
    await address.fill(base + "/models");
    await button(form, "使用目录的基础地址").waitFor();
    assert.ok(await button(form, "保存模型源").isDisabled());
    await address.fill(base + test.suffix);
    assert.ok(await button(form, "保存模型源").isDisabled()); await button(form, "使用此基础地址和协议").click();
    assert.equal(await address.inputValue(), base);
    assert.equal(await form.getByLabel("上游协议", {exact: true}).inputValue(), test.protocol);
    assert.deepEqual(received.length, index);
    await button(form, "保存模型源").click();
    await page.getByRole("heading", {name: "管理模型源 · " + id, exact: true}).waitFor();
    assert.equal((await provider(id)).base, base);
    assert.equal(received.length, index);
    await button(page, "检测连接").click();
    await page.getByRole("status").filter({hasText: "成功 · source-test · HTTP 200"}).waitFor();
    assert.deepEqual(received[index], {path: "/v1" + test.suffix, authenticated: true, model: "source-test"});
    assert.equal(received.length, index + 1);
    report.custom_sources.push({protocol: test.protocol, ...received[index], requests_before_explicit_check: 0, verified_http: 200});
    await shot("checked-" + test.protocol);
    await button(page, "返回").click();
  }
  stage = "public custom source rejects app credential at creation and later key entry";
  await button(page, "添加模型源").click(); await button(page, "手动添加自定义来源").click();
  const form = page.getByRole("form", {name: "添加模型源"});
  const plausibleVendor = "https://provider.example.invalid/v1";
  const confirmAppKey = scope => scope.getByRole("checkbox", {name: /我确认该地址是我信任的 Aubridge 网关/});
  await form.getByLabel("源 ID", {exact: true}).fill("public-check");
  await form.getByLabel("上游地址", {exact: true}).fill(plausibleVendor);
  await form.getByLabel("来源类别", {exact: true}).selectOption("subscription");
  await form.getByLabel("模型 ID", {exact: true}).fill("source-test");
  const newKeyField = form.getByLabel("API Key", {exact: true});
  await newKeyField.fill(appKeyExample);
  await form.getByRole("alert").filter({hasText: plausibleVendor}).waitFor();
  assert.ok(await button(form, "保存模型源").isDisabled());
  await newKeyField.press("Enter");
  assert.equal(providerWrites, 3); assert.equal(await provider("public-check"), undefined);
  await confirmAppKey(form).check(); assert.ok(await button(form, "保存模型源").isEnabled());
  await form.getByLabel("上游地址", {exact: true}).fill(plausibleVendor + "/tenant");
  assert.equal(await confirmAppKey(form).isChecked(), false); assert.ok(await button(form, "保存模型源").isDisabled());
  await shot("public-custom-key-guard");
  await newKeyField.fill(""); await button(form, "保存模型源").click();
  await page.getByRole("heading", {name: "管理模型源 · public-check"}).waitFor();
  const existingKeyField = page.getByLabel("public-check 的 API Key", {exact: true});
  await existingKeyField.fill(appKeyExample);
  await page.getByRole("alert").filter({hasText: plausibleVendor + "/tenant"}).waitFor();
  assert.ok(await button(page, "保存").isDisabled()); await existingKeyField.press("Enter");
  assert.deepEqual(writes, [true, false]); assert.equal((await provider("public-check")).key_set, false);
  assert.equal(received.length, 3); await button(page, "返回").click();
  stage = "explicitly authorize the local chained gateway";
  await page.locator(".provider-row").filter({has: page.getByText("test-chat", {exact:true})}).getByRole("button", {name:"管理", exact:true}).click();
  await page.getByLabel("test-chat 的 API Key", {exact:true}).fill("Bearer " + appKeyExample);
  assert.ok(await button(page, "检查并替换").isDisabled());
  await confirmAppKey(page).check(); await button(page, "检查并替换").click();
  await button(page.getByRole("alertdialog"), "确认手动替换").click();
  await page.getByText(/厂商 Key 已保存在系统钥匙串/).waitFor();
  assert.equal(received.length, 3);
  chatKey = appKeyExample; await button(page, "检测连接").click();
  await page.getByRole("status").filter({hasText: "成功 · source-test · HTTP 200"}).waitFor();
  assert.deepEqual(received[3], {path:"/v1/chat/completions", authenticated:true, model:"source-test"});
  report.custom_app_key_guard = {public_create_blocked: true, public_existing_blocked: true, changed_address_requires_confirmation: true, unconfirmed_key_writes: 0, confirmed_loopback_check_http: 200, confirmed_loopback_received_expected_credential: true};
  stage = "model eligibility and recovery from upstream refusal";
  report.source_readiness = await runSourceReadiness({page, home, session, received, shot, setStage: name => { stage = name; }, setFixture: (secret, denied = false) => { chatKey = secret; denyAccess = denied; }});
  stage = "create source from just its address and credential";
  report.draft_source = await runDraftSource({page, base, session, provider, catalogReads, received, shot, slowReadStarted, finishSlowRead});
  stage = "recover source creation and filter saved sources";
  report.source_repair = await verifySourceRepair({page,base,provider,received,shot});
  report.passed = true; record(); console.log("PASS · first vendor key, private keychain and 3 custom protocol source checks");
} catch (error) {
  report.failed_stage = stage; record(); process.exitCode = 1;
  console.error(stage + " · " + String(error.message).split("\n").slice(0, 4).join(" ").replace(/abk1_[a-z0-9]+/gi, "[redacted]"));
} finally {
  await browser?.close().catch(() => {});
  if (desktop && desktop.exitCode === null && !desktop.signalCode) {
    const stopped = once(desktop, "exit"); desktop.kill("SIGTERM"); await stopped;
  }
  finishSlowRead();
  local.close();
  fs.rmSync(home, {recursive: true, force: true});
}
