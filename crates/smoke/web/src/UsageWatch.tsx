import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import { fetchJson } from "./api";
import { fmtTime } from "./format";
import { Dialog } from "./Dialog";
import { windows } from "./ProtectionProfile";
import type { Registry, Connection } from "./ClientConnections";

type Preferences = { enabled: boolean; threshold: number; days: number };
type Notice = { key: string; row: Connection; title: string; detail: string; section: 0 | 1; urgent: boolean };
const defaults: Preferences = { enabled: true, threshold: 80, days: 1 };
const levels = [60, 80, 90, 100];
const lead = [1, 3, 7];
const storage = "aubridge.usageWatch.v1";
function readSettings() {
  try {
    const { prefs, seen } = JSON.parse(localStorage.getItem(storage) ?? "{}");
    const { enabled, threshold, days } = prefs ?? {};
    if (typeof enabled === "boolean" && levels.includes(threshold) && lead.includes(days) &&
        Array.isArray(seen) && seen.every(k => typeof k === "string")) {
      return { prefs: { enabled, threshold, days } as Preferences, seen: seen.slice(-500) as string[] };
    }
  } catch { /* In a restricted WebView, keep preferences for this session. */ }
  return { prefs: defaults, seen: [] as string[] };
}
function notices(data: Registry | undefined, prefs: Preferences, now: number): Notice[] {
  if (!data || !prefs.enabled) return [];
  const result: Notice[] = [];
  for (const row of data.connections) {
    if (row.disabled_at != null || row.archived) continue;
    const expiry = row.expires_at;
    if (expiry != null && expiry - now <= prefs.days * 86400) {
      const expired = expiry <= now, hours = Math.ceil((expiry - now) / 3600);
      result.push({ row, key: [row.id, "expiry", expiry, expired ? "expired" : hours <= 24 ? "today" : "soon"].join("/"),
        title: expired ? "应用 Key 已到期" : "应用 Key 将在 " + hours + " 小时内到期",
        detail: fmtTime(expiry) + " 到期 · " + (expired ? "需要重新连接" : "请提前准备新连接"), section: 0, urgent: expired });
    }
    if (row.paused || (expiry != null && expiry <= now)) continue;
    const report = data.budgets?.[row.id];
    if (!report) continue;
    windows.forEach(({ label, calls, tokens }, index) => {
      const period = [report.day, report.week, report.month][index];
      if (!period || now >= period.reset_at) return;
      function check(kind: string, used: number | null, cap: number | null | undefined, estimate: string, hard: boolean) {
        if (!period || cap == null || used == null || used * 100 < cap * prefs.threshold) return;
        const reached = used >= cap;
        const ratio = cap === 0 ? "上限为 0" : (reached ? "已达 " : "已用 ") + Math.floor(used * 100 / cap) + "%";
        result.push({ row, section: 1, urgent: reached,
          key: [row.id, kind, period.reset_at, report!.revision, reached ? "full" : "near"].join("/"),
          title: label + kind + " · " + ratio,
          detail: used.toLocaleString("zh-CN", { maximumSignificantDigits: 6 }) + " / " + cap + " · " +
            (reached ? (hard ? "已达暂停线" : "仅提醒") : estimate) + " · " + fmtTime(period.reset_at) + " 重置" });
      }
      const tokenLimit = report.policy[tokens], countLimit = report.policy[calls];
      const complete = !period.incomplete && !period.pending;
      const prediction = complete && period.calls >= 3 && period.tokens > 0 && tokenLimit != null
        ? "按本周期均值约剩 " + Math.max(0, Math.floor((tokenLimit - period.tokens) * period.calls / period.tokens)) + " 次"
        : complete ? "按已记录的 token 统计" : "用量尚不完整";
      check("请求", period.calls, countLimit, "还可发 " + Math.max(0, (countLimit ?? 0) - period.calls) + " 次", true);
      check(" token", period.tokens, tokenLimit, prediction, report.policy.stop_at_tokens);
      if (index === 2) check(" API 等值估算 ($)", period.api_equivalent_usd, report.policy.monthly_usd_alert,
        period.unpriced || !complete ? "仅已知部分" : "仅提醒", false);
    });
  }
  return result.sort((a, b) => Number(b.urgent) - Number(a.urgent));
}

export function useWatchState() {
  const [{ prefs, seen }, set] = useState(readSettings);
  const [open, show] = useState(false), [warning, warn] = useState(false);
  const [data, setData] = useState<Registry>();
  const [failed, fail] = useState(false);
  const [focus, target] = useState<Pick<Notice, "row" | "section">>();
  const [now, tick] = useState(() => Math.floor(Date.now() / 1000));
  const generation = useRef(0);
  const update = useCallback((value: Registry) => {
    generation.current++;
    setData(value); tick(Math.floor(Date.now() / 1000)); fail(false);
  }, []);
  const refresh = useCallback(async () => {
    if (document.hidden) return;
    const version = ++generation.current;
    try {
      const next = await fetchJson<Registry>("/admin/client-connections", { cache: "no-store", signal: AbortSignal.timeout(10000) });
      if (version === generation.current) update(next);
    } catch { if (version === generation.current) fail(true); }
  }, [update]);
  useEffect(() => {
    if (!prefs.enabled) return;
    if (open) void refresh();
    const timer = window.setInterval(refresh, 60000);
    window.addEventListener("focus", refresh);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      generation.current++; window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [prefs.enabled, open, refresh]);
  function save(next: Preferences, keys = seen) {
    const value = { prefs: next, seen: keys.slice(-500) };
    set(value);
    try { localStorage.setItem(storage, JSON.stringify(value)); warn(false); } catch { warn(true); }
  }
  const read = new Set(seen);
  const alerts = notices(data, prefs, now).sort((a, b) => Number(read.has(a.key)) - Number(read.has(b.key)));
  const pending = alerts.filter(a => !read.has(a.key));
  return { prefs, save, seen, alerts, pending, failed, partial: data && !data.budgets, warning, open, show, focus, target, update, refresh };
}
export const WatchContext = createContext<ReturnType<typeof useWatchState> | null>(null);
export const useWatch = () => useContext(WatchContext)!;

export function WatchBanner({ go, disabled, onHome }: { go: () => void; disabled: boolean; onHome: boolean }) {
  const { prefs, save, seen, alerts, pending, failed, partial, warning, open, show, target, refresh } = useWatch();
  const first = pending[0];
  const stale = failed || partial;
  return <>
    {first && !onHome && <div role="status" className="watch-banner">
      <span><strong>{stale ? "上次提醒" : first.row.name}</strong> · {first.title}</span>
      <button className="ghost" disabled={disabled} onClick={() => show(true)}>查看提醒（{pending.length}）</button>
    </div>}
    {open && <Dialog label="用量管家" onClose={() => show(false)}>
      <div className="modal-header"><h2>用量管家</h2></div>
      <div className="modal-body"><div className="control-stack">
        <div className="control-card">
          <label><input type="checkbox" checked={prefs.enabled} onChange={e => save({ ...prefs, enabled: e.target.checked })}/>在应用内主动提醒</label>
          <span className="control-note">窗口打开时，每分钟和返回窗口时核对本机记录。不会代发请求。关闭应用后暂停提醒。</span>
          {prefs.enabled && <div className="actions">
            <label>用量达到<select value={prefs.threshold} onChange={e => save({ ...prefs, threshold: Number(e.target.value) })}>
              {levels.map(n => <option value={n} key={n}>{n}%</option>)}</select></label>
            <label>Key 到期前<select value={prefs.days} onChange={e => save({ ...prefs, days: Number(e.target.value) })}>
              {lead.map(n => <option value={n} key={n}>{n} 天</option>)}</select></label>
          </div>}
        </div>
        {warning && <span role="alert">本机无法保存设置，本次打开期间仍有效。</span>}
        {prefs.enabled && <>
          <div className="panel-heading"><h3>{pending.length} 条未读</h3>
            <button className="ghost" onClick={() => void refresh()}>立即核对</button>
          </div>
          {stale && <span role="alert">{failed ? "读取失败，以下是上次可用记录。" : "额度暂不可读，仍可核对凭据有效期。"}</span>}
          {!alerts.length && !stale && <p>当前没有触发提醒的应用。</p>}
          {alerts.map(a => <section key={a.key} className="control-card">
            <div><strong>{a.row.name}</strong> <small>{a.row.id} {seen.includes(a.key) && "· 已读"}</small></div>
            <span>{a.title}</span><small>{a.detail}</small>
            <div className="actions"><button className="ghost" disabled={disabled || failed} onClick={() => { show(false); target(a); go(); }}>{a.section ? "查看用量保护" : "查看连接与 Key"}</button>
              {!seen.includes(a.key) && <button className="ghost" onClick={() => save(prefs, [...seen, a.key])}>标为已读</button>}
            </div>
          </section>)}
          <span className="control-note">按各应用的日、周、月限额和月 API 等值提醒统计。token 与金额可能只含已知部分，等值估算不代表账单。只检查本机应用 Key。</span>
        </>}
      </div></div>
      <div className="modal-actions">{!!pending.length && <button disabled={!!stale} onClick={() => save(prefs, alerts.map(a => a.key))}>全部标为已读</button>}
        <button className="button-primary" onClick={() => show(false)}>完成</button>
      </div>
    </Dialog>}
  </>;
}
