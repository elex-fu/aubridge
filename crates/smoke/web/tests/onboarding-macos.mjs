// Run after building the UI and smoke. The only simulated desktop API supplies
// the temporary process's gateway_access. HTTP, Keychain, routing and SQLite are real.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

assert.equal(process.platform, "darwin");
const ui = process.env.AUBRIDGE_UI_DIST ?? fileURLToPath(new URL("../../ui/", import.meta.url));
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const binary = fs.realpathSync(process.env.AUBRIDGE_DESKTOP_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(repo, "target"), "debug/smoke"));
const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aub-onboarding-")));
const env = { HOME: home, CFFIXED_USER_HOME: home, PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "en_US.UTF-8", XDG_CONFIG_HOME: path.join(home, ".config"), XDG_DATA_HOME: path.join(home, ".local/share"),
  HTTPS_PROXY: "http://127.0.0.1:1", HTTP_PROXY: "http://127.0.0.1:1", NO_PROXY: "127.0.0.1,localhost" };
const security = args => spawnSync("/usr/bin/security", args, { env, encoding: "utf8" });
let app, browser, session;
async function until(fn, ms = 30000) {
  const end = Date.now() + ms;
  do { const value = await fn(); if (value) return value; await delay(200); } while (Date.now() < end);
  throw new Error("The expected state was not observed before timeout");
}
async function start() {
  app = spawn(binary, [], { env, cwd: home, stdio: "ignore" });
  const old = session?.admin_token;
  session = await until(() => {
    assert.equal(app.exitCode, null, "desktop exited during startup");
    try {
      const s = JSON.parse(fs.readFileSync(path.join(home, ".aubridge/gateway-session.json")));
      if (s.admin_token !== old && new URL(s.endpoint).hostname === "127.0.0.1") return s;
    } catch { /* Session publication is asynchronous. */ }
  });
}
async function stop() {
  if (app && app.exitCode == null && !app.signalCode) {
    const stopped = once(app, "exit"); app.kill("SIGTERM"); await stopped;
  }
}
const get = (route, key) => fetch(session.endpoint + route, { headers: { Authorization: "Bearer " + key }, signal: AbortSignal.timeout(10000) });
const admin = async route => { const r = await get("/admin/" + route, session.admin_token); assert.equal(r.status, 200); return r.json(); };

try {
  // security uses HOME for the user domain. Do not change an existing search
  // list or default. Only synthetic credentials go into this throwaway keychain.
  const initial = security(["list-keychains", "-d", "user"]);
  assert.ok(initial.status === 0 && initial.stdout.trim() === "" && security(["default-keychain", "-d", "user"]).status !== 0);
  const keydir = path.join(home, "Library/Keychains"); fs.mkdirSync(keydir, { recursive: true });
  assert.equal(security(["create-keychain", "-p", "", path.join(keydir, "login.keychain")]).status, 0);
  const selected = security(["default-keychain", "-d", "user"]);
  assert.ok(selected.status === 0 && path.dirname(fs.realpathSync(selected.stdout.trim().replaceAll('"', ""))) === keydir);
  const fixture=path.join(home,"test-cli");
  fs.copyFileSync(new URL("./budget-upstream.py",import.meta.url),fixture);fs.chmodSync(fixture,0o700);env.AUBRIDGE_CLAUDE_BIN=fixture;
  await start();
  browser = await chromium.launch({ channel: "chrome", headless: true });
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 800, height: 480 } });
  const origin = "http://tauri.localhost";
  await context.grantPermissions(["local-network-access"], { origin });
  await context.addInitScript(s => { window.__TAURI__ = { core: { invoke: async cmd => {
    if (cmd === "gateway_access") return s; throw new Error("unsupported native command");
  } } }; }, session);
  const page = await context.newPage(); page.setDefaultTimeout(12000);
  const evidence = process.env.AUBRIDGE_UI_EVIDENCE_DIR;
  async function capture(name) {
    if (!evidence) return;
    fs.mkdirSync(evidence, { recursive: true });
    await page.screenshot({ path: path.join(evidence, name + ".png") });
  }
  await page.route(origin + "/**", route => {
    const asset = new URL(route.request().url()).pathname;
    return asset === "/" || /^\/assets\/[\w.-]+$/.test(asset)
      ? route.fulfill({ path: path.join(ui, asset === "/" ? "index.html" : asset) }) : route.abort();
  });
  const button = (scope, name) => scope.getByRole("button", { name, exact: true });
  let inferencePosts = 0;
  page.on("request", r => { if (r.method() === "POST" && new URL(r.url()).pathname.startsWith("/v1/")) inferencePosts++; });
  await page.goto(origin);
  await button(page, "选择账号或厂商 Key").waitFor(); await capture("aubridge-home");
  await button(page, "选择账号或厂商 Key").click();
  await page.getByRole("searchbox").waitFor(); await capture("aubridge-add");
  await button(page.getByRole("region", { name: "我有订阅专用 Key" }), "Kimi Code").click();
  await page.getByText("Kimi Code 订阅专用 Key", { exact: true }).waitFor();
  await page.getByText(/开启额外用量后可能扣费/).waitFor();
  await button(page, "返回厂商列表").click();
  await page.getByRole("searchbox").fill("没有这个厂商");
  await page.getByText(/没有匹配的内置厂商/).waitFor();
  await button(page, "手动添加自定义来源").click(); await page.getByLabel("上游协议").waitFor();
  await button(page, "返回厂商列表").click(); await page.getByRole("searchbox").fill("OpenRouter");
  await button(page, "OpenRouter").click();
  await page.getByText(/刷新公开目录无需 Key/).waitFor();
  const vendor = page.getByLabel("openrouter 的 API Key");
  assert.equal(await vendor.getAttribute("type"), "password");
  await vendor.fill("synthetic-local-onboarding"); await button(page, "保存").click();
  await page.getByText(/厂商 Key 已保存在系统钥匙串/).waitFor();
  assert.equal(await vendor.inputValue(), "");
  assert.equal((await admin("providers?sample=0")).providers.find(p => p.id === "openrouter").key_source, "saved");
  console.log("Saved first key, checking replacement");
  await vendor.fill("rejected-replacement");await button(page,"检查并替换").click();
  const replacement=page.getByRole("alertdialog",{name:"替换厂商 Key"});
  await replacement.getByText(/目前没有已登记且启用的应用/).waitFor();
  await button(replacement,"验证通过后替换").click();
  await replacement.getByRole("alert").filter({hasText:/旧凭据保留/}).waitFor();
  assert.equal((await admin("providers?sample=0")).providers.find(p=>p.id==="openrouter").key_source,"saved");
  await button(replacement,"保留原 Key").click();assert.equal(await vendor.inputValue(),"");
  await button(page,"返回厂商列表").click();await page.getByRole("searchbox").fill("智谱");
  await button(page,"智谱 GLM").click();await button(page,"核对智谱官方价格").click();
  await page.getByText(/当前无法确认免费，这个模型不会用于/).waitFor();
  await button(page, "返回应用连接").click();
  console.log("Checked replacement and offline price proof");
  const sourceRow = () => page.locator(".provider-row").filter({ has: page.getByText("openrouter", { exact: true }) });
  // Present official response shapes with isolated historical timestamps.
  // Backend sampling, parsing, and credential scoping have separate loopback tests.
  const expiryPath = /\/admin\/providers(?:\?.*)?$/;
  const now = Math.floor(Date.now()/1000);
  let vendorState = "expiry";
  const showExpiry = async route => {
    if (route.request().method() !== "GET") return route.continue();
    const res = await route.fetch();
    const body = await res.json();
    const status = {
      checked_at: now, observed_at: now - 720, issue: null, stale: false,
      budget: {limit: 10, limit_remaining: vendorState === "no-expiry" ? 0.0001 : 4.5, limit_reset: "monthly",
        expires_at: vendorState === "expiry" ? now + 2*86400 : null,
        free_model_daily_requests: {limit: 50, remaining: 38}},
    };
    if (vendorState === "unreadable") Object.assign(status, {budget: null, observed_at: null, issue: "network", stale: true});
    body.openrouter_key_status = status;
    const model = "fixture/text:free";
    body.openrouter_catalog = {fetched_at:now-120,expires_at:now+86280,stale:false,issue:null,models:[{id:model,tools:false,context:4096}]};
    for (const row of body.providers) {
      if (row.id === "openrouter") {
        row.source_health.cost.confirmed_free_models = [model];
        row.source_health.cost.basis = "confirmed_free";
      } else if (row.id === "kimi-code") {
        row.source_health.credential.present = true;
        row.quota = {observed_at:now-600,checked_at:now,issue:"timeout",stale:true,revision:1,history_unavailable:false,
          windows:[{id:"5h",span_secs:18000,used_percent:25,resets_at:now+1800,observed_at:now-600,source:"api",stale:true}]};
      } else if (row.id === "zhipu") {
        row.source_health.credential.present = true;
        row.source_health.cost.price_evidence = {verified:false,checked_at:now-4200,expires_at:now-600,last_verified_at:now-4200,status:"expired",model:"glm-4.7-flash"};
      } else if (row.id === "modelscope") {
        row.source_health.credential.present = true;
        row.quota = {issue:"unsupported", observed_at:null};
      }
    }
    await route.fulfill({response:res,json:body});
  };
  await page.route(expiryPath,showExpiry);
  const notices = page.getByRole("region", {name:"需要处理的模型源"});
  const openNotice = (title, action) => notices.getByRole("listitem").filter({hasText:title}).getByRole("button", {name:action,exact:false});
  await page.reload();
  await notices.getByText("OpenRouter · Key 将在 7 天内到期",{exact:true}).waitFor();
  await notices.getByText("Kimi Code · 厂商额度暂不可读取",{exact:true}).waitFor();
  await notices.getByText("智谱 GLM · 免费价格依据已过期",{exact:true}).waitFor();
  assert.equal(await notices.getByText(/魔搭/).count(),0);
  await capture("source-attention");

  await openNotice("智谱 GLM","检查来源 智谱 GLM").click();
  const zhipuPrice = page.getByRole("region", {name:"智谱免费价格依据"});
  await zhipuPrice.getByText("免费价格依据已过期。请重新核对官方价格。",{exact:false}).waitFor();
  await zhipuPrice.getByText(/上次核对通过/).waitFor();
  await button(page,"返回应用概览").click();
  await openNotice("Kimi Code","查看额度 Kimi Code").click();
  await page.getByText(/额度查询超时.*保留上次有效读数/).waitFor();
  await page.getByText(/5h 窗口 · 已用 25\.0%/).waitFor();
  await button(page,"返回应用概览").click();
  await openNotice("OpenRouter","检查来源 OpenRouter").click();
  await page.getByText("已确认 1 个免费文本模型。",{exact:true}).waitFor();
  await page.getByText("查看已确认的模型",{exact:true}).click();
  await page.getByText("fixture/text:free",{exact:true}).waitFor();
  await button(page,"查看 Key 与额度").click();
  const keyFacts = page.getByRole("region", {name:"OpenRouter Key 与额度"});
  await keyFacts.getByText("剩余 38 / 50 次",{exact:true}).waitFor();
  await keyFacts.getByText("剩余 $4.5 · 上限 $10",{exact:true}).waitFor();
  await capture("openrouter-provider-facts");
  vendorState = "no-expiry";
  await button(keyFacts,"读取当前 Key 信息").click();
  await keyFacts.getByText("厂商未返回 Key 到期时间。",{exact:true}).waitFor();
  await keyFacts.getByText("剩余 $0.0001 · 上限 $10",{exact:true}).waitFor();
  await button(page,"返回应用概览").click();
  await notices.getByText("智谱 GLM · 免费价格依据已过期",{exact:true}).waitFor();
  await notices.getByText(/OpenRouter.*到期/).waitFor({state:"hidden"});

  vendorState = "unreadable";
  await page.reload();
  await openNotice("OpenRouter · Key 与额度暂不可读取","查看额度 OpenRouter").click();
  await keyFacts.getByText("尚无厂商读数。",{exact:true}).waitFor();
  assert.equal(await keyFacts.getByText(/\$0(?:\.00)?/).count(),0);
  assert.equal(inferencePosts,0,"viewing source reminders and refreshing key metadata must not call a model");
  await page.unroute(expiryPath,showExpiry);
  await button(page,"返回应用概览").click();
  await button(page,"模型源").click();
  console.log("Verified source guides, expiry, missing dates, stale quota and price evidence");
  await button(sourceRow(), "管理").click();
  await button(page, "暂停推理").click(); await button(page, "恢复推理").waitFor();
  await button(page, "应用").click(); await button(page, "检查已有来源").click();
  await button(sourceRow(), "管理").click(); await button(page, "恢复推理").click();
  await button(page, "暂停推理").waitFor(); await button(page, "返回应用连接").click();
  const d = page.getByRole("dialog");
  async function issue(name, first) {
    await button(page, "连接其他应用").click(); await d.getByRole("textbox", { name: "应用名称" }).fill(name);
    if (first) {
      assert.ok(await button(d, "创建应用访问凭据").isDisabled());
      await d.getByRole("radio", { name: "只用确认免费" }).check(); await button(d, "保存费用选择").click();
    }
    await d.getByText("当前没有能接收消息的模型", { exact: true }).waitFor();
    await button(d, "创建应用访问凭据").click();
    await d.getByText(/发消息前请先配好模型源|当前还不能发送消息/).waitFor();
    return readIssued();
  }
  async function readIssued() {
    const field = d.locator(".client-field").filter({ hasText: "应用访问凭据" }).locator("code");
    await field.waitFor(); assert.equal(await field.innerText(), "••••••••");
    for (const label of ["复制地址", "复制访问凭据", "复制模型"]) {
      assert.ok(await button(d,label).evaluate(el => {
        const body=el.closest(".modal-body").getBoundingClientRect(), rect=el.getBoundingClientRect();
        return rect.top >= body.top && rect.bottom <= body.bottom;
      }), label + " must be visible immediately after issuance");
    }
    await page.keyboard.press("Escape");
    const warning=page.getByRole("alertdialog",{name:"尚未确认填入应用"});
    await button(warning,"返回继续填写").click();
    await button(d,"关闭").click();await warning.waitFor();await page.keyboard.press("Escape");
    assert.equal(await field.innerText(), "••••••••");
    await capture("issued-visible-fields");
    const clientPicker = d.getByRole("combobox", { name: "要填写的客户端" });
    await clientPicker.selectOption("magpie");
    await d.getByText(/在「供应商」点「添加供应商」/).waitFor();
    await clientPicker.selectOption("cherry");
    await d.getByText(/将它选为默认助手模型/).waitFor();
    await clientPicker.selectOption("other");
    await d.getByText(/分别填入 Base URL、API Key 和模型 ID/).waitFor();
    assert.equal(await field.innerText(), "••••••••");
    await button(d, "检查本机凭据").click(); await d.getByText(/本机网关已接受这份凭据/).waitFor();
    await button(d, "显示凭据").click(); const key = await field.innerText(); assert.ok(key.startsWith("abk1_"));
    await button(d, "我已填入应用").click(); assert.ok(!(await d.innerText()).includes(key));
    await button(d, "关闭").click(); return key;
  }
  const a = await issue("本机应用 A", true), b = await issue("本机应用 B", false);
  assert.ok(a !== b); assert.equal(inferencePosts, 0);
  console.log("Issued two independent grants");
  const card = name => page.locator(".client-registry li").filter({ hasText: name });
  await button(card("本机应用 A"), "查看连接").click();
  await button(d, "换发访问凭据").click(); await button(d, "确认换发").click(); const fresh = await readIssued();
  await card("本机应用 A").getByText(/凭据已换发，请确认原应用/).waitFor();
  await button(card("本机应用 A"),"查看连接").click();
  await d.getByText("原应用连不上，怎么恢复？",{exact:true}).click();
  await d.getByText(/若端口已变化，只更新原应用中的地址/).waitFor();
  await button(d,"用量保护").click();
  const budget=d.getByRole("region",{name:"此应用的用量保护"});
  await button(budget,"设置用量保护").click(); await budget.getByLabel("每日请求次数上限").fill("0");
  await budget.getByLabel("每月 token 提醒值").fill("100");await budget.getByLabel("达到 token 提醒值后暂停新请求").check();
  await budget.getByLabel("每月 API 等值提醒（美元）").fill("0.00001");
  await button(budget,"保存用量保护").click();await budget.getByText(/已保存，只影响这个应用/).waitFor();
  await budget.getByText(/每月 API 等值提醒（美元） 0\.00001/).waitFor();
  await budget.getByText(/上限设为 0，周期重置后仍会暂停/).waitFor();await budget.scrollIntoViewIfNeeded();await capture("app-budget");
  await button(d,"关闭").click();await card("本机应用 A").getByText("本应用已达到请求次数上限",{exact:true}).waitFor();
  const chat=key=>fetch(session.endpoint+"/v1/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},body:JSON.stringify({model:"aubridge",messages:[{role:"user",content:"offline fixture"}]})});
  let denied=await chat(fresh);assert.equal(denied.status,429);assert.ok(Number(denied.headers.get("retry-after"))>0);
  const denial=(await denied.json()).error;assert.equal(denial.code,"client-call-limit");assert.match(denial.message,/查看连接与最近回执.*调整此应用上限/);
  const deniedId=denied.headers.get("x-aubridge-request-id");
  assert.ok(deniedId && denial.message.includes(deniedId));
  assert.equal((await chat(b)).status,403,"B must reach its separate free-price policy");
  await button(card("本机应用 A"),"查看连接").or(button(card("本机应用 A"),"查看连接与最近回执")).click();
  await button(d,"调用回执").click();
  const receipts=d.getByRole("region",{name:"应用调用回执"});
  const lookup=receipts.getByLabel("按请求 ID 查找"), title=receipts.getByRole("heading",{name:"本次调用",exact:true});
  await lookup.fill(deniedId);await button(receipts,"查找").click();await title.waitFor();
  await lookup.focus();await lookup.press("Enter");
  await until(()=>title.evaluate(node=>node===document.activeElement));
  await button(d,"用量保护").click();
  await button(budget,"设置用量保护").click();await budget.getByLabel("每日请求次数上限").fill("");await button(budget,"保存用量保护").click();
  await budget.getByText(/本机已解除这项限制/).waitFor();
  await button(budget,"观察原应用的新回执").click();
  await receipts.getByText(/正在等待这份连接的新回执/).waitFor();
  assert.equal(inferencePosts,0,"observing receipts must not send a model request");
  const other = await chat(b); assert.equal(other.status,403);
  const otherId=other.headers.get("x-aubridge-request-id"); assert.ok(otherId); await other.arrayBuffer();
  const status = async key => (await get("/v1/models", key)).status;
  assert.equal(await status(a), 401); assert.equal(await status(b), 200);
  // No paid fallback. A real request with no trusted free catalog must fail and
  // appear only on the card that issued this credential.
  const fail = await fetch(session.endpoint + "/v1/chat/completions", { method: "POST", headers: {
    Authorization: "Bearer " + fresh, "Content-Type": "application/json" },
    body: JSON.stringify({ model: "aubridge", messages: [{ role: "user", content: "offline fixture" }] }) });
  assert.equal(fail.status, 403);
  const failedId=fail.headers.get("x-aubridge-request-id");assert.ok(failedId);
  await receipts.getByRole("button",{name:new RegExp("新回执.*"+failedId)}).waitFor();
  assert.equal(await receipts.getByRole("button",{name:new RegExp(otherId)}).count(),0,"B's receipt cannot confirm A's recovery");
  await button(d,"关闭").click();
  await until(async () => {const reg=await admin("client-connections");const id=reg.connections.find(c=>c.name==="本机应用 A").id;
    return reg.latest_receipts?.[id]?.request_id===failedId && reg.latest_receipts[id].outcome==="cost-unconfirmed-free";});
  await button(page, "刷新连接状态").click();
  await card("本机应用 A").getByText(/最近回执.*缺少新鲜的可信免费价格依据/).waitFor();
  await button(card("本机应用 A"), "查看连接与最近回执").click();
  await d.getByText(/这次请求已到达本机网关/).waitFor();
  await button(d,"连接与 Key").click();
  await button(d, "单独停用此连接").click(); await button(d, "确认停用").click();
  await d.getByText("已停用", { exact: true }).waitFor(); await button(d, "关闭").click();
  assert.ok(!(await card("本机应用 B").innerText()).includes("本应用已达到请求次数上限"));
  await capture("aubridge-connections");
  assert.equal(await status(fresh), 401); assert.equal(await status(b), 200);
  await browser.close(); browser = null; await stop(); await start();
  assert.equal(await status(a), 401); assert.equal(await status(fresh), 401); assert.equal(await status(b), 200);
  const aId = (await admin("client-connections")).connections.find(c=>c.name==="本机应用 A").id;
  const persisted=await admin("client-connections/"+aId+"/budget");assert.equal(persisted.policy.monthly_tokens,100);assert.equal(persisted.policy.daily_calls,null);
  // This isolated executable emits fixed stream events. No real CLI, subscription,
  // vendor key or outside network is involved; all application admission is production code.
  async function set(route,body){const r=await fetch(session.endpoint+"/admin/"+route,{method:"POST",headers:{Authorization:"Bearer "+session.admin_token,"Content-Type":"application/json"},body:JSON.stringify(body)});assert.ok(r.ok,route+" "+r.status);return r.json();}
  await set("providers/claude-cli/pause",{paused:false});
  const src=(await admin("providers?sample=0")).providers.find(p=>p.id==="claude-cli");assert.ok(src.ready);
  await set("settings",{cost_intent:"free_then_subscription",subscription_authorizations:[{provider:"claude-cli",basis:"personal_channel",connection_identity:src.source_health.cost.connection_identity}]});
  const bId=(await admin("client-connections")).connections.find(c=>c.name==="本机应用 B").id;
  const bRoute="client-connections/"+bId+"/budget";
  await set(bRoute,{expected_revision:0,policy:{daily_tokens:15,stop_at_tokens:true}});
  const stream=()=>fetch(session.endpoint+"/v1/chat/completions",{method:"POST",headers:{Authorization:"Bearer "+b,"Content-Type":"application/json"},body:JSON.stringify({model:"sonnet",messages:[{role:"user",content:"offline budget test"}],stream:true})});
  fs.writeFileSync(path.join(home,"test-hold"),"1");
  const first=stream();await until(()=>fs.existsSync(path.join(home,"test-dispatches")),7000);
  const concurrent=await stream();assert.equal(concurrent.status,429);assert.equal((await concurrent.json()).error.code,"client-usage-pending");
  fs.unlinkSync(path.join(home,"test-hold"));const reply=await first;assert.equal(reply.status,200);const events=await reply.text();assert.match(events,/HELLO/);assert.ok(events.includes("[DONE]"));
  const used=await admin(bRoute);assert.equal(used.day.tokens,16);assert.equal(used.day.calls,1);assert.equal(used.block.code,"client-token-limit");
  const next=await stream();assert.equal(next.status,429);assert.equal((await next.json()).error.code,"client-token-limit");
  await set(bRoute,{expected_revision:1,policy:{daily_tokens:100,stop_at_tokens:true}});fs.writeFileSync(path.join(home,"test-no-usage"),"1");
  const incomplete=await stream();assert.equal(incomplete.status,200);await incomplete.text();
  const unknown=await admin(bRoute);assert.equal(unknown.day.incomplete,1);assert.equal(unknown.block.code,"client-usage-unknown");
  await stop();await start();const after=await stream();assert.equal(after.status,429);assert.equal((await after.json()).error.code,"client-usage-unknown");
  assert.equal(fs.readFileSync(path.join(home,"test-dispatches"),"utf8").trim().split("\n").length,2);
  console.log("PASS · controlled upstream stream (16 tokens), concurrent refusal, missing usage and restart · per-app caps, 429, isolation and persistence · rejected key replacement · missing Zhipu price proof · preset and isolated Keychain save · cost and zero-candidate guidance · local check without inference · per-app receipt · rotation, revocation and restart");
} finally {
  try { await browser?.close(); } finally {
    await stop(); fs.rmSync(home, { recursive: true, force: true });
  }
}
