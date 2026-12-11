import { useEffect, useState } from "react";
import { fetchJson, gatewayEndpoint, postJson } from "./api";
import { CopyBtn } from "./CopyButton";
import { Dialog } from "./Dialog";
import { IssuedCredential } from "./IssuedCredential";
import type { ClientBudgetReport } from "./ClientBudget";

export type ManualApp = { id: string; name: string; disabled: boolean; archived?: boolean; allowed_models?:string[]|null; free_only: boolean; policy: ClientBudgetReport["policy"] };

function rules(app: ManualApp): string {
  const p = app.policy, items = [app.free_only ? "仅用确认免费" : "遵循本机全局费用范围"];
  if(app.archived) items.push("列表中已归档");
  if(app.allowed_models?.length) items.push("限定模型 " + app.allowed_models.join("、"));
  for (const [name, value, unit] of [
    ["每天", p.daily_calls, "次请求"], ["每月", p.monthly_calls, "次请求"],
    ["每天", p.daily_tokens, "个 token"], ["每月", p.monthly_tokens, "个 token"],
  ] as const) if (value != null) items.push(name + " " + value.toLocaleString() + " " + unit);
  if (p.daily_calls == null && p.monthly_calls == null) items.push("未设请求次数上限");
  if (p.daily_tokens != null || p.monthly_tokens != null) items.push(p.stop_at_tokens ? "token 达限后暂停" : "token 达限仅提醒");
  if (p.monthly_usd_alert != null) items.push("每月 API 等值 $" + p.monthly_usd_alert + " 提醒");
  return items.join(" · ");
}
type Local = { connections: { id: string; disabled_at: number | null }[]; latest_receipts: Record<string, { outcome: string }> | null };
export function ManualAppPreview({ apps }: { apps?: ManualApp[] }) {
  return <section aria-label="手工应用重连预览"><h3>手工应用重连清单</h3>
    <p>每份应用凭据和累计用量留在原设备。新设备确认签发时从零计数，原机仍独立执行上限。</p>
    {!apps?.length ? <p>此归档没有手工应用清单。</p> : <ul>{apps.map(a => <li key={a.id}><strong>{a.name}</strong> · <code>{a.id}</code> · {a.disabled ? "原机已停用" : "待在本机核对"}<br/>{rules(a)}</li>)}</ul>}
  </section>;
}
export function ManualReconnect({ apps, revision, onOpenAgents, onReload }: { apps: ManualApp[]; revision: string; onOpenAgents: () => void; onReload: () => void }) {
  const [local, setLocal] = useState<Local | null>(null), [refresh, setRefresh] = useState(0);
  const [selected, setSelected] = useState<ManualApp | null>(null), [confirmed, setConfirmed] = useState(false);
  const [issued, setIssued] = useState<{key:string; endpoint:string} | null>(null);
  const [busy, setBusy] = useState(false), [error, setError] = useState("");
  useEffect(() => { let alive = true; setLocal(null);
    fetchJson<Local>("/admin/client-connections",{cache:"no-store"}).then(v=>{if(alive)setLocal(v)}).catch(()=>{if(alive)setError("本机应用状态暂不可读取，请刷新后重试。")});
    return () => { alive = false }; }, [refresh, revision]);
  const close = () => { setIssued(null); setSelected(null); setConfirmed(false); setRefresh(v=>v+1); };
  const reload = () => { close(); setError(""); onReload(); };
  const issue = async () => {
    if (!selected || busy || !confirmed) return;
    setBusy(true); setError("");
    try {
      const endpoint = await gatewayEndpoint();
      const v = await postJson<{connection:{id:string};secret:string}>("/admin/work-config/reconnect-app",{app_id:selected.id,target_revision:revision,confirm_fresh_usage:true});
      if (v.connection.id!==selected.id || !v.secret) throw new Error("回执未确认，请到应用页核对已签发状态。");
      setIssued({key:v.secret,endpoint});
    } catch (e) { setError(e instanceof Error ? e.message : "未能签发，请刷新后核对。"); setRefresh(v=>v+1); }
    finally { setBusy(false); }
  };
  return <section className="detail-panel" aria-label="待重连的手工应用"><h3>重连原来的应用</h3>
    <p>源机凭据保持原状。请在新设备逐个核对，已停用的项目不会生成新凭据。</p>
    <button className="ghost" disabled={busy} onClick={reload}>刷新重连状态</button>
    {error && !selected && <p role="alert">{error}</p>}
    <ul>{apps.map(a=>{const here=local?.connections.find(x=>x.id===a.id);
      return <li key={a.id}><strong>{a.name}</strong> · <code>{a.id}</code><p>{rules(a)}</p>
        {here ? <p>{here.disabled_at!=null ? "本机已有同编号连接，已停用" : local?.latest_receipts?.[a.id]?.outcome==="ok" ? "本机已有同编号连接，最近一次请求成功" : "本机已有同编号连接，请在应用页查看回执"}。保留本机现有设置。</p> :
          a.disabled ? <p>原机已停用，不签发凭据。</p> : <button disabled={!local || busy} onClick={()=>{setSelected(a);setConfirmed(false);setError("")}}>核对并重连 {a.name}</button>}
      </li>})}</ul><button className="ghost" onClick={onOpenAgents}>去应用页查看连接与回执</button>
    {selected && <Dialog label="核对手工应用重连" busy={busy} onClose={close}><div className="modal-header"><h2>{selected.name}</h2></div>
      <div className="modal-body"><p>连接编号 <code>{selected.id}</code></p><p>{rules(selected)}</p>
      {error && <div role="alert"><p>{error}</p><button disabled={busy} onClick={reload}>重新读取清单</button></div>}
      {issued ? <><p>原保护已保存。将以下三项填回原应用，再从该应用发一条消息。</p>
        <p>API 地址 <code>{issued.endpoint}/v1</code> <CopyBtn text={issued.endpoint+"/v1"} label="复制 API 地址"/></p>
        <p>模型名 <code>{selected.allowed_models?.[0] ?? "aubridge"}</code> <CopyBtn text={selected.allowed_models?.[0] ?? "aubridge"} label="复制模型名"/></p>
        <IssuedCredential model={selected.allowed_models?.[0]} secret={issued.key} endpoint={issued.endpoint} onForget={close}/></> :
        <><p>新设备从 0 次请求和 0 个 token 开始。两台设备分别计数。撤销工作配置会保留已签发的凭据，可在应用页停用。</p>
        <label className="check"><input type="checkbox" checked={confirmed} onChange={e=>setConfirmed(e.target.checked)}/>我已核对原限额，允许本机重新计数并签发</label></>}
      </div><div className="modal-actions"><button disabled={busy} onClick={close}>{issued ? "关闭" : "取消"}</button>
      {!issued && <button className="button-primary" disabled={!confirmed||busy||!local||local.connections.some(x=>x.id===selected.id)} onClick={()=>void issue()}>保留限额并签发新凭据</button>}</div>
    </Dialog>}
  </section>;
}
