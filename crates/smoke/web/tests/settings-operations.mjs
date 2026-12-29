import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
const sources=Object.fromEntries(["Settings","api"].map(name=>[name,ts.transpileModule(fs.readFileSync(new URL("../src/"+name+(name==="api"?".ts":".tsx"),import.meta.url),"utf8"),{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React,jsxFactory:"element",jsxFragmentFactory:"Fragment"}}).outputText]));
const deferred = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return {promise, resolve, reject};
};
const element = (type, props, ...children) => ({type, props:{...props, children}});
const text = node => node == null || typeof node === "boolean" ? "" :
  typeof node !== "object" ? String(node) : Array.isArray(node) ? node.map(text).join("") : text(node.props.children);
const nodes = node => node == null || typeof node !== "object" ? [] :
  Array.isArray(node) ? node.flatMap(nodes) : [node, ...nodes(node.props.children)];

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

async function world({initialHang=false,buildHang=false}={}) {
 const host=hooksHost(), calls=[], timeouts=[], pending=[], errors=[];
 let settings={wired:true,chatgpt_login_source:"codex",chatgpt_login_status:"missing",chatgpt_login_path:null,share_login:false,stash:{mtime:1,sha256:"fixture"},risk:""};
 let readMode=initialHang?"hang":"ready", writeMode="ready";
 const hang=()=>{const d=deferred();pending.push(d);return d.promise;};
 const window={__TAURI__:{core:{invoke:()=>Promise.resolve({endpoint:"http://127.0.0.1:43210/",admin_token:"synthetic-admin"})}},requestAnimationFrame:fn=>fn(),dispatchEvent:()=>{}};
 const fetch=async(input,init)=>{
  init.signal?.throwIfAborted();const path=new URL(input).pathname,method=init.method??"GET";calls.push({path,method,signal:init.signal});
  if(path==="/admin/build")return buildHang?hang():Response.json({version:"0",mode:"source",profile:"debug",capabilities:[]});
  if(method==="GET")return readMode==="hang"?hang():Response.json(readMode==="invalid"?null:settings);
  if(writeMode==="hang")return hang();
  if(path==="/admin/settings")settings={...settings,...JSON.parse(init.body)};
  return Response.json(settings);
 };
 const modules={};const stub=()=>null;
 const dependencies={react:host.hooks,"./TaskStudy":{openTaskStudy:stub},"./format":{fmtTime:String},"./Dialog":{Dialog:({children})=>children},"./TaskView":{TaskView:({children})=>children},"./WorkConfigBackup":{WorkConfigBackup:stub},"./UpdatePanel":{UpdatePanel:stub},"./MacLoginItem":{MacLoginItem:stub},"./SettingsPresentation.css":{}};
 for(const name of ["api","Settings"]){const exports={};vm.runInNewContext(sources[name],{exports,element,Fragment:"fragment",window,document:{activeElement:null},HTMLElement:class {},URL,Headers,Response,TypeError,Event,AbortController,fetch,AbortSignal:{any:signals=>AbortSignal.any(signals),timeout:ms=>{const controller=new AbortController();timeouts.push({ms,controller});return controller.signal;}},require:n=>dependencies[n]??modules[n.slice(2)]},{filename:name});modules[name]=exports;}
 host.mount(modules.Settings.Settings,{setErr:s=>errors.push(s),onOpenSources:stub,onOpenAgents:stub});await host.flush();
 return {host,calls,timeouts,pending,errors,setRead:mode=>{readMode=mode;},setWrite:mode=>{writeMode=mode;},setSettings:value=>{settings={...settings,...value};},select:value=>{const select=nodes(host.tree).find(n=>n.type==="select"&&n.props["aria-label"]==="ChatGPT 登录来源");assert.ok(select);select.props.onChange({target:{value}});},get selected(){return nodes(host.tree).find(n=>n.type==="select")?.props.value;},expire:(ms,last=false)=>{const t=last?timeouts.findLast(t=>t.ms===ms&&!t.controller.signal.aborted):timeouts.find(t=>t.ms===ms&&!t.controller.signal.aborted);assert.ok(t,"missing timeout "+ms);t.controller.abort(new DOMException("fixture timeout","TimeoutError"));},posts:()=>calls.filter(c=>c.method==="POST").length};
}

{
 const w=await world();w.select("opencode");await w.host.flush();await w.host.click("刷新登录状态");await w.host.flush();assert.equal(w.selected,"opencode","refresh must preserve unsaved login-source draft");w.host.unmount();
}
{
 const w=await world({initialHang:true});w.expire(8000);await w.host.flush();assert.match(text(w.host.tree),/设置暂不可读取/);w.setRead("ready");await w.host.click("重试");await w.host.flush();assert.equal(w.selected,"codex");w.host.unmount();
}
{
 const w=await world();w.select("opencode");await w.host.flush();w.setWrite("hang");const first=w.host.click("应用");w.host.click("应用");await w.host.flush();assert.equal(w.posts(),1);w.expire(15000);await w.host.flush();await first;assert.match(text(w.host.tree),/尚未确认/);assert.equal(w.posts(),1);assert.equal(w.host.button("应用").props.disabled,true);await w.host.click("重新读取当前设置");await w.host.flush();assert.equal(w.posts(),1);assert.equal(w.selected,"opencode");const before=text(w.host.tree);w.pending[0].resolve(Response.json({chatgpt_login_source:"opencode"}));await w.host.flush();assert.equal(text(w.host.tree),before,"late write response must not update current state");w.host.unmount();
}
{
 const w=await world();w.setRead("hang");const reading=w.host.click("刷新登录状态");await w.host.flush();w.host.click("停止等待设置");await w.host.flush();await reading;assert.equal(w.host.button("刷新登录状态").props.disabled,false);const before=text(w.host.tree);w.pending[0].resolve(Response.json({wired:true,chatgpt_login_source:"opencode"}));await w.host.flush();assert.equal(text(w.host.tree),before);w.host.unmount();
}
{
 const w=await world();w.select("opencode");await w.host.flush();w.setWrite("hang");const writing=w.host.click("应用");await w.host.flush();w.host.unmount();await w.host.flush();await writing;w.pending[0].resolve(Response.json({chatgpt_login_source:"opencode"}));await w.host.flush();assert.equal(w.host.lateUpdates,0);assert.equal(w.posts(),1);
}
{
 const w=await world({buildHang:true});w.expire(8000,true);await w.host.flush();assert.match(text(w.host.tree),/构建信息暂不可读/);w.host.unmount();
}
{
 const w=await world();w.select("opencode");await w.host.flush();w.setRead("invalid");await w.host.click("刷新登录状态");await w.host.flush();assert.equal(w.selected,"opencode");assert.match(text(w.host.tree),/设置暂不可读取/);w.host.unmount();
}
{
 const w=await world();await w.host.click("共享登录说明与设置");await w.host.flush();
 const checkbox=()=>nodes(w.host.tree).find(n=>n.type==="input"&&n.props["aria-label"]==="与 Codex 共享登录");
 w.setWrite("hang");checkbox().props.onChange({target:{checked:true}});await w.host.flush();w.expire(15000);await w.host.flush();assert.equal(w.posts(),1);assert.ok(checkbox().props.disabled);
 await w.host.click("重新读取当前设置");await w.host.flush();assert.ok(checkbox().props.disabled,"reading a snapshot alone does not settle an unknown write");w.host.click("已核对，继续操作");await w.host.flush();assert.equal(checkbox().props.disabled,false);assert.equal(w.posts(),1);w.setWrite("ready");checkbox().props.onChange({target:{checked:true}});await w.host.flush();assert.equal(checkbox().props.checked,true);assert.equal(w.posts(),2);w.host.unmount();
}
{
 const w=await world();w.host.click("备份与恢复");await w.host.flush();w.host.click("还原备份");await w.host.flush();w.setWrite("hang");w.host.click("确认还原");await w.host.flush();w.host.click("停止等待还原");await w.host.flush();assert.match(text(w.host.tree),/还原结果尚未确认/);assert.equal(w.posts(),1);await w.host.click("重新读取当前设置");await w.host.flush();assert.match(text(w.host.tree),/不能据此确认 Codex 凭据文件是否已还原/);assert.ok(w.host.button("还原备份").props.disabled);w.host.click("已在 Codex 核对，继续操作");await w.host.flush();assert.equal(w.host.button("还原备份").props.disabled,false);assert.equal(w.posts(),1);w.host.unmount();
}
{
 const w=await world();w.select("opencode");await w.host.flush();w.setRead("hang");w.host.click("应用");await w.host.flush();w.expire(8000,true);await w.host.flush();assert.equal(w.selected,"opencode");assert.match(text(w.host.tree),/来源已保存/);assert.doesNotMatch(text(w.host.tree),/保存结果尚未确认/);assert.equal(w.posts(),1);w.host.unmount();
}

console.log(JSON.stringify({draft_preserved:true,read_timeout_retry:true,write_unknown_no_replay:true,double_click_blocked:true,manual_cancel:true,late_results_ignored:true,unmount_clean:true,build_timeout:true,invalid_read_retains_data:true,share_unknown_reconcile:true,restore_unknown_reconcile:true,saved_write_read_failure_distinguished:true,cases:10,native_ui_exercised:false}));
