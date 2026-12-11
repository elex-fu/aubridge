// Optional real-client acceptance. Provide a Cherry Studio.app, mounted or installed.
// Both applications get throwaway profiles. The only model is a local test executable.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright-core";

assert.equal(process.platform, "darwin");
const repo = fileURLToPath(new URL("../../../../", import.meta.url));
const binary = fs.realpathSync(process.env.AUBRIDGE_DESKTOP_BIN ?? path.join(process.env.CARGO_TARGET_DIR ?? path.join(repo, "target"), "debug/smoke"));
const cherryBundle = fs.realpathSync(process.env.CHERRY_STUDIO_APP ?? "/Applications/Cherry Studio.app");
execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", cherryBundle]);
const version = execFileSync("/usr/libexec/PlistBuddy", ["-c", "Print :CFBundleShortVersionString", path.join(cherryBundle,"Contents/Info.plist")], { encoding:"utf8" }).trim();
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "aub-cherry-acceptance-")));
const makeHome = name => {
  const home = path.join(root, name); fs.mkdirSync(home);
  return { HOME:home, CFFIXED_USER_HOME:home, PATH:"/usr/bin:/bin:/usr/sbin:/sbin", LANG:"en_US.UTF-8",
    XDG_CONFIG_HOME:path.join(home,"config"), XDG_DATA_HOME:path.join(home,"data"), XDG_CACHE_HOME:path.join(home,"cache"),
    XDG_STATE_HOME:path.join(home,"state"), HTTP_PROXY:"http://127.0.0.1:1", HTTPS_PROXY:"http://127.0.0.1:1", NO_PROXY:"localhost,127.0.0.1,::1" };
};
const a = makeHome("aub"), c = makeHome("cherry");
const report = {cherry_studio:version, upstream:"controlled local fixture", fresh_profiles:true};
const evidence = process.env.AUBRIDGE_UI_EVIDENCE_DIR;
const out = name => path.join(evidence, name);
const until = async (fn, desc, ms=25000) => {
  const end = Date.now()+ms;
  do { const value=await fn(); if(value) return value; await sleep(120); } while(Date.now()<end);
  throw Error("Timed out waiting for " + desc);
};
const read = file => fs.existsSync(file) && fs.readFileSync(file,"utf8");
const stop = async p => {
  if(!p || p.exitCode!==null || p.signalCode) return;
  const done=once(p,"exit"); p.kill();
  let timer;
  try { await Promise.race([done,new Promise(resolve=>{timer=setTimeout(resolve,4000)})]); }
  finally { clearTimeout(timer); }
  if(p.exitCode===null && !p.signalCode){p.kill("SIGKILL");await done;}
};
let aub,cherry,browser,step="starting applications";
try {
  if(evidence) fs.mkdirSync(evidence,{recursive:true});
  const sec=(...args)=>spawnSync("/usr/bin/security",args,{env:a,encoding:"utf8"});
  const listed=sec("list-keychains","-d","user");
  assert.equal(listed.status,0);assert.equal(listed.stdout.trim(),"");assert.notEqual(sec("default-keychain","-d","user").status,0);
  const kd=path.join(a.HOME,"Library/Keychains");fs.mkdirSync(kd,{recursive:true});
  assert.equal(sec("create-keychain","-p","",path.join(kd,"login.keychain")).status,0);
  const selected=sec("default-keychain","-d","user");assert.equal(selected.status,0);
  assert.equal(path.dirname(fs.realpathSync(selected.stdout.trim().replaceAll('"',""))),kd);
  const fixture=path.join(a.HOME,"test-cli");fs.copyFileSync(new URL("./budget-upstream.py",import.meta.url),fixture);fs.chmodSync(fixture,0o700);
  aub=spawn(binary,[],{env:{...a,AUBRIDGE_CLAUDE_BIN:fixture},cwd:a.HOME,stdio:"ignore"});
  const session=await until(()=>{assert.equal(aub.exitCode,null);const s=read(path.join(a.HOME,".aubridge/gateway-session.json"));return s && JSON.parse(s)},"Aubridge");
  assert.equal(new URL(session.endpoint).hostname,"127.0.0.1");
  const request=(route,key,body)=>fetch(session.endpoint+route,{headers:{Authorization:"Bearer "+key,"Content-Type":"application/json"},...(body?{method:"POST",body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(12000)});
  const admin=async(route,body)=>{const r=await request("/admin/"+route,session.admin_token,body);assert.ok(r.ok,route+" HTTP "+r.status);return r.json()};
  await admin("providers/claude-cli/pause",{paused:false});
  const providers=(await admin("providers?sample=0")).providers;
  const provider=providers.find(p=>p.id==="claude-cli");assert.ok(provider?.ready);
  await admin("settings",{cost_intent:"free_then_subscription",subscription_authorizations:[{provider:provider.id,basis:"personal_channel",connection_identity:provider.source_health.cost.connection_identity}]});
  assert.deepEqual([...new Set((await admin("routing/preview?model=aubridge&client_access=registered")).candidates.map(row=>row.id))],["claude-cli"]);
  const id="cherry-desktop-test",grant=await admin("client-connections",{id,name:"Cherry Studio"});
  const other=await admin("client-connections",{id:"independent-test",name:"Independent application"});
  const budget="client-connections/"+id+"/budget", history=()=>admin("gateway?client_id="+id+"&limit=20");
  const profile=path.join(c.HOME,"profile");
  cherry=spawn(path.join(cherryBundle,"Contents/MacOS/Cherry Studio"),["--user-data-dir="+profile,"--remote-debugging-port=0","--remote-debugging-address=127.0.0.1","--lang=en-US","--proxy-server=http://127.0.0.1:1","--proxy-bypass-list=localhost;127.0.0.1","--disable-background-networking"],{env:c,cwd:c.HOME,stdio:"ignore"});
  const port=await until(()=>{assert.equal(cherry.exitCode,null);return read(path.join(profile,"DevToolsActivePort"))?.split?.("\n")[0]},"Cherry Studio");
  assert.match(port,/^\d+$/);browser=await chromium.connectOverCDP("http://127.0.0.1:"+port);
  const page=await until(()=>browser.contexts().flatMap(x=>x.pages()).find(p=>p.url().includes("/windows/main/")),"main window");
  page.setDefaultTimeout(12000);
  const btn=(label,scope=page)=>scope.getByRole("button",{name:label,exact:true});
  const capture=async name=>{if(evidence) await page.screenshot({path:out(name+".png")})};
  step="setting up the provider";
  await btn("Set up another provider").click();await btn("Add Provider").click();
  const form=page.getByRole("dialog",{name:"Add Custom Provider"});
  await form.getByRole("textbox",{name:"Provider Name"}).fill("Aubridge Local");
  await form.getByRole("textbox",{name:"API Key"}).fill(grant.secret);
  await form.getByRole("textbox",{name:"OpenAI"}).fill(session.endpoint+"/v1");
  await form.getByRole("button",{name:/^(Add|Save|Confirm|Create)$/}).last().click();
  await page.getByRole("checkbox",{name:"Select Aubridge",exact:true}).click();
  await btn("Add selected models").click();await btn("Done").click();
  await btn("Next").click();
  for (let n=0;n<3 && !await btn("Get Started").isEnabled();n++) {
    await btn("Select a model").first().click();await page.getByRole("option",{name:"A Aubridge",exact:true}).click();
  }
  await btn("Get Started").click();await btn("Chat").last().click();
  await btn("Selected models").waitFor();assert.match(await btn("Selected models").innerText(),/Aubridge/i);
  report.ui_provider_setup_and_model_verified=true;
  const chat=async text=>{await page.locator('[contenteditable="true"]:visible').last().fill(text);await btn("Send").click()};
  const messages=page.getByRole("region",{name:"Messages"});
  step="checking the first chat reply";
  const before=(await admin(budget)).day;
  const dispatches=()=>read(path.join(a.HOME,"test-dispatches"))?.trim?.().split("\n").length ?? 0;
  await chat("Reply with the single English greeting in uppercase.");
  await messages.getByText("HELLO",{exact:true}).first().waitFor();
  // A client may submit a background title request. Wait for a settled sample.
  let last=-1,stable=0;
  const accounted=await until(async()=>{const w=(await admin(budget)).day;
    stable=w.calls===last && !w.pending ? stable+1:0;last=w.calls;
    return w.calls>before.calls && w.tokens===w.calls*16 && stable>=8 && w}, "settled usage");
  report.ui_chat_reply="HELLO";report.cherry_before_first_user_chat={calls:before.calls};
  report.after_first_user_chat={calls:accounted.calls,tokens:accounted.tokens};await capture("cherry-chat");
  // Match the app report and scoped receipts without inferring the client's background purpose.
  step="checking application analytics against the original receipts";
  const localDate=d=>[d.getFullYear(),String(d.getMonth()+1).padStart(2,"0"),String(d.getDate()).padStart(2,"0")].join("-");
  const today=new Date(),tomorrow=new Date(today);tomorrow.setDate(today.getDate()+1);
  const range=new URLSearchParams({start:localDate(today),end:localDate(tomorrow)});
  const summary=await until(async()=>{
    const report=await admin("analytics?"+range);
    const app=report.applications?.find(x=>x.id===id);
    return app?.ok===accounted.calls && app;
  },"per-application decision receipts");
  const decisions=(await admin("gateway?limit=20&client_id="+id+"&"+range)).requests;
  assert.equal(summary.requests,decisions.length);assert.equal(summary.name,"Cherry Studio");
  assert.ok(decisions.every(d=>d.client_id===id));assert.equal(new Set(decisions.map(d=>d.request_id)).size,summary.requests);
  report.application_analytics={receipts:summary.requests,successful:summary.ok,matched_scoped_ids:true,unknown_purpose:decisions.filter(d=>d.purpose==null).length};
  step="checking the capped chat";
  const current=await admin(budget);await admin(budget,{expected_revision:current.revision,policy:{...current.policy,daily_calls:current.day.calls}});
  const oldDispatches=dispatches(),seen=new Set((await history()).requests.map(r=>r.request_id));
  await chat("Test the configured daily limit.");
  const denial=await until(async()=>(await history()).requests.find(r=>r.client_id===id && !seen.has(r.request_id) && r.outcome==="client-call-limit"),"scoped denial");
  await messages.getByText(/此应用的用量保护/).first().waitFor();await capture("cherry-limit");
  const saved=(await admin(budget)).day;
  assert.equal(dispatches(),oldDispatches);assert.equal(saved.calls,accounted.calls);assert.equal(saved.tokens,accounted.tokens);
  report.rejected_next_message={client_reported_recovery_path:true,scoped_reason:denial.outcome,no_new_dispatch:true,calls:saved.calls,tokens:saved.tokens};
  step="checking independent revocation";
  const row=(await admin("client-connections")).connections.find(r=>r.id===id);
  await admin("client-connections/"+id+"/disable",{expected_revision:row.revision});
  const aStatus=(await request("/v1/models",grant.secret)).status,bStatus=(await request("/v1/models",other.secret)).status;
  assert.equal(aStatus,401);assert.equal(bStatus,200);
  report.after_disabling_cherry={cherry_models_http:aStatus,other_models_http:bStatus};
  if(evidence) fs.writeFileSync(out("cherry-result.json"),JSON.stringify(report,null,2)+"\n");
  console.log("PASS · Cherry Studio "+version+" · setup, chat, quota refusal with recovery, ledger and isolated revocation");
} catch(error) {
  // Playwright action traces may contain a filled credential. Never include them in evidence.
  console.error("Cherry Studio acceptance failed while "+step+": "+String(error?.message).split("\n")[0].replace(/abk1_[\da-f]+/gi,"[redacted]"));process.exitCode=1;
} finally {
  await browser?.close().catch(()=>{});await stop(cherry);await stop(aub);fs.rmSync(root,{recursive:true,force:true});
}
