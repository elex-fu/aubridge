import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";

// The desktop, HTTP router, adapters and SQLite ledger are real. The private
// HOME contains a deterministic subscription fixture and three inert binaries.
export async function verifyInstalledAgents({ start, btn, record, shot, until }) {
  const host = await start("installed-agents", home => {
    const bin = path.join(home, ".local/bin");
    fs.mkdirSync(bin, {recursive:true});
    for (const name of ["codex", "opencode", "gemini"]) {
      fs.writeFileSync(path.join(bin, name), '#!/bin/sh\ntouch "$HOME/unexpected-execution"\nexit 1\n', {mode:0o700});
    }
    fs.mkdirSync(path.join(home,".claude"));
    fs.writeFileSync(path.join(home,".claude/settings.json"), JSON.stringify({env:{KEEP:"original"}}));
  });
  const { page, home, admin, req, session } = host;
  const read = file => fs.readFileSync(path.join(home, file), "utf8");
  const exists = file => fs.existsSync(path.join(home, file));
  const rows = async () => (await admin("agents/installed")).agents;
  const find = async id => (await rows()).find(a => a.id === id);
  const click = async id => {
    const agent = await find(id);
    await btn(panel, agent.name).click();
    const result = page.waitForResponse(r => r.url().endsWith("/agents/"+id+"/connect") && r.request().method()==="POST");
    await btn(panel, "确认代理 " + agent.name).click();
    const response = await result;
    const body = await response.json();
    assert.equal(response.status(), 200, body.code);
    assert.equal(body.status,"connected");
    assert.ok(!JSON.stringify(body).includes("abk1_"));
    await panel.getByText(agent.name + " 代理已配置",{exact:true}).waitFor();
  };
  const panel = page.getByRole("region",{name:"本机 Agent"});
  const usage = page.getByRole("region",{name:"用量概览"});
  await page.setViewportSize({width:760,height:480});
  await admin("providers/claude-cli/pause",{paused:false});
  // The manual setup path must remain reachable on machines with no supported CLI.
  const empty = async route => route.fulfill({response:await route.fetch(), json:{agents:[]}});
  await page.route("**/admin/agents/installed",empty);
  await host.open();
  await page.getByText("未找到支持的 Agent 命令行工具").waitFor();
  await page.locator(".first-connection").waitFor();
  await page.unroute("**/admin/agents/installed",empty);
  await btn(page,"重新检测").click();
  await panel.getByText("已发现 4 个 Agent").waitFor();
  await btn(panel,"选择使用范围").click();
  const dialog = page.getByRole("dialog",{name:"选择使用范围"});
  await btn(dialog,"取消").click();
  assert.equal((await admin("client-connections")).connections.length,0);
  assert.equal((await req("/admin/agents/installed","invalid")).status,401);
  const initial = await rows();
  assert.ok(initial.every(a=>a.status==="new" && a.preview_id));
  const unapproved = initial.find(a=>a.id==="codex").preview_id;
  const denied = await req("/admin/agents/codex/connect",session.admin_token,
    {confirmed:true,preview_id:unapproved});
  assert.equal(denied.status,409);
  assert.equal((await denied.json()).code,"cost-intent-required");
  assert.equal((await req("/admin/agents/codex/connect",session.admin_token,
    {confirmed:false,preview_id:(await find("codex")).preview_id})).status,400);
  assert.ok(!exists(".codex/aubridge.config.toml") && !exists(".gemini/.env") && !exists(".config/opencode/opencode.json"));
  assert.deepEqual(JSON.parse(read(".claude/settings.json")),{env:{KEEP:"original"}});
  await btn(panel,"选择使用范围").click();
  await dialog.getByRole("radio",{name:"免费优先，可用我的订阅"}).check();
  await dialog.getByRole("checkbox",{name:/claude-cli/}).check();
  await btn(dialog,"保存费用选择").click();
  await btn(panel,"确认代理 Claude Code").waitFor();
  await shot(page,"agents-ready");
  assert.ok(await page.locator(".app-main").evaluate(m=>m.scrollWidth<=m.clientWidth+1 && m.scrollHeight<=m.clientHeight+1));
  assert.equal((await req("/admin/agents/codex/connect",session.admin_token,
    {confirmed:true,preview_id:unapproved})).status,409);
  const previous = (await find("claude-code")).preview_id;
  assert.ok(!await page.getByText(/等值|节省|定价/).first().isVisible());
  fs.writeFileSync(path.join(home,".claude/settings.json"), JSON.stringify({env:{KEEP:"later"}}));
  assert.equal((await req("/admin/agents/claude-code/connect",session.admin_token,
    {confirmed:true,preview_id:previous})).status,409);
  assert.deepEqual(JSON.parse(read(".claude/settings.json")),{env:{KEEP:"later"}});
  await btn(panel,"重新检测").click();
  await click("claude-code");
  assert.equal((await admin("client-connections")).connections.length,1);
  assert.ok(!exists(".codex/aubridge.config.toml"));
  const claude = JSON.parse(read(".claude/settings.json")).env;
  assert.equal(claude.KEEP,"later");
  assert.equal(claude.ANTHROPIC_BASE_URL,session.endpoint);
  assert.equal(host.count(),0);
  for(const id of ["opencode","gemini","codex"]) await click(id);
  assert.equal(host.count(),0);
  assert.ok(!exists("unexpected-execution"));
  const configFiles = [".claude/settings.json",".config/opencode/opencode.json",".gemini/.env",".codex/aubridge.config.toml"];
  const keys = configFiles.map(file => read(file).match(/abk1_[0-9a-f]{64}/)?.[0]);
  assert.ok(keys.every(Boolean) && new Set(keys).size===4);
  for (const key of keys) {
    assert.equal((await req("/v1/models",key)).status,200);
    assert.equal((await req("/admin/agents/installed",key)).status,401);
  }
  assert.equal(JSON.parse(read(".config/opencode/opencode.json")).model,"aubridge/aubridge");
  assert.ok(!exists(".codex/config.toml"));
  assert.ok((await find("codex")).launch_command.endsWith("--profile aubridge"));
  assert.ok((await rows()).every(a=>a.status==="connected" && !a.preview_id));
  assert.ok(!JSON.stringify(await rows()).includes("abk1_"));
  assert.equal((await admin("client-connections")).mode,"registered");
  assert.equal((await req("/v1/models","aubridge-codex")).status,401);
  assert.ok((await find("claude-code")).launch_command.endsWith("--model aubridge"));
  const response = await req("/v1/messages",keys[0],{
    model:"aubridge",messages:[{role:"user",content:"Reply HELLO."}],max_tokens:32,
  });
  assert.equal(response.status,200);
  assert.ok((await response.text()).includes("HELLO"));
  await until(async () => {
    await btn(usage,"刷新用量").click();
    return (await usage.locator("strong").allTextContents()).includes("100.0%");
  },"settled usage");
  const counts = await usage.locator("strong").allTextContents();
  record("usage", counts);
  assert.deepEqual(counts,["1","14","100.0%"],"usage totals " + counts.join(", "));
  assert.equal(host.count(),1);
  await shot(page,"agents-connected");
  const disconnect = async id => {
    const preview = await admin("agents/"+id+"/disconnect-preview");
    assert.equal(preview.blocked,false);
    await admin("agents/"+id+"/enable",{on:false,preview});
  };
  const clients = (await admin("client-connections")).connections;
  for (const id of ["codex","gemini","opencode","claude-code"]) await disconnect(id);
  assert.deepEqual(JSON.parse(read(configFiles[0])),{env:{KEEP:"later"}});
  assert.ok(configFiles.slice(1).every(f=>!exists(f)));
  const reconnect = await find("codex");
  assert.equal(reconnect.status,"reconnect");
  await admin("agents/codex/connect",{confirmed:true,preview_id:reconnect.preview_id});
  assert.equal((await req("/v1/models",keys[3])).status,401);
  const current = (await admin("client-connections")).connections;
  assert.equal(current.length,4);
  assert.equal(current.find(c=>c.kind==="codex").id, clients.find(c=>c.kind==="codex").id);
  const codex = current.find(c=>c.kind==="codex");
  await admin("client-connections/"+codex.id+"/disable",{expected_revision:codex.revision});
  assert.equal((await find("codex")).status,"review");
  assert.equal((await find("codex")).preview_id,null);
  record("installed_agents",{detected:4,distinct_keys:4,unconfirmed_writes:0,dispatches:1,reported_tokens:14,
    stale_preview_blocked:true,disconnect_restored:true,reconnect_retained_id:true,disabled_protected:true});
}

// Exercise detection only: neither a stalled scan nor a retry may configure an Agent.
export async function verifyInstalledAgentsRecovery({ start, btn, record, shot }) {
  const host = await start("installed-agents-recovery");
  await host.authorize();
  const { page, admin, home } = host;
  const errors = [];
  page.on("pageerror", error => errors.push(error.name));
  await page.addInitScript(() => {
    const original = window.fetch;
    window.agentScanMode = "hang";
    window.agentScanAborts = 0;
    window.agentScanAbortDelays = [];
    window.lateAgentScanReady = false;
    window.fetch = (input, init) => {
      const url = new URL(String(input), location.href);
      if (url.pathname !== "/admin/agents/installed" || window.agentScanMode === "normal") return original(input, init);
      const started = Date.now();
      const mode = window.agentScanMode;
      return new Promise((resolve, reject) => {
        const abort = () => {
          window.agentScanAborts++;
          window.agentScanAbortDelays.push(Date.now() - started);
          if (mode === "hang") reject(init.signal.reason);
        };
        if (init.signal.aborted) abort();
        else init.signal.addEventListener("abort", abort, { once: true });
        if (mode === "late") {
          // An old read that ignores cancellation must not clear a newer successful scan.
          window.lateAgentScanReady = true;
          window.releaseLateAgentScan = () => resolve(new Response(JSON.stringify({ agents: [] }), {
            status: 200, headers: { "Content-Type": "application/json" },
          }));
        }
      });
    };
  });
  await host.open();
  await page.getByText("正在检测本机 Agent…", { exact: false }).waitFor();
  await page.locator(".first-connection").waitFor();
  assert.equal(await btn(page, "连接其他应用").isDisabled(), false);
  await page.getByText("暂时无法检测本机 Agent，请重新检测。", { exact: false }).waitFor({ timeout: 12000 });
  assert.equal(await page.evaluate(() => window.agentScanAborts), 1);
  assert.equal(await btn(page, "重新检测").isDisabled(), false);
  assert.equal(await btn(page, "连接其他应用").isDisabled(), false);
  const expected = (await admin("agents/installed")).agents.filter(a => ["claude-code", "codex", "opencode", "gemini"].includes(a.id));
  assert.ok(expected.length > 0);
  const panel = page.getByRole("region", { name: "本机 Agent" });
  const found = panel.getByText("已发现 " + expected.length + " 个 Agent", { exact: true });
  const retryNormally = async () => {
    await page.evaluate(() => { window.agentScanMode = "normal"; });
    const loaded = page.waitForResponse(response => response.url().endsWith("/admin/agents/installed") && response.ok());
    await btn(page, "重新检测").click();
    await loaded;
    await found.waitFor();
    await panel.getByText(/当前为上次检测结果/).waitFor({ state: "hidden" });
  };
  await retryNormally();
  const first = expected.find(agent => agent.preview_id);
  assert.ok(first);
  await btn(panel, first.name).click();
  const confirm = btn(panel, "确认代理 " + first.name);
  await confirm.waitFor();
  assert.equal(await confirm.isDisabled(), false);
  await page.evaluate(() => { window.agentScanMode = "hang"; });
  await btn(panel, "重新检测").click();
  await panel.getByText(/正在重新检测，当前为上次检测结果/).waitFor();
  await found.waitFor();
  assert.equal(await confirm.isDisabled(), true);
  await panel.getByText(/检测失败，当前为上次检测结果/).waitFor({ timeout: 12000 });
  assert.equal(await btn(page, "连接其他应用").isDisabled(), false);
  assert.equal(await confirm.isDisabled(), true);
  await retryNormally();
  assert.equal(await confirm.isDisabled(), false);

  await page.evaluate(() => { window.agentScanMode = "late"; window.lateAgentScanReady = false; });
  await btn(panel, "重新检测").click();
  await page.waitForFunction(() => window.lateAgentScanReady);
  await retryNormally();
  await page.evaluate(async () => {
    window.releaseLateAgentScan();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await found.waitFor();
  assert.equal(await page.getByText("未找到支持的 Agent 命令行工具", { exact: false }).count(), 0);

  await page.evaluate(() => { window.agentScanMode = "late"; window.lateAgentScanReady = false; });
  await btn(panel, "重新检测").click();
  await page.waitForFunction(() => window.lateAgentScanReady);
  await btn(page.getByLabel("主导航"), "设置").click();
  await page.evaluate(() => { window.agentScanMode = "normal"; });
  await btn(page.getByLabel("主导航"), "应用").click();
  await found.waitFor();
  await page.evaluate(async () => {
    window.releaseLateAgentScan();
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  await found.waitFor();
  assert.equal((await admin("client-connections")).connections.length, 0);
  assert.equal(host.count(), 0);
  assert.equal(fs.existsSync(path.join(home, ".claude/settings.json")), false);
  assert.deepEqual(errors, []);
  await shot(page, "agents-scan-recovered");
  record("installed_agents_recovery", {
    initial_timeout_has_manual_setup: true, previous_scan_retained: true,
    retry_recovers: true, old_retry_and_unmounted_reads_ignored: true,
    configured_connections: 0, model_dispatches: 0, production_timeout_ms: 8000,
    observed_abort_delays_ms: await page.evaluate(() => window.agentScanAbortDelays),
  });
}
