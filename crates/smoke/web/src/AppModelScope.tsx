import { rankModels } from "./modelIdentity";
import { useState } from "react";
import { postJson } from "./api";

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
  const [busy,setBusy]=useState(false), [message,setMessage]=useState(""), [base,setBase]=useState(row.revision);
  const open=()=>{setModels(row.allowed_models ?? []);setAll(!row.allowed_models);setBase(row.revision);setMessage("");setEditing(true)};
  const save=async()=>{
    if(busy || (!all && !models.length))return;
    setBusy(true); setMessage("");
    try{
      const v=await postJson<{connection:T}>("/admin/client-connections/"+encodeURIComponent(row.id)+"/models",all?{mode:"all",expected_revision:base}:{mode:"selected",expected_revision:base,models});
      if(v.connection.id!==row.id)throw new Error();onSaved(v.connection);setEditing(false);setMessage("已保存此应用的模型范围。");
    }catch{setMessage("未能确认保存。请重新打开连接，核对当前模型与授权。");}finally{setBusy(false)}
  };
  return <section className="section-details" aria-label="此应用的模型范围"><h3>此应用可用的模型</h3>
    <p>{row.allowed_models ? row.allowed_models.join(" · ") : "使用当前费用范围内的模型与自动路由"}</p>
    {!editing ? <button className="ghost" onClick={open}>修改模型范围</button> :
      <><ModelScopeFields options={options} selected={all?null:models} disabled={busy}
        onChange={next=>{setAll(next===null); if(next!==null && !all)setModels(next)}}/>
      <button disabled={busy} onClick={()=>setEditing(false)}>取消模型修改</button> <button disabled={busy||(!all&&!models.length)} onClick={()=>void save()}>保存模型名单</button></>}
    {message && <p role="status">{message}</p>}
  </section>;
}
