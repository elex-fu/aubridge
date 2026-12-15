import { useRef, useState } from "react";
import { postJson } from "./api";
import { clientStatus } from "./client-access";
import type { Registry, Connection } from "./ClientConnections";
import type { ClientBudgetReport } from "./ClientBudget";
import { Dialog } from "./Dialog";
import { loadProfiles, modelIssue, windows, type Profile } from "./ProtectionProfile";

type Rules = Pick<Profile, "policy" | "free_only" | "allowed_models">;
type Item = { row: Connection; budget: ClientBudgetReport };
type Source = { name: string; rules: Rules; origin?: Item };
type Line = { name: string; before: string; after: string; wider: boolean };
type Impact = { item: Item; changes: Line[]; stop: string[] };
const format = (n: number | null | undefined) => n == null ? "未设" : String(n);
const showModels = (models: string[] | null) => models?.join("、") ?? "全部可用模型";
const showCosts = (free: boolean) => free ? "仅免费" : "按全局规则";
const showStop = (stop: boolean) => stop ? "暂停" : "仅提醒";
const usable = (row: Connection) => row.kind === "generic" && !row.archived && clientStatus(row) === "已授权";
const target = ({ row, budget }: Item) => ({ id: row.id, expected_revision: row.revision, expected_budget_revision: budget.revision });

function impact(item: Item, rules: Rules, limits: boolean, scope: boolean): Impact {
  const { row, budget } = item;
  const changes: Line[] = [], stop: string[] = [];
  function add(name: string, before: string, after: string, wider: boolean) {
    if (before !== after) changes.push({ name, before, after, wider });
  }
  if (limits) {
    const next = rules.policy;
    function limit(key: Exclude<keyof Rules["policy"], "stop_at_tokens">, label: string) {
      const old = budget.policy[key], cap = next[key];
      add(label, format(old), format(cap), old != null && (cap == null || cap > old));
    }
    windows.forEach((w, i) => {
      limit(w.calls, w.label + "请求次数"); limit(w.tokens, w.label + " token");
      const usage = [budget.day, budget.week, budget.month][i];
      const calls = next[w.calls], tokens = next[w.tokens];
      if (!usage && (calls != null || tokens != null)) stop.push(w.label + "用量未知");
      if (usage && calls != null && usage.calls >= calls) stop.push(w.label + "请求已用 " + usage.calls + " 次");
      if (usage && next.stop_at_tokens && tokens != null) {
        if (usage.tokens >= tokens) stop.push(w.label + " token 已用 " + usage.tokens);
        else if (usage.pending || usage.incomplete) stop.push(w.label + " token 尚未结清");
      }
    });
    limit("monthly_usd_alert", "月等值提醒 $");
    add("token 达限", showStop(budget.policy.stop_at_tokens), showStop(next.stop_at_tokens), !next.stop_at_tokens);
  }
  if (scope) {
    add("费用范围", showCosts(row.free_only), showCosts(rules.free_only), !rules.free_only);
    const old = row.allowed_models, next = rules.allowed_models;
    if (JSON.stringify(old) !== JSON.stringify(next)) {
      changes.push({ name: "模型", before: showModels(old), after: showModels(next),
        wider: !!old && (!next || next.some(m => !old.includes(m))) });
    }
  }
  return { item, changes, stop };
}

export function BatchProfiles({ registry, onRead, onClose }: {
  registry: Registry; onRead: () => Promise<Registry>; onClose: () => void;
}) {
  const [profiles] = useState(loadProfiles);
  const [key, setKey] = useState("");
  const [ids, setIds] = useState<string[]>([]);
  const [limits, setLimits] = useState(true), [scope, setScope] = useState(false);
  const [plan, setPlan] = useState<{ source: Source; rows: Impact[] }>();
  const [approved, setApproved] = useState(false), [busy, setBusy] = useState(false);
  const [warning, setWarning] = useState(""), [result, setResult] = useState("");
  const body = useRef<HTMLDivElement>(null);
  const eligible = registry.connections.flatMap(row => {
    const budget = registry.budgets?.[row.id];
    return budget && budget.editable !== false && usable(row) ? [{ row, budget }] : [];
  });
  const sources = new Map<string, Source>();
  profiles?.forEach(({ name, profile }) => sources.set("saved:" + name, { name, rules: profile }));
  eligible.forEach(origin => {
    const { row, budget: { policy } } = origin;
    sources.set(row.id, { name: row.name + " · " + row.id.slice(0, 8), origin,
      rules: { free_only: row.free_only, allowed_models: row.allowed_models,
        policy: { ...policy, weekly_tokens: policy.weekly_tokens ?? null, weekly_calls: policy.weekly_calls ?? null } } });
  });
  const source = sources.get(key);
  const candidates = eligible.filter(item => item.row.id !== source?.origin?.row.id);
  const selected = candidates.filter(item => ids.includes(item.row.id));
  const issue = scope && source ? modelIssue(source.rules.allowed_models, registry.literal_models ?? []) : "";
  const max = source?.origin ? 99 : 100;
  const count = plan?.rows.filter(r => r.changes.length).length ?? 0;
  const wider = plan?.rows.some(r => r.changes.some(c => c.wider));
  function reset() {
    setPlan(undefined); setApproved(false); setWarning(""); body.current?.scrollTo(0, 0);
  }
  function preview() {
    if (!source || issue || !selected.length || selected.length > max || (!scope && !limits)) return;
    reset();
    setPlan({ source, rows: selected.map(item => impact(item, source.rules, limits, scope)) });
  }
  async function apply() {
    if (!plan || busy || (wider && !approved) || !count) return;
    const { rules, origin } = plan.source;
    const targets = plan.rows.map(r => target(r.item));
    // Including the unchanged source guards its revisions inside the same transaction.
    if (origin) targets.push(target(origin));
    setBusy(true);
    try {
      const out = await postJson<{changed: number}>("/admin/client-connections/apply-profile", {
        targets, policy: limits ? rules.policy : null,
        scope: scope ? { free_only: rules.free_only, allowed_models: rules.allowed_models } : null,
      }, AbortSignal.timeout(15000));
      setResult("已更新 " + out.changed + " 个应用。原 Key、有效期和用量已保留。");
    } catch (e) {
      reset(); setIds([]);
      setWarning(e instanceof Error && e.message === "client-connection-conflict"
        ? "有应用在预览后发生变化。本批未写入，请重新选择并核对。"
        : "无法确认提交结果。请刷新并核对各应用，不会自动重复提交。");
    } finally {
      try { await onRead(); } catch { setWarning("暂时无法刷新。请关闭窗口，重新读取连接后核对结果。"); }
      setBusy(false); body.current?.scrollTo(0, 0);
    }
  }
  return <Dialog label="批量应用保护" busy={busy} className="modal-wide" onClose={onClose}>
    <div className="modal-header"><h2>{result ? "批量修改完成" : plan ? "确认影响范围" : "批量应用保护"}</h2></div>
    <div className="modal-body" ref={body}><div className="control-stack">
      {warning && <span role="alert">{warning}</span>}
      {result ? <p role="status">{result}</p> : plan ? <>
        <strong>{plan.source.name} · 选中 {plan.rows.length} 个，将修改 {count} 个</strong>
        <span className="control-note">保留原 Key、有效期、协议和累计用量。新规则对后续请求生效。任一版本变动都会取消整批修改。</span>
        {plan.rows.map(({item: {row}, changes, stop}) => <section className="control-card" key={row.id}>
          <div><strong>{row.name}</strong> <small>{row.id}</small></div>
          {!changes.length ? <small>设置相同，保持原样</small> :
            <div className="control-impact">{changes.map(c => <div key={c.name} className={"control-change" + (c.wider ? " control-warning" : "")}>
              <span>{c.name}</span><span>{c.before} → <b>{c.after}</b>{c.wider && " · 放宽"}</span>
            </div>)}</div>}
          {!!stop.length && <span className="control-warning">新请求可能暂停 · {stop.join("，")}</span>}
        </section>)}
        {wider && <label><input type="checkbox" checked={approved} disabled={busy} onChange={e => setApproved(e.target.checked)}/>我已核对放宽的规则和可能增加的费用</label>}
      </> : <>
        <label>方案<select aria-label="方案" value={key} onChange={e => { setKey(e.target.value); setIds([]); setWarning(""); }}>
          <option value="">选择本机方案或参照应用</option>
          {profiles?.length ? <optgroup label="已保存的方案">{profiles.map(p => <option key={p.name} value={"saved:" + p.name}>{p.name}</option>)}</optgroup> : null}
          <optgroup label="参照现有应用">{eligible.map(({row}) => <option key={row.id} value={row.id}>{sources.get(row.id)?.name}</option>)}</optgroup>
        </select></label>
        {!profiles && <span role="alert">本机方案暂不可读，可参照现有应用。</span>}
        <div className="actions">
          <label><input type="checkbox" checked={limits} onChange={e => setLimits(e.target.checked)}/>请求与 token 限额、金额提醒</label>
          <label><input type="checkbox" checked={scope} onChange={e => setScope(e.target.checked)}/>费用与模型范围</label>
        </div>
        <small className="control-note">勾选的类别将整体覆盖，包含未设上限的项目。保留原 Key、有效期、协议和用量。</small>
        {issue && <span role="alert">{issue}</span>}
        <div className="panel-heading"><h3>选择应用 · 已选 {selected.length}</h3>
          {!!candidates.length && candidates.length <= max && <button className="ghost" onClick={() => setIds(selected.length === candidates.length ? [] : candidates.map(x => x.row.id))}>{selected.length === candidates.length ? "取消全选" : "全选可用应用"}</button>}
        </div>
        <span className="control-note">仅列出已授权、未归档且能读取额度的手动连接。参照应用保持原样。每批最多 {max} 个。</span>
        <div className="control-list">{candidates.map(({row, budget}) => <label key={row.id}>
          <input type="checkbox" checked={ids.includes(row.id)} disabled={selected.length >= max && !ids.includes(row.id)}
            onChange={e => setIds(e.target.checked ? [...ids, row.id] : ids.filter(id => id !== row.id))}/>
          <span>{row.name}<small>{row.id}</small></span><small>日请求 {budget.day.calls} / {format(budget.policy.daily_calls)}</small>
        </label>)}</div>
      </>}
    </div></div>
    <div className="modal-actions">
      <button disabled={busy} onClick={onClose}>{result ? "完成" : "取消"}</button>
      {!result && (plan ? <>
        <button disabled={busy} onClick={reset}>返回调整</button>
        <button className="button-primary" disabled={busy || !count || (wider && !approved)} onClick={() => void apply()}>确认更新 {count} 个应用</button>
      </> : <button className="button-primary" disabled={!source || !!issue || !selected.length || (!scope && !limits) || busy} onClick={preview}>预览影响范围</button>)}
    </div>
  </Dialog>;
}
