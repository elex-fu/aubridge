import { AppReceiptAnalytics } from "./AppReceiptAnalytics";
import { useEffect, useRef, useState } from "react";
import { fetchJson } from "./api";
import { CopyBtn } from "./CopyButton";
import { SymbolIcon } from "./Symbol";
import { TaskView } from "./TaskView";
import { saveReportCsv } from "./report-csv";
import {
  AnalyticsChange, AnalyticsDay, AnalyticsGroup, AnalyticsMetrics, AnalyticsPreset, AnalyticsRange, AnalyticsReport,
  analyticsQuery, presetRange, shiftDate, validDate, validRange,
} from "./analytics-types";

function finite(value: unknown): value is number { return typeof value === "number" && Number.isFinite(value); }
function count(value: unknown): string { return finite(value) && value >= 0 ? value.toLocaleString() : "未知"; }
function percent(value: unknown): string { return finite(value) && value >= 0 && value <= 1 ? `${(value * 100).toFixed(1)}%` : "未知"; }
function duration(value: unknown): string { return finite(value) && value >= 0 ? value < 1000 ? `${value.toFixed(0)} ms` : `${(value / 1000).toFixed(2)} 秒` : "未报告"; }
function rangeLabel(range: AnalyticsRange): string { return `${range.start} 至 ${range.end}（结束日不含）`; }
function metricsPresent(value: AnalyticsMetrics): boolean {
  return Boolean(value?.requests?.duration && value?.usage?.input && value.usage.output && value.usage.cache &&
    value.usage.prices && [value.usage.prices.directory, value.usage.prices.declared, value.usage.prices.legacy, value.usage.prices.benchmark].every(price => price != null && typeof price === "object"));
}
function reportMatches(report: AnalyticsReport, range: AnalyticsRange): boolean {
  return report?.window?.start === range.start && report.window.end === range.end &&
    report.window.timezone === "local" && report.window.scope === "retained_ledger" && typeof report.window.in_progress === "boolean" && finite(report.window.observed_at) && metricsPresent(report.summary) &&
    Array.isArray(report.days) && report.days.length <= 31 && report.days.every(day =>
      validDate(day.date) && day.date >= range.start && day.date < range.end && metricsPresent(day.metrics)) &&
    new Set(report.days.map(day => day.date)).size === report.days.length &&
    [report.groups?.agents, report.groups?.providers, report.groups?.models].every(group =>
      Array.isArray(group) && group.length <= 21 && group.every(row => metricsPresent(row) && typeof row.other === "boolean" && (row.key === null || typeof row.key === "string"))) &&
    (report.comparison == null || metricsPresent(report.comparison.summary));
}
function useAnalytics(range: AnalyticsRange, compare: boolean, recheck = false, entryKey?: number) {
  const query = analyticsQuery(range, compare);
  const [loaded, setLoaded] = useState<{ query: string; report: AnalyticsReport; rechecked?: boolean } | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [retry, setRetry] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true); setError(""); setLoaded(null);
    if (!validRange(range)) { setError("请选择 1–31 个本机自然日；结束日期不含，且不能晚于明日。"); setLoading(false); return; }
    void fetchJson<AnalyticsReport>(`/admin/analytics?${query}`, { signal: controller.signal, cache: "no-store" })
      .then(report => {
        if (controller.signal.aborted) return;
        if (!reportMatches(report, range)) throw new Error("analytics-response-unconfirmed");
        setLoaded({ query, report });
      }).catch(() => {
        if (!controller.signal.aborted) setError("本地统计读取未完成，不能当作空记录。若范围过大，请缩短日期；也可重新读取。");
      }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [query, retry, entryKey]);
  // A normal writer flush runs every five seconds. Refresh this snapshot once,
  // without mutating the ledger, unmounting corrections, or polling indefinitely.
  useEffect(() => {
    if (!recheck || loaded?.query !== query || loaded.rechecked || !loaded.report.pending_settlement) return;
    const controller = new AbortController();
    const timer = window.setTimeout(async () => {
      try {
        const report = await fetchJson<AnalyticsReport>('/admin/analytics?' + query, { signal: controller.signal, cache: "no-store" });
        if (!reportMatches(report, range)) throw new Error("analytics-response-unconfirmed");
        if (!controller.signal.aborted) setLoaded({query, report, rechecked:true});
      } catch {
        if (!controller.signal.aborted) setLoaded({...loaded, rechecked:true});
      }
    }, 5250);
    return () => { window.clearTimeout(timer); controller.abort(); };
  }, [loaded, query, recheck]);
  return { rechecked: loaded?.rechecked, report: loaded?.query === query && !loading && !error ? loaded.report : null, loading, error, retry: () => setRetry(value => value + 1) };
}

function ReadingState({ loading, error, retry }: { loading: boolean; error: string; retry: () => void }) {
  return loading ? <p className="analytics-reading" role="status">正在读取本地账本统计…</p> : error ?
    <div className="alert error" role="alert"><p>{error}</p><button className="ghost" onClick={retry}>重新读取统计</button></div> : null;
}
function DailyResults({ days, onOpenRequests }: { days: AnalyticsDay[]; onOpenRequests?: (range: AnalyticsRange) => void }) {
  const known = days.every(day => [day.metrics.requests.total, day.metrics.requests.ok, day.metrics.requests.failed, day.metrics.requests.cancelled].every(value => finite(value) && value >= 0));
  if (!days.length || !known) return <p className="muted">按日结果尚未确认。</p>;
  const maximum = Math.max(1, ...days.map(day => day.metrics.requests.total));
  return <div className="analytics-daily" style={{ gridTemplateColumns: `repeat(${days.length}, minmax(0, 1fr))` }} aria-label="所选本地日期范围的请求结果">
    {days.map(day => {
      const r = day.metrics.requests;
      const label = `${day.date}：共 ${r.total}，成功 ${r.ok}，失败 ${r.failed}，取消 ${r.cancelled}`;
      const content = <><span className="analytics-bar-count">{count(r.total)}</span><span className="analytics-bar-track">
        <span className="analytics-bar-stack" style={{ height: `${r.total / maximum * 100}%` }}>
          <span className="analytics-segment success" style={{ height: `${r.total ? r.ok / r.total * 100 : 0}%` }} />
          <span className="analytics-segment failed" style={{ height: `${r.total ? r.failed / r.total * 100 : 0}%` }} />
          <span className="analytics-segment cancelled" style={{ height: `${r.total ? r.cancelled / r.total * 100 : 0}%` }} />
        </span></span><span>{day.date.slice(8)}</span></>;
      return onOpenRequests ? <button key={day.date} type="button" className="analytics-day" title={label} aria-label={`${label}；查看这天的请求`} onClick={() => onOpenRequests({ start: day.date, end: shiftDate(day.date, 1) })}>{content}</button> :
        <div key={day.date} className="analytics-day" title={label} aria-label={label}>{content}</div>;
    })}
  </div>;
}
function ResultLegend() {
  return <div className="analytics-legend"><span><i className="analytics-dot success" />成功</span><span><i className="analytics-dot failed" />失败</span><span><i className="analytics-dot cancelled" />取消</span></div>;
}
function ReportCharts({ report, onOpenRequests }: { report: AnalyticsReport; onOpenRequests?: (range: AnalyticsRange) => void }) {
  return <div className="analytics-chart-grid">
    <section className="panel analytics-chart"><div className="section-head"><h3>按日请求结果</h3><span className="muted">请求数（次）</span></div>
      <DailyResults days={report.days} onOpenRequests={onOpenRequests} /><ResultLegend />
      <p className="analytics-footnote">按本机日期统计当前保留的请求记录；历史缺失不会补记。</p>
    </section>
  </div>;
}

function usageNumbers(metrics: AnalyticsMetrics) {
  const { requests: r, usage: u } = metrics;
  const reported = u.reported_input ?? u.input;
  const input = reported.tokens, output = u.output.tokens;
  const partial = reported.missing > 0 || u.output.missing > 0 || u.partial > 0 || !finite(input) || !finite(output);
  const tokens = !finite(input) && !finite(output)
    ? r.total === 0 && u.records === 0 ? "0" : "未报告"
    : count((input ?? 0) + (output ?? 0)) + (partial ? "（部分）" : "");
  const rate = r.total === 0 ? "暂无请求" : r.total === r.cancelled ? "无有效样本" : percent(r.success_rate);
  return { requests: count(r.total), tokens, rate };
}

// Only the local ledger is read. All three numbers and the copy text share one window.
export function AnalyticsOverview() {
  const [period, setPeriod] = useState<"today" | "month">("today");
  const [revision, setRevision] = useState(0);
  const range = presetRange(period);
  const observed = useAnalytics(range, false, true, revision);
  useEffect(() => {
    const refresh = () => setRevision(n => n + 1);
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(refresh, Math.max(1, midnight.getTime() - Date.now()));
    window.addEventListener("focus", refresh);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", refresh); };
  }, [range.end]);
  const report = observed.report;
  const numbers = report && usageNumbers(report.summary);
  const periodName = period === "today" ? "今日" : "本月";
  const copied = report && numbers && "aubridge · " + periodName + "用量（截至 " +
    new Date(report.window.observed_at * 1000).toLocaleString() + "）\n请求次数 " + numbers.requests +
    " · Token 数 " + numbers.tokens + " · 成功率 " + numbers.rate + "（不含取消）" +
    (report.pending_settlement ? " · 部分请求待结算" : "");
  return <section className="home-usage" aria-label="用量概览">
    <div className="agent-strip">
      <div className="usage-period" role="group" aria-label="用量时段">
        <button aria-pressed={period === "today"} onClick={() => setPeriod("today")}>今日</button>
        <button aria-pressed={period === "month"} onClick={() => setPeriod("month")}>本月</button>
      </div>
      <div className="actions">
        {report?.pending_settlement && <small role="status">部分请求待结算</small>}
        <CopyBtn key={copied} text={copied} label="复制用量" />
        <button className="ghost" aria-label="刷新用量" disabled={observed.loading} onClick={observed.retry}><SymbolIcon name="refresh" size={14}/></button>
      </div>
    </div>
    {observed.error ? <ReadingState {...observed}/> : <dl className="usage-key-metrics" aria-busy={observed.loading}>
      <div><dt>请求次数</dt><dd><strong>{numbers?.requests ?? "—"}</strong></dd></div>
      <div><dt title="已报告输入与输出">Token 数<span> · 已报告输入与输出</span></dt><dd><strong>{numbers?.tokens ?? "—"}</strong></dd></div>
      <div><dt title="不含取消">成功率<span> · 不含取消</span></dt><dd><strong>{numbers?.rate ?? "—"}</strong></dd></div>
    </dl>}
  </section>;
}

function MetricSummary({ metrics }: { metrics: AnalyticsMetrics }) {
  const r = metrics.requests, u = metrics.usage;
  const numbers = usageNumbers(metrics);
  const input = u.reported_input ?? u.input;
  return <>
    <dl className="analytics-summary">
      <div><dt>请求次数</dt><dd>{numbers.requests}</dd><small>成功 {count(r.ok)} · 失败 {count(r.failed)} · 取消 {count(r.cancelled)}</small></div>
      <div><dt>Token 数</dt><dd>{numbers.tokens}</dd><small>输入与输出合计，含重试上报的用量</small></div>
      <div><dt>成功率</dt><dd>{numbers.rate}</dd><small>成功 / 非取消请求，含入口拒绝</small></div>
    </dl>
    <div className="analytics-quality-grid">
      <section className="panel"><h3>已知用量与缺失</h3><dl className="task-facts">
        <div><dt>已报告输入 token</dt><dd>{count(input.tokens)} · 已知 {count(input.known)}/{count(u.records)}，缺 {count(input.missing)}</dd></div>
        <div><dt>输出 token</dt><dd>{count(u.output.tokens)} · 已知 {count(u.output.known)}/{count(u.records)}，缺 {count(u.output.missing)}</dd></div>
        <div><dt>报告质量</dt><dd>输入与输出已报告 {count(u.reported)} · 部分 {count(u.partial)} · 估算 {count(u.estimated)}，缓存另计</dd></div>
        <div><dt>缓存命中（有效输入范围）</dt><dd>{percent(u.cache.hit_rate)} · 已知命中读取 {count(u.cache.hit_read_tokens)} / 有效输入 {count(u.cache.hit_input_tokens)}；口径未知 {count(u.cache.unknown_records)} 条</dd></div>
        <div><dt>已报告缓存读取 / 创建</dt><dd>{count(u.cache.read_tokens)} / {count(u.cache.write_tokens)} token</dd></div>
      </dl><p className="analytics-footnote">全缺时显示未知；缓存命中率不使用所有读取 token 作分子，不从请求成功推断用量完整。</p></section>
      <section className="panel"><h3>成功请求的总耗时</h3><dl className="task-facts">
        <div><dt>已知样本 / 成功请求</dt><dd>{count(r.duration.known)} / {count(r.ok)} · 缺 {count(r.duration.missing)}</dd></div>
        <div><dt>P50</dt><dd>{duration(r.duration.p50_ms)}</dd></div><div><dt>P95</dt><dd>{duration(r.duration.p95_ms)}</dd></div>
        <div><dt>可确认调用次数的请求</dt><dd>{count(r.attempt_known_requests)} / {count(r.total)}；其中 {count(r.retried_requests)} 条发生过重试</dd></div>
      </dl><p className="analytics-footnote">仅统计成功且已报告耗时的样本。在这些样本中，至少一半在 P50 所示时间内完成，至少 95% 在 P95 所示时间内完成；不代表全部成功请求，也不是厂商 TTFT、项目工作时长或历史并发峰值。</p></section>
    </div>
  </>;
}
const changeReasons: Record<string, string> = {
  open_period: "当前范围包含未结束的自然日，暂不比较。",
  retention_unknown: "无法证明两个区间的数据均完整保留，暂不比较。",
  pending_settlement: "仍有待落盘结果，暂不比较。",
  no_baseline: "前期没有非零基线，不能计算增长率。",
};
function changeText(change: AnalyticsChange, open: boolean): string {
  if (open) return changeReasons.open_period;
  if (change.reason) return changeReasons[change.reason] || "比较条件尚未确认。";
  return finite(change.rate) ? `${change.rate > 0 ? "+" : ""}${(change.rate * 100).toFixed(1)}%` : "比较结果未知。";
}
function Comparison({ report }: { report: AnalyticsReport }) {
  if (!report.comparison) return null;
  const comparison = report.comparison;
  return <section className="panel"><h3>与紧邻前期比较</h3><p className="muted">前期：{rangeLabel(comparison.window)} · 两期均按设备本地自然日</p>
    <dl className="task-facts"><div><dt>请求记录数量变化</dt><dd>{changeText(comparison.requests_change, report.window.in_progress)}</dd></div></dl>
    <p className="analytics-footnote">只显示服务端已经证明可比的变化；有历史行不等于保留完整。不可比仍可导出当前汇总。</p>
  </section>;
}
type Dimension = "applications" | "agents" | "providers" | "models";
const dimensions: { id: Dimension; label: string }[] = [{ id: "applications", label: "按应用" }, { id: "agents", label: "按工具" }, { id: "providers", label: "按来源" }, { id: "models", label: "按模型" }];
function groupLabel(group: AnalyticsGroup): string { return group.other ? "其余分组" : group.key == null ? "未记录 / 未确认" : group.key; }
function Groups({ report, dimension, rangePending, onChange, onSelect }: { report: AnalyticsReport; dimension: Dimension; rangePending: boolean; onChange: (dimension: Dimension) => void; onSelect: (index: number) => void }) {
  const groups = dimension === "applications" ? [] : report.groups[dimension];
  return <section className="panel analytics-groups"><div className="section-head"><h3>{dimension === "applications" ? "应用用量" : "分组用量"}</h3><nav className="task-workspace-nav" aria-label="统计分组维度">
    {dimensions.map(item => <button key={item.id} className="ghost" aria-pressed={dimension === item.id} onClick={() => onChange(item.id)}>{item.label}</button>)}
  </nav></div>{dimension === "applications" ? <AppReceiptAnalytics key={report.window.start+"-"+report.window.end} report={report} rangePending={rangePending}/> : <><p className="muted">请求按网关记录的选中来源 / 服务模型归组（型号可能回退到发出模型）；用量按每次调用所报告的来源 / 模型独立归组。同名行也不是一一关联。</p>
    {groups.length ? <table><thead><tr><th scope="col">{dimensions.find(item => item.id === dimension)?.label}</th><th scope="col">请求记录</th><th scope="col">独立用量记录</th><th scope="col">说明</th></tr></thead>
      <tbody>{groups.map((group, index) => <tr key={`${group.other}:${group.key ?? "unknown"}:${index}`}><th scope="row">{groupLabel(group)}</th>
        <td>{count(group.requests.total)}</td><td>{count(group.usage.records)}</td><td><button id={`analytics-group-${dimension}-${index}`} className="ghost" onClick={() => onSelect(index)}>查看此组汇总</button></td></tr>)}</tbody></table> : <p className="empty-state">此范围没有可呈现的分组。</p>}
    <p className="analytics-footnote">每维最多 20 组，超出单列“其余分组”；未记录不是“其余”。选择分组不会新增交叉过滤或请求 / 用量 join。</p></>}
  </section>;
}

const csvHeaders = ["date", "requests", "ok", "failed", "cancelled", "success_rate", "duration_known", "duration_missing", "p50_ms", "p95_ms", "usage_records", "reported", "partial", "estimated", "input_tokens", "output_tokens", "directory_priced", "directory_valued", "directory_usd", "declared_usd", "legacy_usd", "benchmark_priced", "benchmark_valued", "benchmark_usd"];
function csvNumber(value: unknown): string { return finite(value) ? String(value) : ""; }
export function analyticsCsv(report: AnalyticsReport): string {
  const lines = report.days.map(day => {
    if (!validDate(day.date) || day.date < report.window.start || day.date >= report.window.end) throw new Error("导出日期尚未确认");
    const r = day.metrics.requests, u = day.metrics.usage, p = u.prices;
    return [day.date, ...[r.total, r.ok, r.failed, r.cancelled, r.success_rate, r.duration.known, r.duration.missing,
      r.duration.p50_ms, r.duration.p95_ms, u.records, u.reported, u.partial, u.estimated, (u.reported_input ?? u.input).tokens, u.output.tokens,
      p.directory.priced, p.directory.valued, p.directory.usd, p.declared.usd, p.legacy.usd, p.benchmark.priced, p.benchmark.valued, p.benchmark.usd].map(csvNumber)].join(",");
  });
  return [csvHeaders.join(","), ...lines].join("\r\n") + "\r\n";
}

export interface AnalyticsProps {
  onBack?: () => void;
  backLabel?: string;
  onOpenRequests?: (range: AnalyticsRange) => void;
  initialRange?: AnalyticsRange;
  entryKey?: number;
  applicationsToday?: boolean;
  active?: boolean;
}
export function Analytics({ onBack, backLabel = "返回请求记录", onOpenRequests, initialRange, entryKey, applicationsToday = false, active = true }: AnalyticsProps) {
  const firstPreset = applicationsToday ? "today" : "7";
  const firstRange = useRef(initialRange || presetRange(firstPreset)).current;
  const [range, setRange] = useState<AnalyticsRange>(firstRange);
  const [draft, setDraft] = useState<AnalyticsRange>(firstRange);
  const [preset, setPreset] = useState<AnalyticsPreset | "custom">(initialRange ? "custom" : firstPreset);
  const [compare, setCompare] = useState(false);
  const [rangeError, setRangeError] = useState("");
  const [downloadNote, setDownloadNote] = useState("");
  const [dailySaving, setDailySaving] = useState(false);
  const [dimension, setDimension] = useState<Dimension>("applications");
  const [selectedGroup, setSelectedGroup] = useState<number | null>(null);
  const observed = useAnalytics(range, compare, active && selectedGroup === null, entryKey);
  const query = analyticsQuery(range, compare);
  const reportRoot = useRef<HTMLDivElement>(null);
  const groupScroll = useRef(0);
  useEffect(() => {
    if (!initialRange) return;
    setRange(initialRange); setDraft(initialRange); setPreset("custom"); setCompare(false); setRangeError("");
  }, [entryKey, initialRange?.start, initialRange?.end]);
  useEffect(() => { setSelectedGroup(null); setDownloadNote(""); }, [query]);
  useEffect(() => {
    if (preset === "custom") return;
    const syncDate = () => {
      const next = presetRange(preset);
      if (next.start === range.start && next.end === range.end) return;
      setRange(next);
      setDraft(current => current.start === range.start && current.end === range.end ? next : current);
    };
    const midnight = new Date();
    midnight.setHours(24, 0, 0, 0);
    const timer = window.setTimeout(syncDate, Math.max(1, midnight.getTime() - Date.now()));
    window.addEventListener("focus", syncDate);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", syncDate); };
  }, [preset, range.start, range.end]);
  const choose = (next: AnalyticsPreset) => {
    const value = presetRange(next); setRange(value); setDraft(value); setPreset(next); setRangeError("");
  };
  const apply = () => {
    if (!validRange(draft)) { setRangeError("请选择 1–31 个本机自然日，结束日期不含且不晚于明日。"); return; }
    setRange({ ...draft }); setPreset("custom"); setRangeError("");
  };
  const rangePending = Boolean(rangeError) || draft.start !== range.start || draft.end !== range.end;
  const exportCsv = async () => {
    if (!observed.report || observed.loading || observed.error || rangePending) return;
    setDailySaving(true); setDownloadNote("");
    try {
      const {start,end} = observed.report.window;
      const result = await saveReportCsv(`aubridge-local-${start}_${end}-USD.csv`, analyticsCsv(observed.report));
      setDownloadNote(result === "cancelled" ? "已取消保存。" : result === "saved" ? "已保存日汇总 CSV。" : "已请求下载当前范围的日汇总 CSV，请在下载位置核对文件。");
    } catch { setDownloadNote("汇总导出未完成，请重新读取后再试。"); }
    finally { setDailySaving(false); }
  };
  const report = observed.report;
  const group = report && selectedGroup != null && dimension !== "applications" ? report.groups[dimension][selectedGroup] : null;
  const backToReport = () => {
    const focusId = `analytics-group-${dimension}-${selectedGroup}`;
    setSelectedGroup(null);
    requestAnimationFrame(() => {
      const scroll = reportRoot.current?.closest(".app-main"); if (scroll) scroll.scrollTop = groupScroll.current;
      document.getElementById(focusId)?.focus({ preventScroll: true });
    });
  };
  if (group) return <TaskView title={`${dimensions.find(item => item.id === dimension)?.label} · ${groupLabel(group)}`} backLabel="返回使用统计" onBack={backToReport}>
    <p className="muted">{rangeLabel(range)} · 两类分母独立，不代表真实项目或 CLI 任务数。</p><MetricSummary metrics={group} />
  </TaskView>;
  const content = <div ref={reportRoot} className="analytics-report">
    <div className="analytics-range-presets" aria-label="统计本地日期范围">{([
      ["today", "今日"], ["week", "本周"], ["month", "本月"], ["7", "最近 7 天"], ["30", "最近 30 天"], ["complete7", "上一个完整 7 日"],
    ] as const).map(([id, label]) => <button key={id} className="ghost" aria-pressed={preset === id} onClick={() => choose(id)}>{label}</button>)}</div>
    <ReadingState {...observed} />
    {report?.pending_settlement && <p role="status" className="alert">{observed.rechecked ?
      "部分回执仍未确认写入。当前只显示已保存的记录，请稍后重新读取。" :
      "有新回执正在写入。当前只显示已保存的记录，约 5 秒后自动更新一次。"}</p>}
    {report && <Groups report={report} dimension={dimension} rangePending={rangePending} onChange={value => { setDimension(value); setSelectedGroup(null); }} onSelect={index => { groupScroll.current = reportRoot.current?.closest(".app-main")?.scrollTop || 0; setSelectedGroup(index); }} />}
    <form className="analytics-range-form" onSubmit={event => { event.preventDefault(); apply(); }}>
      <label className="field">开始日期（包含）<input type="date" value={draft.start} onChange={event => setDraft(value => ({ ...value, start: event.target.value }))} /></label>
      <label className="field">结束日期（不含）<input type="date" value={draft.end} onChange={event => setDraft(value => ({ ...value, end: event.target.value }))} /></label>
      <button type="submit">查看这个范围</button>
    </form>
    {rangeError && <p className="alert error" role="alert">{rangeError}</p>}
    <p className="muted">已请求：{rangeLabel(range)} · 设备本地自然日；单窗最多 31 天，仅统计已保存的本地记录。</p>
    <div className="actions"><label className="row"><input type="checkbox" checked={compare} onChange={event => setCompare(event.target.checked)} />比较紧邻的前期（同自然日数）</label>
      <button className="ghost" disabled={observed.loading} onClick={observed.retry}>重新读取</button>
      <button className="ghost" disabled={dailySaving || !report || observed.loading || Boolean(observed.error) || rangePending} onClick={exportCsv}>导出日汇总 CSV</button>
    </div>
    {report && <>
      <p className="analytics-retention" role="status">{report.window.in_progress ? "含未结束的自然日，当前结果仍在变化。" : "所选自然日已结束。"}仅统计已保存的本地记录；清理过的历史和缺失报告不会补记。观测时间：{new Date(report.window.observed_at * 1000).toLocaleString()}。</p>
      <MetricSummary metrics={report.summary} /><ReportCharts report={report} onOpenRequests={onOpenRequests} /><Comparison report={report} />
    </>}
    <p className="analytics-footnote">日汇总 CSV 保留详细字段。未知值留空，成功率为 0–1 比例，结束日期不含。</p>
    {downloadNote && <p role="status">{downloadNote}</p>}
  </div>;
  return onBack ? <TaskView title="使用统计" backLabel={backLabel} onBack={onBack}>{content}</TaskView> : <section aria-label="使用统计">{content}</section>;
}
