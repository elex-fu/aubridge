import {useEffect, useState} from "react";
import {fetchJson,postJson} from "./api";
import {fmtRouteReason,fmtTime} from "./format";
import type { ApplicationReceipts } from "./analytics-types";

type Limits = {daily_tokens:number|null;monthly_tokens:number|null;daily_calls:number|null;monthly_calls:number|null;monthly_usd_alert:number|null;stop_at_tokens:boolean};
type Window = {
  reset_at: number; calls: number; remaining_calls: number | null; tokens: number;
  incomplete: number; pending: number; api_equivalent_usd: number | null; unpriced: number;
};
export type ClientBudgetReport = {revision:number;editable?:boolean;policy:Limits;day:Window;month:Window;tracking_since:number;block:{code:string;retry_at:number}|null};
const fmt=(v:number)=>v.toLocaleString("zh-CN");
const amount=(v:number)=>v.toLocaleString("zh-CN",{maximumSignificantDigits:12});
const tokenUsage = (window: Window) => window.tokens === 0 && (window.incomplete > 0 || window.pending > 0)
  ? "token 用量待确认" : `${fmt(window.tokens)} 个已记录 token`;

function usageCoverage(window: Window) {
  return [
    window.pending > 0 && `${fmt(window.pending)} 个等待结算`,
    window.incomplete > 0 && `${fmt(window.incomplete)} 个用量不完整`,
  ].filter(Boolean).join(" · ");
}

function equivalent(window: Window) {
  const usd = window.api_equivalent_usd;
  if (usd == null) return window.unpriced > 0 ? "API 等值待定价" : "暂无金额估算";
  return `API 等值估算 $${amount(usd)}${window.unpriced > 0 ? "（已知部分）" : ""}`;
}

function CalendarPeriod({ label, usage }: {label: string; usage: ApplicationReceipts | null | undefined}) {
  return <div role="group" aria-label={label}><strong>{label}</strong>
    {usage === undefined ? <span>回执用量暂不可读取</span> : <>
      <span>{fmt(usage?.requests ?? 0)} 次回执 · {fmt(usage?.ok ?? 0)} 次成功</span>
      <span>输入 {usage ? usage.input ?? "未知" : 0} / 输出 {usage ? usage.output ?? "未知" : 0} token</span>
      {!!usage?.missing_tokens && <span>{fmt(usage.missing_tokens)} 条回执缺少完整用量</span>}
    </>}
  </div>;
}
export function ClientUsageSummary({ report, today, month }: {
  report?: ClientBudgetReport; today: ApplicationReceipts | null | undefined; month: ApplicationReceipts | null | undefined;
}) {
  return <div className="client-usage-summary" role="group" aria-label="本应用用量">
    <CalendarPeriod label="今日" usage={today}/><CalendarPeriod label="本月" usage={month}/>
    {report ? ([["日限额周期", report.day], ["月限额周期", report.month]] as const).map(([label, period]) =>
      <div key={label} role="group" aria-label={label}><strong>{label}</strong>
        <span>{period.remaining_calls == null ? "未设次数上限" : `还可发 ${fmt(period.remaining_calls)} 次`} · {fmtTime(period.reset_at)} 重置</span>
        {usageCoverage(period) && <span>{usageCoverage(period)}</span>}
        {label === "月限额周期" && period.calls > 0 && <span>{equivalent(period)}</span>}
      </div>) : <span>限额暂不可读取</span>}
  </div>;
}
export function budgetNotice(r:ClientBudgetReport){
  if(r.block) return fmtRouteReason(r.block.code);
  const checks = [[r.day.tokens,r.policy.daily_tokens,"日限额周期 token"],[r.month.tokens,r.policy.monthly_tokens,"月限额周期 token"],
    [r.day.calls,r.policy.daily_calls,"日限额周期请求次数"],[r.month.calls,r.policy.monthly_calls,"月限额周期请求次数"],
    [r.month.api_equivalent_usd,r.policy.monthly_usd_alert,"月限额周期 API 等值估算"]] as const;
  for(const [value,limit,label] of checks) if(limit!==null && value!==null && value>=limit*.8)
    return label+(value>=limit?"已达到提醒值":"已达到提醒值的 80%");
  return null;
}
const fields = [["daily_tokens","每日 token 提醒值"],["monthly_tokens","每月 token 提醒值"],
  ["daily_calls","每日请求次数上限"],["monthly_calls","每月请求次数上限"],["monthly_usd_alert","每月 API 等值提醒（美元）"]] as const;
function Usage({label,w}:{label:string;w:Window}){
  return <div className="budget-window"><strong>{label}</strong><span>{tokenUsage(w)} · {fmt(w.calls)} 个已发送请求</span>
    {usageCoverage(w) && <small>{usageCoverage(w)}</small>}
    <small>{equivalent(w)}</small>
    {w.remaining_calls != null && <small>还可发 {fmt(w.remaining_calls)} 次</small>}
    <small>下次重置 {fmtTime(w.reset_at)}</small></div>
}
export function ClientBudget({id,disabled,onObserve,receiptLimit,refreshRevision,onSaved}:{
  id:string;disabled:boolean;onObserve:()=>void;receiptLimit?:"client-call-limit"|"client-token-limit";
  refreshRevision?:number;onSaved?:()=>void;
}){
  const [report,setReport]=useState<ClientBudgetReport|null>(null);
  const [edit,setEdit]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [draft,setDraft]=useState<Record<string,string>>({}),[stop,setStop]=useState(false),[version,reload]=useState(0);
  const [limitLifted,setLimitLifted]=useState(false);
  const [draftRevision,setDraftRevision]=useState(0);
  const endpoint="/admin/client-connections/"+encodeURIComponent(id)+"/budget";
  useEffect(()=>{const ac=new AbortController();setError("");
    fetchJson<ClientBudgetReport>(endpoint,{signal:ac.signal,cache:"no-store"}).then(r=>{if(!ac.signal.aborted)setReport(r)}).catch(()=>{if(!ac.signal.aborted){setReport(null);setError("暂时无法读取用量保护。")}});
    return ()=>ac.abort();
  },[endpoint,version,refreshRevision]);
  function start(){if(!report)return;setDraftRevision(report.revision);setDraft(Object.fromEntries(fields.map(([k])=>[k,report.policy[k]?.toString()??""])));setStop(report.policy.stop_at_tokens);setMessage("");setError("");setLimitLifted(false);setEdit(true);}
  async function save(){if(!report || busy)return;
    const policy:Limits={daily_tokens:null,monthly_tokens:null,daily_calls:null,monthly_calls:null,monthly_usd_alert:null,stop_at_tokens:stop};
    for(const [k] of fields){const v=(draft[k]??"").trim();if(!v)continue;const n=Number(v);
      if(!Number.isFinite(n) || (k==="monthly_usd_alert" ? n<=0 || n>1e9 : !Number.isSafeInteger(n) || n<0 || n>1e12)) {setError("请填写有效的非负整数。美元提醒须大于零。");return;}policy[k]=n;}
    if(stop && policy.daily_tokens==null && policy.monthly_tokens==null){setError("请先填写每日或每月 token 提醒值。");return;}
    setBusy(true);setError("");
    try{const next=await postJson<ClientBudgetReport>(endpoint,{expected_revision:draftRevision,policy},AbortSignal.timeout(12000));setReport(next);setEdit(false);setMessage("已保存，只影响这个应用。");
      setLimitLifted(!!report.block && !next.block);onSaved?.();}
    catch{setEdit(false);setMessage("未能确认保存结果。已重新读取，请核对后再修改。");reload(n=>n+1);}
    finally{setBusy(false);}
  }
  return <section className="client-section" aria-label={receiptLimit ? "本次限额处理" : "此应用的用量保护"}><div className="panel-heading"><h3>{receiptLimit ? "此应用的当前限额" : "此应用的用量保护"}</h3>
    <button className="ghost" disabled={busy||edit} onClick={()=>{setMessage("");reload(n=>n+1)}}>刷新用量</button></div>
    {report && <>{receiptLimit ? <>
      {([["日", report.day, report.policy.daily_tokens], ["月", report.month, report.policy.monthly_tokens]] as const).map(([period,w,tokenLimit]) => {
        if (receiptLimit === "client-call-limit") return w.remaining_calls != null &&
          <p key={period}>{period}限额周期还可用 {fmt(w.remaining_calls)} 次请求 · {fmtTime(w.reset_at)} 重置</p>;
        return tokenLimit != null && <p key={period}>{period}限额周期已记录 {fmt(w.tokens)} token，提醒值 {fmt(tokenLimit)}
          {usageCoverage(w) ? ` · ${usageCoverage(w)}` : ` · 距提醒值还差 ${fmt(Math.max(0, tokenLimit-w.tokens))}`} · {fmtTime(w.reset_at)} 重置</p>;
      })}
      {(disabled || report.editable === false) ? <p>此连接已停用。</p> : !report.block && <p>这条回执记录了此前的拦截。当前限额允许再次尝试。</p>}
    </> : <><div className="budget-windows"><Usage label="日限额周期" w={report.day}/><Usage label="月限额周期" w={report.month}/></div>
      <p className="muted">按 UTC 自然日和月份统计，重置时间按本机时区显示。计数从 {fmtTime(Math.max(report.tracking_since,0))} 启用本功能后开始。金额仅为 API 等值估算。</p>
    </>}
      {budgetNotice(report) && <p className="alert" role="status">{budgetNotice(report)}。{report.block && (report.block.code==="client-usage-pending"?"等待回执后再试。若上次异常退出，将保留未结算的请求直到相应周期重置。":`可在 ${fmtTime(report.block.retry_at)} 后重试，或调整本应用的设置。`)}</p>}
      {!edit && <><p>{fields.filter(([k])=>report.policy[k]!=null).map(([k,l])=>l+" "+(k==="monthly_usd_alert"?amount:fmt)(report.policy[k]!)).join(" · ") || "尚未设置提醒或上限。"}
        {(report.policy.daily_tokens!==null||report.policy.monthly_tokens!==null) && (report.policy.stop_at_tokens?" · 达到 token 提醒值后暂停新请求":" · token 仅提醒")}</p>
        {!disabled && report.editable !== false && <button className="ghost" onClick={start}>{receiptLimit ? "调整此应用上限" : "设置用量保护"}</button>}</>}
      {edit && <form onSubmit={e=>{e.preventDefault();void save()}}>
        <p>不需要的项目可留空。次数或 token 填 0 会立即达到该项阈值。美元金额须大于零，只用于提醒。提醒会显示在应用列表和此页。</p>
        <div className="budget-inputs">{fields.map(([k,l])=><label key={k}>{l}<input type="number" min={k==="monthly_usd_alert"?0.00000001:0} max={k==="monthly_usd_alert"?1e9:1e12} step={k==="monthly_usd_alert"?"any":"1"} placeholder="不设置" value={draft[k]??""} disabled={busy} onChange={e=>setDraft({...draft,[k]:e.target.value})}/></label>)}</div>
        <label className="check"><input type="checkbox" checked={stop} disabled={busy} onChange={e=>setStop(e.target.checked)}/> 达到 token 提醒值后暂停新请求</label>
        <p className="muted">次数上限在发往厂商前执行。token 以厂商回执为准，最后一条回复可能跨过提醒值。启用暂停后，本应用一次放行一条，若用量缺失将暂停到周期重置。查询模型列表不计数。</p>
        <div className="actions"><button type="submit" className="button-primary" disabled={busy}>保存用量保护</button><button type="button" className="ghost" disabled={busy} onClick={()=>{setEdit(false);setError("")}}>取消修改</button></div>
      </form>}</>}
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {limitLifted && report && !report.block && !disabled && <div>
      <p>本机已解除这项限制。请到原应用发一条消息，收到新回执后再确认结果。</p>
      <p>如果 Magpie 仍显示上一次 Aubridge 的次数或 token 上限，可在 Magpie 的「供应商」打开对应来源，点「立即重试」。若提示厂商限流，请按厂商给出的时间重试。</p>
    </div>}
    {report && !report.block && !disabled && report.editable !== false && (limitLifted || receiptLimit) &&
      <button className="ghost" onClick={onObserve}>观察原应用的新回执</button>}
  </section>
}
