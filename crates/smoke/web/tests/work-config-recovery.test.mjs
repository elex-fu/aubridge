import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import test from "node:test";
const deferred=()=>{let resolve,reject;const promise=new Promise((a,b)=>{resolve=a;reject=b});return {promise,resolve,reject}};
const element=(type,props,...children)=>({type,props:{...props,children}});
const text=node=>node==null||typeof node==="boolean"?"":typeof node!=="object"?String(node):Array.isArray(node)?node.map(text).join(""):text(node.props.children);
const nodes=node=>node==null||typeof node!=="object"?[]:Array.isArray(node)?node.flatMap(nodes):[node,...nodes(node.props.children)];
function hooksHost() {
  const instances = new Map();
  let current, root, props, tree, dirty = false, mounted = false, lateUpdates = 0;
  const hooks = {
    useState(initial) {
      const instance = current, index = instance.index++;
      if (!(index in instance.slots)) instance.slots[index] = {value:initial};
      return [instance.slots[index].value, next => {
        if (!instance.mounted) { lateUpdates++; return; }
        const previous = instance.slots[index].value;
        const value = typeof next === "function" ? next(previous) : next;
        if (!Object.is(previous, value)) { instance.slots[index].value = value; dirty = true; }
      }];
    },
    useRef(initial) {
      const index = current.index++;
      return current.slots[index] ??= {current:initial};
    },
    useEffect(effect, deps) {
      const index = current.index++, previous = current.slots[index];
      if (!previous || deps.some((value, i) => !Object.is(previous.deps[i], value))) {
        current.slots[index] = {deps, cleanup:previous?.cleanup, effect};
      }
    },
  };
  function dispose(instance) {
    instance.mounted = false;
    for (const slot of instance.slots) slot.cleanup?.();
  }
  function render() {
    dirty = false;
    const active = new Set();
    function visit(node, path) {
      if (node == null || typeof node !== "object") return node;
      if (Array.isArray(node)) return node.map((child, index) => visit(child, path + "/" + index));
      if (typeof node.type === "function") {
        let instance = instances.get(path);
        if (!instance || instance.type !== node.type) {
          if (instance) dispose(instance);
          instance = {type:node.type, slots:[], index:0, mounted:true};
          instances.set(path, instance);
        }
        active.add(path); current = instance; instance.index = 0;
        return visit(node.type(node.props), path + "/render");
      }
      return {...node, props:{...node.props, children:visit(node.props.children, path + "/children")}};
    }
    tree = visit(element(root, props), "root");
    for (const [path, instance] of instances) if (!active.has(path)) { dispose(instance); instances.delete(path); }
    for (const instance of instances.values()) for (const slot of instance.slots) if (slot.effect) {
      slot.cleanup?.(); const effect = slot.effect; delete slot.effect; slot.cleanup = effect();
    }
  }
  return {
    hooks,
    mount(component, nextProps) { root = component; props = nextProps; mounted = true; render(); },
    setProps(nextProps) { props = {...props, ...nextProps}; render(); },
    unmount() { for (const instance of instances.values()) dispose(instance); instances.clear(); mounted = false; },
    async flush() { for (let i = 0; i < 80; i++) { await Promise.resolve(); if (mounted && dirty) render(); } },
    get tree() { return tree; },
    get lateUpdates() { return lateUpdates; },
    button(label) {
      const matches = nodes(tree).filter(node => node.type === "button" && text(node) === label);
      assert.equal(matches.length, 1, "expected button: " + label + " in " + text(tree));
      return matches[0];
    },
    click(label) { const button = this.button(label); assert.ok(!button.props.disabled, label + " must be enabled"); return button.props.onClick(); },
  };
}

const idle=()=>({status:"idle",target_revision:"r1",pending:null,sources:[],dormant_sources:[],restored_client_wiring_intents:[],client_wiring_status:"intent_only",requested_cost_intent:null,effective_cost_intent:"confirmed_free_only",needs_cost_confirmation:false,cost_intent_recorded:true});
const payload=()=>({sources:[],groups:[],model_selections:{},paused_providers:[],chatgpt_login_source:"",client_wiring:[],manual_apps:[]});
async function world(initialHang=false){
 const host=hooksHost(), calls=[], timers=new Map(), readPending=[], nativePending=[], writes=[], busy=[];let mode=initialHang?"read-hang":"ready", view=idle(), nextTimer=0;
 const window={setTimeout:(fn,ms)=>{const id=++nextTimer;timers.set(id,{fn,ms});return id},clearTimeout:id=>timers.delete(id),requestAnimationFrame:fn=>fn()};
 const api={
  fetchJson:async(path,init)=>{calls.push({path,method:"GET",signal:init?.signal});if(mode==="read-fail")throw Error("refresh failed");if(mode==="read-hang"){const d=deferred();readPending.push(d);return d.promise}return view},
  postJson:async(path,body,signal)=>{calls.push({path,body,signal,method:"POST"});
   if(path.endsWith("export-apps"))return {apps:[]};
   if(path.endsWith("preview-export"))return {status:"export_preview",path:body.path,export_digest:"d1",review_digest:"review1",version:1,payload:payload()};
   if(path.endsWith("export-reviewed")){if(mode==="write-hang"){const d=deferred();writes.push(d);return d.promise}return {status:"exported",path:body.path,export_digest:"d1"}};
   if(path.endsWith("verify-export"))return {status:"verified",sources:0,manual_apps:0};
   if(path.endsWith("/preview"))return {...idle(),preview_id:"preview1",digest:"digest1",payload:payload(),status:"awaiting_confirmation",current_cost_intent:"confirmed_free_only",file_identity:{},app_comparison:{}};
   if(path.endsWith("/stage")){view={...idle(),status:"restore_pending",restore_id:"restore1",pending:{payload:payload(),archive_digest:"digest1",bound_sources:[]}};if(mode==="stage-loss")throw Error("response lost");return view}
   if(path.endsWith("/promote")){view={...idle(),restore_id:"restore1"};if(mode==="promote-refresh-fail")mode="read-fail";return {...idle(),status:"configuration_restored"}}
   if(path.endsWith("/undo")){view=idle();if(mode==="undo-refresh-fail")mode="read-fail";if(mode==="undo-hang"){const d=deferred();writes.push(d);return d.promise}return {status:"undone"}}
   throw Error("Unexpected path "+path)},
  chooseWorkConfigFile:async()=>{const d=deferred();nativePending.push(d);return d.promise}
 };
 const exports={};const source=fs.readFileSync(new URL("../src/WorkConfigBackup.tsx",import.meta.url),"utf8");
 const compiled=ts.transpileModule(source,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React,jsxFactory:"element",jsxFragmentFactory:"Fragment"}}).outputText;
 const stubs={react:host.hooks,"./api":api,"./localPath":{isAbsoluteLocalPath:x=>x.startsWith("/")},"./ManualReconnect":{ManualReconnect:()=>null,ManualAppPreview:()=>null,rules:()=>""},"./ExportApps":{ExportApps:()=>null},"./BackupFileIdentity":{BackupFileIdentity:()=>null,backupTime:String},"./Dialog":{Dialog:props=>element("dialog",props,props.children)},"./TaskView":{TaskView:props=>element("section",props,props.children)}};
 vm.runInNewContext(compiled,{exports,element,Fragment:"fragment",window,document:{activeElement:null,getElementById:()=>null},HTMLElement:class{},HTMLButtonElement:class{},AbortController,AbortSignal,DOMException,Promise,Set,Error,require:n=>{assert.ok(stubs[n],n);return stubs[n]}});
 host.mount(exports.WorkConfigBackup,{onChanged:()=>{},onOpenSources:()=>{},onOpenAgents:()=>{},onBusyChange:x=>busy.push(x)});await host.flush();
 return {host,calls,busy,readPending,nativePending,writes,mode:x=>mode=x,view:x=>view=x,expire(ms){for(const [id,t]of [...timers])if(t.ms===ms){timers.delete(id);t.fn()}},change(id,value){const input=nodes(host.tree).find(n=>n.props.id===id);assert.ok(input,id);input.props.onChange({target:{value}})},value(id){return nodes(host.tree).find(n=>n.props.id===id)?.props.value},posts:path=>calls.filter(c=>c.method==="POST"&&c.path.endsWith(path)).length};
}

test("hung initial state read has a local stop and can retry without accepting an old result",async()=>{
 const w=await world(true);w.host.click("停止等待");await w.host.flush();
 assert.ok(!w.host.button("重新读取状态").props.disabled);
 w.mode("ready");await w.host.click("重新读取状态");await w.host.flush();
 w.readPending[0].resolve({...idle(),pending:{payload:payload()}});await w.host.flush();
 assert.match(text(w.host.tree),/尚未开始恢复/);assert.doesNotMatch(text(w.host.tree),/归档已暂存/);w.host.unmount();
});


test("initial and refreshed state reads have finite budgets and preserve the known stage",async()=>{
 const w=await world(true);w.expire(8000);await w.host.flush();
 assert.ok(!w.host.button("重新读取状态").props.disabled);assert.match(text(w.host.tree),/暂不可读/);
 w.mode("ready");w.host.click("重新读取状态");await w.host.flush();
 w.mode("read-hang");w.host.click("重新读取状态");await w.host.flush();w.expire(8000);await w.host.flush();
 assert.match(text(w.host.tree),/尚未开始恢复/);assert.match(text(w.host.tree),/已有输入和恢复进度已保留/);w.host.unmount();
});

test("late native file selection cannot replace a cancelled path or a newer selection",async()=>{
 const w=await world();await w.host.click("导出工作配置");await w.host.flush();w.change("work-export-path","/tmp/original.json");await w.host.flush();
 const first=w.host.click("选择保存位置…");await w.host.flush();w.host.click("停止等待");await w.host.flush();await first;
 assert.equal(w.value("work-export-path"),"/tmp/original.json");
 const second=w.host.click("选择保存位置…");await w.host.flush();w.nativePending[0].resolve("/tmp/old.json");await w.host.flush();
 assert.equal(w.value("work-export-path"),"/tmp/original.json");assert.ok(w.host.button("停止等待"));
 w.nativePending[1].resolve("/tmp/current.json");await second;await w.host.flush();
 assert.equal(w.value("work-export-path"),"/tmp/current.json");assert.equal(w.busy.at(-1),false);w.host.unmount();
});

test("a native picker timeout releases the task and allows a manual file path",async()=>{
 const w=await world();await w.host.click("导出工作配置");await w.host.flush();
 const choosing=w.host.click("选择保存位置…");await w.host.flush();w.expire(120000);await w.host.flush();await choosing;
 assert.equal(w.busy.at(-1),false);w.change("work-export-path","/tmp/manual.json");await w.host.flush();
 assert.equal(w.value("work-export-path"),"/tmp/manual.json");assert.ok(!w.host.button("预览导出内容").props.disabled);w.host.unmount();
});

async function previewExport(w){
 await w.host.click("导出工作配置");await w.host.flush();w.change("work-export-path","/tmp/export.json");await w.host.flush();
 await w.host.click("预览导出内容");await w.host.flush();
}
for(const ending of ["cancel","timeout"])test("unknown export after "+ending+" requires state reconciliation and never replays the write",async()=>{
 const w=await world();await previewExport(w);w.mode("write-hang");
 const writing=w.host.click("确认写入备份");await w.host.flush();
 if(ending==="cancel")w.host.click("停止等待");else w.expire(30000);
 await w.host.flush();await writing;
 assert.match(text(w.host.tree),/操作结果尚未确认/);assert.equal(w.posts("export-reviewed"),1);assert.equal(w.busy.at(-1),false);
 assert.equal(w.value("work-export-path"),"/tmp/export.json");assert.ok(w.host.button("检查目标备份文件"));
 w.writes[0].resolve({status:"exported",path:"/tmp/export.json",export_digest:"d1"});await w.host.flush();
 assert.doesNotMatch(text(w.host.tree),/工作配置已导出到/);
 await w.host.click("预览导出内容");await w.host.flush();assert.equal(w.host.button("确认写入备份").props.disabled,true);
 w.host.click("取消");await w.host.flush();w.mode("ready");w.host.click("重新读取状态");await w.host.flush();
 assert.equal(w.posts("export-reviewed"),1);await w.host.click("检查目标备份文件");await w.host.flush();
 assert.match(text(w.host.tree),/备份检查通过/);assert.equal(w.posts("export-reviewed"),1);w.host.unmount();
});

test("unmount cancels pending reads and native picker without late state updates",async()=>{
 const initial=await world(true);initial.host.unmount();initial.readPending[0].resolve(idle());await initial.host.flush();assert.equal(initial.host.lateUpdates,0);
 const w=await world();await w.host.click("导出工作配置");await w.host.flush();const choosing=w.host.click("选择保存位置…");await w.host.flush();
 w.host.unmount();await choosing;w.nativePending[0].resolve("/tmp/late.json");await w.host.flush();assert.equal(w.host.lateUpdates,0);assert.equal(w.busy.at(-1),false);
});

test("successful export and verification still finish normally",async()=>{
 const w=await world();await previewExport(w);await w.host.click("确认写入备份");await w.host.flush();
 assert.match(text(w.host.tree),/工作配置已导出到/);assert.equal(w.posts("export-reviewed"),1);
 await w.host.click("检查刚导出的备份");await w.host.flush();assert.match(text(w.host.tree),/备份检查通过/);w.host.unmount();
});


test("lost staging response preserves input and reconciles persisted recovery without replay",async()=>{
 const w=await world();w.host.click("从归档恢复");await w.host.flush();w.change("work-import-path","/tmp/restore.json");await w.host.flush();
 await w.host.click("预览归档");await w.host.flush();w.mode("stage-loss");await w.host.click("确认并暂存");await w.host.flush();
 assert.match(text(w.host.tree),/操作结果尚未确认/);assert.equal(w.posts("/stage"),1);assert.equal(w.value("work-import-path"),"/tmp/restore.json");
 w.mode("ready");w.host.click("重新读取状态");await w.host.flush();assert.match(text(w.host.tree),/归档已暂存/);assert.equal(w.posts("/stage"),1);w.host.unmount();
});

test("cancelled undo reconciles the completed server state and ignores its late response",async()=>{
 const w=await world();w.view({...idle(),restore_id:"restore1"});w.host.click("重新读取状态");await w.host.flush();
 w.host.click("撤销上次工作配置恢复");await w.host.flush();w.mode("undo-hang");const undoing=w.host.click("确认撤销");await w.host.flush();
 w.host.click("停止等待");await w.host.flush();await undoing;assert.equal(w.posts("/undo"),1);assert.match(text(w.host.tree),/操作结果尚未确认/);
 w.mode("ready");w.host.click("重新读取状态");await w.host.flush();assert.match(text(w.host.tree),/尚未开始恢复/);
 w.writes[0].resolve({status:"undone"});await w.host.flush();assert.doesNotMatch(text(w.host.tree),/本次配置恢复已撤销/);assert.equal(w.posts("/undo"),1);w.host.unmount();
});

test("unmount aborts an in-flight export and cannot publish a late completion",async()=>{
 const w=await world();await previewExport(w);w.mode("write-hang");const writing=w.host.click("确认写入备份");await w.host.flush();
 const call=w.calls.find(c=>c.path.endsWith("export-reviewed"));w.host.unmount();await writing;assert.equal(call.signal.aborted,true);
 w.writes[0].resolve({status:"exported",path:"/tmp/export.json",export_digest:"d1"});await w.host.flush();assert.equal(w.host.lateUpdates,0);assert.equal(w.posts("export-reviewed"),1);assert.equal(w.busy.at(-1),false);
});


for(const action of ["promote","undo"])test(action+" keeps its acknowledged success when only the following state refresh fails",async()=>{
 const w=await world();
 w.view(action==="promote"?{...idle(),status:"restore_pending",restore_id:"restore1",pending:{payload:payload(),archive_digest:"digest1",bound_sources:[]}}:{...idle(),restore_id:"restore1"});
 w.host.click("重新读取状态");await w.host.flush();
 if(action==="promote")w.host.click("继续确认恢复来源");else w.host.click("撤销上次工作配置恢复");
 await w.host.flush();w.mode(action+"-refresh-fail");
 await w.host.click(action==="promote"?"一次应用已确认的工作配置":"确认撤销");await w.host.flush();
 assert.equal(w.posts("/"+action),1);assert.match(text(w.host.tree),action==="promote"?/工作配置已应用/:/本次配置恢复已撤销/);
 assert.match(text(w.host.tree),/状态刷新未完成/);assert.doesNotMatch(text(w.host.tree),/操作结果尚未确认/);
 assert.match(text(w.host.tree),/写入已确认，页面显示的是上次读取的状态/);assert.match(text(w.host.tree),/上次读取的阶段/);
 assert.equal(w.busy.at(-1),false);
 if(action==="promote")assert.equal(w.host.button("一次应用已确认的工作配置").props.disabled,true);
 else {w.host.click("撤销上次工作配置恢复");await w.host.flush();assert.equal(w.host.button("确认撤销").props.disabled,true);w.host.click("保留当前状态");await w.host.flush();}
 w.mode("ready");w.host.click("重新读取状态");await w.host.flush();assert.equal(w.posts("/"+action),1);
 assert.match(text(w.host.tree),action==="promote"?/工作配置已应用/:/尚未开始恢复/);w.host.unmount();
});
