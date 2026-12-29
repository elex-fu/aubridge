import { rankModels } from "./modelIdentity";
import { useEffect, useRef, useState } from "react";
import { fetchJson, postJson } from "./api";

export function ModelScopeFields({options, selected, onChange, disabled = false}: {
  options:string[]; selected:string[]|null; onChange:(value:string[]|null)=>void; disabled?:boolean;
}) {
  const [query, setQuery] = useState("");
  const allOptions = [...new Set([...options, ...(selected ?? [])])];
  const searchable = allOptions.length > 5;
  const shown = searchable ? rankModels(allOptions, query).map(hit => hit.id) : allOptions;
  return <fieldset disabled={disabled}><legend>此应用可用的模型</legend>
    <label className="check"><input type="radio" name="app-model-policy" checked={selected===null} onChange={()=>onChange(null)}/>允许网关的全部模型</label>
    <label className="check"><input type="radio" name="app-model-policy" checked={selected!==null} onChange={()=>onChange([])}/>只允许选定的具体模型</label>
    {selected!==null && <><p>选中原应用要填写的模型 ID。自动路由和模型分组不在名单内。</p>
      {searchable && <label>查找具体模型<input type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>}
      {searchable && <p>已选 {selected.length} 个模型{!shown.length && " · 没有匹配的模型"}</p>}
      {!options.length && <p>还没有来源提供具体模型。可以先连接来源，再回来选择。</p>}
      <div className="scope-model-options">{shown.map(model=><label className="check" key={model}><input type="checkbox" checked={selected.includes(model)}
        onChange={e=>onChange(e.target.checked?[...selected,model]:selected.filter(m=>m!==model))}/>{model}{!options.includes(model) && "（当前不可用）"}</label>)}</div></>}
  </fieldset>;
}

export function AppModelScope<T extends {id:string;revision:number;allowed_models:string[]|null}>({row,options,onSaved}:{row:T;options:string[];onSaved:(value:T)=>void}) {
  const [editing,setEditing]=useState(false), [all,setAll]=useState(!row.allowed_models), [models,setModels]=useState<string[]>(row.allowed_models ?? []);
  const [busy,setBusy]=useState<"save"|"read"|null>(null), [message,setMessage]=useState(""), [base,setBase]=useState(row.revision);
  const [unknown,setUnknown]=useState(false);
  const pending=useRef<AbortController|null>(null), latest=useRef(row);
  latest.current=row;
  useEffect(()=>()=>{pending.current?.abort();pending.current=null},[row.id]);
  const current=(request:AbortController,id:string)=>pending.current===request && !request.signal.aborted && latest.current.id===id;
  const valid=(value:T|undefined,id:string)=>value?.id===id && Number.isSafeInteger(value.revision) && value.revision>=latest.current.revision &&
    (value.allowed_models===null || Array.isArray(value.allowed_models) && value.allowed_models.every(model=>typeof model==="string"));
  const apply=(value:T)=>{
    onSaved(value);setModels(value.allowed_models ?? []);setAll(value.allowed_models===null);setBase(value.revision);setEditing(false);setUnknown(false);
  };
  const finish=(request:AbortController,id:string)=>{if(current(request,id)){pending.current=null;setBusy(null)}};
  const readCurrent=async(request:AbortController,id:string)=>{
    setBusy("read");
    try{
      const result=await fetchJson<{connections:T[]}>("/admin/client-connections",{
        cache:"no-store",signal:AbortSignal.any([request.signal,AbortSignal.timeout(8000)]),
      });
      if(!current(request,id))return;
      const value=Array.isArray(result.connections)?result.connections.find(item=>item?.id===id):undefined;
      if(!valid(value,id))throw new Error();
      apply(value!);setMessage("未能确认本次保存。已重新读取当前模型范围，请核对后再修改。");
    }catch{
      if(current(request,id))setMessage("保存结果尚未确认，当前模型范围也暂时无法读取。请先重新读取；不会自动重复保存。");
    }
  };
  const refresh=async()=>{
    if(pending.current)return;
    const request=new AbortController(), id=row.id;
    pending.current=request;setMessage("");
    try{await readCurrent(request,id)}finally{finish(request,id)}
  };
  const open=()=>{if(pending.current||unknown)return;setModels(row.allowed_models ?? []);setAll(!row.allowed_models);setBase(row.revision);setMessage("");setEditing(true)};
  const save=async()=>{
    if(pending.current || unknown || (!all && !models.length))return;
    const request=new AbortController(), id=row.id, submitted=all?null:[...models];
    pending.current=request;setBusy("save");setMessage("");
    try{
      const v=await postJson<{connection:T}>("/admin/client-connections/"+encodeURIComponent(id)+"/models",
        submitted===null?{mode:"all",expected_revision:base}:{mode:"selected",expected_revision:base,models:submitted},
        AbortSignal.any([request.signal,AbortSignal.timeout(15000)]));
      if(!current(request,id))return;
      if(!valid(v.connection,id) || (submitted===null ? v.connection.allowed_models!==null :
        !v.connection.allowed_models || v.connection.allowed_models.length!==submitted.length || !submitted.every(model=>v.connection.allowed_models!.includes(model))))throw new Error();
      apply(v.connection);setMessage("已保存此应用的模型范围。");
    }catch{
      if(!current(request,id))return;
      setUnknown(true);setMessage("保存结果尚未确认，正在核对当前模型范围…");
      // A response can be lost after the write commits. Read the new revision;
      // never repeat the mutation using the old revision or assume it failed.
      await readCurrent(request,id);
    }finally{finish(request,id)}
  };
  return <section className="section-details" aria-label="此应用的模型范围"><h3>此应用可用的模型</h3>
    <p>{unknown && "上次读取的范围（当前状态待核对）："}{row.allowed_models ? row.allowed_models.join(" · ") : "使用当前费用范围内的模型与自动路由"}</p>
    {!editing ? <button className="ghost" disabled={!!busy||unknown} onClick={open}>修改模型范围</button> :
      <><ModelScopeFields options={options} selected={all?null:models} disabled={!!busy||unknown}
        onChange={next=>{setAll(next===null); if(next!==null && !all)setModels(next)}}/>
      <button disabled={!!busy} onClick={()=>setEditing(false)}>取消模型修改</button> <button disabled={!!busy||unknown||(!all&&!models.length)} onClick={()=>void save()}>保存模型名单</button></>}
    {busy && <p role="status">{busy==="save"?"正在保存模型范围…":"正在读取当前模型范围…"}</p>}
    {unknown && <button className="ghost" disabled={!!busy} onClick={()=>void refresh()}>重新读取模型范围</button>}
    {message && <p role="status">{message}</p>}
  </section>;
}
