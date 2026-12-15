import { useEffect, useRef, useState } from "react";
import { fetchJson, postJson } from "./api";
import type { ClientBudgetReport } from "./ClientBudget";
import type { Connection } from "./ClientConnections";
import { clientStatus, keyLifetime, useExpiryClock } from "./client-access";
import { Dialog } from "./Dialog";
import { IssuedCredentialDialog } from "./IssuedCredential";

type Mode = "rotate" | "copy";
type Snapshot = { source: Connection; budget: ClientBudgetReport };
type Grant = { connection: Connection; secret: string };
const listPath = "/admin/client-connections";
const limits = (value: number | null | undefined) => value == null ? "未设置" : String(value);

function ProtectionSummary({ source, budget, mode }: Snapshot & {mode: Mode}) {
  const policy = budget.policy;
  return <section aria-label="连接保护">
    <p>{mode === "rotate" ? "换发应用" : "保护来源"} · <strong>{source.name}</strong> · <code>{source.id}</code></p>
    <p>允许的模型 · {source.allowed_models?.join("、") ?? "当前费用范围的全部模型与自动路由"}</p>
    <p>费用范围 · {source.free_only ? "仅使用确认免费的模型" : "遵循全局费用范围"}</p>
    <p>Key 有效期 · {keyLifetime(source.expires_at)}</p>
    <div className="table-scroll"><table aria-label="请求与 token 保护"><thead><tr>
      <th scope="col">周期</th><th scope="col">请求上限</th><th scope="col">token 提醒值</th>
      {mode === "rotate" && <th scope="col">已用请求 / 已记录 token</th>}
    </tr></thead><tbody>{([
      ["每日", policy.daily_calls, policy.daily_tokens, budget.day],
      ["每周", policy.weekly_calls, policy.weekly_tokens, budget.week],
      ["每月", policy.monthly_calls, policy.monthly_tokens, budget.month],
    ] as const).map(([label, calls, tokens, usage]) => <tr key={label}><th scope="row">{label}</th>
      <td>{limits(calls)}</td><td>{limits(tokens)}</td>
      {mode === "rotate" && <td>{usage ? <>{usage.calls} / {usage.tokens}
        {usage.pending>0 && <small> · {usage.pending} 次待结算</small>}
        {usage.incomplete>0 && <small> · {usage.incomplete} 次 token 记录不完整</small>}</> : "暂无统计"}</td>}</tr>)}</tbody></table></div>
    <p>{policy.stop_at_tokens ? "达到 token 提醒值后暂停请求" : "token 仅提醒"} · 每月 API 等值提醒
      {policy.monthly_usd_alert == null ? "未设置" : ` $${policy.monthly_usd_alert}`}</p>
  </section>;
}

export function ConnectionProtectionAction({mode, sourceId, endpoint, onUpdate, onRotated, onInspect, onCancel, onClose}: {
  mode: Mode; sourceId: string; endpoint: string;
  onUpdate: (row: Connection) => void; onRotated: (grant: Grant) => void;
  onInspect: (row: Connection) => void; onCancel: () => void; onClose: () => void;
}) {
  // Every retry in this form uses the same public ID, even after a lost response.
  const [targetId] = useState(() => mode === "copy" ? crypto.randomUUID() : sourceId);
  const [name, setName] = useState("");
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [issued, setIssued] = useState<Grant | null>(null);
  const [found, setFound] = useState<Connection | null>(null);
  const [error, setError] = useState("");
  const [reading, setReading] = useState(true);
  const [readVersion, setReadVersion] = useState(0);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const sourcePath = listPath + "/" + encodeURIComponent(sourceId);
  const { now } = useExpiryClock([snapshot?.source.expires_at]);
  const active = snapshot && clientStatus(snapshot.source, now) === "已授权";
  const copy = mode === "copy";
  const sameName = name.trim() !== "" && name.trim() === snapshot?.source.name;

  useEffect(() => {
    const controller = new AbortController();
    let current = true;
    const timer = window.setTimeout(() => controller.abort(), 12000);
    const options = {signal:controller.signal, cache: "no-store"} as const;
    async function read() {
      setReading(true); setError(""); setSnapshot(null);
      try {
        const {connections} = await fetchJson<{connections: Connection[]}>(listPath, options);
        if (!current) return;
        if (copy) {
          const existing = connections.find(row => row.id === targetId);
          if (existing) { setFound(existing); return; }
        }
        const source = connections.find(row => row.id === sourceId);
        if (!source || source.kind !== "generic" || clientStatus(source) !== "已授权") {
          setError("这份手工连接当前无法签发 Key。请返回查看连接状态。"); return;
        }
        const budget = await fetchJson<ClientBudgetReport>(sourcePath + "/budget", options);
        if (!Number.isSafeInteger(source.revision) || !Number.isSafeInteger(budget.revision) ||
            !budget.policy || !budget.day || !budget.month || budget.editable === false) throw new Error();
        if (current) setSnapshot({source, budget});
      } catch {
        if (current) setError("未能读取完整的连接和用量保护，请重新核对。");
      } finally { window.clearTimeout(timer); if (current) setReading(false); }
    }
    void read();
    return () => { current=false; window.clearTimeout(timer); controller.abort(); };
  }, [sourceId, sourcePath, targetId, copy, readVersion]);

  async function save() {
    if (!snapshot || pending.current || clientStatus(snapshot.source)!=="已授权" || (copy && (!name.trim() || sameName))) return;
    pending.current=true; setSaving(true); setError("");
    try {
      const versions = {expected_revision:snapshot.source.revision, expected_budget_revision:snapshot.budget.revision};
      const body = copy ? {...versions, id:targetId, name:name.trim()} : versions;
      const grant = await postJson<Grant>(sourcePath + (copy ? "/copy-protection" : "/rotate"), body, AbortSignal.timeout(15000));
      if (grant.connection?.id !== targetId || !grant.secret) throw new Error();
      if (copy) { onUpdate(grant.connection); setIssued(grant); }
      else onRotated(grant);
    } catch (reason) {
      setSnapshot(null);
      const conflict = reason instanceof Error && ["client-connection-conflict", "status 409"].includes(reason.message);
      setError(conflict ? "连接状态或用量保护已变化。请重新核对保护后再确认。" : copy ? "未取得新 Key。请重新核对保护，我们会先按新连接编号检查签发结果。" :
        "未取得新 Key。请重新核对当前连接与保护，再决定是否换发。");
      if (copy) {
        try {
          const {connections} = await fetchJson<{connections: Connection[]}>(listPath, {cache:"no-store",signal:AbortSignal.timeout(10000)});
          const existing = connections.find(row => row.id === targetId);
          if (existing) { setFound(existing); setError(""); }
        } catch { /* The next explicit check will look up the same ID. */ }
      }
    } finally { pending.current=false; setSaving(false); }
  }

  if (issued) return <IssuedCredentialDialog newConnectionId={issued.connection.id} name={issued.connection.name} secret={issued.secret} endpoint={endpoint}
    model={issued.connection.allowed_models?.[0] ?? "aubridge"} expiresAt={issued.connection.expires_at ?? null}
    onClose={onClose} onComplete={() => onInspect(issued.connection)} />;
  const title = copy ? "复用保护新建应用" : "换发影响";
  return <Dialog className="modal-wide" label={title} busy={saving} onClose={onCancel}>
    <div className="modal-header"><h2>{title}</h2></div>
    <form className="modal-body" id="client-protection-action" onSubmit={event=>{event.preventDefault(); void save();}}>
      {found ? <p role="status">已经找到新连接 <strong>{found.name}</strong> · <code>{found.id}</code>。本次未收到可复制的 Key。请打开此连接核对，按需换发。</p> : <>
        {reading && <p role="status">正在读取当前连接与用量保护…</p>}
        {error && <p role="alert">{error}</p>}
        {snapshot && <>
          {copy ? <p>新连接会沿用以下保护和到期时间，使用独立的 Key。新连接从 0 次请求、0 个 token 开始，历史回执保留在原应用。</p> :
            <p>确认后，此连接旧 Key 的所有副本都会立即失效。请把新 Key 逐一填回使用这份旧 Key 的应用和设备。其他连接的 Key 可继续使用。</p>}
          <ProtectionSummary {...snapshot} mode={mode}/>
          {!copy && <p>换发保留原有效期、模型、费用范围、用量上限与已用额度。</p>}
          {!active && <p role="alert">这份连接已到期，无法签发新 Key。</p>}
        </>}
        {copy && <><label>新应用名称<input value={name} autoComplete="off" maxLength={80}
          onChange={event => setName(event.target.value)} disabled={saving}/></label>
          {sameName && <p>请填写能与原应用区分的新名称。</p>}
          <p className="muted">新连接编号 <code>{targetId}</code></p></>}
      </>}
    </form>
    <div className="modal-actions"><button disabled={saving} onClick={onCancel}>取消</button>
      {found ? <button className="button-primary" onClick={() => {onUpdate(found); onInspect(found);}}>查看新连接</button> : <>
        {!reading && !snapshot && <button className="ghost" disabled={saving} onClick={() => setReadVersion(value=>value+1)}>重新核对保护</button>}
        <button type="submit" form="client-protection-action" className="button-primary" disabled={!active || reading || saving || (copy && (!name.trim() || sameName))}>
          {copy ? "签发独立 Key" : "确认换发"}</button>
      </>}
    </div>
  </Dialog>;
}
