import { useState } from "react";
import { postJson } from "./api";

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
      <><label className="check"><input type="radio" name="app-model-policy" checked={all} onChange={()=>setAll(true)}/>允许网关的全部模型</label>
      <label className="check"><input type="radio" name="app-model-policy" checked={!all} onChange={()=>setAll(false)}/>只允许选定的具体模型</label>
      {!all && <><p>原应用需要填写选中的模型 ID。自动别名和分组不会进入这份名单，已有费用与用量保护继续生效。</p>
        {!options.length && <p>还没有来源提供具体模型。可以先连接来源，再回来选择。</p>}
        {[...new Set([...options,...models])].map(m=><label className="check" key={m}><input type="checkbox" checked={models.includes(m)} onChange={e=>setModels(xs=>e.target.checked?[...xs,m]:xs.filter(x=>x!==m))}/>{m}{!options.includes(m) && "（当前不可用）"}</label>)}</>}
      <button disabled={busy} onClick={()=>setEditing(false)}>取消模型修改</button> <button disabled={busy||(!all&&!models.length)} onClick={()=>void save()}>保存模型名单</button></>}
    {message && <p role="status">{message}</p>}
  </section>;
}
