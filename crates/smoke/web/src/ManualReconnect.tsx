import { useEffect, useState } from "react";
import { fetchJson, gatewayEndpoint, postJson } from "./api";
import { Dialog } from "./Dialog";
import { IssuedCredentialDialog } from "./IssuedCredential";
import type { ClientBudgetReport } from "./ClientBudget";
import { keyExpired, keyLifetime, useExpiryClock } from "./client-access";

export type ManualApp = { id: string; name: string; disabled: boolean; paused?: boolean; expires_at?: number | null; archived?: boolean; allowed_models?:string[]|null; free_only: boolean; policy: ClientBudgetReport["policy"] };
export type AppImpact = { disposition: "new" | "connection" | "managed" | "intent"; local: ManualApp | null; other_same_name: number; other_ids: string[] };

export function rules(app: ManualApp): string {
  const p = app.policy, items = [app.free_only ? "仅用确认免费" : "遵循本机全局费用范围"];
  if(app.archived) items.push("列表中已归档");
  if(app.paused) items.push("访问已暂停");
  items.push(keyLifetime(app.expires_at));
  if(app.allowed_models?.length) items.push("限定模型 " + app.allowed_models.join("、"));
  for (const [name, value, unit] of [
    ["每天", p.daily_calls, "次请求"], ["每周", p.weekly_calls, "次请求"], ["每月", p.monthly_calls, "次请求"],
    ["每天", p.daily_tokens, "个 token"], ["每周", p.weekly_tokens, "个 token"], ["每月", p.monthly_tokens, "个 token"],
  ] as const) if (value != null) items.push(name + " " + value.toLocaleString() + " " + unit);
  if (p.daily_calls == null && p.weekly_calls == null && p.monthly_calls == null) items.push("未设请求次数上限");
  if (p.daily_tokens != null || p.weekly_tokens != null || p.monthly_tokens != null) items.push(p.stop_at_tokens ? "token 达限后暂停" : "token 达限仅提醒");
  if (p.monthly_usd_alert != null) items.push("每月 API 等值 $" + p.monthly_usd_alert + " 提醒");
  return items.join(" · ");
}
type LocalConnection = Omit<ManualApp, "policy" | "disabled"> & { disabled_at: number | null; rotated_at?: number | null };
type Local = {
  connections: LocalConnection[];
  budgets: Record<string, ClientBudgetReport> | null;
  latest_receipts: Record<string, { outcome: string; ts: number }> | null;
};
type ReconnectState = "issue" | "waiting" | "failed" | "ok" | "disabled" | "expired" | "paused" | "unknown";
function reconnectState(app: ManualApp, here: Local["connections"][number] | undefined, local: Local, now: number): ReconnectState {
  if (!here) return app.disabled ? "disabled" : keyExpired(app.expires_at, now) ? "expired" : "issue";
  if (here.disabled_at != null) return "disabled";
  if (keyExpired(here.expires_at, now)) return "expired";
  if (here.paused) return "paused";
  if (local.latest_receipts == null) return "unknown";
  const receipt = local.latest_receipts[app.id];
  if (!receipt || (here.rotated_at != null && receipt.ts <= here.rotated_at)) return "waiting";
  return receipt.outcome === "ok" ? "ok" : "failed";
}
const reconnectLabels = {
  waiting: "本机已有同编号连接，请用当前凭据在原应用发一条消息。",
  failed: "本机已有同编号连接，最近一次请求未成功，请在应用页查看回执。",
  ok: "本机已有同编号连接，最近一次请求成功。",
  unknown: "本机已有同编号连接，回执暂不可读，请刷新重连状态。",
};
type Selection = { selected: Set<string>; impacts: Record<string, AppImpact>; busy: boolean; change: (ids: Set<string>) => void };
export function ManualAppPreview({ apps, selection }: { apps?: ManualApp[]; selection?: Selection }) {
  const {now} = useExpiryClock((apps ?? []).map(app => app.expires_at));
  return <section aria-label="手工应用重连预览"><h3>手工应用重连清单</h3>
    <p>每份应用凭据和累计用量留在原设备。新设备确认签发时从零计数，原机仍独立执行上限。</p>
    {selection && !!apps?.length && <>
      <p role="status">本次带到本机 {selection.selected.size} / {apps.length} 个应用。只恢复其他设置时可全不选。</p>
      <div className="button-row"><button type="button" disabled={selection.busy} onClick={() => selection.change(new Set(apps.map(app => app.id)))}>全选应用</button>
        <button type="button" disabled={selection.busy} onClick={() => selection.change(new Set())}>全不选应用</button></div>
    </>}
    {!apps?.length ? <p>此归档没有手工应用清单。</p> : <ul>{apps.map(app => {
      const impact = selection?.impacts[app.id];
      const identity = <><strong>{app.name}</strong> · <code>{app.id}</code>{app.disabled && " · 原机已停用"}</>;
      return <li key={app.id}>
        {selection ? <label className="check"><input type="checkbox" disabled={selection.busy} aria-label={`带到本机 ${app.name}（${app.id}）`} checked={selection.selected.has(app.id)} onChange={event => {
          const ids = new Set(selection.selected);
          if (event.target.checked) ids.add(app.id); else ids.delete(app.id);
          selection.change(ids);
        }}/>{identity}</label> : identity}
        {impact && <p>{impact.disposition === "connection" ? "保留本机已签发连接及原凭据，继续使用本机保护。" :
          impact.disposition === "managed" ? "本机受管工具正在使用此编号，保留其连接及保护。" :
          impact.disposition === "intent" ? "沿用本机重连清单和保护。停用状态和较早的到期时间优先。" :
          app.disabled || keyExpired(app.expires_at, now) ? "新增到重连清单。此应用已停用或到期，无法签发新凭据。" :
          "新增到重连清单，稍后核对并签发凭据。"}
          {impact.other_same_name > 0 && <> 本机另有同名应用 {impact.other_same_name} 个，按编号分别保留（{impact.other_ids.join("、")}{impact.other_same_name > impact.other_ids.length && " 等"}）。</>}</p>}
        <p>归档保护 · {rules(app)}</p>
        {impact?.local && <p>本机保护 · {impact.local.name}{impact.local.disabled && " · 已停用"} · {rules(impact.local)}</p>}
      </li>;
    })}</ul>}
  </section>;
}
export function ManualReconnect({ apps, revision, onOpenAgents, onReload }: { apps: ManualApp[]; revision: string; onOpenAgents: () => void; onReload: () => void }) {
  const [local, setLocal] = useState<Local | null>(null), [refresh, setRefresh] = useState(0);
  const [onlyPending, setOnlyPending] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [selected, setSelected] = useState<ManualApp | null>(null), [confirmed, setConfirmed] = useState(false);
  const [issued, setIssued] = useState<{key:string | null; endpoint:string; expiresAt:number | null} | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  const {now} = useExpiryClock([...apps, ...(local?.connections ?? [])].map(app => app.expires_at).concat(issued?.expiresAt));
  useEffect(() => {
    if (issued?.key && keyExpired(issued.expiresAt, now)) setIssued({...issued, key:null});
  }, [issued, now]);
  useEffect(() => { let alive = true; setLocal(null); setReadFailed(false);
    fetchJson<Local>("/admin/client-connections",{cache:"no-store"}).then(v=>{if(alive)setLocal(v)}).catch(()=>{if(alive)setReadFailed(true)});
    return () => { alive = false }; }, [refresh, revision]);
  const close = () => { setIssued(null); setSelected(null); setConfirmed(false); setRefresh(v=>v+1); };
  const reload = () => { close(); setError(""); onReload(); };
  const issue = async () => {
    if (!selected || busy || !confirmed || keyExpired(selected.expires_at)) return;
    setBusy(true); setError("");
    try {
      const endpoint = await gatewayEndpoint();
      const v = await postJson<{connection:{id:string;expires_at?:number|null};secret:string}>("/admin/work-config/reconnect-app",{app_id:selected.id,target_revision:revision,confirm_fresh_usage:true});
      if (v.connection.id!==selected.id || !v.secret) throw new Error("回执未确认，请到应用页核对已签发状态。");
      const expiresAt = v.connection.expires_at ?? selected.expires_at ?? null;
      setIssued({key:keyExpired(expiresAt) ? null : v.secret, endpoint, expiresAt});
    } catch (e) { setError(e instanceof Error ? e.message : "未能签发，请刷新后核对。"); setRefresh(v=>v+1); }
    finally { setBusy(false); }
  };
  const byId = new Map(local?.connections.map(connection => [connection.id, connection]));
  const rows = local ? apps.map(app => {
    const here = byId.get(app.id);
    return { app, here, state: reconnectState(app, here, local, now) };
  }) : [];
  const pendingRows = rows.filter(row => row.state !== "ok" && row.state !== "disabled" && row.state !== "expired");
  const count = (state: ReconnectState) => rows.filter(row => row.state === state).length;
  return <section className="detail-panel" aria-label="待重连的手工应用"><h3>重连原来的应用</h3>
    <p>源机凭据保持原状。请在新设备逐个核对，已停用的项目不会生成新凭据。</p>
    <button className="ghost" disabled={busy} onClick={reload}>刷新重连状态</button>
    {error && !selected && <p role="alert">{error}</p>}
    {readFailed && <p role="alert">本机应用状态暂不可读取，请刷新后重试。</p>}
    {!local && !readFailed && <p role="status">正在核对本机连接与回执…</p>}
    {local && <>
      <p role="status">共 {rows.length} 个应用，待处理 {pendingRows.length} 个。待签发 {count("issue")} · 待发消息 {count("waiting")} · 最近请求未成功 {count("failed")} · 已有成功回执 {count("ok")} · 已停用 {count("disabled")}{count("paused") > 0 && ` · 已暂停 ${count("paused")}`}{count("expired") > 0 && ` · 已到期 ${count("expired")}`}{count("unknown") > 0 && ` · 回执暂不可读 ${count("unknown")}`}</p>
      <label className="check"><input type="checkbox" checked={onlyPending} onChange={event => setOnlyPending(event.target.checked)}/>只看待处理</label>
      {onlyPending && !pendingRows.length && <p>当前没有待处理的应用。</p>}
      <ul>{(onlyPending ? pendingRows : rows).map(({ app, here, state }) =>
        <li key={app.id}><strong>{here?.name ?? app.name}</strong> · <code>{app.id}</code>
          {here && here.name !== app.name && <span> · 归档名称 {app.name}</span>}
          {here ? <p>{local.budgets?.[here.id]
            ? `本机保护 · ${rules({...here, disabled:here.disabled_at != null, policy:local.budgets[here.id].policy})}`
            : "本机用量保护暂不可读，请刷新重连状态。"}</p> : <p>{rules(app)}</p>}
          {state === "issue" ? <button disabled={busy} onClick={() => { setSelected(app); setConfirmed(false); setError(""); }}>核对并重连 {app.name}</button> :
           state === "disabled" ? <p>{here ? "本机已有同编号连接，已停用。保留本机现有设置。" : "原机已停用，不签发凭据。"}</p> :
           state === "expired" ? <p>凭据已到期，无法通过恢复签发新凭据。</p> :
           state === "paused" ? <p>本机已有同编号连接，访问已暂停。需要使用时请在应用页继续此连接。</p> :
           <p>{reconnectLabels[state]}保留本机现有设置。</p>}
        </li>)}</ul>
    </>}
    <button className="ghost" onClick={onOpenAgents}>去应用页查看连接与回执</button>
    {selected && issued && <IssuedCredentialDialog name={selected.name} model={selected.allowed_models?.[0]} secret={issued.key ?? ""} endpoint={issued.endpoint} expiresAt={issued.expiresAt}
      notice="原保护已保存。请在原应用更新连接信息。" onClose={close} onComplete={close}/>}
    {selected && !issued && <Dialog label="核对手工应用重连" busy={busy} onClose={close}><div className="modal-header"><h2>{selected.name}</h2></div>
      <div className="modal-body"><p>连接编号 <code>{selected.id}</code></p><p>{rules(selected)}</p>
      {error && <div role="alert"><p>{error}</p><button disabled={busy} onClick={reload}>重新读取清单</button></div>}
      <p>新设备从 0 次请求和 0 个 token 开始。两台设备分别计数。撤销工作配置会保留已签发的凭据，可在应用页停用。</p>
      <label className="check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>我已核对原限额，允许本机重新计数并签发</label>
      </div><div className="modal-actions"><button disabled={busy} onClick={close}>取消</button>
      <button className="button-primary" disabled={!confirmed||busy||keyExpired(selected.expires_at, now)||!local||local.connections.some(x=>x.id===selected.id)} onClick={()=>void issue()}>保留限额并签发新凭据</button></div>
    </Dialog>}
  </section>;
}
