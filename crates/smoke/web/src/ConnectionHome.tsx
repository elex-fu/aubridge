import { useState } from "react";
import type { ApplicationReceipts } from "./analytics-types";
import type { Connection, LastReceipt } from "./ClientConnections";
import { clientStatus, keyLifetime } from "./client-access";
import { budgetNotice, ClientUsageSummary, type ClientBudgetReport } from "./ClientBudget";
import { fmtRouteReason, fmtTime } from "./format";
import { SymbolIcon } from "./Symbol";

type Stage = "error" | "loading" | "source" | "cost" | "issue";
export function FirstConnection({ stage, hasSource, onSources, create }: {
  stage: Stage; hasSource: boolean; onSources: (add: boolean) => void; create: () => void;
}) {
  const steps = ["连接模型源", "选择使用范围", "领取应用 Key", "发送消息"];
  const current = stage === "source" ? 0 : stage === "cost" ? 1 : stage === "issue" ? 2 : -1;
  const titles = {
    error: "暂时无法核对接入进度", loading: "正在读取本机配置…", source: hasSource ? "检查已有的模型源" : "连接你的第一个应用",
    cost: "选择允许使用的模型来源", issue: "给聊天软件领取一份专用 Key",
  };
  const hints = {
    error: "请重新读取连接状态，再继续接入。", loading: "请稍候。", source: hasSource ? "已找到本机账号或 Key。请核对凭据和暂停状态，再回来继续。" :
      "用已有的账号或厂商 Key 接入模型。每个应用都有自己的 Key，可以单独限额或停用。",
    cost: "已找到本机凭据。你可以只用确认免费的模型，或明确授权已有订阅。这项选择适用于所有应用。",
    issue: "选择应用、核对可用模型，再把新 Key 填回聊天软件。",
  };
  return <div className="first-connection">
    <div className="welcome-symbol" aria-hidden="true"><SymbolIcon name={stage === "cost" ? "shield" : stage === "issue" ? "agents" : "providers"} size={30}/></div>
    <h3>{titles[stage]}</h3>
    <p>{hints[stage]}</p>
    {stage === "source" && <button className="button-primary" onClick={() => onSources(!hasSource)}>{hasSource ? "检查已有来源" : "选择账号或厂商 Key"}</button>}
    {(stage === "cost" || stage === "issue") && <button className="button-primary" onClick={create}>{stage === "cost" ? "选择使用范围" : "领取应用 Key"}</button>}
    <ol className="setup-steps" aria-label="首次接入进度">{steps.map((step, index) =>
      <li key={step} className={current > index ? "done" : ""} aria-current={current === index ? "step" : undefined}>
        <span>{index < current ? <SymbolIcon name="check" size={14}/> : index + 1}</span>{step}
      </li>)}</ol>
  </div>;
}

type Flag = "limit" | "failed" | "expired" | "renew" | "usage" | "pending" | "unknown" | "ok" | "inactive";
type Signal = { kind: Flag; label: string; tone: "warning" | "error" | "good" | "neutral"; priority: number };
// A previous credential’s last receipt is history, not proof of the replacement.
export function currentReceipt(row: Connection, last: LastReceipt | null | undefined) {
  return row.rotated_at != null && last && last.ts <= row.rotated_at ? null : last;
}

export function appSignal(row: Connection, last: LastReceipt | null | undefined, budget: ClientBudgetReport | undefined, now: number, threshold = 80): Signal {
  const state = clientStatus(row, now);
  if (state === "已到期") return { kind: "expired", label: "Key 已到期", tone: "warning", priority: 2 };
  if (state !== "已授权") return { kind: "inactive", label: state, tone: "neutral", priority: 9 };
  if (budget?.block) return { kind: "limit", label: "用量受限", tone: "error", priority: 0 };
  const current = currentReceipt(row,last);
  if (current && current.outcome !== "ok" && current.outcome !== "cancelled") {
    return { kind: "failed", label: "上次未成功", tone: "error", priority: 1 };
  }
  if (current === undefined) return { kind: "unknown", label: "回执未知", tone: "neutral", priority: 5 };
  if (!current) return { kind: "pending", label: row.rotated_at != null ? "换发后待核对" : "待发消息", tone: "neutral", priority: 6 };
  if (row.expires_at != null && row.expires_at <= now + 86400) return { kind: "renew", label: "24 小时内到期", tone: "warning", priority: 3 };
  if (budget && budgetNotice(budget, threshold)) return { kind: "usage", label: "用量提醒", tone: "warning", priority: 4 };
  return current.outcome === "ok" ? { kind: "ok", label: "上次成功", tone: "good", priority: 7 }
    : { kind: "inactive", label: "上次已取消", tone: "neutral", priority: 8 };
}

export function ConnectionProgress({row,last,budget,onReceipt,onObserve,onBudget,onHistory}:{
  row:Connection;last:LastReceipt|null|undefined;budget?:ClientBudgetReport;
  onReceipt:(id:string)=>void;onObserve:()=>void;onBudget:()=>void;onHistory:()=>void;
}) {
  if(clientStatus(row)!=="已授权")return null;
  const current=currentReceipt(row,last);
  const blocked=!!budget?.block;
  if(current===undefined&&!blocked)return <div className="client-first-message first-message" aria-label="接入下一步">
    <strong>接入进度暂不可核对</strong><p>最近回执暂不可读取，请先查看调用记录，再决定是否发送消息。</p>
    <button type="button" className="button-primary" onClick={onHistory}>查看调用记录</button>
  </div>;
  const failed=current&&current.outcome!=="ok"&&current.outcome!=="cancelled";
  const title=blocked?"先处理用量限制":failed?"上次消息未完成":current?.outcome==="ok"?"网关收到过成功回复":"下一步：在原应用发送消息";
  return <div className="client-first-message first-message" aria-label="接入下一步">
    <strong>{title}</strong>
    <p>{blocked?budgetNotice(budget!,80):current?.outcome==="ok"?"请在原应用核对回复。配置变更后，需要再发消息确认。":
      failed?"打开这次回执，按诊断处理。修复后继续使用原连接。":
      "Key 已签发。填入或开启代理后，从原应用发一条短消息；基础验证不代表原应用已接通。"}</p>
    <button type="button" className="button-primary" onClick={blocked?onBudget:current?()=>onReceipt(current.request_id):onObserve}>
      {blocked?"处理用量限制":failed?"查看失败并处理":current?"核对最近回执":"等待原应用消息"}
    </button>
  </div>;
}

function Allowance({ report }: { report?: ClientBudgetReport }) {
  if (!report) return <span>限额未知</span>;
  const periods = [
    {name:"日", window:report.day, max:report.policy.daily_calls, tokens:report.policy.daily_tokens},
    {name:"周", window:report.week, max:report.policy.weekly_calls, tokens:report.policy.weekly_tokens},
    {name:"月", window:report.month, max:report.policy.monthly_calls, tokens:report.policy.monthly_tokens},
  ];
  const limited = periods.filter(p => p.max != null && p.window?.remaining_calls != null)
    .sort((a,b) => a.window!.remaining_calls! - b.window!.remaining_calls!)[0];
  const fraction = (count: number, limit: number) => limit ? count / limit : 1;
  const token = periods.filter(p=>p.tokens != null && p.window)
    .sort((a,b)=>fraction(b.window!.tokens,b.tokens!) - fraction(a.window!.tokens,a.tokens!))[0];
  if (token && report.block?.code !== "client-call-limit" &&
    (report.block || !limited || fraction(token.window!.tokens,token.tokens!) >= .8)) {
    const {window, tokens, name} = token;
    const missing = window!.incomplete > 0 || window!.pending > 0;
    return <span className="call-meter" title={name + "限额 · 包含缓存 · " + fmtTime(window!.reset_at) + " 重置"}>
      {name}{report.policy.stop_at_tokens ? "暂停值" : "提醒值"} {missing ? "待核对" : window!.tokens.toLocaleString()} / {tokens!.toLocaleString()} token
      {!missing && <progress aria-label={name+"已记录 token"} max={tokens || 1} value={tokens ? Math.min(window!.tokens,tokens) : 1} />}
    </span>;
  }
  if (!limited) return <span>未限次数</span>;
  const { name, max, window } = limited;
  const remaining = window!.remaining_calls!;
  return <span className="call-meter" title={name + "限额 · " + fmtTime(window!.reset_at) + " 重置"}>
    {name}剩余 {remaining.toLocaleString()} / {max!.toLocaleString()} 次
    <progress aria-label={name+"请求次数已占用"} max={max || 1} value={max ? Math.max(0,max-remaining) : 1} />
  </span>;
}

export function ConnectionRow({row, number, signal, last, budget, today, month, notice, onOpen, onRename, onArchive}: {
  row: Connection; number?: string; signal: Signal; last: LastReceipt | null | undefined; budget?: ClientBudgetReport;
  today: ApplicationReceipts | null | undefined; month: ApplicationReceipts | null | undefined;
  notice?: string; onOpen: (budget: boolean) => void; onRename: () => void; onArchive: () => void;
}) {
  const [expanded,setExpanded] = useState(false);
  const status = clientStatus(row);
  const rotated = status === "已授权" && row.rotated_at != null && currentReceipt(row,last) === null;
  const usage = today === undefined ? "回执用量暂不可读取" : !today ? "今日 0 次" : today.missing_tokens || today.input == null || today.output == null ?
    `今日 ${today.requests} 次 · 用量不完整` : `今日 ${today.requests} 次 · 输入输出 ${(today.input + today.output).toLocaleString()} token`;
  const receipt = last ? `最近回执 · ${fmtTime(last.ts)} · ${fmtRouteReason(last.outcome)}${[last.provider,last.served_model].filter(Boolean).map(x => " · "+x).join("")}` :
    last === undefined ? "最近回执暂不可读取" : "暂无已结算的消息回执";
  const duplicateReason = last && notice && notice === fmtRouteReason(last.outcome);
  return <li className="connection-row" data-state={signal.kind}>
    <div className="identity">
      <div className="connection-name"><strong>{row.name}</strong>
        <span className={"connection-signal "+signal.tone}>{signal.label}</span>
        {row.archived && <span className="muted">已归档</span>}
      </div>
      <div className="connection-meta">
        <span>{row.kind === "generic" ? "手工连接" : "受管工具"} · {status}</span>
        {number && <span>连接编号 <code>{number}</code></span>}
        {row.free_only && <span>仅用确认免费</span>}
        {row.expires_at != null && <span title={keyLifetime(row.expires_at)}>{fmtTime(row.expires_at)} 到期</span>}
      </div>
      <span className="receipt-line" title={receipt}>{duplicateReason ? "最近回执 · " + fmtTime(last.ts) : receipt}</span>
      {rotated && <span>凭据已换发，请确认原应用已更新 Key 并重新发过消息。</span>}
      {notice && <span className="budget-alert">{notice}</span>}
    </div>
    <div className="row-usage">
      <button className="usage-toggle" aria-expanded={expanded} onClick={()=>setExpanded(!expanded)}>
        <span>{usage}</span><Allowance report={budget} />
        <span className="usage-toggle-label">{expanded ? "收起用量" : "用量明细"}</span>
      </button>
    </div>
    <div className="client-registry-actions">
      <button className="ghost" onClick={() => onOpen(false)}>{last && status === "已授权" ? "查看连接与最近回执" : "查看连接"}</button>
      {notice && <button className="ghost" onClick={() => onOpen(true)}>处理用量提醒</button>}
      <details><summary>整理连接</summary>
        <p className="muted">归档只整理列表。授权、历史和限额都会保留。</p>
        {row.kind === "generic" && <button className="ghost" onClick={onRename}>修改名称</button>}
        <button className="ghost" onClick={onArchive}>{row.archived ? "取消归档" : "归档此连接"}</button>
      </details>
    </div>
    {expanded && <ClientUsageSummary report={budget} today={today} month={month} />}
  </li>;
}
