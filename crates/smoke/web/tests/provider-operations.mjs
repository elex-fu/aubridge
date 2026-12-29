import assert from "node:assert/strict";
import fs from "node:fs";
import vm from "node:vm";
import test from "node:test";
import ts from "typescript";

const code = ts.transpileModule(fs.readFileSync(new URL("../src/Providers.tsx", import.meta.url), "utf8"), {
  compilerOptions: {target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.React,jsxFactory:"element",jsxFragmentFactory:"Fragment"},
}).outputText;
const element = (type, props, ...children) => ({type, props:{...props,children}});
const text = n => n == null || typeof n === "boolean" ? "" : typeof n !== "object" ? String(n) : Array.isArray(n) ? n.map(text).join("") : text(n.props?.children);
const nodes = n => n == null || typeof n !== "object" ? [] : Array.isArray(n) ? n.flatMap(nodes) : [n,...nodes(n.props?.children)];
const deferred = () => {let resolve,reject; const promise=new Promise((yes,no)=>{resolve=yes;reject=no});return {promise,resolve,reject};};

async function world(options={}) {
  const slots=[], effects=[], calls=[], timers=[], intervals=[], busy=[], errors=[];
  let cursor=0, dirty=false, mounted=true, tree, late=0, mode=options.mode??"ready", component, present=true;
  let provider={id:"claude-cli",source:"preset",base:"https://fixture.invalid",kind:"subscription",models:["sonnet"],ready:true,paused:false,routing_disabled:false};
  let catalog={fetched_at:1,models:[{id:"old-model"}],stale:false,issue:null};
  const pending=[];
  function pause(call) {const p=deferred();pending.push({...p,call});return p.promise;}
  const page=()=>({providers:[...(present?[{...provider}]:[]),...(options.secondProvider?[{...provider,id:"other-source",paused:false}]:[])],openrouter_catalog:structuredClone(catalog)});
  const hooks={
    useState(initial){const i=cursor++; if(!(i in slots))slots[i]=typeof initial==="function"?initial():initial; return [slots[i],value=>{if(!mounted){late++;return;}slots[i]=typeof value==="function"?value(slots[i]):value;dirty=true;}];},
    useRef(value){const i=cursor++;return slots[i]??=( {current:value} );},
    useCallback(fn,deps){const i=cursor++;const old=slots[i];if(!old||deps.some((d,k)=>!Object.is(d,old.deps[k])))slots[i]={fn,deps};return slots[i].fn;},
    useEffect(fn,deps){const i=cursor++;const old=slots[i];if(!old||!deps||deps.some((d,k)=>!Object.is(d,old.deps[k]))){slots[i]={deps,cleanup:old?.cleanup};effects.push(()=>{slots[i].cleanup?.();slots[i].cleanup=fn();});}},
  };
  const api={
    supportsWiring:()=>false,reportOpenCodeSync:()=>{},readableActionError:String,
    fetchJson:async(path,init={})=>{const call={method:"GET",path,signal:init.signal};calls.push(call);if(path.startsWith("/admin/providers")){if(mode==="read-hang")return pause(call);if(mode==="read-fail")throw Error("fixture read failed");return page();}if(path==="/admin/agents")return {agents:[]};throw Error("unexpected GET "+path);},
    postJson:async(path,body,signal)=>{const call={method:"POST",path,body,signal};calls.push(call);if(path.includes("/check?")){if(mode==="check-hang")return pause(call);return {status:"ok",model:"sonnet",upstream_status:200};}if(path.endsWith("/pause")){if(mode==="route-hang")return pause(call);provider={...provider,paused:body.paused};if(mode==="route-loss")throw Error("fixture response lost");return {};}if(path.endsWith("/resume-routing")){provider={...provider,routing_disabled:false};return {};}if(path.endsWith("/catalog")){if(mode==="catalog-hang")return pause(call);catalog={...catalog,fetched_at:2,models:[{id:"new-model"}]};return catalog;}throw Error("unexpected POST "+path);},
  };
  const noop=()=>null;
  const deps=new Proxy(api,{get:(target,key)=>key in target?target[key]:noop});
  const exports={};
  vm.runInNewContext(code,{exports,element,Fragment:"fragment",require:name=>name==="react"?hooks:name==="./api"?api:name==="./SourcePicker"?{matchesSource:()=>true,sourceName:id=>id,SourcePicker:noop,PresetHelp:noop}:name==="./format"?{fmtRouteReason:x=>x,fmtTime:String,fmtUtil:()=>""}:deps,
    AbortController,AbortSignal:{any:AbortSignal.any,timeout:ms=>{const c=new AbortController();timers.push({ms,c});return c.signal;}},URLSearchParams,URL,Map,Set,Symbol,Promise,Error,Object,
    window:{setInterval:fn=>{intervals.push(fn);return intervals.length;},clearInterval:()=>{},requestAnimationFrame:fn=>fn()},requestAnimationFrame:fn=>fn(),document:{getElementById:()=>null},
  },{filename:"Providers.tsx"});
  component=exports.Providers;
  const props={setErr:e=>errors.push(e),onBusyChange:value=>busy.push(value),target:{id:"claude-cli",section:"manage"}};
  function render(){cursor=0;dirty=false;tree=component(props);while(effects.length)effects.shift()();}
  render();
  const host={
    async flush(){for(let i=0;i<60;i++){await Promise.resolve();if(dirty&&mounted)render();}},
    button(label){const matches=nodes(tree).filter(n=>n.type==="button"&&text(n)===label);assert.equal(matches.length,1,"button "+label+" in "+text(tree));return matches[0];},
    manageSource(id){const row=nodes(tree).find(n=>n.props?.className==="data-row provider-row"&&text(n).includes(id));assert.ok(row,"source row "+id);const button=nodes(row).find(n=>n.type==="button"&&text(n)==="管理");button.props.onClick({currentTarget:{focus(){}}});},
    click(label){const b=this.button(label);assert.ok(!b.props.disabled,label+" disabled");return b.props.onClick();},
    unmount(){mounted=false;for(const slot of slots)slot?.cleanup?.();},
    get text(){return text(tree);},get late(){return late;},
  };
  await host.flush();
  return {host,calls,pending,timers,errors,busy,intervals,mode:m=>mode=m,provider:p=>provider={...provider,...p},removeProvider:()=>present=false,timeout(ms){const timer=timers.findLast(t=>t.ms===ms&&!t.c.signal.aborted);assert.ok(timer,"timeout "+ms);timer.c.abort(new DOMException("fixture timeout","TimeoutError"));},posts:()=>calls.filter(c=>c.method==="POST")};
}

test("source check cancellation releases navigation, never replays and ignores late success",async()=>{
  const w=await world({mode:"check-hang"});const run=w.host.click("检测连接");await w.host.flush();
  w.host.click("停止等待检测");await w.host.flush();await run;
  assert.match(w.host.text,/检测结果尚未确认/);assert.equal(w.busy.at(-1),false);assert.equal(w.posts().length,1);assert.equal(w.posts()[0].signal.aborted,true);
  w.pending[0].resolve({status:"ok",model:"sonnet",upstream_status:200});await w.host.flush();assert.doesNotMatch(w.host.text,/HTTP 200/);assert.equal(w.posts().length,1);
  w.host.unmount();
});

test("source check timeout and unmount are bounded without late updates",async()=>{
  const w=await world({mode:"check-hang"});const run=w.host.click("检测连接");await w.host.flush();w.timeout(65000);await w.host.flush();await run;
  assert.match(w.host.text,/检测结果尚未确认/);assert.equal(w.busy.at(-1),false);w.host.unmount();
  const u=await world({mode:"check-hang"});const gone=u.host.click("检测连接");await u.host.flush();u.host.unmount();await u.host.flush();await gone;assert.equal(u.posts()[0].signal.aborted,true);u.pending[0].resolve({status:"ok",model:"sonnet"});await u.host.flush();assert.equal(u.host.late,0);
});

test("lost pause response requires a read before another write",async()=>{
  const w=await world({mode:"route-loss"});await w.host.click("停用");await w.host.flush();
  assert.match(w.host.text,/路由状态尚未确认/);assert.equal(w.host.button("停用").props.disabled,true);assert.equal(w.posts().length,1);
  w.mode("ready");await w.host.click("核对路由状态");await w.host.flush();assert.equal(w.posts().length,1);assert.match(w.host.text,/已核对/);assert.equal(w.host.button("启用 Claude CLI（待实机验证）").props.disabled,false);w.host.unmount();
});

test("stopping route write unlocks navigation without claiming rollback",async()=>{
  const w=await world({mode:"route-hang"});const run=w.host.click("停用");await w.host.flush();w.host.click("停止等待路由更新");await w.host.flush();await run;
  assert.match(w.host.text,/路由状态尚未确认/);assert.equal(w.busy.at(-1),false);assert.equal(w.posts().length,1);
  w.pending[0].resolve({});await w.host.flush();assert.match(w.host.text,/路由状态尚未确认/);w.host.unmount();
});

test("a second source cannot erase an unresolved route change",async()=>{
  const w=await world({mode:"route-loss",secondProvider:true});await w.host.click("停用");await w.host.flush();
  w.host.manageSource("other-source");await w.host.flush();
  assert.equal(w.host.button("暂停推理").props.disabled,true);assert.equal(w.posts().length,1);assert.match(w.host.text,/路由状态尚未确认/);
  w.mode("ready");await w.host.click("核对路由状态");await w.host.flush();
  assert.equal(w.host.button("暂停推理").props.disabled,false);assert.equal(w.posts().length,1);w.host.unmount();
});

test("a removed source releases its pending check and unresolved route notice",async()=>{
  const w=await world({mode:"check-hang"});const run=w.host.click("检测连接");await w.host.flush();
  w.removeProvider();w.mode("ready");w.intervals[0]();await w.host.flush();await run;
  assert.equal(w.posts()[0].signal.aborted,true);assert.equal(w.busy.at(-1),false);w.host.unmount();
  const r=await world({mode:"route-loss",secondProvider:true});await r.host.click("停用");await r.host.flush();
  r.removeProvider();r.mode("ready");await r.host.click("核对路由状态");await r.host.flush();
  assert.doesNotMatch(r.host.text,/路由状态尚未确认/);r.host.manageSource("other-source");await r.host.flush();
  assert.equal(Boolean(r.host.button("暂停推理").props.disabled),false);assert.equal(r.posts().length,1);r.host.unmount();
});

test("catalog cancel retains the last data and only an explicit read reconciles",async()=>{
  const w=await world({mode:"catalog-hang"});const run=w.host.click("刷新目录");await w.host.flush();w.host.click("停止等待目录刷新");await w.host.flush();await run;
  assert.match(w.host.text,/保留上次目录/);assert.match(w.host.text,/浏览 1 个缓存模型/);assert.equal(w.busy.at(-1),false);assert.equal(w.posts().length,1);
  w.mode("ready");await w.host.click("读取本地目录状态");await w.host.flush();assert.equal(w.posts().length,1);w.pending[0].resolve({fetched_at:5,models:[]});await w.host.flush();assert.match(w.host.text,/浏览 1 个缓存模型/);w.host.unmount();
});

test("initial source read times out and late data cannot overwrite explicit retry",async()=>{
  const w=await world({mode:"read-hang"});w.timers[0].c.abort(new DOMException("fixture timeout","TimeoutError"));await w.host.flush();assert.match(w.host.text,/模型源暂不可读取/);
  w.mode("ready");w.host.click("重试");await w.host.flush();assert.match(w.host.text,/检测连接/);
  w.pending[0].resolve({providers:[],openrouter_catalog:null});await w.host.flush();assert.match(w.host.text,/检测连接/);w.host.unmount();
});


test("normal source operations retain their successful behavior",async()=>{
  const w=await world();await w.host.click("检测连接");await w.host.flush();assert.match(w.host.text,/HTTP 200/);
  await w.host.click("停用");await w.host.flush();assert.match(w.host.text,/已核对/);assert.equal(w.host.button("启用 Claude CLI（待实机验证）").props.disabled,false);
  await w.host.click("刷新目录");await w.host.flush();assert.match(w.host.text,/更新于 2/);assert.equal(w.posts().length,3);w.host.unmount();
});

test("a changed source identity discards and aborts its pending check",async()=>{
  const w=await world({mode:"check-hang"});const run=w.host.click("检测连接");await w.host.flush();
  w.mode("ready");w.provider({base:"https://other.invalid"});w.intervals[0]();await w.host.flush();await run;
  assert.equal(w.posts()[0].signal.aborted,true);assert.equal(w.busy.at(-1),false);
  w.pending[0].resolve({status:"ok",model:"sonnet",upstream_status:200});await w.host.flush();assert.doesNotMatch(w.host.text,/HTTP 200/);w.host.unmount();
});

test("route and directory budgets also bound ignored abort transports",async()=>{
  const w=await world({mode:"route-hang"});const route=w.host.click("停用");await w.host.flush();w.timeout(8000);await w.host.flush();await route;
  assert.match(w.host.text,/路由状态尚未确认/);assert.equal(w.busy.at(-1),false);w.host.unmount();
  const d=await world({mode:"catalog-hang"});const refresh=d.host.click("刷新目录");await d.host.flush();d.timeout(20000);await d.host.flush();await refresh;
  assert.match(d.host.text,/保留上次目录/);assert.equal(d.busy.at(-1),false);d.host.unmount();
});
