import {useState} from "react";
import {postJson,type ProviderSourceRow} from "./api";
import {fmtTime} from "./format";
export function ZhipuPrice({provider,onRefresh}:{provider:ProviderSourceRow;onRefresh:()=>void}){
  const [busy,setBusy]=useState(false),[err,setErr]=useState("");
  const proof=provider.source_health?.cost.price_evidence;
  if(!proof)return null;
  return <section className="client-section" aria-label="智谱免费价格依据"><h4>智谱免费价格依据</h4>
    <p role="status">{proof.verified?`已核对 ${proof.model} 的基础文本价格。有效至 ${fmtTime(proof.expires_at)}。`:
      proof.status === "expired" ? "免费价格依据已过期。请重新核对官方价格。" :
      proof.checked_at ? "当前无法确认免费，这个模型不会用于只用确认免费的请求。" : "尚未核对，暂不用于只用确认免费的请求。"}
    {proof.checked_at && ` 最近核对 ${fmtTime(proof.checked_at)}。`}</p>
    {!proof.verified && proof.last_verified_at && <p className="muted">上次核对通过 {fmtTime(proof.last_verified_at)}。</p>}
    <p className="muted">核对使用国内标准 API 的基础文本价格，覆盖输入、输出、缓存命中和缓存存储。核对公开价目无需 Key。 <a href="https://docs.bigmodel.cn/cn/guide/start/pricing" target="_blank" rel="noreferrer">查看智谱官方价目 ↗</a></p>
    <button className="ghost" disabled={busy} onClick={async()=>{setBusy(true);setErr("");try{await postJson("/admin/providers/zhipu/price",{},AbortSignal.timeout(15000));onRefresh()}catch{setErr("未能完成核对，请稍后重试。")}finally{setBusy(false)}}}>{busy?"核对中…":"核对智谱官方价格"}</button>
    {err&&<p role="alert">{err}</p>}</section>;
}
