import { useEffect, useState } from "react";
import { fetchJson } from "./api";
import { fmtTime } from "./format";
import { sourceName } from "./SourcePicker";
import { Dialog } from "./Dialog";
import { CopyBtn } from "./CopyButton";

type App={id:string;name:string;explicit:boolean;recent:boolean};
type Change={at:number;provider:string;model:string;event:"added"|"removed"|"reduced";stale:boolean;configured:boolean;apps:App[]};
type Notice={changes:Change[];history_available?:boolean};
const labels={added:"新增",removed:"不再列出",reduced:"能力下调"};
const empty:Notice={changes:[]};

function Alternative({app}:{app:App}){
  const [state,set]=useState<{model?:string;pending?:boolean;empty?:boolean}>({});
  async function check(){
    set({pending:true});
    try{
      const info=await fetchJson<{choices:{model:string}[]}>("/admin/client-connections/"+encodeURIComponent(app.id)+"/recommendations",{signal:AbortSignal.timeout(8000)});
      set({model:info.choices[0]?.model,empty:!info.choices.length});
    }catch{set({empty:true});}
  }
  return <div className="assist-line">
    <span>{app.name} · {app.recent?"近 30 天用过":""}{app.explicit?(app.recent?" · ":"")+"已列入授权":""}</span>
    {state.model?<><code>{state.model}</code><CopyBtn label="复制推荐 ID" text={state.model}/></>:
      state.empty?<small>暂时没有推荐，请检查应用限制</small>:
      <button className="ghost" disabled={state.pending} onClick={check}>查找可用推荐</button>}
  </div>;
}
export function ModelChanges({tab,go,disabled}:{tab:string;go:()=>void;disabled:boolean}){
  const [notice,set]=useState<Notice>(empty);
  const [ignored,dismiss]=useState("");
  const [show,open]=useState(false);
  const [limit,more]=useState(20);
  const [failed,fail]=useState(false);
  useEffect(()=>{
    let current:AbortController|undefined;
    const read=()=>{
      if(document.hidden)return;
      current?.abort();
      const ac=current=new AbortController();
      fetchJson<Notice>("/admin/model-changes",{cache:"no-store",signal:AbortSignal.any([ac.signal,AbortSignal.timeout(7000)])})
        .then(data=>{if(!ac.signal.aborted){set(data);fail(false);}})
        .catch(()=>{if(!ac.signal.aborted){set(empty);fail(true);}});
    };
    read();
    const timer=window.setInterval(read,60000);
    window.addEventListener("aubridge:catalog-change",read);
    document.addEventListener("visibilitychange",read);
    return ()=>{current?.abort();window.clearInterval(timer);window.removeEventListener("aubridge:catalog-change",read);document.removeEventListener("visibilitychange",read);};
  },[]);
  if(!["models","agents","providers"].includes(tab))return null;
  if(failed)return tab==="models"?<p className="muted" role="status">目录变化暂时无法读取。</p>:null;
  const list=notice.changes;
  const key=JSON.stringify(list);
  if(!list.length||(tab!=="models"&&ignored===key))return null;
  const count=new Set(list.flatMap(c=>c.apps.map(a=>a.id))).size;
  const close=()=>{open(false);more(20);};
  return <>
    <div className="assist-banner" aria-label="模型目录变化">
      <strong>模型目录有 {list.length} 项变化</strong>
      <span>{count?count+" 个应用值得核对":notice.history_available?"未发现关联的活跃应用":"调用历史暂不可读"}</span>
      <button className="ghost" onClick={()=>open(true)}>查看影响</button>
      {tab!=="models"&&<button className="ghost" onClick={()=>dismiss(key)}>知道了</button>}
    </div>
    {show&&<Dialog labelledBy="change-heading" className="modal-wide changes-dialog" onClose={close}>
      <div className="modal-header"><h2 id="change-heading">哪些应用需要检查？</h2></div>
      <div className="modal-body">
        <p>本次启动后各来源最近一次变化。按当前授权名单与近 30 天成功调用核对。应用配置未改动。</p>
        {!notice.history_available&&<p role="alert">调用历史暂不可读，仅显示授权名单。</p>}
        {list.slice(0,limit).map(c=><section key={c.provider+"/"+c.model+"/"+c.at}>
          <strong>{labels[c.event]} · <bdi>{c.model}</bdi></strong>
          <small>{sourceName(c.provider)} · {fmtTime(c.at)}{c.stale?" · 目录已过期，请刷新":""}</small>
          {c.event==="removed"&&<p>{c.configured?"本机仍配置了同名模型，请核对可用来源。":"本机当前没有列出此模型。请为相关应用检查替代选项。"}</p>}
          {c.event==="added"&&<p>新增条目仍需检查来源、费用和应用授权。</p>}
          {c.apps.map(a=><Alternative app={a} key={a.id}/>)}
        </section>)}
        {limit<list.length&&<button className="ghost" onClick={()=>more(limit+20)}>显示更多变化</button>}
      </div>
      <div className="modal-actions"><button onClick={close}>关闭</button><button disabled={disabled} className="button-primary" onClick={()=>{close();go();}}>查看应用连接</button></div>
    </Dialog>}
  </>;
}
