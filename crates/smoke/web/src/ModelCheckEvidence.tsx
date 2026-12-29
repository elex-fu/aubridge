import { useEffect, useState } from "react";
import { fetchJson } from "./api";
import { fmtTime } from "./format";
import { sourceName } from "./SourcePicker";

type Evidence = {
  status:string; relation?:"same-route"|"different-source"|"changed-route"|"unknown";
  check?:{request_id:string;at:number;provider:string;model:string;protocol:string|null;tools:boolean|null;
    state:string;identity:string|null;current:boolean;scope:string};
};
export function ModelCheckEvidence({client,request,model,provider,revision=0,onReceipt}:{
  client:string;request?:string;model?:string;provider?:string;revision?:number;onReceipt?:(id:string)=>void;
}) {
  const [value,set]=useState<Evidence>();
  const [failed,fail]=useState(false);
  useEffect(()=>{
    const ac=new AbortController();set(undefined);fail(false);
    const query=new URLSearchParams(request?{request_id:request}:{model:model??""});
    fetchJson<Evidence>("/admin/client-connections/"+encodeURIComponent(client)+"/model-evidence?"+query,
      {cache:"no-store",signal:AbortSignal.any([ac.signal,AbortSignal.timeout(8000)])})
      .then(next=>{if(!ac.signal.aborted)set(next);}).catch(()=>{if(!ac.signal.aborted)fail(true);});
    return ()=>ac.abort();
  },[client,request,model,provider,revision]);
  if(failed)return <p className="muted">历史模型检查暂不可读取。</p>;
  const check=value?.check;
  if(!check)return request&&value?.status==="no-check"?<p className="muted">此调用之前没有可关联的基础模型检查。</p>:null;
  const different=value?.relation==="different-source" || provider!=null&&provider!==check.provider;
  const title=different?(request?"实际来源与验证来源不同":"预计来源与验证来源不同"):value?.relation==="changed-route"?"调用时的来源配置与验证时不同":
    value?.relation==="same-route"?"本次调用与历史检查使用相同来源和配置":check.scope==="structured-sample"?"历史任务样本检查":"历史基础检查";
  const outcome=check.state==="verified"?(check.scope==="structured-sample"?"结构化任务样本通过":check.tools?"工具参数格式通过":"对话检查通过"):
    check.state==="inconclusive"?"回复未满足检查条件":check.state==="failed"?"检查未通过":"检查结果不完整";
  return <section className="model-check-evidence" aria-label="验证依据">
    <strong>{title}</strong>
    <p>{sourceName(check.provider)} · <bdi>{check.model}</bdi> · {check.protocol??"协议未记录"} · {fmtTime(check.at)} · {outcome}</p>
    {different&&<p>同名模型不会继承另一来源的验证结果。请核对本次调用的实际来源。</p>}
    {!check.current&&<p>此结果仅供历史参考，来源配置或检查时效已变化。</p>}
    {check.identity&&check.identity!=="same"&&<p>{check.identity==="different"?"验证时来源回报了不同的模型 ID。":check.identity==="conflict"?"验证时来源回报的模型 ID 有冲突。":"验证时来源没有回报模型 ID。"}</p>}
    <small>{check.scope==="structured-sample"?"此检查只覆盖一个 JSON 提取与求和样本，不能推算其他任务的准确率。":"基础检查只覆盖一次固定对话或工具参数；任务质量和原应用回复需要分别核对。"}</small>
    {onReceipt&&check.request_id!==request&&<button type="button" className="ghost" onClick={()=>onReceipt(check.request_id)}>查看验证回执</button>}
  </section>;
}
