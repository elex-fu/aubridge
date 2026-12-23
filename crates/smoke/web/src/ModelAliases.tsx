import { useEffect, useState } from "react";
import { CopyBtn } from "./CopyButton";
import { Dialog } from "./Dialog";
import { completedTask } from "./TaskStudy";

const storage = "aubridge.model-aliases.v1";
const changed = "aubridge:aliases";
type Aliases = Map<string,string>;
const normalize = (s:string) => s.normalize("NFKC").trim().toLowerCase().replace(/[\s_.‐‑–—-]+/gu,"-");
const sensitive = /(?:abk1_|sk[-_]|gh[pousr]_|bearer\s|github_pat_|AIza|AKIA|eyJ[\w-]{8})/i;
const safeTitle = (s:string) => s===s.trim() && s.length>0 && s.length<=40 &&
  /^[\p{L}\p{N} ._()（）·+\-]+$/u.test(s) && s!=="-" && !sensitive.test(s) && !/[a-zA-Z0-9_-]{32,}/.test(s);
const safeId = (s:string) => s.length>0 && s.length<=256 && !/[\s\p{C}]/u.test(s) && !sensitive.test(s);
function read(){
  const aliases:Aliases=new Map();
  try{
    const raw=localStorage.getItem(storage);
    const entries:unknown=raw===null?[]:JSON.parse(raw);
    if(!Array.isArray(entries)||entries.length>1000)throw new Error();
    for(const entry of entries){
      if(!Array.isArray(entry)||entry.length!==2||typeof entry[0]!=="string"||typeof entry[1]!=="string"||
        !safeId(entry[0])||!safeTitle(entry[1])||aliases.has(entry[0]))throw new Error();
      aliases.set(entry[0],entry[1]);
    }
    return {aliases,raw,invalid:false};
  }catch{return {aliases:new Map<string,string>(),raw:null,invalid:true};}
}

export function useAliases(){
  const [current,set]=useState(read);
  useEffect(()=>{
    const sync=()=>set(read());
    window.addEventListener("storage",sync);window.addEventListener(changed,sync);
    return ()=>{window.removeEventListener("storage",sync);window.removeEventListener(changed,sync);};
  },[]);
  return current;
}
type Snapshot=ReturnType<typeof read>;
type Edit={id:string;before?:string;after?:string};
function prepare(ids:Set<string>,current:Aliases,rows:string[],reserved:string[]){
  const names=new Set([...ids,...reserved,...current.keys(),"aubridge"].map(normalize));
  const next=new Map(current);
  const seen=new Set<string>();
  const edits:Edit[]=[];
  for(const line of rows){
    if(!line.trim())continue;
    const parts=/^(\S+)\s+(.+)$/u.exec(line.trim());
    if(!parts)throw new Error("每行请填写完整 ID、空格和别名。");
    const [,id,alias]=parts;
    if(!safeId(id)||(!ids.has(id)&&!(alias==="-"&&current.has(id))))throw new Error("只能为当前目录中的模型设置别名。请核对完整 ID。");
    if(seen.has(id))throw new Error("同一个 ID 只能出现一次。");
    seen.add(id);
    if(alias!=="-"&&(!safeTitle(alias)||names.has(normalize(alias))))throw new Error("请用 1 至 40 个字的简短名称，避开已有 ID、分组、密钥和特殊字符。");
    const before=current.get(id);
    if(alias==="-")next.delete(id);else next.set(id,alias);
    const after=next.get(id);
    if(before!==after)edits.push({id,before,after});
  }
  if(next.size>1000)throw new Error("本机最多保存 1000 个别名。");
  if(new Set([...next.values()].map(normalize)).size!==next.size)throw new Error("不同模型不能使用相同的别名。");
  if(!edits.length)throw new Error("没有需要保存的修改。");
  return {next,edits};
}
function commit(snapshot:Snapshot,next:Aliases){
  if(snapshot.invalid||localStorage.getItem(storage)!==snapshot.raw)throw new Error("本机别名已变化或不可读，请关闭并重新打开。");
  localStorage.setItem(storage,JSON.stringify([...next]));
  window.dispatchEvent(new Event(changed));
}

export function AliasEditor({model,ids,reserved}:{model:string;ids:Set<string>;reserved:string[]}){
  const [base]=useState(read);
  const [value,set]=useState(base.aliases.get(model)??"");
  const [saved,replace]=useState(base);
  const [note,report]=useState("");
  return <div className="alias-editor">
    <div className="assist-line"><label>个人别名<input value={value} maxLength={40} placeholder="例如 日常翻译" autoComplete="off"
      onChange={e=>{set(e.target.value);report("");}}/></label>
      <button disabled={value.trim()===(saved.aliases.get(model)??"")} onClick={()=>{
        try{
          const {next}=prepare(ids,saved.aliases,[model+" "+(value.trim()||"-")],reserved);
          commit(saved,next);replace(read());set(next.get(model)??"");report(next.has(model)?"别名已保存":"别名已移除");
          if(next.has(model))completedTask("alias");
        }catch(e){report(e instanceof Error?e.message:"本机无法保存。");}
      }}>{value.trim()?"保存别名":"移除别名"}</button>
    </div>
    <small role="status">{note||"仅用于本机显示与搜索。复制和发送仍使用上方完整 ID。"}</small>
  </div>;
}

export function BatchAliases({ids,reserved,close}:{ids:Set<string>;reserved:string[];close:()=>void}){
  const [base]=useState(read);
  const [text,set]=useState("");
  const [error,fail]=useState("");
  const [plan,show]=useState<ReturnType<typeof prepare>>();
  const [done,finish]=useState(0);
  const list=[...base.aliases].map(([id,name])=>id+"\t"+name).join("\n");
  return <Dialog labelledBy="alias-title" className="modal-wide alias-dialog" onClose={close}>
    <div className="modal-header"><h2 id="alias-title">批量管理别名</h2></div>
    <div className="modal-body">
      {done>0?<p role="status">已保存 {done} 项修改。应用配置和授权保持不变。</p>:<>
        <p>每行填写完整模型 ID、空格和别名。用减号替代别名可以移除它，未列出的条目保持原样。</p>
        <div className="assist-line"><span>本机已保存 {base.aliases.size} 个</span>
          {list&&<><button className="ghost" onClick={()=>{set(list);show(undefined);fail("");}}>载入现有别名</button>
            <CopyBtn text={list} label="复制别名清单"/></>}</div>
        <textarea rows={5} aria-label="批量设置别名" maxLength={300000} spellCheck={false} autoComplete="off" value={text}
          onChange={e=>{set(e.target.value);show(undefined);fail("");}} placeholder="model-id 我的翻译助手"/>
        {plan&&<section className="alias-plan" aria-label="别名变更预览">
          <strong>新增 {plan.edits.filter(e=>!e.before).length} · 修改 {plan.edits.filter(e=>e.before&&e.after).length} · 移除 {plan.edits.filter(e=>!e.after).length}</strong>
          {plan.edits.map(e=><p key={e.id}><code>{e.id}</code>　{e.before??"未设置"} → {e.after??"移除"}</p>)}
        </section>}
      </>}
      {error&&<p role="alert">{error}</p>}
    </div>
    <div className="modal-actions"><button onClick={close}>关闭</button>
      {!done&&<button className="button-primary" disabled={!text.trim()} onClick={()=>{
        try{
          fail("");
          if(plan){commit(base,plan.next);finish(plan.edits.length);}
          else show(prepare(ids,base.aliases,text.split(/\r?\n/),reserved));
        }catch(e){fail(e instanceof Error?e.message:"无法处理别名。");}
      }}>{plan?"确认保存 "+plan.edits.length+" 项":"预览变更"}</button>}
    </div>
  </Dialog>;
}
