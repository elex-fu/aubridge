// Run against a built desktop. AUBRIDGE_DESKTOP_BIN and AUBRIDGE_UI_DIST override the build paths.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {spawn,spawnSync} from "node:child_process";
import {once} from "node:events";
import {fileURLToPath} from "node:url";
import {setTimeout as delay} from "node:timers/promises";
import {createHash} from "node:crypto";
import {chromium} from "playwright-core";

assert.equal(process.platform,"darwin");
const repo = fileURLToPath(new URL("../../../../",import.meta.url));
const target = process.env.CARGO_TARGET_DIR ?? path.join(repo,"target");
const binary = fs.realpathSync(process.env.AUBRIDGE_DESKTOP_BIN ?? path.join(target,"debug/smoke"));
const ui = process.env.AUBRIDGE_UI_DIST ?? fileURLToPath(new URL("../../ui/",import.meta.url));
const out = process.env.AUBRIDGE_UI_EVIDENCE_DIR;
const baseline = process.argv.includes("--baseline");
const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),"aub-backup-receipt-")));
const hashFile = file => createHash("sha256").update(fs.readFileSync(file)).digest("hex");
const asset = fs.readFileSync(path.join(ui,"index.html"),"utf8").match(/src="(\/assets\/[^"]+\.js)"/)[1];
const report = {baseline,binary_sha256:hashFile(binary),ui_asset:asset,ui_sha256:hashFile(path.join(ui,asset))};
const children = new Set();
let browser;
const button = (scope,name) => scope.getByRole("button",{name,exact:true});
if (out) fs.mkdirSync(out,{recursive:true});
const record = () => {if(out) fs.writeFileSync(path.join(out,"backup-receipt.json"),JSON.stringify(report,null,2)+"\n");};
async function shot(page,name) {if(out) await page.screenshot({path:path.join(out,name+".png")});}
async function until(fn,label) {
  const end = Date.now()+18000;
  while(Date.now()<end) {const value=await fn(); if(value)return value; await delay(150);}
  throw Error("Timed out waiting for "+label);
}
function prepare(name) {
  const home = path.join(root,name); fs.mkdirSync(home); fs.mkdirSync(path.join(home,"Downloads"));
  const env = {HOME:home,CFFIXED_USER_HOME:home,LANG:"en_US.UTF-8",PATH:"/usr/bin:/bin:/usr/sbin:/sbin",
    XDG_CONFIG_HOME:path.join(home,"config"),XDG_DATA_HOME:path.join(home,"data"),
    HTTP_PROXY:"http://127.0.0.1:1",HTTPS_PROXY:"http://127.0.0.1:1",NO_PROXY:"localhost,127.0.0.1"};
  const sec = (...args) => spawnSync("/usr/bin/security",args,{env,encoding:"utf8"});
  const listed = sec("list-keychains","-d","user"); assert.equal(listed.status,0); assert.equal(listed.stdout.trim(),"");
  assert.notEqual(sec("default-keychain","-d","user").status,0);
  const kd = path.join(home,"Library/Keychains"); fs.mkdirSync(kd,{recursive:true});
  assert.equal(sec("create-keychain","-p","",path.join(kd,"login.keychain")).status,0);
  const selected = sec("default-keychain","-d","user"); assert.equal(selected.status,0);
  assert.equal(path.dirname(fs.realpathSync(selected.stdout.trim().replaceAll('"',""))),kd);
  return {home,env};
}
async function start(profile) {
  const proc = spawn(binary,[],{env:profile.env,cwd:profile.home,stdio:"ignore"}); children.add(proc);
  const session = await until(async()=>{
    assert.equal(proc.exitCode,null);
    try {
      const s = JSON.parse(fs.readFileSync(path.join(profile.home,".aubridge/gateway-session.json")));
      assert.equal(new URL(s.endpoint).hostname,"127.0.0.1");
      const r = await fetch(s.endpoint+"/admin/build",{headers:{Authorization:"Bearer "+s.admin_token},signal:AbortSignal.timeout(1500)});
      return r.ok && (await r.json()).pid===proc.pid ? s : null;
    } catch {return null;}
  },"new gateway with owned process ID");
  const admin = async(route,body) => {
    const res = await fetch(session.endpoint+"/admin/"+route,{headers:{Authorization:"Bearer "+session.admin_token,"Content-Type":"application/json"},
      ...(body?{method:"POST",body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(12000)});
    assert.ok(res.ok,route+" HTTP "+res.status); return res.json();
  };
  const ctx = await browser.newContext({locale:"zh-CN",viewport:{width:1050,height:860}});
  const origin="http://tauri.localhost"; await ctx.grantPermissions(["local-network-access"],{origin});
  await ctx.addInitScript(s=>{window.__TAURI__={core:{invoke:async cmd=>{if(cmd==="gateway_access")return s; throw Error("unsupported native command");}}};},session);
  const p=await ctx.newPage(); p.setDefaultTimeout(9500);
  await p.route(origin+"/**",route=>{
    const asset=new URL(route.request().url()).pathname;
    return asset==="/"||/^\/assets\/[\w.-]+$/.test(asset)?route.fulfill({path:path.join(ui,asset==="/"?"index.html":asset)}):route.abort();
  });
  await p.goto(origin); await button(p,"设置").click(); await p.locator("#settings-category-backup").click();
  await until(()=>button(p,"从归档恢复").isEnabled(),"backup status loaded"); return {p,ctx,proc,admin};
}
async function stop(proc) {
  if(proc.exitCode!==null||proc.signalCode) return;
  const ended=once(proc,"exit"); proc.kill("SIGTERM");
  let timer;
  try{await Promise.race([ended,new Promise(resolve=>{timer=setTimeout(resolve,6000);})]);}
  finally{clearTimeout(timer);}
  if(proc.exitCode===null&&!proc.signalCode){proc.kill("SIGKILL"); await ended;}
  children.delete(proc);
}
async function chooseForPreview(page,file) {
  await page.getByLabel("要恢复的归档绝对路径").fill(file);
  await button(page,"预览归档").click();
}
try {
  browser=await chromium.launch({channel:"chrome",headless:true});
  const owner = prepare("owner"), other = prepare("other");
  const original=await start(owner);
  await original.admin("client-connections",{name:"回执检查",id:"receipt-qa"});
  const name="同名备份.json", file=path.join(owner.home,"Downloads",name);
  await button(original.p,"导出工作配置").click(); await original.p.getByLabel("导出文件的绝对路径").fill(file);
  await button(original.p,"预览导出内容").click();
  await button(original.p.getByRole("dialog",{name:"确认导出工作配置"}),"确认写入备份").click();
  await button(original.p,"检查刚导出的备份").waitFor();
  const bytes=fs.readFileSync(file), version=JSON.parse(bytes).version;
  assert.equal(version,2);
  await original.ctx.close(); await stop(original.proc);
  assert.throws(()=>process.kill(original.proc.pid,0),{code:"ESRCH"});
  const fresh=await start(owner); assert.notEqual(original.proc.pid,fresh.proc.pid);
  const p=fresh.p, d=p.getByRole("dialog",{name:"预览工作配置恢复"});
  const receipt=p.getByRole("region",{name:"上次备份"}),check=button(receipt,"检查上次备份");
  report.restart={old_pid:original.proc.pid,new_pid:fresh.proc.pid,old_pid_exited:true,same_private_home:true};
  if(baseline){
    assert.equal(await check.count(),0);
    await button(p,"从归档恢复").click(); await chooseForPreview(p,file); await d.waitFor();
    assert.equal(await d.getByRole("region",{name:"备份文件身份"}).count(),0);
    report.prior_behavior={persisted_check:false,archive_identity_panel:false}; await shot(p,"prior-preview");
  }else{
    await check.click(); await receipt.getByText(/检查通过|核对通过|校验通过/).waitFor();
    await shot(p,"reopened-receipt");
    fs.unlinkSync(file); await check.click(); await p.getByRole("alert").filter({hasText:/没有找到|找不到/}).first().waitFor();
    fs.writeFileSync(file,"{}",{mode:0o600}); await check.click(); await p.getByRole("alert").filter({hasText:/变化|不一致|不匹配/}).first().waitFor();
    fs.writeFileSync(file,bytes,{mode:0o600}); await check.click(); await receipt.getByText(/检查通过|核对通过|校验通过/).waitFor();
    report.persisted_check={works_after_restart:true,found_missing:true,found_replacement:true,original_passes_again:true};
    const before=await fresh.admin("work-config");
    const twin=path.join(other.home,"Downloads",name); fs.copyFileSync(file,twin);
    // A transferred file may have a timestamp unrelated to its original export.
    const old=new Date(2001,4,6,12,5,0); fs.utimesSync(twin,old,old);
    await button(p,"从归档恢复").click();
    const readIdentity = async(page,location,kind,format=version) => {
      await chooseForPreview(page,location);
      const dialog=page.getByRole("dialog",{name:"预览工作配置恢复"});
      const identity=dialog.getByRole("region",{name:"备份文件身份"}); await identity.waitFor();
      const summary=await identity.innerText();
      for(const label of [location,"归档格式","当前版本支持恢复","文件创建时间","文件修改时间","归档来源",kind]) assert.ok(summary.includes(label),"Missing archive identity field "+label);
      assert.ok(summary.includes("Aubridge v"+format+"，"));
      if(location===twin) assert.match(summary,/2001/);
      return {dialog,identity,summary};
    };
    const same=await readIdentity(p,file,"路径与内容均与本机导出记录一致");
    const recordedTime=await p.evaluate(seconds=>new Date(seconds*1000).toLocaleString("zh-CN",{
      year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",second:"2-digit"
    }),before.last_export.exported_at);
    assert.ok(same.summary.includes("本机记录的导出时间 · "+recordedTime));
    await shot(p,"original-identity"); await button(same.dialog,"取消").click();
    const copy=await readIdentity(p,twin,"内容与本机上次导出一致，文件路径不同");
    assert.ok(copy.summary.includes("本机记录的导出时间 · "+recordedTime));
    await shot(p,"copy-identity"); await button(copy.dialog,"取消").click();
    assert.deepEqual(await fresh.admin("work-config"),before);

    const ext=await start(other); const externalBefore=await ext.admin("work-config");
    await button(ext.p,"从归档恢复").click();
    const external=await readIdentity(ext.p,twin,"归档未记录导出设备或导出时间");
    assert.ok(external.summary.includes("未找到匹配的本机导出记录") && !external.summary.includes("本机记录的导出时间"));
    await shot(ext.p,"external-identity"); await button(external.dialog,"取消").click();
    const future=path.join(other.home,"Downloads","future.json");
    fs.writeFileSync(future,JSON.stringify({...JSON.parse(bytes),version:99}),{mode:0o600});
    await chooseForPreview(ext.p,future);
    await ext.p.getByRole("alert").filter({hasText:/v99/}).first().waitFor();
    assert.equal(await ext.p.getByRole("dialog",{name:"预览工作配置恢复"}).count(),0);
    assert.deepEqual(await ext.admin("work-config"),externalBefore);
    const otherDir=path.join(other.home,"other-version"); fs.mkdirSync(otherDir);
    const unrelated=path.join(otherDir,name); await ext.admin("work-config/export",{path:unrelated});
    assert.equal(JSON.parse(fs.readFileSync(unrelated)).version,1);
    const oldArchive=await readIdentity(p,unrelated,"未找到匹配的本机导出记录",1);
    assert.ok(!oldArchive.summary.includes("本机记录的导出时间"));
    await button(oldArchive.dialog,"取消").click();
    for(const format of [3,4]){
      const id="receipt-format-"+format;
      const {connection}=await ext.admin("client-connections",{id,name:"兼容性检查",lifetime_days:1});
      if(format===4) await ext.admin("client-connections/"+id+"/pause",{expected_revision:connection.revision,paused:true});
      const dir=path.join(other.home,"format-"+format); fs.mkdirSync(dir);
      const otherFile=path.join(dir,name); await ext.admin("work-config/export",{path:otherFile,selected_app_ids:[id]});
      assert.equal(JSON.parse(fs.readFileSync(otherFile)).version,format);
      const viewed=await readIdentity(p,otherFile,"未找到匹配的本机导出记录",format);
      await button(viewed.dialog,"取消").click();
    }
    assert.deepEqual(await fresh.admin("work-config"),before);
    report.identity={known_path:true,same_name_in_other_directory:"matching_content_only",unrelated_profile:"unknown_origin_and_export_time",
      same_name_different_content:"no_match",receipt_time_survives_copy:true,retained_modified_year:2001,
      compatible_formats:[1,2,3,4],rejected_future_format:99,cancel_kept_both_configs:true};
  }
  report.passed=true; console.log("PASS · "+(baseline?"baseline":"persisted backup receipt and archive identity"));
}catch(error){
  report.failure=String(error.message).split("\n").slice(0,3).join(" "); process.exitCode=1; console.error(report.failure);
}finally{
  record(); await browser?.close().catch(()=>{}); for(const proc of children) await stop(proc);
  fs.rmSync(root,{recursive:true,force:true});
}
