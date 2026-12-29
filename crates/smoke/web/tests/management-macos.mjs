// Run against a built desktop with two disposable homes. Only gateway_access is bridged in Chrome.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {chromium} from "playwright-core";
import {checkExportedFile, checkReconnectProgress} from "./backup-workflows.mjs";
import { verifyAppLimitActions } from "./app-limit-actions.mjs";
import { verifyProtectionProfiles } from "./protection-profiles.mjs";
import { verifyClientControl } from "./client-control.mjs";
import { verifyPersonalWorkspace } from "./personal-workspace.mjs";
import { verifyInstalledAgents, verifyInstalledAgentsRecovery } from "./installed-agents.mjs";
import { verifyModelScopeRecovery } from "./model-scope-recovery.mjs";
import { verifyRegistryRecovery } from "./registry-recovery.mjs";
import { verifyBudgetReadRecovery } from "./budget-read-recovery.mjs";
import { verifyProxyHistoryRecovery } from "./proxy-history-recovery.mjs";
import { verifyProxyTestRecovery } from "./proxy-test-recovery.mjs";
import { verifyProxyRecovery } from "./proxy-recovery.mjs";
import { verifyAppModelAssistant } from "./app-model-assistant.mjs";
import { verifyModelEvidence } from "./model-evidence.mjs";
import { verifyVerificationRecovery } from "./verification-recovery.mjs";
import { verifyReceiptResilience } from "./receipt-resilience.mjs";
import { verifyReturningConnection } from "./returning-connection.mjs";
import { verifyReceiptExplanations } from "./receipt-explanations.mjs";
import { verifyModelIdentity } from "./model-identity.mjs";
import { verifyConnectionCheck } from "./connection-check.mjs";
import { verifyAppUsageHistory } from "./app-usage-history.mjs";
import { verifyConnectionExpiry } from "./connection-expiry.mjs";
import { verifyFirstCallProtection } from "./first-call-protection.mjs";
import { verifyNoIdRecovery } from "./no-id-recovery.mjs";
import { verifyInitialScopeAndPause } from "./initial-scope-pause.mjs";
import { verifyWeekBudgetActions } from "./week-budget-actions.mjs";
import { verifyReceiptSourceDiagnostics, verifyStreamProgress } from "./receipt-source-diagnostics.mjs";
import { verifyGrantHandoff } from "./grant-handoff.mjs";
import { verifyAppFailureReasons } from "./app-failure-reasons.mjs";
import { verifyLocalCalendarPresets } from "./local-calendar-presets.mjs";
import { verifyAppReceiptExports } from "./app-receipt-exports.mjs";
import { verifyLoginItem } from "./login-item.mjs";
import { verifyRestoreSelection } from "./restore-selection.mjs";
import { confirmExport, verifyExportSelection } from "./backup-export-selection.mjs";

assert.equal(process.platform,"darwin");
const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"aub-management-")));
const repo=fileURLToPath(new URL("../../../../",import.meta.url));
const ui=process.env.AUBRIDGE_UI_DIST ?? fileURLToPath(new URL("../../ui/",import.meta.url));
const binary=fs.realpathSync(process.env.AUBRIDGE_DESKTOP_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(repo,"target"),"debug/smoke"));
const out=process.env.AUBRIDGE_UI_EVIDENCE_DIR, report={}, processes=[];
const btn=(p,label)=>p.getByRole("button",{name:label,exact:true});
let browser,stage="prepare";
function record(name,value){report[name]=value;if(out){fs.mkdirSync(out,{recursive:true});fs.writeFileSync(path.join(out,"management-result.json"),JSON.stringify(report,null,2)+"\n");}}
async function until(fn,label){for(let n=0;n<120;n++){const x=await fn();if(x)return x;await delay(150);}throw Error("Timed out waiting for "+label);}
async function start(label, prepareHome){
  const home=path.join(root,label);fs.mkdirSync(home);fs.mkdirSync(path.join(home,"Downloads"));
  const env={HOME:home,CFFIXED_USER_HOME:home,LANG:"en_US.UTF-8",PATH:"/usr/bin:/bin:/usr/sbin:/sbin",XDG_CONFIG_HOME:path.join(home,".config"),XDG_DATA_HOME:path.join(home,".local/share"),HTTP_PROXY:"http://127.0.0.1:1",HTTPS_PROXY:"http://127.0.0.1:1",ALL_PROXY:"http://127.0.0.1:1",NO_PROXY:"127.0.0.1,localhost,::1"};
  const sec=(...a)=>spawnSync("/usr/bin/security",a,{env,encoding:"utf8"});
  const listed=sec("list-keychains","-d","user");assert.equal(listed.status,0);assert.equal(listed.stdout.trim(),"");assert.notEqual(sec("default-keychain","-d","user").status,0);
  const kd=path.join(home,"Library/Keychains");fs.mkdirSync(kd,{recursive:true});assert.equal(sec("create-keychain","-p","",path.join(kd,"login.keychain")).status,0);
  const current=sec("default-keychain","-d","user");assert.equal(current.status,0);assert.equal(path.dirname(fs.realpathSync(current.stdout.trim().replaceAll('"',""))),kd);
  const cli=path.join(home,"fixture-cli");fs.copyFileSync(new URL("./budget-upstream.py",import.meta.url),cli);fs.chmodSync(cli,0o700);
  await prepareHome?.(home);
  const proc=spawn(binary,[],{env:{...env,AUBRIDGE_CLAUDE_BIN:cli},cwd:home,stdio:"ignore"});processes.push(proc);
  const session=await until(()=>{assert.equal(proc.exitCode,null);try{return JSON.parse(fs.readFileSync(path.join(home,".aubridge/gateway-session.json")));}catch{return null;}},"private desktop");
  assert.equal(new URL(session.endpoint).hostname,"127.0.0.1");
  const req=(p,key,body)=>fetch(session.endpoint+p,{headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},...(body?{method:"POST",body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(14000)});
  const admin=async(p,body)=>{const r=await req("/admin/"+p,session.admin_token,body);assert.ok(r.ok,p+" HTTP "+r.status);return r.json();};
  const authorize=async()=>{await admin("providers/claude-cli/pause",{paused:false});const p=(await admin("providers?sample=0")).providers.find(x=>x.id==="claude-cli");assert.ok(p?.ready);await admin("settings",{cost_intent:"free_then_subscription",subscription_authorizations:[{provider:p.id,basis:"personal_channel",connection_identity:p.source_health.cost.connection_identity}]});};
  const ctx=await browser.newContext({locale:"zh-CN",viewport:{width:1050,height:800}}),origin="http://tauri.localhost";
  await ctx.grantPermissions(["local-network-access"],{origin});await ctx.addInitScript(s=>{window.__TAURI__={core:{invoke:async cmd=>{if(cmd==="gateway_access")return s;throw Error("unsupported native command");}}};},session);
  const page=await ctx.newPage();page.setDefaultTimeout(9000);
  await page.route(origin+"/**",r=>{const asset=new URL(r.request().url()).pathname;return asset==="/"||/^\/assets\/[\w.-]+$/.test(asset)?r.fulfill({path:path.join(ui,asset==="/"?"index.html":asset)}):r.abort();});
  const file=path.join(home,"test-dispatches");
  const close = async () => {
    await ctx.close();
    if (proc.exitCode === null && !proc.signalCode) {
      const stopped = once(proc, "exit");
      proc.kill("SIGTERM");
      await stopped;
    }
  };
  return {home,page,req,admin,authorize,session,close,open:()=>page.goto(origin),count:()=>fs.existsSync(file)?fs.readFileSync(file,"utf8").trim().split("\n").length:0};
}
const chat=(host,k,model)=>host.req("/v1/chat/completions",k,{model,messages:[{role:"user",content:"Reply HELLO."}],max_tokens:32});
// Each independent scenario owns its WebViews, browser contexts and gateways.
async function runIsolated(verify) {
  const hosts = [];
  const startHost = async (...options) => {
    const host = await start(...options);
    hosts.push(host);
    return host;
  };
  try {
    await verify({start:startHost, chat, btn, until, record, shot});
  } finally {
    await Promise.all(hosts.map(host => host.close()));
  }
}
async function shot(page,name){
  if (out) {
    fs.mkdirSync(out,{recursive:true});
    await page.screenshot({path:path.join(out,name+".png")});
  }
}
async function backup(page,action){await btn(page,"设置").click();await page.locator("#settings-category-backup").click();await btn(page,action).click();}
try {
  browser=await chromium.launch({channel:"chrome",headless:true,args:["--disable-background-networking","--disable-component-update"]});
  if (process.argv.includes("--agents-only")) {
    stage="automatic Agent discovery, confirmed configuration and local usage";
    await runIsolated(verifyInstalledAgents);
  } else if (process.argv.includes("--comparison-recovery-only")) {
    stage="connection check and protocol setup";
    await runIsolated(verifyConnectionCheck);
    await runIsolated(verifyPersonalWorkspace);
    await runComparisonRecoverySuites();
  } else if (process.argv.includes("--round2-only")) {
    stage="reopened connection instructions and receipt explanations";
    await runIsolated(verifyReturningConnection);
    await runIsolated(verifyReceiptExplanations);
  } else if (process.argv.includes("--stream-only")) {
    stage="wall clock stream progress and no replay after output";
    await runIsolated(verifyStreamProgress);
  } else if (process.argv.includes("--recovery-only")) {
    stage="recover app connection under original scope and budget";
    await runIsolated(verifyProxyRecovery);
  } else if (process.argv.includes("--receipt-resilience-only")) {
    stage="receipt failure recovery and bounded reads";
    await runIsolated(verifyReceiptResilience);
  } else if (process.argv.includes("--verification-recovery-only")) {
    stage="recover verification receipts after response loss";
    await runIsolated(verifyVerificationRecovery);
  } else if (process.argv.includes("--evidence-only")) {
    stage="model evidence, source changes and task samples";
    await runIsolated(verifyModelEvidence);
  } else if (process.argv.includes("--assistant-only")) {
    stage="application recommendations, verification and task measurement";
    await runIsolated(verifyAppModelAssistant);
    await runIsolated(verifyModelEvidence);
    await runIsolated(verifyVerificationRecovery);
    await runIsolated(verifyReceiptResilience);
  } else if (process.argv.includes("--models-only")) {
    stage="directory search, grouping and model evidence";
    await runIsolated(verifyModelIdentity);
  } else await runManagementSuites();
  async function runManagementSuites() {
    const controlOnly = process.argv.includes("--control-only");
    if (!process.argv.includes("--workspace-only") && !process.argv.includes("--profiles-only")) {
      stage="proactive usage, atomic profiles, guided diagnostics and Magpie configuration";
      await runIsolated(verifyClientControl);
      if (controlOnly) {
        stage="diagnose source attempts, cooldown, recovery and local limits";
        await runIsolated(verifyReceiptSourceDiagnostics);
      }
    }
    if (!controlOnly && !process.argv.includes("--workspace-only")) {
      stage="compact issuance, named profiles and atomic protection";
      await runIsolated(verifyProtectionProfiles);
    }
    if (!controlOnly && !process.argv.includes("--profiles-only")) {
      stage="guided setup, atomic protection, first receipt and compact app management";
      await runIsolated(verifyPersonalWorkspace);
      if (!process.argv.includes("--workspace-only")) {
        stage="directory search, grouping and model evidence";
        await runIsolated(verifyModelIdentity);
        stage="application recommendations, verification and task measurement";
        await runIsolated(verifyAppModelAssistant);
        await runIsolated(verifyModelEvidence);
        await runIsolated(verifyVerificationRecovery);
        await runIsolated(verifyReceiptResilience);
        stage="recover app connection under original scope and budget";
        await runIsolated(verifyProxyRecovery);
        await verifyManagement();
        await runComparisonRecoverySuites();
      }
    }
  }
} catch(error){
  record("failed_stage",stage);console.error("Failed during "+stage+" · "+String(error?.message).split("\n").slice(0,4).join(" ").replace(/abk1_[\da-f]+/gi,"[redacted]"));process.exitCode=1;
} finally {
  // Never publish a pass before browser shutdown, child exit and deletion
  // of the disposable homes have all completed.
  const failures=[];
  async function settle(label,operation){
    let timer;
    try {
      await Promise.race([operation,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error(label)),15000);
      })]);
    } catch { failures.push(label); }
    finally { clearTimeout(timer); }
  }
  if(browser) await settle("browser close",browser.close());
  for(const p of processes.reverse()) {
    if(p.exitCode!==null||p.signalCode)continue;
    const ended=once(p,"exit");
    p.kill("SIGTERM");
    await settle("desktop exit",ended);
    if(p.exitCode===null&&!p.signalCode){
      p.kill("SIGKILL");
      await settle("desktop forced exit",ended);
    }
  }
  if(processes.every(p=>p.exitCode!==null||p.signalCode)){
    fs.rmSync(root,{recursive:true,force:true,maxRetries:3});
  }
  const removed=!fs.existsSync(root);
  record("teardown",{removed,failures});
  if(!removed||failures.length){
    console.error("Management cleanup failed",failures);
    process.exit(1);
  }
  if(!process.exitCode)console.log("PASS · "+stage+" · disposable homes removed");
}
async function runComparisonRecoverySuites() {
  const cases = [
    ["model scope write recovery", verifyModelScopeRecovery],
    ["application registry recovery", verifyRegistryRecovery],
    ["budget read and write recovery", verifyBudgetReadRecovery],
    ["installed Agent detection recovery", verifyInstalledAgentsRecovery],
    ["global request history recovery", verifyProxyHistoryRecovery],
    ["proxy model test recovery", verifyProxyTestRecovery],
  ];
  for (const [name, verify] of cases) {
    stage = name;
    await runIsolated(verify);
  }
}
async function verifyManagement() {
  stage="preview and write a selected-app export";
  await runIsolated(verifyExportSelection);
  stage="preview destination conflicts and select apps for recovery";
  await runIsolated(verifyRestoreSelection);
  const src=await start("source"),dst=await start("target");await src.authorize();
  const grants=[];
  for(let i=0;i<12;i++)grants.push(await src.admin("client-connections",{id:"desk-test-"+String(i+1).padStart(2,"0"),name:["桌面问答","日常笔记","待停用设备","可归档设备"][i] ?? "历史应用 "+i}));
  const [A,B,C,D]=grants, id=g=>g.connection.id, k=g=>g.secret, budget=(h,g)=>h.admin("client-connections/"+id(g)+"/budget");
  const p=src.page,q=dst.page,d=p.getByRole("dialog"),e=q.getByRole("dialog");
  await src.open();await dst.open();await btn(p,"连接其他应用").waitFor();
  const card=(name)=>p.locator(".client-registry li").filter({has:p.getByText(name,{exact:true})});
  const edit=async(name)=>{await card(name).getByRole("button",{name:/^查看连接/}).click();await btn(d,"连接与 Key").click();await d.getByText("应用连接设置",{exact:true}).waitFor();};
  const close=async()=>{await btn(d,"关闭").click();await d.waitFor({state:"hidden"});};
  stage="model permissions and original credential";
  await edit("桌面问答");await btn(d,"费用与模型").click();await btn(d,"修改模型范围").click();await d.getByRole("radio",{name:"只允许选定的具体模型"}).check();await d.getByRole("checkbox",{name:"sonnet",exact:true}).check();await btn(d,"保存模型名单").click();await d.getByText("已保存此应用的模型范围。").waitFor();
  await btn(d,"用量保护").click();await btn(d,"设置用量保护").click();await d.getByLabel("每日请求次数上限").fill("1");await btn(d,"保存用量保护").click();await d.getByText(/已保存，只影响这个应用/).waitFor();await close();
  const models=async(h,key)=>(await (await h.req("/v1/models",key)).json()).data.map(x=>x.id);
  assert.deepEqual(await models(src,k(A)),["sonnet"]);assert.ok((await models(src,k(B))).includes("aubridge"));
  assert.deepEqual((await(await src.req("/v1beta/models",k(A))).json()).models.map(m=>m.name),["models/sonnet"]);
  const msgs=[{role:"user",content:"synthetic input"}],before=src.count();
  for(const [url,body] of [["/v1/chat/completions",{model:"aubridge",messages:msgs}],["/v1/responses",{model:"haiku",input:"synthetic input",stream:true,store:false}],["/v1/messages",{model:"haiku",max_tokens:16,messages:msgs}],["/v1beta/models/haiku:generateContent",{contents:[{parts:[{text:"test"}]}]}],["/v1/messages/count_tokens",{model:"haiku",messages:msgs}],["/v1beta/models/haiku:countTokens",{contents:[{parts:[{text:"test"}]}]}]]){
    const v=await src.req(url,k(A),body);assert.equal(v.status,403,url+" HTTP "+v.status);
  }
  assert.equal(src.count(),before);assert.equal((await budget(src,A)).day.calls,0);
  const allowed=await chat(src,k(A),"sonnet");assert.equal(allowed.status,200);assert.equal((await allowed.json()).choices[0].message.content,"HELLO");assert.equal((await chat(src,k(A),"sonnet")).status,429);assert.equal((await chat(src,k(B),"aubridge")).status,200);
  record("model_scope",{allowed:["sonnet"],denied_protocol_or_model_checks:6,denied_upstream_dispatches:0,first:200,next:429,independent:200});
  stage="organize active, disabled and same-name connections";
  await edit("日常笔记");await btn(d,"费用与模型").click();const localCost=d.getByRole("region",{name:"此应用的费用范围"});await localCost.getByRole("radio",{name:"仅使用确认免费的模型",exact:true}).check();await btn(localCost,"保存此应用费用范围").click();await d.getByText("此应用的费用范围已保存。").waitFor();await close();
  await edit("待停用设备");await btn(d,"单独停用此连接").click();await btn(d,"确认停用").click();await d.getByText(/历史回执仍可查阅/).waitFor();await close();assert.equal((await src.req("/v1/models",k(C))).status,401);
  await card("可归档设备").locator("summary").click();await btn(card("可归档设备"),"归档此连接").click();await card("可归档设备").waitFor({state:"hidden"});await p.getByLabel("显示范围").selectOption("archived");await card("可归档设备").waitFor();assert.equal((await src.req("/v1/models",k(D))).status,200);
  await p.getByLabel("显示范围").selectOption("current");await card("日常笔记").locator("summary").click();await btn(card("日常笔记"),"修改名称").click();await d.getByLabel("新名称").fill("桌面问答");await btn(d,"保存名称").click();await d.waitFor({state:"hidden"});
  await p.getByLabel("查找应用").fill("桌面问答");assert.equal(await card("桌面问答").count(),2);await p.getByLabel("查找应用").fill(id(B));assert.equal(await card("桌面问答").count(),1);
  assert.equal((await src.req("/v1/models",k(B))).status,200);assert.equal((await budget(src,B)).day.calls,1);
  await p.getByLabel("查找应用").fill("");await p.getByLabel("显示范围").selectOption("disabled");await card("待停用设备").waitFor();assert.equal(await p.locator(".client-registry li").count(),1);
  record("organize",{connections:12,duplicate_names:2,id_search_hits:1,rename_kept_original_key_and_usage:true,archived_still_authorized:200,disabled:401});
  stage="application usage and original receipt";
  const rangeResults = [];
  p.on("response", async response => {
    if (new URL(response.url()).pathname === "/admin/analytics" && response.ok()) {
      const report = await response.json().catch(() => null);
      if (report) rangeResults.push({pending:report.pending_settlement, rows:report.applications.length});
    }
  });
  await btn(p,"查看完整使用统计").click();await btn(p,"按应用").click();
  const rows=p.getByRole("row");const selected=rows.filter({has:p.getByText(id(A),{exact:true})});
  await selected.waitFor();
  if (rangeResults[0]?.pending && !rangeResults[0].rows) {
    await until(()=>rangeResults.length===2, "one automatic refresh after settlement");
    assert.equal(rangeResults[1].rows,2);
  }
  record("pending_usage_report",rangeResults.slice());
  await rows.filter({has:p.getByText(id(B),{exact:true})}).waitFor();await shot(p,"usage-by-app");
  await btn(selected,"查看应用请求").click();const panel=p.getByRole("region",{name:"此应用的范围回执"});
  const real=(await src.admin("gateway?client_id="+id(A)+"&limit=20")).requests.find(x=>x.outcome==="ok");assert.ok(real);
  await panel.getByRole("button",{name:new RegExp(real.request_id)}).click();await panel.getByText("本次用量",{exact:true}).waitFor();await panel.getByText(real.request_id,{exact:true}).waitFor();await shot(p,"usage-original-receipt");
  record("receipts",{separate_rows_for_same_name:true,opened_matching_request:true});
  stage="export then preview on empty target";
  const file=path.join(dst.home,"Downloads","management-config.json");
  await backup(p,"导出工作配置");
  const fieldOut=p.getByLabel("导出文件的绝对路径"),locked=path.join(src.home,"no-write");
  fs.mkdirSync(locked,{mode:0o500});
  try {
    await fieldOut.fill(path.join(locked,"backup.json"));await confirmExport(p);
    await p.getByRole("alert").filter({hasText:"请选择有写入权限的文件夹"}).first().waitFor();assert.equal(fs.existsSync(path.join(locked,"backup.json")),false);
  } finally {fs.chmodSync(locked,0o700);}
  await fieldOut.fill(file);await confirmExport(p);await until(()=>fs.existsSync(file),"archive");
  const raw=fs.readFileSync(file,"utf8"),data=JSON.parse(raw);assert.equal(data.version,2);assert.equal(data.payload.manual_apps.length,12);
  const alternate = path.join(dst.home,"Downloads","other-valid-backup.json");
  await dst.admin("work-config/export",{path:alternate});
  const sourceBeforeCheck = await src.admin("work-config");
  await checkExportedFile(p,file,alternate,record,shot);
  assert.deepEqual(await src.admin("work-config"),sourceBeforeCheck);
  await confirmExport(p);await p.getByRole("alert").filter({hasText:"原文件已保留"}).first().waitFor();assert.equal(fs.readFileSync(file,"utf8"),raw);
  const intent=g=>data.payload.manual_apps.find(app=>app.id===id(g));assert.equal(intent(A).policy.daily_calls,1);assert.deepEqual(intent(A).allowed_models,["sonnet"]);assert.ok(intent(B).free_only);assert.ok(intent(C).disabled);assert.ok(intent(D).archived);
  for(const secret of [...grants.map(k),src.session.admin_token,dst.session.admin_token])assert.ok(!raw.includes(secret));
  await backup(q,"从归档恢复");const field=q.getByLabel("要恢复的归档绝对路径");await field.fill("relative.json");assert.ok(await btn(q,"预览归档").isDisabled());
  await field.fill(path.join(dst.home,"absent.json"));await btn(q,"预览归档").click();await q.getByRole("alert").filter({hasText:"没有找到这份备份"}).first().waitFor();assert.ok(!(await dst.admin("work-config")).pending);await field.fill(file);
  record("file_errors",{unwritable_folder_explained:true,existing_backup_unchanged:true,missing_file_unchanged:true});
  await btn(q,"预览归档").click();await e.getByText(id(A),{exact:true}).waitFor();await shot(q,"restore-preview");await btn(e,"取消").click();assert.ok(!(await dst.admin("work-config")).pending);assert.equal((await dst.admin("client-connections")).connections.length,0);
  await btn(q,"预览归档").click();await btn(e,"确认并暂存").click();await btn(q,"继续确认恢复来源").click();await btn(q,"一次应用已确认的工作配置").click();
  const pending=q.getByRole("region",{name:"待重连的手工应用"});await pending.waitFor();assert.equal((await dst.admin("client-connections")).connections.length,0);
  const row=g=>pending.locator("li").filter({has:q.getByText(id(g),{exact:true})});assert.equal(await row(C).getByRole("button").count(),0);
  assert.match(await row(D).innerText(),/已归档/);await shot(q,"reconnect-list");
  record("restore_preview",{version:2,apps:12,exported_sample_credentials:0,cancel_unchanged:true,no_automatic_reissue:true,disabled_cannot_reissue:true,archived_preserved:true});
  stage="reissue with original cap and fresh counter";
  await row(A).getByRole("button").click();const sign=btn(e,"保留限额并签发新凭据");assert.ok(await sign.isDisabled());await e.getByRole("checkbox",{name:/我已核对原限额/}).check();await sign.click();stage="receive newly issued key";await btn(e,"显示凭据").click();
  const keyField=e.locator(".client-field").filter({hasText:"应用访问凭据"}).locator("code");
  const fresh=await keyField.innerText();assert.ok(fresh.startsWith("abk1_") && fresh!==k(A));
  stage="close issued key, observe same ID";await btn(e,"我已填入应用").click();await e.waitFor({state:"hidden"});await row(A).getByText(/本机已有同编号连接/).waitFor();
  await row(A).getByText(/请用当前凭据在原应用发一条消息/).waitFor();
  stage="verify original scope and cap";const initial=await budget(dst,A);assert.equal(initial.policy.daily_calls,1);assert.equal(initial.day.calls,0);assert.deepEqual(await models(dst,fresh),["sonnet"]);
  assert.equal((await dst.req("/v1/models",k(A))).status,401);assert.equal((await src.req("/v1/models",k(A))).status,200);
  const state=await dst.admin("work-config");assert.ok(state.needs_cost_confirmation);const dup=await dst.req("/admin/work-config/reconnect-app",dst.session.admin_token,{app_id:id(A),target_revision:state.target_revision,confirm_fresh_usage:true});assert.equal(dup.status,409);
  await dst.authorize();const startCalls=dst.count();const first=await chat(dst,fresh,"sonnet");assert.equal(first.status,200);assert.equal((await first.json()).choices[0].message.content,"HELLO");
  // The source/cost confirmation changed the destination config since the list was loaded.
  stage="recover from a stale confirmation and preserve the second app's free-only rule";
  await row(B).getByRole("button").click();await e.getByRole("checkbox",{name:/我已核对原限额/}).check();await btn(e,"保留限额并签发新凭据").click();
  await btn(e,"重新读取清单").click();await e.waitFor({state:"hidden"});assert.equal((await dst.admin("client-connections")).connections.length,1);
  await row(B).getByRole("button").click();assert.ok(await btn(e,"保留限额并签发新凭据").isDisabled());await e.getByRole("checkbox",{name:/我已核对原限额/}).check();await btn(e,"保留限额并签发新凭据").click();
  await btn(e,"显示凭据").click();const freeKey=await keyField.innerText();await btn(e,"关闭").click();
  await btn(q.getByRole("alertdialog"),"结束显示并关闭").click();await e.waitFor({state:"hidden"});
  assert.equal((await chat(dst,freeKey,"aubridge")).status,403);assert.equal(dst.count()-startCalls,1);assert.equal((await budget(dst,B)).day.calls,0);
  record("second_reconnection",{same_name_distinct_ids:true,stale_confirmation_issued_nothing:true,requires_new_confirmation:true,free_only_retained:true,paid_fallback_blocked:403,extra_dispatches:0});
  stage="refresh after the successful and rejected replies settle";
  await until(async () => {
    const receipts = (await dst.admin("client-connections")).latest_receipts;
    return receipts?.[id(A)]?.outcome === "ok" && receipts?.[id(B)] && receipts[id(B)].outcome !== "ok";
  }, "both destination receipts");
  await btn(pending,"刷新重连状态").click();
  await row(A).getByText(/最近一次请求成功/).waitFor();
  await row(B).getByText(/最近一次请求未成功/).waitFor();
  await shot(q,"reconnected-success");
  await checkReconnectProgress(pending,{success:id(A),failed:id(B),disabled:id(C)},record,shot,q);
  const next=await chat(dst,fresh,"sonnet");assert.equal(next.status,429);assert.ok(next.headers.get("retry-after"));assert.equal(dst.count()-startCalls,1);assert.equal((await budget(dst,A)).day.calls,1);assert.equal((await budget(src,A)).day.calls,1);
  record("reconnection",{same_id:true,changed_key:true,previous_key_on_target:401,previous_key_on_source:200,repeated_issue:409,restored_daily_limit:1,initial_calls:0,first_reply:"HELLO",next:429,target_dispatches:1,source_counter_unchanged:true,subscription_reauthorized_separately:true});
  stage="today shortcut and repair from the original 429 receipt";
  const deniedId=next.headers.get("x-aubridge-request-id");assert.ok(deniedId);
  await until(async()=>(await dst.admin("client-connections")).latest_receipts?.[id(A)]?.request_id===deniedId,"saved denial");
  await q.setViewportSize({width:800,height:480});await btn(q,"应用").click();
  const shortcut=btn(q,"按应用看用量");await shortcut.waitFor();
  const fits=loc=>loc.evaluate(el=>{const frame=el.closest(".app-main").getBoundingClientRect(),r=el.getBoundingClientRect();return r.top>=frame.top && r.bottom<=frame.bottom;});
  assert.ok(await fits(shortcut));await shortcut.click();
  assert.equal(await btn(q,"今日").getAttribute("aria-pressed"),"true");
  const appRow=q.getByRole("row").filter({has:q.getByText(id(A),{exact:true})});await appRow.waitFor();
  assert.ok(await fits(appRow));await shot(q,"today-shortcut");
  await btn(appRow,"查看应用请求").click();await q.getByRole("button",{name:new RegExp(deniedId)}).click();
  const repair=q.getByRole("region",{name:"本次限额处理"});
  await repair.getByText(/日限额周期还可用 0 次请求.*重置/).waitFor();await shot(q,"receipt-limit");
  await btn(repair,"调整此应用上限").click();await repair.getByLabel("每日请求次数上限").fill("2");
  await btn(repair,"保存用量保护").click();await btn(repair,"观察原应用的新回执").click();
  const live=q.getByRole("region",{name:"应用调用回执"});await live.getByText(/正在等待这份连接的新回执/).waitFor();
  assert.equal(dst.count()-startCalls,1,"observing a receipt does not send a request");
  const retried=await chat(dst,fresh,"sonnet");assert.equal(retried.status,200);const retryId=retried.headers.get("x-aubridge-request-id");
  assert.ok(retryId);assert.equal((await retried.json()).choices[0].message.content,"HELLO");
  await live.getByRole("button",{name:new RegExp("新回执.*"+retryId)}).waitFor();
  await live.getByText(/最近一次结果为「成功」/).waitFor();await shot(q,"receipt-recovered");
  assert.equal((await budget(dst,A)).day.calls,2);assert.equal((await budget(src,A)).policy.daily_calls,1);
  record("usage_shortcut_and_repair",{default_viewport:[800,480],today_visible:true,matched_denial:429,remaining_before:0,cap_after:2,original_app_reply:200,observing_dispatches:0});
  stage="local midnight while today's report stays open";
  await btn(q,"返回应用连接").click();
  const midnight=new Date();midnight.setHours(0,0,0,0);
  const beforeMidnight=new Date(midnight.getTime()-30000);
  const isoDay=date=>[date.getFullYear(),String(date.getMonth()+1).padStart(2,"0"),String(date.getDate()).padStart(2,"0")].join("-");
  await q.clock.install({time:beforeMidnight});await btn(q,"按应用看用量").click();
  const rangeStart=q.getByLabel("开始日期（包含）");
  assert.equal(await rangeStart.inputValue(),isoDay(beforeMidnight));
  await q.clock.fastForward(31000);
  await until(async()=>await rangeStart.inputValue()===isoDay(midnight),"today automatically rolled over");
  record("local_midnight",{new_local_date_selected:true,without_reopening:true});
  stage="login item approval, revocation and read recovery";
  await verifyLoginItem(p);
  record("login_item_ui",{first_install:true,approval:true,system_focus_refresh:true,read_retry:true});
  await Promise.all([src.close(),dst.close()]);
  stage="app limit actions";
  await runIsolated(verifyAppLimitActions);
  stage="diagnose original connection settings";
  await runIsolated(verifyConnectionCheck);
  stage="rank application usage and filter scoped receipts";
  await runIsolated(verifyAppUsageHistory);
  stage="temporary application credentials";
  await runIsolated(verifyConnectionExpiry);
  stage="protected initial issuance and error lookup";
  await runIsolated(verifyFirstCallProtection);
  stage="identify and check the app after a client error without a request ID";
  await runIsolated(verifyNoIdRecovery);
  stage="scope the first key, pause and continue with the same key";
  await runIsolated(verifyInitialScopeAndPause);
  stage="enforce weekly call and token budgets";
  await runIsolated(verifyWeekBudgetActions);
  stage="look up report aliases and export filtered application receipts";
  await runIsolated(verifyAppReceiptExports);
  stage="key rotation impact and independent protection copy";
  await runIsolated(verifyGrantHandoff);
  stage="source receipt diagnosis and support summary";
  await runIsolated(verifyReceiptSourceDiagnostics);
  stage="failure reason drilldown and CSV";
  await runIsolated(verifyAppFailureReasons);
  stage="local week and month presets";
  await runIsolated(verifyLocalCalendarPresets);
  stage="two desktops, management, app usage, limits, recovery and protected reconnection";
}
