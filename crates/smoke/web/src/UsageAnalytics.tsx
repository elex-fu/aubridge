import { useEffect, useId, useRef, useState } from "react";
import type { FormEvent, ReactNode } from "react";
import { fetchJson } from "./api";
import type { DecisionRow, GatewayPage } from "./api";
import { fmtRouteReason, fmtTime } from "./format";
import { SymbolIcon } from "./Symbol";
import { analyticsCsv } from "./Analytics";
import { saveReportCsv } from "./report-csv";
import type { AnalyticsDay, AnalyticsGroup, AnalyticsMetrics, AnalyticsRange, AnalyticsReport } from "./analytics-types";
import { analyticsQuery, localDate, presetRange, shiftDate, validDate, validRange } from "./analytics-types";
import {
  analyticsGroupName, compactCount, emptyUsageFilters, isCount, requestProtocol, sessionAgentSelectable,
  usageCount, usageDuration, usagePercent, usageProtocolLabel, usageRefreshRange, usageReportMatches, usageRequestQuery, usageSuccess, usageTokens, waitForUsageExport,
} from "./usage-analytics-model";
import type { UsageAnalyticsReport, UsageNamedCount, UsagePreset, UsageRequestFilters, UsageSessionPage } from "./usage-analytics-model";
import "./UsageAnalytics.css";

type Tab = "overview" | "requests" | "sessions" | "models" | "daily";
const tabs: { id: Tab; label: string }[] = [
  { id: "overview", label: "总览" }, { id: "requests", label: "请求" }, { id: "sessions", label: "会话" },
  { id: "models", label: "模型与调度" }, { id: "daily", label: "按日分析" },
];

function useUsageRead<T>(url: string | null, refresh: number, validate: (value: T) => boolean) {
  const [loaded, setLoaded] = useState<{ url: string; refresh: number; value: T } | null>(null);
  const [loading, setLoading] = useState(Boolean(url));
  const [error, setError] = useState("");
  useEffect(() => {
    if (!url) { setLoading(false); return; }
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    let active = true;
    setLoading(true); setError("");
    void fetchJson<T>(url, { signal, cache: "no-store" }).then(value => {
      signal.throwIfAborted();
      if (!validate(value)) throw new Error("unconfirmed-report");
      if (active) setLoaded({ url, refresh, value });
    }).catch(() => {
      if (active && !controller.signal.aborted) setError("读取未完成，请重试。读取失败不代表没有记录。");
    }).finally(() => { if (active) setLoading(false); });
    return () => { active = false; controller.abort(); };
  }, [url, refresh]);
  return { loaded, loading, error, stale: loaded !== null && (loaded.url !== url || loaded.refresh !== refresh || Boolean(error)) };
}

function ReadState({ loading, error, hasData, stale, retry }: {
  loading: boolean; error: string; hasData: boolean; stale: boolean; retry: () => void;
}) {
  if (error) return <div className="ua-notice ua-error" role="alert"><span>{error}{hasData && " 下方保留上次成功读取的结果。"}</span><button onClick={retry}>重试</button></div>;
  if (loading) return <p className="ua-notice" role="status">正在读取本地账本…{hasData && " 下方暂为上次读取的结果。"}</p>;
  if (stale) return <p className="ua-notice" role="status">下方为上次读取的结果，尚未与当前筛选同步。</p>;
  return null;
}

function Panel({ title, subtitle, extra, className = "", children }: {
  title: string; subtitle?: string; extra?: ReactNode; className?: string; children: ReactNode;
}) {
  return <section className={`ua-panel ${className}`}><div className="ua-panel-heading"><div><h3>{title}</h3>{subtitle && <p>{subtitle}</p>}</div>{extra}</div>{children}</section>;
}

function Metric({ label, value, note, detail }: { label: string; value: string; note: string; detail?: string }) {
  return <div className="ua-metric"><dt>{label}</dt><dd title={detail}>{value}</dd><span>{note}</span></div>;
}

function OutcomeChart({ metrics }: { metrics: AnalyticsMetrics }) {
  const r = metrics.requests;
  const entries = [{ label: "成功", value: r.ok, color: "var(--accent)" }, { label: "失败", value: r.failed, color: "var(--danger)" }, { label: "取消", value: r.cancelled, color: "var(--ua-neutral)" }];
  let offset = 0;
  const known = entries.every(entry => isCount(entry.value)) && isCount(r.total);
  return <div className="ua-outcomes">
    <svg className="ua-donut" viewBox="0 0 180 180" role="img" aria-label={known ? `请求结果分布：成功 ${r.ok}，失败 ${r.failed}，取消 ${r.cancelled}` : "请求结果未确认"}>
      <circle cx="90" cy="90" r="68" fill="none" stroke="var(--surface-soft)" strokeWidth="17"/>
      {known && r.total > 0 && entries.map(entry => { const size = entry.value / r.total * 100; const start = offset; offset += size; return <circle key={entry.label} cx="90" cy="90" r="68" pathLength="100" fill="none" stroke={entry.color} strokeWidth="17" strokeDasharray={`${size} ${100 - size}`} strokeDashoffset={-start} transform="rotate(-90 90 90)"/>; })}
      <text x="90" y="88" textAnchor="middle" className="ua-donut-value">{known ? compactCount(r.total) : "—"}</text><text x="90" y="109" textAnchor="middle" className="ua-svg-label">请求总数</text>
    </svg>
    <ul className="ua-chart-legend">{entries.map(entry => <li key={entry.label}><span className="ua-key"><i style={{ background: entry.color }}/>{entry.label}</span><strong>{usageCount(entry.value)}</strong><small>{known && r.total > 0 ? usagePercent(entry.value / r.total) : "—"}</small></li>)}</ul>
  </div>;
}

function DailyLine({ days }: { days: AnalyticsDay[] }) {
  const id = useId();
  const known = days.length > 0 && days.every(day => isCount(day.metrics.requests.total) && isCount(day.metrics.requests.ok));
  if (!known) return <p className="ua-empty">暂无可绘制的每日统计。</p>;
  const width = 600, left = 42, right = 14, top = 16, bottom = 174;
  const maximum = Math.max(1, ...days.map(day => day.metrics.requests.total));
  const x = (index: number) => left + (days.length === 1 ? (width - left - right) / 2 : index / (days.length - 1) * (width - left - right));
  const y = (value: number) => bottom - value / maximum * (bottom - top);
  const points = (field: "total" | "ok") => days.map((day, index) => `${x(index)},${y(day.metrics.requests[field])}`).join(" ");
  const first = days[0], last = days[days.length - 1];
  return <><svg className="ua-line-chart" viewBox="0 0 600 205" role="img" aria-labelledby={`${id}-title ${id}-desc`}>
    <title id={`${id}-title`}>每日请求趋势</title><desc id={`${id}-desc`}>{days.map(day => `${day.date}：共 ${day.metrics.requests.total}，成功 ${day.metrics.requests.ok}`).join("；")}</desc>
    {[0, .5, 1].map(fraction => <g key={fraction}><line x1={left} x2={width - right} y1={y(maximum * fraction)} y2={y(maximum * fraction)} className="ua-grid-line"/><text x={left - 8} y={y(maximum * fraction) + 4} textAnchor="end" className="ua-svg-label">{compactCount(Math.round(maximum * fraction))}</text></g>)}
    <polyline points={`${x(0)},${bottom} ${points("total")} ${x(days.length - 1)},${bottom}`} fill="var(--accent-soft)" stroke="none"/>
    <polyline points={points("total")} fill="none" stroke="var(--accent)" strokeWidth="2.5" vectorEffect="non-scaling-stroke"/>
    <polyline points={points("ok")} fill="none" stroke="var(--success)" strokeWidth="1.5" strokeDasharray="5 4" vectorEffect="non-scaling-stroke"/>
    {days.map((day, index) => <circle key={day.date} cx={x(index)} cy={y(day.metrics.requests.total)} r={days.length <= 7 ? 3 : 2} fill="var(--accent)"><title>{day.date}：{usageCount(day.metrics.requests.total)} 次请求</title></circle>)}
    <text x={left} y="198" className="ua-svg-label">{first.date.slice(5)}</text><text x={width - right} y="198" textAnchor="end" className="ua-svg-label">{last.date.slice(5)}</text>
  </svg><div className="ua-inline-legend"><span className="ua-key"><i style={{ background: "var(--accent)" }}/>全部请求</span><span className="ua-key"><i style={{ background: "var(--success)" }}/>成功请求</span></div></>;
}

function GroupBars({ groups, field = "requests" }: { groups: AnalyticsGroup[]; field?: "requests" | "tokens" }) {
  const rows = groups.map(group => ({ group, value: field === "requests" ? group.requests.total : usageTokens(group).value, partial: field === "tokens" && usageTokens(group).partial }));
  const ordered = [...rows].sort((a, b) => (b.value ?? -1) - (a.value ?? -1)).slice(0, 6);
  const maximum = Math.max(1, ...ordered.map(row => row.value ?? 0));
  if (!ordered.length) return <p className="ua-empty">所选日期内没有此类分组。</p>;
  return <ol className="ua-bars">{ordered.map(({ group, value, partial }, index) => <li key={`${group.other}:${group.key}:${index}`}><div><span title={analyticsGroupName(group)}>{analyticsGroupName(group)}</span><strong>{value === null ? "未报告" : usageCount(value)}{partial && <small> · 部分</small>}</strong></div><span className="ua-bar-track" aria-hidden="true">{value !== null && <i style={{ width: `${value / maximum * 100}%` }}/>}</span></li>)}</ol>;
}

function TokenFacts({ metrics }: { metrics: AnalyticsMetrics }) {
  const u = metrics.usage, input = u.reported_input ?? u.input;
  return <dl className="ua-facts"><div><dt>已报告输入</dt><dd>{usageCount(input.tokens)}<small>已知 {usageCount(input.known)} / {usageCount(u.records)} 条</small></dd></div><div><dt>输出</dt><dd>{usageCount(u.output.tokens)}<small>已知 {usageCount(u.output.known)} / {usageCount(u.records)} 条</small></dd></div><div><dt>缓存读取 / 创建</dt><dd>{usageCount(u.cache.read_tokens)} / {usageCount(u.cache.write_tokens)}</dd></div><div><dt>缓存命中率</dt><dd>{usagePercent(u.cache.hit_rate)}<small>命中读取 {usageCount(u.cache.hit_read_tokens)} / 有效输入 {usageCount(u.cache.hit_input_tokens)}；口径未知 {usageCount(u.cache.unknown_records)} 条</small></dd></div></dl>;
}

function SummaryAside({ report }: { report: AnalyticsReport }) {
  const r = report.summary.requests, u = report.summary.usage;
  return <aside className="ua-summary-rail"><Panel title="本期摘要" subtitle="当前保留的本地账本"><dl className="ua-facts"><div><dt>读取时间</dt><dd>{fmtTime(report.window.observed_at)}</dd></div><div><dt>成功请求 P50</dt><dd>{usageDuration(r.duration.p50_ms)}</dd></div><div><dt>成功请求 P95</dt><dd>{usageDuration(r.duration.p95_ms)}<small>耗时已知 {usageCount(r.duration.known)} / {usageCount(r.ok)} 条成功请求</small></dd></div><div><dt>用量记录</dt><dd>{usageCount(u.records)}<small>完整上报 {usageCount(u.reported)} · 部分 {usageCount(u.partial)} · 估算 {usageCount(u.estimated)}</small></dd></div><div><dt>价格可用于估值</dt><dd>{usageCount(u.prices.directory.valued)} / {usageCount(u.records)}<small>无可用价格不等于 0 元；不代表账单或实际付款。</small></dd></div></dl></Panel><div className="ua-scope-note"><strong>数据范围</strong><p>按设备本地自然日统计。历史清理、未上报会话或用量不会自动补全。</p><p>请求和每次上游调用的用量独立统计，重试也可能产生用量。</p></div></aside>;
}

function Overview({ report, onTab }: { report: AnalyticsReport; onTab: (tab: Tab) => void }) {
  return <div className="ua-workspace"><div className="ua-main-column"><div className="ua-chart-grid"><Panel title="请求趋势" subtitle="每日请求次数" extra={<button className="ghost" onClick={() => onTab("daily")}>按日查看</button>}><DailyLine days={report.days}/></Panel><Panel title="请求结果" subtitle="取消单列，不计入成功率分母"><OutcomeChart metrics={report.summary}/></Panel></div><div className="ua-chart-grid ua-even"><Panel title="模型请求分布" subtitle="记录模型 · 请求数最多的前 6 组" extra={<button className="ghost" onClick={() => onTab("models")}>查看全部</button>}><GroupBars groups={report.groups.models}/></Panel><Panel title="Token 与缓存" subtitle="已报告输入与输出；缓存分开显示"><TokenFacts metrics={report.summary}/></Panel></div></div><SummaryAside report={report}/></div>;
}

function GroupTable({ groups, dimension, onRequests, disabled }: { groups: AnalyticsGroup[]; dimension: "models" | "providers" | "agents"; onRequests: (filters: Partial<UsageRequestFilters>) => void; disabled: boolean }) {
  return <div className="ua-table-scroll"><table className="ua-table"><thead><tr><th scope="col">{dimension === "models" ? "模型" : dimension === "providers" ? "来源" : "工具"}</th><th scope="col">请求</th><th scope="col">成功 / 失败 / 取消</th><th scope="col">成功率</th><th scope="col">用量条目</th><th scope="col">已报告 Token</th><th scope="col">明细</th></tr></thead><tbody>{groups.map((group, index) => { const tokens = usageTokens(group); return <tr key={`${group.other}:${group.key}:${index}`}><th scope="row">{analyticsGroupName(group)}</th><td>{usageCount(group.requests.total)}</td><td>{usageCount(group.requests.ok)} / {usageCount(group.requests.failed)} / {usageCount(group.requests.cancelled)}</td><td>{usageSuccess(group.requests)}</td><td>{usageCount(group.usage.records)}</td><td>{tokens.value === null ? "未报告" : usageCount(tokens.value)}{tokens.partial && <small>部分用量</small>}</td><td>{!group.other && group.key !== null ? <button className="ghost" disabled={disabled || (dimension === "agents" && !sessionAgentSelectable(group.key))} onClick={() => onRequests(dimension === "models" ? { model: group.key!, model_field: "served_model" } : { [dimension === "providers" ? "provider" : "agent"]: group.key! })}>查看请求</button> : "—"}</td></tr>; })}</tbody></table>{!groups.length && <p className="ua-empty">所选日期内没有分组记录。</p>}</div>;
}

function CountList({ rows, names }: { rows: UsageNamedCount[]; names?: (key: string | null) => string }) {
  if (!rows.length) return <p className="ua-footnote">本期没有对应记录。</p>;
  return <dl className="ua-count-list">{rows.map((row, index) => <div key={`${row.key}:${index}`}><dt>{row.other ? "其余分组" : names ? names(row.key) : row.key ?? "未记录"}</dt><dd>{usageCount(row.count)}</dd></div>)}</dl>;
}

function Routing({ report }: { report: UsageAnalyticsReport }) {
  const activity = report.activity, r = report.summary.requests;
  const routing = activity?.routing;
  return <Panel title="调度与重试" subtitle="本期请求中的调用记录"><dl className="ua-facts"><div><dt>可确认尝试次数的请求</dt><dd>{usageCount(routing?.known_requests ?? r.attempt_known_requests)} / {usageCount(r.total)}</dd></div><div><dt>调用尝试 / 额外重试</dt><dd>{usageCount(routing?.attempts)} / {usageCount(routing?.retry_attempts)}</dd></div><div><dt>发生重试的请求</dt><dd>{usageCount(routing?.retried_requests ?? r.retried_requests)}</dd></div><div><dt>尝试过多个来源的请求</dt><dd>{usageCount(routing?.provider_switch_requests)}</dd></div><div><dt>已记录跳过的候选</dt><dd>{usageCount(routing?.skipped_candidates)}<small>跳过记录未知：{usageCount(routing?.skipped_unknown_requests)} 条请求</small></dd></div></dl><p className="ua-footnote">调用和候选数据不完整的请求单独计为未知；重试、跳过或选中不等于最终成功。</p></Panel>;
}

function Models({ report, onRequests, disabled }: { report: UsageAnalyticsReport; onRequests: (filters: Partial<UsageRequestFilters>) => void; disabled: boolean }) {
  const [dimension, setDimension] = useState<"models" | "providers" | "agents">("models");
  const activity = report.activity;
  return <><div className="ua-chart-grid ua-even"><Panel title="模型用量分布" subtitle="用量条目模型 · 已报告 Token 最多的前 6 组"><GroupBars groups={report.groups.models} field="tokens"/></Panel><Routing report={report}/></div>
    {activity && <div className="ua-chart-grid ua-even"><Panel title="入口协议" subtitle="按请求路径统计"><div className="ua-table-scroll"><table className="ua-table ua-small-table"><thead><tr><th scope="col">协议</th><th scope="col">请求</th><th scope="col">成功率</th></tr></thead><tbody>{activity.protocols.map((row, index) => <tr key={`${row.key}:${index}`}><th scope="row">{row.other ? "其余分组" : usageProtocolLabel(row.key)}</th><td>{usageCount(row.requests.total)}</td><td>{usageSuccess(row.requests)}</td></tr>)}</tbody></table></div></Panel><Panel title="模型记录依据" subtitle="请求中选中调用的上报情况"><CountList rows={[{ key: "来源已报告模型", count: activity.model_evidence.reported }, { key: "仅请求模型", count: activity.model_evidence.requested }, { key: "来源报告冲突", count: activity.model_evidence.conflict }, { key: "依据未知", count: activity.model_evidence.unknown }]}/><p className="ua-footnote">有记录模型名称不等于来源已经确认该型号。</p></Panel></div>}
    <Panel title="分组明细" extra={<div className="ua-segments" aria-label="分组维度">{([{ id: "models", label: "模型" }, { id: "providers", label: "来源" }, { id: "agents", label: "工具" }] as const).map(item => <button key={item.id} aria-pressed={dimension === item.id} onClick={() => setDimension(item.id)}>{item.label}</button>)}</div>}><p className="ua-footnote">请求按记录模型 / 选中来源归组；记录模型可能回退至请求模型。用量按调用上报的模型 / 来源独立归组，同名行不表示一一对应。每维最多 20 组，超出合并为“其余分组”。模型明细精确匹配记录型号；来源和工具也按此处维度筛选。</p><GroupTable groups={report.groups[dimension]} dimension={dimension} onRequests={onRequests} disabled={disabled}/></Panel>
    {activity && <div className="ua-chart-grid ua-even"><Panel title="调用结果" subtitle="每次调用分别计数"><CountList rows={activity.routing.attempt_outcomes} names={key => key ? /^http:\d+$/.test(key) ? `HTTP ${key.slice(5)}` : fmtRouteReason(key) || key : "结果未记录"}/><p className="ua-footnote">HTTP 状态仅表示已记录的响应状态，不代表内容已完整返回。</p></Panel><Panel title="跳过候选的原因" subtitle="仅统计已记录原因"><CountList rows={activity.routing.skipped_reasons} names={key => key ? fmtRouteReason(key) || key : "原因未记录"}/></Panel></div>}
    {activity && <div className="ua-chart-grid ua-even"><Panel title="上游调用协议" subtitle="每次调用分别计数，与入口协议独立"><CountList rows={activity.routing.attempt_protocols} names={key => key === null ? "协议未记录" : usageProtocolLabel(key)}/></Panel><Panel title="数据完整性" subtitle="缺失字段的请求数 · 同一请求可重复计入"><CountList rows={[
      { key: "请求 ID 未记录", count: activity.coverage.request_id_missing },
      { key: "应用关联未记录", count: activity.coverage.client_id_missing },
      { key: "入口路径未记录", count: activity.coverage.request_path_missing },
      { key: "记录模型未提供", count: activity.coverage.recorded_model_missing },
      { key: "总耗时未记录", count: activity.coverage.duration_missing },
      { key: "首段就绪时间未记录", count: activity.coverage.first_content_missing },
    ]}/><p className="ua-footnote">字段缺失不代表请求失败或用量为零。</p></Panel></div>}
  </>;
}

function Daily({ report, onDate }: { report: AnalyticsReport; onDate: (date: string) => void }) {
  return <><Panel title="每日趋势" subtitle="点击下方日期明细可查看当天请求"><DailyLine days={report.days}/></Panel><Panel title="按日明细" subtitle="本地自然日 · 成功率分母不含取消"><div className="ua-table-scroll"><table className="ua-table"><thead><tr><th scope="col">日期</th><th scope="col">请求</th><th scope="col">成功</th><th scope="col">失败</th><th scope="col">取消</th><th scope="col">成功率</th><th scope="col">已报告 Token</th><th scope="col">成功 P95</th><th scope="col">明细</th></tr></thead><tbody>{report.days.map(day => { const r = day.metrics.requests, tokens = usageTokens(day.metrics); return <tr key={day.date}><th scope="row">{day.date}{day.date === localDate(new Date()) && <small>今日未结束</small>}</th><td>{usageCount(r.total)}</td><td>{usageCount(r.ok)}</td><td>{usageCount(r.failed)}</td><td>{usageCount(r.cancelled)}</td><td>{usageSuccess(r)}</td><td>{tokens.value === null ? "未报告" : usageCount(tokens.value)}{tokens.partial && <small>部分用量</small>}</td><td>{usageDuration(r.duration.p95_ms)}</td><td><button className="ghost" onClick={() => onDate(day.date)}>查看请求</button></td></tr>; })}</tbody></table></div></Panel></>;
}

function RequestFilters({ filters, report, onApply }: { filters: UsageRequestFilters; report: AnalyticsReport; onApply: (filters: UsageRequestFilters) => void }) {
  const [draft, setDraft] = useState(filters);
  useEffect(() => setDraft(filters), [filters]);
  const input = (key: keyof UsageRequestFilters, value: string) => setDraft(current => ({ ...current, [key]: value }));
  return <form className="ua-filter-form" onSubmit={event => { event.preventDefault(); onApply(draft); }}><div className="ua-filter-grid"><label>应用<select value={draft.client_id} onChange={event => input("client_id", event.target.value)}><option value="">全部应用</option>{draft.client_id && !report.applications.some(app => app.id === draft.client_id) && <option value={draft.client_id}>{draft.client_id} · 本期无应用汇总</option>}{report.applications.map(app => <option key={app.id} value={app.id}>{app.name || "未命名应用"} · {app.id}</option>)}</select></label><label>工具<input value={draft.agent} onChange={event => input("agent", event.target.value)} placeholder="工具 ID"/></label><label>记录来源<input value={draft.provider} onChange={event => input("provider", event.target.value)} placeholder="来源 ID"/></label><label>模型匹配字段<select value={draft.model_field} onChange={event => setDraft(current => ({ ...current, model_field: event.target.value as UsageRequestFilters["model_field"] }))}><option value="model">请求或记录模型</option><option value="requested_model">仅请求模型</option><option value="served_model">仅记录模型</option></select></label><label>模型 ID<input value={draft.model} onChange={event => input("model", event.target.value)} placeholder="模型 ID"/></label><label>入口协议<select value={draft.protocol} onChange={event => input("protocol", event.target.value)}><option value="">全部协议</option><option value="messages">Messages</option><option value="chat_completions">Chat Completions</option><option value="responses">Responses</option><option value="gemini">Gemini</option><option value="verify_model">模型验证</option><option value="other">其他路径</option><option value="unknown">路径未记录</option></select></label><label>结果<select value={draft.outcome} onChange={event => input("outcome", event.target.value)}><option value="">全部结果</option><option value="ok">成功</option><option value="failed">失败（不含取消）</option><option value="cancelled">已取消</option></select></label><label>会话 ID<input value={draft.session_id} onChange={event => input("session_id", event.target.value)} placeholder="客户端上报的会话 ID"/></label></div><div className="ua-filter-actions"><span>仅筛选请求明细，不改变上方汇总。</span><div><button type="button" className="ghost" onClick={() => { setDraft({ ...emptyUsageFilters }); onApply({ ...emptyUsageFilters }); }}>清除筛选</button><button type="submit">应用筛选</button></div></div></form>;
}

function Sessions({ range, report, refresh, onRequests }: {
  range: AnalyticsRange; report: UsageAnalyticsReport; refresh: number; onRequests: (filters: Partial<UsageRequestFilters>) => void;
}) {
  const [filters, setFilters] = useState({ agent: "", session_id: "" });
  const [draft, setDraft] = useState(filters);
  const [cursors, setCursors] = useState<string[]>([""]);
  const [retry, setRetry] = useState(0);
  const query = new URLSearchParams(analyticsQuery(range));
  if (filters.agent.trim()) query.set("agent", filters.agent);
  if (filters.session_id.trim()) query.set("session_id", filters.session_id);
  const baseQuery = query.toString();
  const [pageQuery, setPageQuery] = useState(baseQuery);
  const cursor = pageQuery === baseQuery ? cursors[cursors.length - 1] : "";
  if (cursor) query.set("before", cursor);
  const state = useUsageRead<UsageSessionPage>(report.activity ? `/admin/analytics/sessions?${query}` : null, refresh + retry,
    value => value.window?.start === range.start && value.window.end === range.end && value.window.timezone === "local" &&
      value.window.scope === "retained_ledger" && Array.isArray(value.sessions));
  useEffect(() => { setCursors([""]); setPageQuery(baseQuery); }, [baseQuery, refresh]);
  const page = state.loaded?.value, counts = report.activity?.sessions;
  const names = (rows: UsageNamedCount[]) => rows.map(row => `${row.other ? "其余分组" : row.key ?? "未记录"} · ${row.count}`).join("；") || "未记录";
  return <><Panel title="观察到的会话" subtitle="按工具与客户端明确上报的会话 ID 分组"><div className="ua-session-summary"><div><strong>{usageCount(counts?.observed)}</strong><span>观察到的会话</span></div><div><strong>{usageCount(counts?.identified_requests)}</strong><span>携带会话 ID 的请求</span></div><div><strong>{usageCount(counts?.missing_id_requests)}</strong><span>会话 ID 未上报的请求</span></div></div><p className="ua-footnote">以上来自整个日期范围。不同工具的同名会话分开统计，父子会话不合并；未上报 ID 的请求不推测为一个会话。</p></Panel>
    <Panel title="会话明细" subtitle="每行只汇总所选日期内的请求"><form className="ua-filter-form" onSubmit={event => { event.preventDefault(); setFilters({ agent: draft.agent, session_id: draft.session_id }); }}><div className="ua-filter-grid ua-session-filters"><label>工具<input value={draft.agent} onChange={event => setDraft(current => ({ ...current, agent: event.target.value }))} placeholder="工具 ID"/></label><label>会话 ID<input value={draft.session_id} onChange={event => setDraft(current => ({ ...current, session_id: event.target.value }))} placeholder="完整会话 ID"/></label></div><div className="ua-filter-actions"><span>仅筛选下方会话明细。</span><div><button type="button" className="ghost" onClick={() => { const next = { agent: "", session_id: "" }; setDraft(next); setFilters(next); }}>清除筛选</button><button type="submit">应用筛选</button></div></div></form>
      {!report.activity ? <p className="ua-empty">当前尚无会话汇总。仍可在请求明细中按会话 ID 查找。</p> : <ReadState {...state} hasData={Boolean(page)} retry={() => setRetry(value => value + 1)}/>}
      {page && <><div className="ua-table-scroll"><table className="ua-table ua-session-table"><thead><tr><th scope="col">会话 / 工具</th><th scope="col">本期活动</th><th scope="col">请求 / 成功率</th><th scope="col">记录模型 / 来源</th><th scope="col">请求记录输入 / 输出</th><th scope="col">明细</th></tr></thead><tbody>{page.sessions.map(session => <tr key={JSON.stringify([session.agent, session.session_id])}><th scope="row">{session.session_id}<small>{session.agent === null ? "工具未记录" : session.agent.trim() ? session.agent : "工具标识为空"}</small>{session.parent_session_ids.length > 0 && <small>父会话：{session.parent_session_ids.join("；")}</small>}</th><td>{fmtTime(session.last_ts)}<small>首次：{fmtTime(session.first_ts)}</small></td><td>{usageCount(session.requests.total)} / {usageSuccess(session.requests)}<small>失败 {usageCount(session.requests.failed)} · 取消 {usageCount(session.requests.cancelled)}</small></td><td><span>{names(session.recorded_models)}</span><small>{names(session.providers)}</small></td><td>{usageCount(session.input_tokens)} / {usageCount(session.output_tokens)}{session.missing_tokens > 0 && <small>{usageCount(session.missing_tokens)} 条缺少完整用量</small>}</td><td><button className="ghost" disabled={state.stale || state.loading || !sessionAgentSelectable(session.agent)} onClick={() => { if (session.agent !== null && sessionAgentSelectable(session.agent)) onRequests({ agent: session.agent, session_id: session.session_id }); }}>查看请求</button>{!sessionAgentSelectable(session.agent) && <small>{session.agent?.trim() ? "工具标识无法精确筛选" : "工具未记录，无法精确筛选"}</small>}</td></tr>)}</tbody></table></div>{!page.sessions.length && <p className="ua-empty">{state.stale || state.loading ? "上次读取结果为空；当前条件尚未确认。" : "所选日期与筛选条件下没有明确上报 ID 的会话。"}</p>}<div className="ua-pagination"><span>{state.stale || state.loading ? "上次读取结果" : `第 ${cursors.length} 页`} · 本页 {page.sessions.length} 个会话</span><div><button disabled={state.loading || state.stale || cursors.length < 2} onClick={() => setCursors(current => current.slice(0, -1))}>上一页</button><button disabled={state.loading || state.stale || !page.next} onClick={() => setCursors(current => [...current, page.next!])}>下一页</button></div></div><p className="ua-footnote">会话中的 Token 来自完成后的请求记录，不含所有调用尝试；首次、末次活动不是工作时长。</p></>}
    </Panel></>;
}

function Requests({ range, report, filters, setFilters, refresh, onViewRequest }: {
  range: AnalyticsRange; report: AnalyticsReport; filters: UsageRequestFilters; setFilters: (filters: UsageRequestFilters) => void; refresh: number; onViewRequest: (requestId: string) => void;
}) {
  const query = usageRequestQuery(range, filters);
  const [cursors, setCursors] = useState<string[]>([""]);
  const [pageQuery, setPageQuery] = useState(query);
  const [retry, setRetry] = useState(0);
  const cursor = pageQuery === query ? cursors[cursors.length - 1] : "";
  const params = new URLSearchParams(query); if (cursor) params.set("before", cursor);
  const state = useUsageRead<GatewayPage>(`/admin/gateway?${params}`, refresh + retry, value => value.history_status !== "unavailable" && Array.isArray(value.requests));
  const page = state.loaded?.value;
  useEffect(() => { setCursors([""]); setPageQuery(query); }, [query, refresh]);
  const changePage = (next?: string) => { if (next) setCursors(current => [...current, next]); else setCursors(current => current.slice(0, -1)); };
  return <Panel title="请求明细" subtitle="按日期与明细筛选读取本地历史"><RequestFilters filters={filters} report={report} onApply={setFilters}/><ReadState {...state} hasData={Boolean(page)} retry={() => setRetry(value => value + 1)}/>{page && <><div className="ua-table-scroll"><table className="ua-table ua-request-table"><thead><tr><th scope="col">时间 / 应用与工具</th><th scope="col">模型 / 来源</th><th scope="col">协议</th><th scope="col">结果</th><th scope="col">输入 / 输出</th><th scope="col">总耗时</th><th scope="col">详情</th></tr></thead><tbody>{page.requests!.map((row: DecisionRow, index) => <tr key={`${row.request_id}:${row.ts}:${index}`}><td>{fmtTime(row.ts)}<small>{row.client_id ? `${report.applications.find(app => app.id === row.client_id)?.name || row.client_id} · ${row.agent || "工具未记录"}` : row.agent || "工具未记录"}</small><small>{row.session_id ? `会话 ${row.session_id}` : "会话 ID 未上报"}</small></td><td><strong title={row.served_model || row.model}>{row.served_model || row.model || "模型未记录"}</strong><small>{!row.served_model?.trim() ? "请求模型 · 记录模型未提供" : row.served_model !== row.model ? `请求 ${row.model}` : "记录模型"}</small><small>{row.provider || "来源未记录"}</small></td><td>{requestProtocol(row.request_path)}</td><td><span className={`badge ${row.outcome === "ok" ? "success" : row.outcome === "cancelled" ? "off" : "bad"}`}>{row.outcome === "ok" ? "成功" : row.outcome === "cancelled" ? "已取消" : "失败"}</span></td><td>{usageCount(row.input_tokens)} / {usageCount(row.output_tokens)}</td><td>{usageDuration(row.duration_ms)}</td><td>{row.request_id ? <button className="ghost" aria-label={`查看请求 ${row.request_id} 的详情`} onClick={() => onViewRequest(row.request_id!)}>详情</button> : <span className="muted">ID 未记录</span>}</td></tr>)}</tbody></table></div>{!page.requests!.length && <p className="ua-empty">{state.stale || state.loading ? "上次读取结果为空；当前条件尚未确认。" : "所选日期与筛选条件下没有保留的请求。"}</p>}<div className="ua-pagination"><span>{state.stale || state.loading ? "上次读取结果" : `第 ${cursors.length} 页`} · 本页 {page.requests!.length} 条</span><div><button disabled={state.loading || state.stale || cursors.length < 2} onClick={() => changePage()}>上一页</button><button disabled={state.loading || state.stale || !page.next} onClick={() => changePage(page.next!)}>下一页</button></div></div><p className="ua-footnote">本页条数不是全部请求数。行内输入与输出来自请求记录；总览包含每次上游调用独立上报的用量，因此不应通过本页相加核对总量。</p></>}</Panel>;
}

export function UsageAnalytics({ onViewRequest }: { onViewRequest: (requestId: string) => void; onViewSession?: (agent: string, session: string) => void }) {
  const [range, setRange] = useState<AnalyticsRange>(() => presetRange("7"));
  const [draft, setDraft] = useState(range);
  const [preset, setPreset] = useState<UsagePreset>("7");
  const [rangeError, setRangeError] = useState("");
  const [tab, setTab] = useState<Tab>("overview");
  const [refresh, setRefresh] = useState(0);
  const [filters, setFilters] = useState<UsageRequestFilters>({ ...emptyUsageFilters });
  const [exporting, setExporting] = useState(false);
  const [exportNote, setExportNote] = useState("");
  const exportOperation = useRef<AbortController | null>(null);
  const tabRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const state = useUsageRead<UsageAnalyticsReport>(`/admin/analytics?${analyticsQuery(range)}`, refresh, report => usageReportMatches(report, range));
  const report = state.loaded?.value;
  useEffect(() => {
    exportOperation.current?.abort(); exportOperation.current = null;
    setExporting(false); setExportNote("");
    return () => { exportOperation.current?.abort(); exportOperation.current = null; };
  }, [range.start, range.end, refresh]);
  const setPresetRange = (value: "today" | "7" | "30") => { const next = presetRange(value); setPreset(value); setDraft(next); setRange(next); setRangeError(""); };
  const refreshReport = () => {
    const next = usageRefreshRange(preset, range);
    if (preset !== "custom") { setRange(next); setDraft(next); setRangeError(""); }
    setRefresh(value => value + 1);
  };
  const rangePending = Boolean(rangeError) || (preset === "custom" && (draft.start !== range.start || draft.end !== range.end));
  const exportDisabled = exporting || !report || state.loading || state.stale || Boolean(state.error) || rangePending;
  const exportCsv = async () => {
    if (exportDisabled || !report || exportOperation.current || !usageReportMatches(report, range)) return;
    const next = usageRefreshRange(preset, range);
    if (next.start !== range.start || next.end !== range.end) { refreshReport(); return; }
    const controller = new AbortController();
    exportOperation.current = controller; setExporting(true); setExportNote("");
    const timer = window.setTimeout(() => controller.abort(), 60000);
    const { start, end } = report.window;
    const label = `${start} — ${shiftDate(end, -1)}`;
    try {
      const result = await waitForUsageExport(saveReportCsv(`aubridge-local-${start}_${end}-USD.csv`, analyticsCsv(report)), controller.signal);
      if (exportOperation.current !== controller) return;
      setExportNote(result === "cancelled" ? "已取消保存。" : result === "saved" ? `已保存 ${label} 的日汇总 CSV。` : `已请求下载 ${label} 的日汇总 CSV，请在下载位置核对文件。`);
    } catch {
      if (exportOperation.current === controller) setExportNote(controller.signal.aborted ?
        `已停止等待 ${label} 的导出。原生保存窗口或写入仍可能继续，请先核对保存位置，避免重复导出。` :
        `尚未确认 ${label} 的导出结果，请先核对保存位置后再操作。`);
    } finally {
      window.clearTimeout(timer);
      if (exportOperation.current === controller) { exportOperation.current = null; setExporting(false); }
    }
  };
  const applyRange = (event: FormEvent) => { event.preventDefault(); if (!validRange(draft)) { setRangeError("请选择 1–31 个本地自然日，日期不能晚于今天。"); return; } setRangeError(""); setRange(draft); };
  const activateTab = (next: Tab) => { setTab(next); requestAnimationFrame(() => tabRefs.current[tabs.findIndex(item => item.id === next)]?.focus()); };
  const openRequests = (next: Partial<UsageRequestFilters>) => { setFilters({ ...emptyUsageFilters, ...next }); activateTab("requests"); };
  const onDate = (date: string) => { const next = { start: date, end: shiftDate(date, 1) }; setRange(next); setDraft(next); setPreset("custom"); setFilters({ ...emptyUsageFilters }); activateTab("requests"); };
  const tokens = report ? usageTokens(report.summary) : null;
  return <div className="usage-analytics"><header className="page-heading ua-page-heading"><div><h2>使用分析</h2><p className="page-description">了解请求、会话、模型调度与 Token 用量</p></div><div className="actions"><button className="ghost" disabled={exportDisabled} onClick={exportCsv}>导出日汇总 CSV</button>{exporting && <button className="ghost" onClick={() => exportOperation.current?.abort()}>停止等待导出</button>}<button className="ua-refresh" disabled={state.loading} onClick={refreshReport}><SymbolIcon name="refresh" size={14}/>刷新</button></div></header>
    {exportNote && <p className="ua-notice" role="status">{exportNote}</p>}
    <div className="ua-range-toolbar"><div className="ua-segments" aria-label="统计日期范围"><button aria-pressed={preset === "today"} onClick={() => setPresetRange("today")}>今天</button><button aria-pressed={preset === "7"} onClick={() => setPresetRange("7")}>近 7 天</button><button aria-pressed={preset === "30"} onClick={() => setPresetRange("30")}>近 30 天</button><button aria-pressed={preset === "custom"} onClick={() => setPreset("custom")}>自定义</button></div><span className="ua-range-label">{range.start} — {shiftDate(range.end, -1)} · 本地时间</span></div>
    {preset === "custom" && <form className="ua-custom-range" onSubmit={applyRange}><label>开始日期<input type="date" value={draft.start} max={localDate(new Date())} onChange={event => setDraft(current => ({ ...current, start: event.target.value }))}/></label><span>至</span><label>结束日期（含）<input type="date" value={validDate(draft.end) ? shiftDate(draft.end, -1) : ""} max={localDate(new Date())} onChange={event => setDraft(current => ({ ...current, end: event.target.value ? shiftDate(event.target.value, 1) : "" }))}/></label><button type="submit">查看范围</button></form>}
    {rangeError && <p className="ua-notice ua-error" role="alert">{rangeError}</p>}
    <div className="ua-tabs" role="tablist" aria-label="使用分析视图">{tabs.map((item, index) => <button key={item.id} id={`usage-tab-${item.id}`} ref={element => { tabRefs.current[index] = element; }} role="tab" aria-selected={tab === item.id} aria-controls={`usage-panel-${item.id}`} tabIndex={tab === item.id ? 0 : -1} onClick={() => setTab(item.id)} onKeyDown={event => { const delta = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0; const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1 : delta ? (index + delta + tabs.length) % tabs.length : null; if (next !== null) { event.preventDefault(); setTab(tabs[next].id); tabRefs.current[next]?.focus(); } }}>{item.label}</button>)}</div>
    <ReadState {...state} hasData={Boolean(report)} retry={refreshReport}/>
    {report && <><div className="ua-snapshot"><span>{state.stale || state.loading ? "上次读取范围：" : "统计范围："}{report.window.start} — {shiftDate(report.window.end, -1)}</span><span>{report.pending_settlement ? "部分请求待结算" : report.window.in_progress ? "包含尚未结束的今天" : "已结束的自然日"}</span></div><dl className="ua-metrics"><Metric label="请求次数" value={usageCount(report.summary.requests.total)} note={`成功 ${usageCount(report.summary.requests.ok)} · 失败 ${usageCount(report.summary.requests.failed)} · 取消 ${usageCount(report.summary.requests.cancelled)}`}/><Metric label="已报告 Token" value={tokens?.value === null ? "未报告" : compactCount(tokens!.value!)} detail={tokens?.value === null ? "用量未报告" : usageCount(tokens?.value)} note={`${tokens?.partial ? "部分用量 · " : ""}输入 + 输出，缓存单列`}/><Metric label="成功率" value={usageSuccess(report.summary.requests)} note="成功 / 非取消请求"/><Metric label="观察到的会话" value={usageCount(report.activity?.sessions.observed)} note={report.activity ? `会话 ID 未上报 ${usageCount(report.activity.sessions.missing_id_requests)} 条请求` : "按工具与明确上报的会话 ID"}/></dl>
      <div id={`usage-panel-${tab}`} role="tabpanel" aria-labelledby={`usage-tab-${tab}`} tabIndex={0} className="ua-tab-panel">
        {tab === "overview" && <Overview report={report} onTab={activateTab}/>}
        {tab === "requests" && <Requests range={range} report={report} filters={filters} setFilters={setFilters} refresh={refresh} onViewRequest={onViewRequest}/>}
        {tab === "sessions" && <Sessions range={range} report={report} refresh={refresh} onRequests={openRequests}/>}
        {tab === "models" && <Models report={report} onRequests={openRequests} disabled={state.stale || state.loading}/>}
        {tab === "daily" && <Daily report={report} onDate={onDate}/>}
      </div></>}
  </div>;
}
