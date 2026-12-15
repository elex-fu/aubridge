import { useEffect, useRef, useState } from "react";
import type { DecisionRow } from "./api";
import { fmtRouteReason, fmtTime } from "./format";
import { SourceInspection } from "./Providers";
import { projectTrace } from "./Proxy";
import "./ReceiptSourceLimits.css";

function sourceLimit(reason?: string) {
  switch (reason) {
    case "account-rate-limit": case "model-rate-limit":
    case "account-quota-exhausted": case "model-quota-exhausted":
    case "account-credit-exhausted": case "rate-limited":
      return fmtRouteReason(reason);
    default: return null;
  }
}

export function ReceiptSourceLimits({ decision }: { decision: DecisionRow }) {
  const [inspected, setInspected] = useState<string | null>(null);
  const region = useRef<HTMLElement>(null);
  const returnTo = useRef<string | null>(null);
  const buttons = useRef(new Map<string, HTMLButtonElement>());
  useEffect(() => {
    if (inspected) region.current?.querySelector("button")?.focus();
    else if (returnTo.current) {
      buttons.current.get(returnTo.current)?.focus();
      returnTo.current = null;
    }
  }, [inspected]);
  const trace = projectTrace(decision);
  const local = [
    "client-call-limit", "client-token-limit", "client-usage-pending",
    "client-usage-unknown", "client-budget-unavailable",
  ].includes(decision.outcome);
  if (local) return <section className="alert receipt-limit-note" aria-label="本机应用用量保护">
    <strong>本机应用用量保护</strong>
    <p>{fmtRouteReason(decision.outcome)}。{Array.isArray(decision.attempts) && decision.attempts.length === 0 && "网关在转发前拦下了这次请求。"}
      {decision.outcome === "client-usage-pending" ? "请等待此前请求结算后再试。" :
        decision.outcome === "client-usage-unknown" ? "请在此应用的用量保护中核对未完整报告的用量。" :
        decision.outcome === "client-budget-unavailable" ? "请稍后重新读取此应用的用量。" : "请查看此应用的用量和重置时间。"}</p>
  </section>;

  const evidence: { id?: string; text: string; reason?: string }[] = [];
  const completeOrder = Array.isArray(decision.attempts) && decision.attempts.length === trace.attempts?.length;
  for (const [index, attempt] of (trace.attempts ?? []).entries()) {
    const inStream = sourceLimit(attempt.stream_limit_reason);
    const label = inStream || sourceLimit(attempt.reason);
    if (attempt.status !== 429 && !label) continue;
    const status = attempt.status === 429 || attempt.status === 402 ? `HTTP ${attempt.status} · ` : "";
    evidence.push({id:attempt.id, reason:inStream ? attempt.stream_limit_reason : attempt.reason,
      text:`${completeOrder ? `第 ${index+1} 次尝试` : "来源尝试"} · ${inStream ? "回复途中受限 · " : status}${label ?? "来源限制了这次请求，未记明具体原因"}`});
  }
  for (const skip of trace.skipped ?? []) {
    const label = sourceLimit(skip.reason);
    if (!label) continue;
    const retry = skip.retry_at != null && Number.isFinite(skip.retry_at) && skip.retry_at > 0
      ? `。当时预计可重试时间为 ${fmtTime(skip.retry_at)}` : "";
    evidence.push({id:skip.id, reason:skip.reason, text:`当时跳过此候选 · ${label}，未发出这次尝试${retry}`});
  }
  if (!evidence.length && decision.outcome !== "rate-limited") return null;
  const ids = [...new Set(evidence.map(item => item.id).filter((id): id is string => Boolean(id)))];
  const chosen = trace.attempts?.filter(attempt => attempt.chosen === true);
  const succeeded = decision.outcome === "ok";
  const completedBy = succeeded && chosen?.length === 1 && chosen[0].id && chosen[0].id === decision.provider
    ? chosen[0].id : null;
  if (inspected) return <section ref={region} aria-label="回执关联来源">
    <SourceInspection providerId={inspected} onBack={() => setInspected(null)} requestFacts={<p>
      请求 <code>{decision.request_id}</code> · {fmtTime(decision.ts)}。{evidence.filter(item=>item.id===inspected).map(item=>item.text).join("；")}
    </p>}/>
  </section>;
  return <section ref={region} className={`alert receipt-limit-note${succeeded ? " succeeded" : ""}`} aria-label="来源限流与额度">
    <strong>{succeeded ? "本次已成功，部分来源当时受限" : "模型来源当时受限"}</strong>
    {completedBy && <p>最终成功回复的来源为 <strong>{completedBy}</strong>。</p>}
    {evidence.length ? <ul>{evidence.map((item,index)=><li key={index}><strong>{item.id || "来源未记录"}</strong> · {item.text}</li>)}</ul> :
      <p>网关记录了来源限流或额度等待，未保存可确认对应来源的明细。</p>}
    {succeeded ? <p>本次已收到回复。若同一来源反复受限，可打开快照核对来源状态。</p> :
      <p>{evidence.some(item=>item.reason === "account-credit-exhausted") ? "请在来源账号核对余额及可用通道。" :
      evidence.some(item=>item.reason === "account-quota-exhausted" || item.reason === "model-quota-exhausted") ? "请在来源账号核对额度和重置时间，再决定何时重试。" :
      "请先查看来源状态和重试时间，再决定何时重试。"} 调高本机应用上限无法解除来源限制。</p>}
    {ids.map(id=><button type="button" className="ghost" key={id}
      ref={button=>{if(button) buttons.current.set(id,button); else buttons.current.delete(id);}}
      onClick={()=>{returnTo.current=id;setInspected(id);}}>查看来源快照 · {id}</button>)}
  </section>;
}
