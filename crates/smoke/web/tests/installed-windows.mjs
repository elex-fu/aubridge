// Runs the installed Tauri executable and the real Cherry Studio Windows client.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { chromium } from "playwright-core";

assert.equal(process.platform, "win32");
const exec = promisify(execFile);
const area = fs.realpathSync(process.env.AUBRIDGE_WINDOWS_TEST_DIR);
const evidence = fs.realpathSync(process.env.AUBRIDGE_UI_EVIDENCE_DIR);
const app = fs.realpathSync(process.env.AUBRIDGE_DESKTOP_BIN);
const picker = fileURLToPath(new URL("../../../../scripts/windows/file-dialog.ps1", import.meta.url));
const statusScript = fileURLToPath(new URL("../../../../scripts/windows/desktop-status.ps1", import.meta.url));
const webviewProfile = fileURLToPath(new URL("../../../../scripts/windows/webview-profile.ps1", import.meta.url));
const cherryUI = fileURLToPath(new URL("../../../../scripts/windows/cherry-chat.ps1", import.meta.url));
const children = [];
const chatFailures = [];
const pickerFailures = [];
const current = { backend: "installed WebView2", client: "Cherry Studio 2.2.7 x64", upstream: "offline CLI fixture" };
const button = (scope, name) => scope.getByRole("button", { name, exact: true });
let stage = "starting";

function record(key, value) {
  current[key] = value;
  fs.writeFileSync(path.join(evidence, "acceptance.json"), JSON.stringify(current, null, 2) + "\n");
}
function entering(label) {
  stage = label;
  console.log(label);
}
async function until(probe, description, timeout = 35000) {
  const end = Date.now() + timeout;
  do {
    const value = await probe();
    if (value) return value;
    await delay(200);
  } while (Date.now() < end);
  throw new Error("Timed out waiting for " + description);
}
async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const { port } = server.address();
  await new Promise(resolve => server.close(resolve));
  return port;
}
function startProcess(exe, args, env, cwd) {
  const child = spawn(exe, args, { env, cwd, stdio: "ignore", windowsHide: false });
  children.push(child);
  return child;
}
function windowsProfile(profile, shellFolders = ["Desktop", "Documents", "Downloads"]) {
  const env = {};
  for (const name of ["SystemRoot", "SystemDrive", "WINDIR", "COMSPEC", "PATH", "PATHEXT", "TEMP", "TMP",
    "ProgramFiles", "ProgramFiles(x86)", "ProgramData", "PUBLIC", "USERNAME", "USERDOMAIN", "OS", "PROCESSOR_ARCHITECTURE"]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  env.USERPROFILE = profile;
  env.APPDATA = path.join(profile, "AppData", "Roaming");
  env.LOCALAPPDATA = path.join(profile, "AppData", "Local");
  // A new Windows account has these shell folders before a native picker opens.
  for (const folder of [env.APPDATA, env.LOCALAPPDATA, ...shellFolders.map(name => path.join(profile, name))]) {
    fs.mkdirSync(folder, { recursive: true });
  }
  return env;
}
async function stop(child) {
  if (child.exitCode === null && !child.signalCode) {
    await exec("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }).catch(error => {
      if (child.exitCode === null && !child.signalCode) throw error;
    });
  }
}
async function attach(endpoint, match, child, timeout) {
  let lastError = "";
  const browser = await until(async () => {
    assert.equal(child.exitCode, null, "desktop exited before its webview was ready");
    const url = endpoint();
    if (!url) return null;
    try { return await chromium.connectOverCDP(url, { timeout: 10000 }); }
    catch (error) { lastError = String(error.message).split("\n")[0]; return null; }
  }, "desktop debugging endpoint", timeout).catch(error => {
    throw new Error(error.message + (lastError ? " (" + lastError + ")" : ""));
  });
  const page = await until(() => browser.contexts().flatMap(ctx => ctx.pages()).find(page => match(page.url())), "application window", timeout);
  page.setDefaultTimeout(20000);
  return { browser, page };
}
async function desktop(label) {
  const profile = path.join(area, label);
  const data = path.join(profile, ".aubridge");
  const provider = path.join(profile, ".claude");
  fs.mkdirSync(provider, { recursive: true });
  const webview = path.join(profile, "webview");
  fs.mkdirSync(webview);
  const port = await freePort();
  const args = "--remote-debugging-port=" + port + " --remote-debugging-address=127.0.0.1";
  const profileOptions = action => exec("powershell.exe", ["-NoProfile", "-File", webviewProfile, "-Action", action, "-Folder", webview, "-Port", String(port)]);
  try {
    await profileOptions("Set");
    return await openInstalledWindow({ label, data, profile, provider, webview, port, args });
  } finally {
    await profileOptions("Clear");
  }
}
async function openInstalledWindow({ label, data, profile, provider, webview, port, args }) {
  const child = startProcess(app, ["--edge-webview-switches=" + args], {
    // Windows Shell needs its Desktop. Exercise the application's Documents fallback when Downloads is absent.
    ...windowsProfile(profile, label === "target" ? ["Desktop", "Documents"] : undefined),
    AUBRIDGE_CLAUDE_BIN: process.env.AUBRIDGE_CLAUDE_BIN,
    CLAUDE_CONFIG_DIR: provider,
    WEBVIEW2_USER_DATA_FOLDER: webview,
    WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: args,
  }, profile);
  const sessionPath = path.join(data, "gateway-session.json");
  await until(() => {
    assert.equal(child.exitCode, null, "installed Aubridge exited before it published its gateway session");
    return fs.existsSync(sessionPath);
  }, "gateway session");
  const session = JSON.parse(fs.readFileSync(sessionPath, "utf8"));
  assert.equal(new URL(session.endpoint).hostname, "127.0.0.1");
  const request = (route, key, body) => fetch(session.endpoint + route, {
    headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
    ...(body == null ? {} : { method: "POST", body: JSON.stringify(body) }), signal: AbortSignal.timeout(15000),
  });
  const admin = async (route, body) => {
    const response = await request("/admin/" + route, session.admin_token, body);
    assert.ok(response.ok, route + " returned " + response.status);
    return response.json();
  };
  const build = await admin("build");
  assert.equal(build.git_revision, process.env.AUBRIDGE_WINDOWS_TEST_COMMIT);
  assert.equal(build.git_tree, process.env.AUBRIDGE_WINDOWS_TEST_TREE);
  assert.equal(build.pid, child.pid);
  assert.equal(build.source_verified, true);
  record(label + "_build", { commit: build.git_revision, tree: build.git_tree, installed_pid_matched: true, default_windows_data_dir: true });
  let view;
  try {
    view = await attach(() => "http://127.0.0.1:" + port, value => /^https?:\/\/tauri\.localhost(?:\/|$)/.test(value), child, 35000);
    await button(view.page, "连接其他应用").waitFor();
    assert.equal(await view.page.evaluate(async () => (await window.__TAURI__.core.invoke("gateway_access")).endpoint), session.endpoint);
  } catch (error) {
    const status = await exec("powershell.exe", ["-NoProfile", "-File", statusScript, "-OwnerPid", String(child.pid)], { timeout: 20000 });
    record(label + "_window", JSON.parse(status.stdout));
    throw error;
  }
  const { browser, page } = view;
  const counter = path.join(provider, "test-dispatches");
  return { page, browser, child, endpoint: session.endpoint, request, admin,
    dispatches: () => fs.existsSync(counter) ? fs.readFileSync(counter, "utf8").trim().split(/\r?\n/).length : 0 };
}
async function enableOfflineSource(host) {
  await button(host.page, "模型源").click();
  const row = host.page.locator(".provider-row").filter({ has: host.page.getByText("claude-cli", { exact: true }) });
  await button(row, "管理").click();
  const toggle = host.page.getByRole("button", { name: /^(启用 Claude CLI（待实机验证）|停用)$/ });
  await toggle.waitFor();
  if ((await toggle.innerText()).startsWith("启用")) await toggle.click();
  await host.page.getByText("登录凭据已就绪。", { exact: true }).waitFor();
  const providers = await host.admin("providers?sample=0");
  assert.equal(providers.providers.find(row => row.id === "claude-cli")?.ready, true, "offline source readiness");
  await button(host.page, "应用").click();
  await button(host.page, "连接其他应用").waitFor();
}
async function approveCost(dialog) {
  const subscriptions = dialog.getByRole("radio", { name: /免费优先/ });
  if (!await subscriptions.isVisible()) await button(dialog, "选择费用范围").click();
  await subscriptions.check();
  await dialog.getByRole("checkbox", { name: /允许使用我的专属订阅通道.*claude-cli/ }).check();
  await button(dialog, "保存费用选择").click();
}
async function readKey(dialog) {
  const field = dialog.locator(".client-field").filter({ hasText: "应用访问凭据" }).locator("code");
  await button(dialog, "检查本机凭据").click();
  await dialog.getByText(/本机网关已接受这份凭据/).waitFor();
  await button(dialog, "显示凭据").click();
  const secret = await field.innerText();
  assert.ok(secret.startsWith("abk1_"), "application credential was issued");
  await button(dialog, "我已填入应用").click();
  return secret;
}
async function editConnection(page, name) {
  const row = page.locator(".client-registry li").filter({ has: page.getByText(name, { exact: true }) });
  await row.getByRole("button", { name: /^查看连接/ }).click();
  return page.getByRole("dialog");
}
async function chatInCherry(label, host, key) {
  const dir = path.join(area, label);
  fs.mkdirSync(dir);
  const profile = path.join(dir, "profile");
  const child = startProcess(process.env.AUBRIDGE_CHERRY_EXE, [
    "--user-data-dir=" + profile, "--disable-gpu", "--force-renderer-accessibility", "--lang=en-US",
    "--proxy-server=http://127.0.0.1:1", "--proxy-bypass-list=localhost;127.0.0.1", "--disable-background-networking",
  ], windowsProfile(dir), dir);
  try {
    const interaction = exec("powershell.exe", ["-NoProfile", "-STA", "-File", cherryUI, "-OwnerPid", String(child.pid)], { timeout: 150000 });
    interaction.child.stdin.end(JSON.stringify({ endpoint: host.endpoint, key, screenshot: path.join(evidence, label + ".png") }));
    const { stdout } = await interaction;
    assert.equal(stdout.trim(), "HELLO", "the installed client displayed the expected chat reply");
    return true;
  } catch (error) {
    const status = await exec("powershell.exe", ["-NoProfile", "-File", statusScript, "-OwnerPid", String(child.pid)], { timeout: 20000 });
    record(label + "_window", JSON.parse(status.stdout));
    const reason = String(error.stderr || error.message).trim().split("\n")[0].replace(/abk1_[\w-]+/g, "[redacted]");
    record(label + "_failure", reason);
    chatFailures.push(label);
    return false;
  } finally { await stop(child); }
}
async function openBackup(page, task) {
  await button(page, "设置").click();
  await page.locator("#settings-category-backup").click();
  await button(page, task).click();
}
async function chooseFile(host, control, action, filename) {
  await button(host.page, control).click();
  const title = control === "选择保存位置…" ? "选择备份保存位置" : "选择要恢复的备份文件";
  const args = ["-NoProfile", "-STA", "-NonInteractive", "-File", picker, "-OwnerPid", String(host.child.pid), "-Title", title, "-Action", action];
  if (filename) args.push("-Filename", filename);
  await exec("powershell.exe", args, { timeout: 40000, windowsHide: true, env: { ...process.env, AUBRIDGE_PICKER_SAVE_TITLE: "选择备份保存位置" } });
}
async function selectBackupPath(host, control, field, filename, label) {
  try {
    await chooseFile(host, control, "Select", filename);
    await until(async () => {
      const value = await field.inputValue();
      return path.isAbsolute(value) && path.basename(value) === path.basename(filename);
    }, "native selection", 5000);
    return true;
  } catch (error) {
    const value = await field.inputValue();
    const reason = String(error.stderr || error.message).trim().split("\n")[0];
    record(label + "_picker_failure", { reason, returned_filename: path.basename(value), absolute: path.isAbsolute(value) });
    pickerFailures.push(label);
    const title = control === "选择保存位置…" ? "选择备份保存位置" : "选择要恢复的备份文件";
    if (error.stderr || await field.isDisabled()) {
      await exec("powershell.exe", ["-NoProfile", "-STA", "-File", picker, "-OwnerPid", String(host.child.pid), "-Title", title, "-Action", "Cancel"], { timeout: 30000 }).catch(() => {});
    }
    await field.fill(filename);
    return false;
  }
}
const message = { model: "aubridge", messages: [{ role: "user", content: "Reply HELLO." }], max_tokens: 24 };
const cap = 8;
const appName = "Cherry Studio Windows";
try {
  entering("Start installed Aubridge and connect Cherry Studio");
  const source = await desktop("source");
  entering("Enable the local test provider and issue the first app credential");
  await enableOfflineSource(source);
  const page = source.page;
  await button(page, "连接其他应用").click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("textbox", { name: "应用名称" }).fill(appName);
  await approveCost(dialog);
  await button(dialog, "创建应用访问凭据").click();
  const id = await dialog.locator("p").filter({ hasText: "连接 ID" }).locator("code").innerText();
  const oldKey = await readKey(dialog);
  await button(dialog, "用量保护").click();
  await button(dialog, "设置用量保护").click();
  await dialog.getByLabel("每日请求次数上限").fill(String(cap));
  await button(dialog, "保存用量保护").click();
  await dialog.getByText(/已保存，只影响这个应用/).waitFor();
  await button(dialog, "关闭").click();
  record("registered", { installed_webview: true, independent_app_key: true, daily_cap: cap });
  entering("Configure the source Windows Cherry Studio and send a message");
  const sourceChat = await chatInCherry("source-chat", source, oldKey);
  const history = "gateway?client_id=" + encodeURIComponent(id) + "&limit=20";
  const budget = "client-connections/" + encodeURIComponent(id) + "/budget";
  if (sourceChat) {
    await until(async () => (await source.admin(history)).requests.some(row => row.outcome === "ok"), "source receipt");
    const initial = await source.admin(budget);
    record("source_chat", { reply: "HELLO", accounted_calls: initial.day.calls, tokens: initial.day.tokens });
  }

  entering("Export via native Save dialog to a Windows drive path");
  const filename = "应用备份 Windows.json";
  const file = path.join(process.env.AUBRIDGE_WINDOWS_TRANSFER, filename);
  const unc = path.join(process.env.AUBRIDGE_WINDOWS_UNC, filename);
  await openBackup(page, "导出工作配置");
  const exportPath = page.getByLabel("导出文件的绝对路径");
  await chooseFile(source, "选择保存位置…", "Cancel");
  assert.equal(await exportPath.inputValue(), "");
  const nativeSave = await selectBackupPath(source, "选择保存位置…", exportPath, file, "save");
  await button(page, "预览导出内容").click();
  await button(page.getByRole("dialog", {name:"确认导出工作配置"}), "确认写入备份").click();
  await until(() => fs.existsSync(file), "exported archive");
  const raw = fs.readFileSync(file, "utf8");
  assert.equal(fs.readFileSync(unc, "utf8"), raw);
  const archive = JSON.parse(raw);
  assert.equal(archive.version, 2);
  const intent = archive.payload.manual_apps.find(app => app.id === id);
  assert.equal(intent.name, appName);
  assert.equal(intent.policy.daily_calls, cap);
  assert.ok(!raw.includes(oldKey));
  record("export", { version: 2, retained_limit: cap, native_save: nativeSave, cancel_preserved_field: true, drive_and_unc_read: true });

  entering("Preview and restore from a clean installation profile");
  const target = await desktop("target");
  const targetPage = target.page;
  assert.equal((await target.admin("client-connections")).connections.length, 0);
  await openBackup(targetPage, "从归档恢复");
  const importPath = targetPage.getByLabel("要恢复的归档绝对路径");
  await chooseFile(target, "选择备份文件…", "Cancel");
  assert.equal(await importPath.inputValue(), "");
  const nativeOpen = await selectBackupPath(target, "选择备份文件…", importPath, file, "open");
  await button(targetPage, "预览归档").click();
  const confirmation = targetPage.getByRole("dialog");
  await confirmation.getByText(id, { exact: true }).waitFor();
  await targetPage.screenshot({ path: path.join(evidence, "restore-preview.png") });
  await button(confirmation, "取消").click();
  assert.ok(!(await target.admin("work-config")).pending);
  entering("Restore the UNC archive and reissue the app credential");
  await importPath.fill(unc);
  await button(targetPage, "预览归档").click();
  await confirmation.getByText(id, { exact: true }).waitFor();
  await button(confirmation, "确认并暂存").click();
  await button(targetPage, "继续确认恢复来源").click();
  await button(targetPage, "一次应用已确认的工作配置").click();
  const pending = targetPage.getByRole("region", { name: "待重连的手工应用" });
  await pending.waitFor();
  assert.equal((await target.admin("client-connections")).connections.length, 0);
  assert.equal((await target.request("/v1/models", oldKey)).status, 401);
  assert.equal((await source.request("/v1/models", oldKey)).status, 200);
  await pending.locator("li").filter({ has: targetPage.getByText(id, { exact: true }) }).getByRole("button").click();
  const reissue = button(confirmation, "保留限额并签发新凭据");
  assert.ok(await reissue.isDisabled());
  await confirmation.getByRole("checkbox", { name: /我已核对原限额/ }).check();
  await reissue.click();
  const freshKey = await readKey(confirmation);
  assert.ok(freshKey !== oldKey);
  assert.equal((await target.request("/v1/models", freshKey)).status, 200);
  const restored = await target.admin(budget);
  assert.equal(restored.policy.daily_calls, cap);
  assert.equal(restored.day.calls, 0);
  record("restored", { native_open: nativeOpen, cancelled_preview: true, restored_using_unc: true, old_key_on_source: 200,
    old_key_on_target: 401, fresh_key_on_target: 200, preserved_id: true, new_counter: 0, daily_cap: cap });

  entering("Reconnect Cherry Studio and enforce the restored limit");
  await enableOfflineSource(target);
  const editor = await editConnection(targetPage, appName);
  await approveCost(editor);
  await until(async () => (await target.admin("settings")).cost_intent === "free_then_subscription", "new local cost authorization");
  await button(editor, "关闭").click();
  const restoredChat = await chatInCherry("restored-chat", target, freshKey);
  if (restoredChat) {
    await until(async () => (await target.admin(history)).requests.some(row => row.client_id === id && row.outcome === "ok"), "restored receipt");
    record("reconnected_chat", { reply: "HELLO" });
  }
  for (let attempt = 0; attempt <= cap; attempt++) {
    const response = await target.request("/v1/chat/completions", freshKey, message);
    await response.arrayBuffer();
    if (response.status === 429) break;
    assert.equal(response.status, 200);
  }
  const settled = await until(async () => {
    const value = await target.admin(budget);
    return value.day.calls === cap && !value.day.pending && value;
  }, "restored request cap");
  const dispatches = target.dispatches();
  assert.ok(dispatches > 0, "the test provider recorded successful calls");
  const denied = await target.request("/v1/chat/completions", freshKey, message);
  assert.equal(denied.status, 429);
  assert.equal((await denied.json()).error.code, "client-call-limit");
  assert.equal(target.dispatches(), dispatches);
  record("restored_limit", { settled_calls: settled.day.calls, cap_refusal: 429, denied_dispatches: 0 });
  if (chatFailures.length) throw new Error("Cherry Studio chat failed: " + chatFailures.join(", "));
  if (pickerFailures.length) throw new Error("Native file selection failed: " + pickerFailures.join(", "));
  record("passed", true);
} catch (error) {
  // No form values, request bodies, profiles or Playwright traces are persisted.
  const reason = String(error.message).split("\n").slice(0, 3).join(" ").replace(/abk1_[\w-]+/g, "[redacted]");
  record("failed_stage", stage);
  record("error", reason);
  console.error(stage + " · " + reason);
  process.exitCode = 1;
} finally {
  for (const child of children.reverse()) await stop(child).catch(() => {});
}
