import {useEffect, useRef, useState} from "react";
import {fetchJson,postJson} from "./api";
import {fmtRouteReason,fmtTime} from "./format";
import type { ApplicationReceipts } from "./analytics-types";

type Limits = {
  daily_tokens:number|null; weekly_tokens?:number|null; monthly_tokens:number|null;
  daily_calls:number|null; weekly_calls?:number|null; monthly_calls:number|null;
  monthly_usd_alert:number|null; stop_at_tokens:boolean;
};
type Window = {
  reset_at: number; calls: number; remaining_calls: number | null; tokens: number;
  incomplete: number; pending: number; api_equivalent_usd: number | null; unpriced: number;
};
export type ClientBudgetReport = {revision:number;editable?:boolean;policy:Limits;day:Window;week?:Window;month:Window;tracking_since:number;block:{code:string;retry_at:number}|null};
const periods = [
  {id:"day", name:"日", calls:"daily_calls", tokens:"daily_tokens", reset:"每日 UTC 00:00 重置"},
  {id:"week", name:"周", calls:"weekly_calls", tokens:"weekly_tokens", reset:"每周一 UTC 00:00 重置"},
  {id:"month", name:"月", calls:"monthly_calls", tokens:"monthly_tokens", reset:"每月 1 日 UTC 00:00 重置"},
] as const;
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
    <small>{label === "今日" ? "本机今日 00:00 起，含被拒回执" : "本机本月 1 日 00:00 起"}</small>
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
    {report ? periods.map(({id,name,reset,tokens}) => {
      const period = report[id], label = name + "限额周期";
      return period && <div key={id} role="group" aria-label={label}><strong>{label}</strong>
        <span>已计入限额 {fmt(period.calls)} 次</span>
        <span>{period.remaining_calls == null ? "未设次数上限" : `还可发 ${fmt(period.remaining_calls)} 次`} · {fmtTime(period.reset_at)} 重置</span>
        {report.policy[tokens] != null && <span>{tokenUsage(period)} · 提醒值 {fmt(report.policy[tokens])}</span>}
        <small>{reset}，上方为本机时间</small>
        {usageCoverage(period) && <span>{usageCoverage(period)}</span>}
        {id === "month" && report.policy.monthly_usd_alert != null && period.calls > 0 && <span>{equivalent(period)}</span>}
      </div>;
    }) : <span>限额暂不可读取</span>}
  </div>;
}
export function budgetNotice(r:ClientBudgetReport, threshold = 80){
  if(r.block) return fmtRouteReason(r.block.code);
  const checks = [[r.day.tokens,r.policy.daily_tokens,"日限额周期 token"],[r.week?.tokens,r.policy.weekly_tokens,"周限额周期 token"],[r.month.tokens,r.policy.monthly_tokens,"月限额周期 token"],
    [r.day.calls,r.policy.daily_calls,"日限额周期请求次数"],[r.week?.calls,r.policy.weekly_calls,"周限额周期请求次数"],[r.month.calls,r.policy.monthly_calls,"月限额周期请求次数"],
    [r.month.api_equivalent_usd,r.policy.monthly_usd_alert,"月限额周期 API 等值估算"]] as const;
  let approaching = null;
  for(const [value,limit,label] of checks) {
    if(limit == null || value == null) continue;
    if(value >= limit) return label + "已达到提醒值";
    if(value * 100 >= limit * threshold) approaching ??= label + "已达到提醒值的 " + threshold + "%";
  }
  return approaching;
}

function retryGuidance(report: ClientBudgetReport) {
  if (!report.block) return "";
  if (periods.some(({calls,tokens}) => report.policy[calls] === 0 ||
      (report.policy.stop_at_tokens && report.policy[tokens] === 0))) {
    return "有一项上限设为 0，周期重置后仍会暂停。继续发送前请调高或移除该上限。";
  }
  if (report.block.code === "client-usage-pending") {
    return "等待回执后再试。若上次异常退出，将保留未结算的请求直到相应周期重置。";
  }
  return `可在 ${fmtTime(report.block.retry_at)} 后重试，或调整本应用的设置。`;
}
const fields = [["daily_tokens","每日 token 提醒值"],["weekly_tokens","每周 token 提醒值"],["monthly_tokens","每月 token 提醒值"],
  ["daily_calls","每日请求次数上限"],["weekly_calls","每周请求次数上限"],["monthly_calls","每月请求次数上限"],["monthly_usd_alert","每月 API 等值提醒（美元）"]] as const;
type CallChange = {field: typeof periods[number]["calls"]; label: string; before: number; after: number};
type CallSnapshot = {day_reset_at:number; week_reset_at?:number; month_reset_at:number; day_calls:number; week_calls?:number; month_calls:number};
function nextCallChanges(report: ClientBudgetReport): CallChange[] {
  if (report.block?.code !== "client-call-limit" || report.editable === false) return [];
  const changes: CallChange[] = [];
  for (const {id, calls:field, tokens, name} of periods) {
    const window = report[id], tokenCap = report.policy[tokens], cap = report.policy[field];
    if (!window) continue;
    if (id === "week" && cap == null && tokenCap == null) continue;
    if (window.pending || (report.policy.stop_at_tokens && tokenCap != null &&
        (window.tokens >= tokenCap || window.incomplete > 0))) return [];
    if (cap != null && window.calls >= cap) {
      const after = window.calls + 1;
      if (!Number.isSafeInteger(after) || after > 1e12) return [];
      changes.push({field, label:`每${name}请求次数上限`, before: cap, after});
    }
  }
  return changes;
}
function Usage({label,w}:{label:string;w:Window}){
  return <div className="budget-window"><strong>{label}</strong><span>{tokenUsage(w)} · {fmt(w.calls)} 个已发送请求</span>
    {usageCoverage(w) && <small>{usageCoverage(w)}</small>}
    <small>{equivalent(w)}</small>
    {w.remaining_calls != null && <small>还可发 {fmt(w.remaining_calls)} 次</small>}
    <small>下次重置 {fmtTime(w.reset_at)}</small></div>
}
type ClientBudgetProps = {
  id:string;disabled:boolean;onObserve:()=>void;receiptLimit?:"client-call-limit"|"client-token-limit";
  refreshRevision?:number;onSaved?:()=>void;focusOnOpen?:boolean;
};
export function ClientBudget(props: ClientBudgetProps) {
  return <ClientBudgetContent key={props.id} {...props}/>;
}
function ClientBudgetContent({id,disabled,onObserve,receiptLimit,refreshRevision,onSaved,focusOnOpen}:ClientBudgetProps){
  const [report,setReport]=useState<ClientBudgetReport|null>(null);
  const [edit,setEdit]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(""),[message,setMessage]=useState("");
  const [reading,setReading]=useState(true),[readError,setReadError]=useState("");
  const [draft,setDraft]=useState<Record<string,string>>({}),[stop,setStop]=useState(false),[version,reload]=useState(0);
  const [limitLifted,setLimitLifted]=useState(false);
  const [draftRevision,setDraftRevision]=useState(0);
  const [proposal,setProposal]=useState<{changes:CallChange[];snapshot:CallSnapshot} | null>(null);
  const editableFields = fields.filter(([key]) => report?.week || (key !== "weekly_tokens" && key !== "weekly_calls"));
  const heading=useRef<HTMLHeadingElement>(null);
  const pendingRead=useRef<AbortController|null>(null),pendingSave=useRef<AbortController|null>(null);
  const unconfirmedSave=useRef(false);
  useEffect(()=>{if(focusOnOpen) heading.current?.focus();},[id,focusOnOpen]);
  useEffect(()=>()=>{pendingSave.current?.abort();pendingSave.current=null;},[]);
  const endpoint="/admin/client-connections/"+encodeURIComponent(id)+"/budget";
  useEffect(()=>{
    if(pendingSave.current)return;
    const ac=new AbortController(),signal=AbortSignal.any([ac.signal,AbortSignal.timeout(8000)]);
    pendingRead.current=ac;setReading(true);setReadError("");
    fetchJson<ClientBudgetReport>(endpoint,{signal,cache:"no-store"}).then(r=>{
      if(pendingRead.current!==ac || signal.aborted)return;
      setReport(r);
      if(unconfirmedSave.current){
        unconfirmedSave.current=false;
        setMessage("已重新读取当前生效的用量保护，请核对后再修改。之前的保存没有自动重试。");
      }
    }).catch(()=>{
      if(pendingRead.current!==ac || ac.signal.aborted)return;
      setReadError(signal.aborted ? "用量保护读取超时，请重新刷新。" : "暂时无法读取用量保护，请重新刷新。");
    }).finally(()=>{
      if(pendingRead.current===ac){pendingRead.current=null;setReading(false);}
    });
    return ()=>{ac.abort();if(pendingRead.current===ac)pendingRead.current=null;};
  },[endpoint,version,refreshRevision]);
  const currentReport=!!report && !reading && !readError;
  function start(changes: CallChange[] = []) {
    if(!report || !currentReport || busy)return;
    const values = Object.fromEntries(editableFields.map(([k])=>[k,report.policy[k]?.toString()??""]));
    for (const {field,after} of changes) values[field] = String(after);
    setProposal(changes.length ? {changes, snapshot:{
      day_reset_at:report.day.reset_at, month_reset_at:report.month.reset_at,
      day_calls:report.day.calls, month_calls:report.month.calls,
      ...(report.week && {week_reset_at:report.week.reset_at, week_calls:report.week.calls}),
    }} : null);
    setDraftRevision(report.revision);setDraft(values);setStop(report.policy.stop_at_tokens);
    setMessage("");setError("");setLimitLifted(false);setEdit(true);
  }
  async function save(){if(!report || !currentReport || pendingSave.current || busy || disabled || report.editable === false)return;
    const policy:Limits={daily_tokens:null,monthly_tokens:null,daily_calls:null,monthly_calls:null,monthly_usd_alert:null,stop_at_tokens:stop,
      ...(report.week && {weekly_tokens:null, weekly_calls:null})};
    for(const [k] of editableFields){const v=(draft[k]??"").trim();if(!v)continue;const n=Number(v);
      if(!Number.isFinite(n) || (k==="monthly_usd_alert" ? n<=0 || n>1e9 : !Number.isSafeInteger(n) || n<0 || n>1e12)) {setError("请填写有效的非负整数。美元提醒须大于零。");return;}policy[k]=n;}
    if(stop && !periods.some(({tokens}) => policy[tokens] != null)){setError("请至少填写一个周期的 token 提醒值。");return;}
    const request=new AbortController();pendingSave.current=request;
    pendingRead.current?.abort();pendingRead.current=null;
    setBusy(true);setError("");
    try{
      const next=await postJson<ClientBudgetReport>(endpoint,{
        expected_revision:draftRevision, policy, expected_call_limit:proposal?.snapshot,
      },AbortSignal.any([request.signal,AbortSignal.timeout(12000)]));
      if(pendingSave.current!==request || request.signal.aborted)return;
      setReport(next);setEdit(false);setMessage("已保存，只影响这个应用。");
      setLimitLifted(!!report.block && !next.block);onSaved?.();}
    catch(e){
      if(pendingSave.current!==request || request.signal.aborted)return;
      const changed=!!proposal && e instanceof Error && e.message==="client-budget-changed";
      unconfirmedSave.current=!changed;
      setEdit(false);setLimitLifted(false);setReading(true);setReadError("");
      setMessage(changed
        ? "用量或上限已经变化，请核对最新数值再调整。"
        : "未能确认保存结果。请核对重新读取的设置后再修改。");
      reload(n=>n+1);
    }
    finally{if(pendingSave.current===request){pendingSave.current=null;setBusy(false);}}
  }
  const changes=report && currentReport && !disabled ? nextCallChanges(report) : [];
  const editing=edit && !disabled && report?.editable !== false;
  return <section className="client-section" aria-label={receiptLimit ? "本次限额处理" : "此应用的用量保护"}><div className="panel-heading"><h3 ref={heading} tabIndex={-1}>{receiptLimit ? "此应用的当前限额" : "此应用的用量保护"}</h3>
    <button className="ghost" disabled={busy||editing||reading} onClick={()=>{if(!unconfirmedSave.current)setMessage("");reload(n=>n+1)}}>刷新用量</button></div>
    {reading && <p role="status">{report ? "正在刷新用量保护，以下为上次读取的数据。" : "正在读取用量保护…"}</p>}
    {readError && <p role="alert">{readError}{report && " 以下为上次读取的数据，尚未确认当前用量与设置。"}</p>}
    {report && <>{receiptLimit ? <>
      {periods.map(({id,name:period,tokens}) => {
        const w = report[id], tokenLimit = report.policy[tokens];
        if (!w) return null;
        if (receiptLimit === "client-call-limit") return w.remaining_calls != null &&
          <p key={period}>{period}限额周期还可用 {fmt(w.remaining_calls)} 次请求 · {fmtTime(w.reset_at)} 重置</p>;
        return tokenLimit != null && <p key={period}>{period}限额周期 · {tokenUsage(w)}，提醒值 {fmt(tokenLimit)}
          {usageCoverage(w) ? ` · ${usageCoverage(w)}` : ` · 距提醒值还差 ${fmt(Math.max(0, tokenLimit-w.tokens))}`} · {fmtTime(w.reset_at)} 重置</p>;
      })}
      {(disabled || report.editable === false) ? <p>这份连接当前无法发起新请求。</p> : currentReport && !report.block && <p>这条回执记录了此前的拦截。当前限额允许再次尝试。</p>}
    </> : <><div className="budget-windows">{periods.map(({id,name}) => {
      const w = report[id];
      return w && <Usage key={id} label={name + "限额周期"} w={w}/>;
    })}</div>
      <p className="muted">{report.week ? "按 UTC 自然日、周、月统计，每周一 UTC 00:00 重置周限额。" : "按 UTC 自然日和月份统计。"}重置时间按本机时区显示。计数从 {fmtTime(Math.max(report.tracking_since,0))} 启用本功能后开始。金额仅为 API 等值估算。</p>
    </>}
      {!disabled && report.editable !== false && budgetNotice(report) && <p className="alert" role="status">{budgetNotice(report)}。{retryGuidance(report)}</p>}
      {!editing && <><p>{fields.filter(([k])=>report.policy[k]!=null).map(([k,l])=>l+" "+(k==="monthly_usd_alert"?amount:fmt)(report.policy[k]!)).join(" · ") || "尚未设置提醒或上限。"}
        {periods.some(({tokens}) => report.policy[tokens] != null) && (report.policy.stop_at_tokens?" · 达到 token 提醒值后暂停新请求":" · token 仅提醒")}</p>
        {!disabled && report.editable !== false && <div className="actions">
          {changes.length>0 && <button className="ghost" onClick={()=>start(changes)}>按当前用量再留 1 次</button>}
          <button className="ghost" disabled={!currentReport||busy} onClick={()=>start()}>{receiptLimit ? "调整此应用上限" : "设置用量保护"}</button></div>}</>}
      {editing && <form onSubmit={e=>{e.preventDefault();void save()}}>
        {proposal ? <><p>按当前用量，保存后还可发 1 次请求。新的次数上限在以后周期继续生效。</p>
          <ul>{proposal.changes.map(change=><li key={change.field}>{change.label} {fmt(change.before)} → {fmt(change.after)}</li>)}</ul></> :
        <><p>不需要的项目可留空。次数或 token 填 0 会立即达到该项阈值。美元金额须大于零，只用于提醒。提醒会显示在应用列表和此页。</p>
        <div className="budget-inputs">{editableFields.map(([k,l])=><label key={k}>{l}<input type="number" min={k==="monthly_usd_alert"?0.00000001:0} max={k==="monthly_usd_alert"?1e9:1e12} step={k==="monthly_usd_alert"?"any":"1"} placeholder="不设置" value={draft[k]??""} disabled={busy} onChange={e=>setDraft({...draft,[k]:e.target.value})}/></label>)}</div>
        <label className="check"><input type="checkbox" checked={stop} disabled={busy} onChange={e=>setStop(e.target.checked)}/> 达到 token 提醒值后暂停新请求</label>
        <p className="muted">次数上限在发往厂商前执行。token 以厂商回执为准，最后一条回复可能跨过提醒值。启用暂停后，本应用一次放行一条，若用量缺失将暂停到周期重置。查询模型列表不计数。</p></>}
        <div className="actions"><button type="submit" className="button-primary" disabled={busy||!currentReport}>保存用量保护</button><button type="button" className="ghost" disabled={busy} onClick={()=>{setEdit(false);setError("")}}>取消修改</button></div>
      </form>}</>}
    {error && <p role="alert">{error}</p>}{message && <p role="status">{message}</p>}
    {limitLifted && report && currentReport && !report.block && !disabled && <div>
      <p>本机已解除这项限制。请到原应用发一条消息，收到新回执后再确认结果。</p>
      <p>如果 Magpie 仍显示上一次 Aubridge 的次数或 token 上限，可在 Magpie 的「供应商」打开对应来源，点「立即重试」。若提示厂商限流，请按厂商给出的时间重试。</p>
    </div>}
    {report && currentReport && !report.block && !disabled && report.editable !== false && (limitLifted || receiptLimit) &&
      <button className="ghost" onClick={onObserve}>观察原应用的新回执</button>}
  </section>
}
