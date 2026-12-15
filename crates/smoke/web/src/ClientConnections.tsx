import { useEffect, useRef, useState, type Ref } from "react";
import { fetchJson, gatewayEndpoint, postJson, resetGatewayAccess, type CostSettings, type HealthProvider } from "./api";
import { ClientBudget, ClientUsageSummary, budgetNotice, type ClientBudgetReport } from "./ClientBudget";
import { AppModelScope, ModelScopeFields } from "./AppModelScope";
import { FindAppReceipt } from "./FindAppReceipt";
import { ClientReceipts } from "./ClientReceipts";
import { ClientConnectionCheck } from "./ClientConnectionCheck";
import { ConnectionProtectionAction } from "./ConnectionProtectionAction";
import { clientStatus, keyLifetime, type ClientAccess, type LifetimeDays } from "./client-access";
import { ConnectionMigration } from "./ConnectionMigration";
import { ClientSetupHelp, IssuedCredentialDialog } from "./IssuedCredential";
import { sourceName } from "./SourcePicker";
import { CopyBtn } from "./CopyButton";
import { CostIntentEditor } from "./CostIntent";
import { Dialog } from "./Dialog";
import { fmtRouteReason, fmtTime } from "./format";
import { RoutePreviewResult } from "./Models";
import type { ApplicationReceipts } from "./analytics-types";

export type Connection = ClientAccess & {
  id: string; name: string; kind: string; revision: number;
  created_at: number; rotated_at: number | null;
  free_only: boolean;
  archived: boolean; allowed_models: string[] | null;
};
type LastReceipt = { request_id: string; ts: number; outcome: string; provider: string; served_model: string | null };
type AddressChange = { previous: string; current: string };
type Registry = {
  mode: "registered" | "compat"; connections: Connection[];
  budgets?: Record<string, ClientBudgetReport> | null; latest_receipts?: Record<string, LastReceipt> | null;
  calendar_usage?: { today: ApplicationReceipts[]; month: ApplicationReceipts[] } | null;
  address_change?: AddressChange | null;
  literal_models?: string[];
};
type Change = { connection: Connection; secret?: string };
type Edit = { action: "create" } | { action: "disable"; revision: number }
  | { action: "cost-scope"; revision: number; freeOnly: boolean }
  | { action: "pause"; revision: number; paused: boolean };
type SourceProps = {
  providers: HealthProvider[] | null; settings: CostSettings | null;
  onSources: (startAdding?: boolean) => void; onRefresh: () => void;
};
const path = "/admin/client-connections";
const hasCredential = (p: HealthProvider) => p.ready || p.source_health?.credential.present || p.source_health?.credential.required === false;
const sourceReady = (p: HealthProvider) => (p.source_health?.credential.usable ?? p.ready) && !p.paused && !p.routing_disabled;

function AddressChangeNotice({ change, onObserve }: { change: AddressChange; onObserve?: () => void }) {
  return <aside aria-label="本机 API 地址已变更" className="alert client-address-notice">
    <strong>本机 API 地址已变更</strong>
    <p>旧地址 <code>{change.previous}</code> · 当前地址 <code>{change.current}</code></p>
    <p>如果原应用还填着旧地址，请改成当前地址，保留原来的 API Key。</p>
    <div className="actions">
      <CopyBtn text={change.current} label="复制当前地址" />
      {onObserve && <button className="ghost" onClick={onObserve}>观察原应用的新回执</button>}
    </div>
  </aside>;
}

function ClientEditor({ id, initialName, initialLifetime, initialCap, initialModels, initialRequest, openBudget, registry, endpoint, providers, settings, onSources, onRefresh, onRead, onUpdate, onInspect, onReconnect, onClose, onKeepDraft }: SourceProps & {
  id: string; initialName: string; initialLifetime?: LifetimeDays; initialCap?: string; initialModels?: string[]|null; initialRequest?: string; openBudget?: boolean; registry: Registry; endpoint: string;
  onRead: () => Promise<Registry>; onUpdate: (row: Connection) => void; onInspect: (row: Connection) => void; onReconnect: (name: string, lifetime: LifetimeDays) => void; onClose: () => void;
  onKeepDraft: (name: string, lifetime: LifetimeDays, cap: string, models: string[]|null) => void;
}) {
  const row = registry.connections.find(item => item.id === id);
  const [models,setModels] = useState<string[]|null>(initialModels ?? null);
  const options = registry.literal_models ?? [];
  const modelsValid = models === null || (models.length > 0 && models.every(model=>options.includes(model)));
  const clientModel = (row ? row.allowed_models : models)?.[0] ?? "aubridge";
  const status = row && clientStatus(row);
  const inactive = !!row && status !== "已授权";
  const reconnectLifetime = row?.expires_at == null ? null : row.expires_at - row.created_at > 86400 ? 7 : 1;
  const managed = row != null && row.kind !== "generic";
  const [name, setName] = useState(initialName);
  const [cap, setCap] = useState(initialCap ?? "");
  const initialDailyCalls = cap === "" ? null : Number(cap);
  const capValid = initialDailyCalls === null || (/^\d+$/.test(cap) && Number.isSafeInteger(initialDailyCalls) && initialDailyCalls <= 1e12);
  const [lifetime, setLifetime] = useState<LifetimeDays>(initialLifetime ?? null);
  const [issued, setIssued] = useState<{ revision: number; secret: string } | null>(null);
  const [confirm, setConfirm] = useState<{ action: "disable"; revision: number } | null>(null);
  const [protectionAction, setProtectionAction] = useState<"copy" | "rotate" | null>(null);
  const [busy, setBusy] = useState(false);
  const [costBusy, setCostBusy] = useState(false);
  const [editingCost, setEditingCost] = useState(Boolean(settings && !settings.cost_intent && !row));
  const [previewRevision, setPreviewRevision] = useState(0);
  const [routeReady, setRouteReady] = useState<boolean | null>(null);
  const [receiptPlan, setReceiptPlan] = useState({ observe: false });
  const [budgetRevision, setBudgetRevision] = useState(0);
  const budgetSaved = () => setBudgetRevision(value => value + 1);
  const receipts = useRef<HTMLElement>(null);
  const appCosts = useRef<HTMLElement>(null);
  const [scopeDraft, setScopeDraft] = useState<boolean | null>(null);
  const [scopeSaved, setScopeSaved] = useState(false);
  const [error, setError] = useState("");
  const [stateUnknown, setStateUnknown] = useState(false);
  const pending = useRef(false);
  const readySources = providers?.filter(sourceReady);
  const authorized = !settings?.cost_policy_issue &&
    (settings?.cost_intent === "confirmed_free_only" || settings?.cost_intent === "free_then_subscription");
  const secret = !inactive && issued?.revision === row?.revision ? issued?.secret : undefined;
  const blocked = busy || costBusy;

  function observeReceipts() {
    setReceiptPlan({ observe: true });
    receipts.current?.focus();
  }

  async function change(edit: Edit) {
    const { action } = edit;
    if (pending.current || stateUnknown) return;
    pending.current = true; setBusy(true); setError(""); setScopeSaved(false); setConfirm(null);
    if (action !== "cost-scope") setIssued(null);
    try {
      const target = action === "create" ? path : `${path}/${encodeURIComponent(id)}/${action}`;
      const body = action === "create" ? { id, name: name.trim(), lifetime_days: lifetime, initial_daily_calls: initialDailyCalls, allowed_models:models } : action === "cost-scope"
        ? { expected_revision: edit.revision, free_only: edit.freeOnly }
        : action === "pause" ? {expected_revision:edit.revision, paused:edit.paused}
        : { expected_revision: edit.revision };
      const result = await postJson<Change>(target, body, AbortSignal.timeout(15_000));
      if (result.connection?.id !== id || (action === "create" && !result.secret)) throw new Error();
      onUpdate(result.connection);
      if (result.secret) setIssued({ revision: result.connection.revision, secret: result.secret });
      if (action === "cost-scope") {
        setIssued(current => current?.revision === edit.revision ? { ...current, revision: result.connection.revision } : null);
        setScopeDraft(null);
        setScopeSaved(true);
      }
    } catch {
      try {
        const latest = (await onRead()).connections.find(item => item.id === id);
        if (action === "cost-scope") {
          setScopeDraft(null);
          setError("未能确认此次保存。已重新读取应用费用范围，请核对后再修改。");
          return;
        }
        if (action === "pause") {
          if (!latest || latest.paused !== edit.paused) setError("未能确认暂停状态。已重新读取连接，请核对后再试。");
          return;
        }
        if (action === "disable" && latest?.disabled_at != null) return;
        setError(latest && action === "disable" ? "已重新读取当前连接。请核对当前状态，再决定是否停用。" : latest ? "已重新读取当前连接。若未收到有效凭据，请按当前状态明确换发。" :
          "本次操作未完成。已核对当前列表，可再试一次。");
      } catch {
        setStateUnknown(true); setError("无法核实写入结果。请先重新读取连接，再修改设置。");
      }
    } finally { pending.current = false; setBusy(false); }
  }

  const close = () => { if (!blocked) onClose(); };
  if (protectionAction) return <ConnectionProtectionAction mode={protectionAction} sourceId={id} endpoint={endpoint}
    onUpdate={onUpdate} onInspect={onInspect} onClose={onClose} onCancel={() => {
      setProtectionAction(null);
      void onRead().catch(()=>{setStateUnknown(true); setError("暂时无法刷新连接，请重新读取。");});
    }}
    onRotated={({connection, secret}) => {
      onUpdate(connection); setIssued({ revision:connection.revision, secret }); setProtectionAction(null);
    }}/>;
  if (secret && row) return <IssuedCredentialDialog name={row.name} model={clientModel} secret={secret} endpoint={endpoint} expiresAt={row.expires_at ?? null}
    notice={readySources?.length === 0 ? "发消息前请先配好模型源。填好这三项后，到「模型源」添加或检查账号和厂商 Key。" :
      routeReady === false ? "当前还不能发送消息。填好后，请按「发消息前检查」的提示处理。" : undefined}
    onComplete={() => { setIssued(null); if (routeReady) setReceiptPlan({observe:true}); }} onClose={onClose} />;
  return <Dialog className="modal-wide client-editor" labelledBy="client-editor-title" busy={blocked} onClose={close}>
    <div className="modal-header"><h2 id="client-editor-title">{row ? row.name : "连接其他应用"}</h2></div>
    <div className="modal-body">
      {error && <div className="alert error" role="alert">{error}{stateUnknown && <button className="ghost" disabled={blocked} onClick={async () => {
        setBusy(true);
        try { await onRead(); setStateUnknown(false); setError(""); } catch { setError("状态仍无法读取，请稍后再试。"); }
        finally { setBusy(false); }
      }}>重新读取连接</button>}</div>}
      <section className="client-section">
        <div className="panel-heading"><h3>账号和厂商 Key</h3><button className="ghost" disabled={blocked} onClick={() => { onKeepDraft(name, lifetime, cap, models); onSources(providers != null && !providers.some(hasCredential)); }}>添加或查看来源</button></div>
        <p>{!readySources ? "来源状态暂未确认。" : readySources.length ? `可读取本机凭据的来源有 ${readySources.map(source => sourceName(source.id)).join("、")}。能否发消息还取决于费用范围和模型状态。` : "还没有就绪的来源。可以添加自己的厂商 Key、核对已有登录或恢复已暂停的来源。"}</p>
      </section>
      <section className="client-section">
        <div className="panel-heading"><h3>全局费用范围</h3><button className="ghost" aria-expanded={editingCost} disabled={blocked || !settings || !providers} onClick={() => setEditingCost(!editingCost)}>{editingCost ? "收起费用设置" : "选择费用范围"}</button></div>
        <p>{!settings ? "暂时无法确认费用设置。" : settings.cost_policy_issue ? "费用配置读取异常，请先修正全局设置。" : settings.cost_intent === "confirmed_free_only" ?
          "只用确认免费的模型。免费候选耗尽后停止。" : settings.cost_intent === "free_then_subscription" ?
          `优先使用确认免费的模型，耗尽后可尝试已授权的订阅来源（${(settings.subscription_authorizations ?? []).map(item => item.provider).join("、") || "目前未授权"}）。` :
          "尚未选择费用范围，新登记的应用无法发送推理请求。"}</p>
        {editingCost && settings && providers && <div>
          <CostIntentEditor key={JSON.stringify([settings.cost_intent, settings.cost_policy_issue, settings.subscription_authorizations, providers.map(p => [p.id, p.source_health?.cost.connection_identity])])} settings={settings} providers={providers} onBusyChange={setCostBusy}
            activeConnections={registry.connections.filter(connection => clientStatus(connection) === "已授权").length}
            onSaved={() => { onRefresh(); setPreviewRevision(value => value + 1); }} />
        </div>}
      </section>
      {(row || authorized) && <section className="client-section" ref={appCosts} tabIndex={-1} aria-label="此应用的费用范围">
        {row && <>
          <h3>此应用的费用范围</h3>
          {inactive ? <p>{row.free_only ? "仅使用确认免费的模型" : "遵循全局费用范围"}</p> :
            <form onSubmit={event => {
              event.preventDefault();
              if (scopeDraft != null && scopeDraft !== row.free_only) {
                void change({ action: "cost-scope", revision: row.revision, freeOnly: scopeDraft });
              }
            }}>
              <fieldset disabled={blocked || stateUnknown}>
                <legend>为这个应用选择费用范围</legend>
                <label className="check"><input type="radio" name="app-cost-scope" checked={!(scopeDraft ?? row.free_only)} onChange={() => { setScopeDraft(false); setScopeSaved(false); }} />遵循全局费用范围</label>
                <label className="check"><input type="radio" name="app-cost-scope" checked={scopeDraft ?? row.free_only} onChange={() => { setScopeDraft(true); setScopeSaved(false); }} />仅使用确认免费的模型</label>
              </fieldset>
              <p className="muted">此应用可以进一步限制费用。全局允许使用订阅时，选择仅用免费可让这个应用避开订阅。</p>
              <button type="submit" className="ghost" disabled={blocked || stateUnknown || scopeDraft == null || scopeDraft === row.free_only}>保存此应用费用范围</button>
              {scopeSaved && <p role="status">此应用的费用范围已保存。</p>}
            </form>}
        </>}
        {authorized && !inactive && <div className="client-preview"><h3>发消息前检查</h3><p className="muted">按这份应用凭据的费用规则预览普通文本请求。检查不会调用厂商。</p>
          <RoutePreviewResult key={JSON.stringify([previewRevision, row?.free_only, settings.cost_intent, settings.subscription_authorizations, readySources?.map(p => p.id)])}
            name={clientModel} tools={false} clientAccess="registered" clientId={row?.id} onReady={setRouteReady} />
        </div>}
      </section>}
      {!row ? <form className="client-section" onSubmit={event => { event.preventDefault(); if (authorized && name.trim() && capValid && modelsValid) void change({ action: "create" }); }}>
        <label>应用名称<input autoComplete="off" maxLength={80} disabled={blocked} placeholder="例如 Cherry Studio" value={name} onChange={event => setName(event.target.value)} /></label>
        <label>Key 有效期<select aria-label="Key 有效期" value={lifetime ?? ""} disabled={blocked} onChange={event => setLifetime(event.target.value === "1" ? 1 : event.target.value === "7" ? 7 : null)}>
          <option value="">长期有效</option><option value="1">1 天</option><option value="7">7 天</option>
        </select></label>
        <ModelScopeFields options={options} selected={models} onChange={setModels} disabled={blocked}/>
        <label>签发时的每日请求次数上限<input type="text" inputMode="numeric" value={cap} disabled={blocked} aria-invalid={!capValid}
          placeholder="可选，留空不设限" onChange={event => setCap(event.target.value)} /></label>
        {!capValid && <p role="alert">请输入 0 至 1000000000000 之间的整数，或留空。</p>}
        <p className="muted">上限从第一条消息起生效。填 0 可先完成配置，调高后再发消息。客户端验证模型也可能使用一次请求。</p>
        <button type="submit" className="button-primary" disabled={!name.trim() || !capValid || !modelsValid || !authorized || blocked || stateUnknown}>创建应用访问凭据</button>
      </form> : <>
        <section className="client-section">
          <div className="panel-heading"><h3>应用连接设置</h3><span className={inactive ? "badge off" : "badge success"}>{status}</span></div>
          <p className="muted">连接 ID <code>{id}</code></p>
          {!managed && <p>Key 有效期 · {keyLifetime(row.expires_at)}</p>}
          {status === "已暂停" ? <><p>原 Key 暂时不能发送新请求。继续使用后，原 Key、允许的模型与已用额度都会保留。</p>
            <button className="button-primary" disabled={blocked || stateUnknown} onClick={()=>void change({action:"pause",revision:row.revision,paused:false})}>继续使用原 Key</button></> : inactive ? <><p>{status === "已停用" ? `${fmtTime(row.disabled_at)} 已停用。此凭据的新请求将被拒绝。历史回执仍可查阅。` :
            "原 Key 已到期，新请求将被拒绝。历史回执仍可查阅。继续使用时，请创建新连接，将新 Key 填回原应用，并为新连接设置所需的模型范围与限额。"}</p>
            {managed ? <p>原工具配置中的凭据已失效。</p> :
              <button className="ghost" disabled={blocked} onClick={() => onReconnect(row.name, reconnectLifetime)}>重新连接并领取新凭据</button>}</> : <>
            {managed ? <p>迁移时，专属凭据已写入此工具的受管配置。重新打开工具后，可发送消息核对下方回执。</p> : <>
            <p>在本机聊天应用中选择 OpenAI 兼容接口，将以下三项填入它的服务商设置。</p>
            <p className="client-first-message"><strong>接通到哪一步了？</strong> 已签发本机应用 Key。{registry.latest_receipts?.[id]?.outcome==="ok" ? "已收到这个连接的成功回执，请核对原应用是否显示回复。" : "还需在原应用发一条消息并核对回复。能读取模型列表只说明本机接受了凭据。"} 厂商 Key 保留在「模型源」。</p>
            <ClientSetupHelp model={clientModel}/>
            {registry.address_change ? <AddressChangeNotice change={registry.address_change} onObserve={observeReceipts} /> :
              <div className="client-field"><span>API 地址（Base URL）</span><code>{endpoint}/v1</code><CopyBtn text={`${endpoint}/v1`} label="复制地址" /></div>}
            <div className="client-field"><span>模型 ID</span><code>{clientModel}</code><CopyBtn text={clientModel} label="复制模型" /></div>
            <div className="client-field"><span>应用访问凭据（API Key）</span><span>已签发。需要新值时可换发。</span></div>
            {row.rotated_at != null && <p>此连接在 {fmtTime(row.rotated_at)} 换发过凭据。若原应用仍使用旧 Key，请更新这个连接的 API Key。</p>}
            <ClientConnectionCheck key={row.revision} endpoint={endpoint} clientId={row.id} />
            <details><summary>原应用连不上，怎么恢复？</summary>
              <p><strong>连接超时或被拒绝</strong>　先确认 Aubridge 正在运行，再对照上方完整 API 地址。若端口已变化，只更新原应用中的地址，保留现有 Key。</p>
              <p><strong>提示 401 或无效 Key</strong>　先核对地址和所选服务商。若刚换发过凭据，请把新领的应用 Key 填回原应用，保留厂商 Key。</p>
              <p><strong>提示 429 或已达上限</strong>　查看下方「此应用的用量保护」。若是 Magpie 自己的密钥上限，请在 Magpie 核对该密钥的用量。若是厂商限流，请等到它给出的重试时间。</p>
              <p>已调高 Aubridge 的上限，但 Magpie 仍提示原来的上限时，打开 Magpie「供应商」中的对应来源，点「立即重试」。</p>
              <p>修正后点下方「开始等待回执」，再切到 {row.name} 发送消息。</p>
            </details>
            </>}
          </>}
          {row.disabled_at == null && <>
            {confirm ? <div className="client-confirm"><p>停用将拒绝这份凭据的新请求；已准入的请求可以完成，其他授权单独保留。</p>
              <button className="ghost" onClick={() => setConfirm(null)}>取消</button> <button className="button-primary" disabled={blocked || stateUnknown} onClick={() => void change(confirm)}>确认停用</button></div> :
              <div className="actions">{!managed && !inactive && <>
                <button className="ghost" disabled={blocked || stateUnknown} onClick={() => setProtectionAction("copy")}>复用保护新建应用</button>
                <button className="ghost" disabled={blocked || stateUnknown} onClick={() => setProtectionAction("rotate")}>换发访问凭据</button>
              </>}
              {!managed && !inactive && <button className="ghost" disabled={blocked || stateUnknown} title="暂停新请求，随后可继续使用原 Key" onClick={()=>void change({action:"pause",revision:row.revision,paused:true})}>暂停此连接</button>}
              <button className="ghost" disabled={blocked || stateUnknown} onClick={() => setConfirm({ action: "disable", revision: row.revision })}>单独停用此连接</button></div>}
          </>}
        </section>
        {!inactive && !managed && <AppModelScope row={row} options={registry.literal_models ?? []} onSaved={next=>{
          setIssued(current=>current?.revision===row.revision ? {...current,revision:next.revision}:null);
          onUpdate(next);setPreviewRevision(v=>v+1);
        }}/>}
        <ClientBudget id={id} disabled={inactive} focusOnOpen={openBudget} onObserve={observeReceipts} refreshRevision={budgetRevision} onSaved={budgetSaved}/>
        <ClientReceipts key={id} client={id} name={row.name} initialRequest={initialRequest} disabled={inactive}
          sectionRef={receipts} readPlan={receiptPlan} setReadPlan={setReceiptPlan} budgetRevision={budgetRevision} onBudgetSaved={budgetSaved}
          onAppCosts={() => appCosts.current?.focus()}
          onSources={() => { if (!blocked) { onKeepDraft(name, lifetime, cap, models); onSources(); } }} />
      </>}
    </div>
    <div className="modal-actions"><button disabled={blocked} onClick={close}>关闭</button></div>
  </Dialog>;
}

export function ClientConnections({ active, onViewUsage, usageButtonRef, ...sources }: SourceProps & {
  active: boolean; onViewUsage: () => void; usageButtonRef: Ref<HTMLButtonElement>;
}) {
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [error, setError] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<{ id: string; name: string; lifetime?: LifetimeDays; cap?: string; models?:string[]|null; request?: string; budget?: boolean } | null>(null);
  const [migration, setMigration] = useState(false);
  const generation = useRef(0);
  async function read(signal?: AbortSignal) {
    const version = ++generation.current;
    const [next, address] = await Promise.all([fetchJson<Registry>(path + "?calendar=true", { signal, cache: "no-store" }), gatewayEndpoint(signal)]);
    if (version === generation.current && !signal?.aborted) {
      setRegistry(next); setEndpoint(address.replace(/\/$/, "")); setError(false);
    }
    return next;
  }
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    read(request.signal).catch(() => { if (!request.signal.aborted) setError(true); });
    return () => request.abort();
  }, [active, refresh]);
  const hasBudget = !!registry?.budgets && Object.keys(registry.budgets).length > 0;
  useEffect(() => {
    if (!active || !hasBudget || editing) return;
    const reload = () => { if (!document.hidden) setRefresh(n => n + 1); };
    const timer = window.setInterval(reload, 10000);
    window.addEventListener("focus", reload);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", reload); };
  }, [active, hasBudget, editing]);
  async function reconcile() {
    resetGatewayAccess();
    const current = await read(AbortSignal.timeout(12_000));
    sources.onRefresh();
    return current;
  }
  const create = (name = "", lifetime: LifetimeDays = null) => setEditing({ id: crypto.randomUUID(), name, lifetime });
  const connections = registry?.connections ?? [];
  const [, updateClock] = useState(0);
  const now = Date.now();
  const nextExpiry = connections.reduce((earliest, row) => {
    const deadline = (row.expires_at ?? 0) * 1000;
    return row.disabled_at == null && deadline > now ? Math.min(earliest, deadline) : earliest;
  }, Infinity);
  useEffect(() => {
    if (!active || !Number.isFinite(nextExpiry)) return;
    const tick = () => updateClock(value => value + 1);
    const timer = window.setTimeout(tick, Math.max(0, nextExpiry - Date.now()));
    window.addEventListener("focus", tick);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", tick); };
  }, [active, nextExpiry]);
  const calendar = registry?.calendar_usage;
  const today = new Map(calendar?.today.map(usage => [usage.id, usage]));
  const month = new Map(calendar?.month.map(usage => [usage.id, usage]));
  const [query,setQuery] = useState(""), [filter,setFilter] = useState("current");
  const [organizeError,setOrganizeError]=useState(""), [renaming,setRenaming]=useState<Connection | null>(null), [draftName,setDraftName]=useState(""), [savingName,setSavingName]=useState(false);
  const archive = async (row:Connection) => {
    try {
      await postJson<Change>(path+"/"+encodeURIComponent(row.id)+"/archive",{expected_revision:row.revision,archived:!row.archived});
      setOrganizeError("");
    }catch{setOrganizeError("归档状态未确认，已重新读取列表。");}finally {setRefresh(n=>n+1);}
  };
  const rename = async () => {
    if(!renaming || savingName || !draftName.trim())return;
    setSavingName(true);setOrganizeError("");
    try {
      const result=await postJson<Change>(path+"/"+encodeURIComponent(renaming.id)+"/rename",{expected_revision:renaming.revision,name:draftName.trim()});
      if(result.connection.id!==renaming.id)throw new Error();
      setRenaming(null);setRefresh(n=>n+1);
    } catch {setRenaming(null);setOrganizeError("改名未确认，已刷新列表。请核对当前名称后再试。");setRefresh(n=>n+1);}
    finally {setSavingName(false)}
  };
  const notices = new Map<string, string>();
  for (const row of connections) {
    const budget = registry?.budgets?.[row.id];
    const notice = clientStatus(row) === "已授权" && budget && budgetNotice(budget);
    if (notice) notices.set(row.id, notice);
  }
  const matches=connections.filter(c=>{
    if (!(c.name+" "+c.id).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) return false;
    switch(filter){
      case "all": return true;
      case "attention": return notices.has(c.id);
      case "archived": return c.archived;
      case "disabled": return !c.archived && c.disabled_at!=null;
      case "paused": return !c.archived && clientStatus(c)==="已暂停";
      case "expired": return !c.archived && clientStatus(c)==="已到期";
      case "active": return !c.archived && clientStatus(c)==="已授权";
      default: return !c.archived;
    }
  });
  if (filter === "attention") matches.sort((a,b)=>Number(!!registry?.budgets?.[b.id]?.block)-Number(!!registry?.budgets?.[a.id]?.block));
  const names = new Set<string>(), duplicateNames = new Set<string>();
  const prefixes = new Set<string>(), duplicatePrefixes = new Set<string>();
  for (const {name, id} of connections) {
    if (names.has(name)) duplicateNames.add(name);
    names.add(name);
    const prefix = id.slice(0, 8);
    if (prefixes.has(prefix)) duplicatePrefixes.add(prefix);
    prefixes.add(prefix);
  }
  const first = registry != null && connections.length === 0;
  const needsSource = first && sources.providers != null && !sources.providers.some(sourceReady);
  const hasSource = sources.providers?.some(hasCredential);
  const refreshAccess = () => { setRefresh(value => value + 1); sources.onRefresh(); };
  return <section className="panel client-connections" aria-label="应用连接">
    <div className="panel-heading"><h2>应用连接</h2><div className="actions">
      <button className="ghost" ref={usageButtonRef} onClick={onViewUsage}>按应用看用量</button>
      <button className={needsSource ? "ghost" : "button-primary"} disabled={error || !registry} onClick={() => create()}>连接其他应用</button></div></div>
    {error ? <div role="alert">暂时无法读取应用连接。 <button className="ghost" onClick={() => { resetGatewayAccess(); setRefresh(value => value + 1); }}>重新读取</button></div> :
      !registry ? <p role="status">正在读取应用连接…</p> : <>
        <FindAppReceipt connections={connections} endpoint={endpoint} onOpen={(row, request) => setEditing({id: row.id, name: row.name, request})} />
        {registry.mode === "compat" && <div className="panel-heading"><p className="muted">当前兼容旧接入。单独停用只影响应用专属凭据，旧凭据在切换严格模式后失效。</p>
          <button className="ghost" onClick={() => setMigration(true)}>预览旧安装迁移</button></div>}
        {!connections.length ? <div className="first-connection">
          <p>先添加自己的账号或厂商 Key，再确认费用范围。每个聊天应用各领一份本机凭据，以后可以单独查看用量或停用。</p>
          {!sources.providers ? <p role="status">来源状态尚未确认。</p> : needsSource ?
            <button className="button-primary" onClick={() => sources.onSources(!hasSource)}>{hasSource ? "检查已有来源" : "选择账号或厂商 Key"}</button> :
            <p role="status">已有来源具备本机凭据。点「连接其他应用」{sources.settings?.cost_intent ? "领取应用凭据" : "确认费用范围并领取凭据"}。</p>}
        </div> :
          <><p className="muted">「已授权」表示这份凭据仍有效。最近回执只说明当时的请求结果，当前能否使用需从原应用发消息确认。</p>
          {registry.address_change && connections.some(connection => connection.kind === "generic" && clientStatus(connection)==="已授权") &&
            <AddressChangeNotice change={registry.address_change} />}
          <div className="client-list-tools">
            <label>查找应用<input type="search" value={query} placeholder="应用名称或连接编号" onChange={e=>setQuery(e.target.value)}/></label>
            <label>显示范围<select value={filter} onChange={e=>setFilter(e.target.value)}><option value="current">未归档</option><option value="attention">有用量提醒</option><option value="active">已授权且未归档</option><option value="paused">已暂停且未归档</option><option value="expired">已到期且未归档</option><option value="disabled">已停用且未归档</option><option value="archived">已归档</option><option value="all">全部连接</option></select></label>
            {notices.size>0 && filter!=="attention" && <button className="ghost" onClick={()=>{setQuery("");setFilter("attention");}}>用量提醒（{notices.size}）</button>}
            <small>找到 {matches.length} / {connections.length} 份连接</small></div>
            {organizeError && <p role="alert">{organizeError}</p>}
            {filter==="attention" && !registry.budgets ? <p role="status">暂时无法读取用量提醒，请刷新连接状态。</p> :
              !matches.length && <p>{filter==="attention" && !query.trim() ? "当前没有触发用量提醒的已授权应用。" : "没有符合条件的应用。可更换关键词或查看全部连接。"}</p>}
            <ul className="client-registry">{matches.map(row => {
            const last = registry.latest_receipts?.[row.id];
            const budget = registry.budgets?.[row.id];
            return <li key={row.id}>
              <div><strong>{row.name}</strong><span className="muted">{row.kind === "generic" ? "手工连接" : "受管工具"} · {clientStatus(row)}</span>
                {row.expires_at != null && <span>{keyLifetime(row.expires_at)}</span>}
                {duplicateNames.has(row.name) && <span className="muted">连接编号 <code>{duplicatePrefixes.has(row.id.slice(0, 8)) ? row.id : row.id.slice(0, 8)}</code></span>}
                {row.free_only && <span>仅用确认免费</span>}
                {row.kind === "generic" && clientStatus(row)==="已授权" && row.rotated_at != null && registry.latest_receipts != null && (!last || last.ts <= row.rotated_at) &&
                  <span>凭据已换发，请确认原应用已更新 Key 并重新发过消息。</span>}
                {row.archived && <span>已归档</span>}
                {notices.has(row.id) && <span className="budget-alert">{notices.get(row.id)}</span>}
                <span>{last ? `最近回执 · ${fmtTime(last.ts)} · ${fmtRouteReason(last.outcome)}${[last.provider, last.served_model].filter(Boolean).map(v => " · " + v).join("")}` :
                  registry.latest_receipts == null ? "最近回执暂不可读取" : "暂无已结算的消息回执"}</span></div>
              <ClientUsageSummary report={budget} today={calendar ? today.get(row.id) ?? null : undefined}
                month={calendar ? month.get(row.id) ?? null : undefined}/>
              <div className="client-registry-actions">
                <button className="ghost" onClick={() => setEditing({ id: row.id, name: row.name, request: last?.request_id })}>{last ? "查看连接与最近回执" : "查看连接"}</button>
                {notices.has(row.id) && <button className="ghost" onClick={()=>setEditing({id:row.id,name:row.name,budget:true})}>处理用量提醒</button>}
              </div>
              <details><summary>整理连接</summary><p className="muted">归档只影响此设备的列表显示，授权、历史和限额保持原状。</p>
                {row.kind==="generic" && <button className="ghost" onClick={()=>{setRenaming(row);setDraftName(row.name);setOrganizeError("")}}>修改名称</button>}
                <button className="ghost" onClick={()=>void archive(row)}>{row.archived?"取消归档":"归档此连接"}</button></details>
            </li>;
          })}</ul><button className="ghost" onClick={() => setRefresh(n => n + 1)}>刷新连接状态</button></>}
      </>}
    {active && renaming && <Dialog label="修改应用名称" busy={savingName} onClose={()=>setRenaming(null)}><div className="modal-header"><h2>修改应用名称</h2></div><div className="modal-body">
      <p>连接编号 <code>{renaming.id}</code>。改名会保留原凭据、用量和限额。</p><label>新名称<input maxLength={80} value={draftName} onChange={e=>setDraftName(e.target.value)}/></label></div>
      <div className="modal-actions"><button disabled={savingName} onClick={()=>setRenaming(null)}>取消</button><button className="button-primary" disabled={savingName||!draftName.trim()} onClick={()=>void rename()}>保存名称</button></div></Dialog>}
    {active && migration && <ConnectionMigration settings={sources.settings} onChanged={refreshAccess}
      onClose={() => { setMigration(false); refreshAccess(); }}
      onConnect={() => { setMigration(false); create(); }} />}
    {active && registry && editing && <ClientEditor key={editing.id} {...sources} registry={registry} endpoint={endpoint} id={editing.id} initialName={editing.name} initialLifetime={editing.lifetime} initialCap={editing.cap} initialModels={editing.models} initialRequest={editing.request} openBudget={editing.budget}
      onKeepDraft={(name, lifetime, cap, models) => setEditing({ ...editing, name, lifetime, cap, models })} onReconnect={create} onRead={reconcile}
      onInspect={row => setEditing({id:row.id, name:row.name})} onClose={() => { setEditing(null); setRefresh(n => n + 1); }} onUpdate={updated => {
        generation.current++;
        setRegistry(current => current && { ...current, connections: [...current.connections.filter(item => item.id !== updated.id), updated] });
        if (updated.kind !== "generic") sources.onRefresh();
      }} />}
  </section>;
}
