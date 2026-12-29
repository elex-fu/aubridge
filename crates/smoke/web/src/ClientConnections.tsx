import { studyConnection } from "./TaskStudy";
import { AppModelAdvice } from "./AppModelAdvice";
import { ConnectionDiagnosis } from "./ClientDiagnosis";
import { useWatch } from "./UsageWatch";
import { BatchProfiles } from "./BatchProfiles";
import { MagpieSetup } from "./MagpieSetup";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { fetchJson, gatewayEndpoint, postJson, resetGatewayAccess, type CostSettings, type HealthProvider } from "./api";
import { ClientBudget, budgetNotice, type ClientBudgetReport } from "./ClientBudget";
import { AppModelScope } from "./AppModelScope";
import { IssueProtection, type ProfilePane } from "./IssueProtection";
import { blockedAtStart, everyday, modelIssue, toProfile, type ProtectionDraft } from "./ProtectionProfile";
import { FindAppReceipt } from "./FindAppReceipt";
import { ClientReceipts } from "./ClientReceipts";
import { ClientConnectionCheck } from "./ClientConnectionCheck";
import { ConnectionProtectionAction } from "./ConnectionProtectionAction";
import { clientStatus, keyLifetime, type ClientAccess, type LifetimeDays } from "./client-access";
import { ConnectionMigration } from "./ConnectionMigration";
import { ClientSetupHelp, IssuedCredentialDialog, clientTemplate } from "./IssuedCredential";
import { connectionProtocols, type ConnectionProtocol } from "./connection-example-code";
import { sourceName } from "./SourcePicker";
import { CopyBtn } from "./CopyButton";
import { CostIntentEditor } from "./CostIntent";
import { Dialog } from "./Dialog";
import { fmtRouteReason, fmtTime } from "./format";
import { RoutePreviewResult } from "./Models";
import { FirstConnection, ConnectionRow, ConnectionProgress, appSignal, currentReceipt } from "./ConnectionHome";
import { InstalledAgents } from "./InstalledAgents";
import { AnalyticsOverview } from "./Analytics";
import { SymbolIcon } from "./Symbol";
import { ApplicationHome } from "./ApplicationHome";
import type { SourceDestination } from "./SourceAttention";
import { readManualDraft, writeManualDraft, type ManualConnectionDraft } from "./connection-draft";
import type { ApplicationReceipts } from "./analytics-types";

export type Connection = ClientAccess & {
  id: string; name: string; kind: string; revision: number;
  created_at: number; rotated_at: number | null;
  free_only: boolean;
  archived: boolean; allowed_models: string[] | null;
};
export type LastReceipt = { request_id: string; ts: number; outcome: string; provider: string; served_model: string | null };
type AddressChange = { previous: string; current: string };
export type Registry = {
  mode: "registered" | "compat"; connections: Connection[];
  budgets?: Record<string, ClientBudgetReport> | null; latest_receipts?: Record<string, LastReceipt> | null;
  calendar_usage?: { today: ApplicationReceipts[]; month: ApplicationReceipts[] } | null;
  address_change?: AddressChange | null;
  literal_models?: string[];
};
type Change = { connection: Connection; secret?: string };
type OrganizationRequest = { action: "rename" | "archive"; controller: AbortController };
type Edit = { action: "create" } | { action: "disable"; revision: number }
  | { action: "cost-scope"; revision: number; freeOnly: boolean }
  | { action: "pause"; revision: number; paused: boolean };
type SourceProps = {
  providers: HealthProvider[] | null; settings: CostSettings | null;
  onSources: (startAdding?: boolean) => void; onRefresh: () => Promise<void>;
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

type NewConnectionDraft = { protection: ProtectionDraft; pane: ProfilePane };
function ClientEditor({ id, initialDraft, initialName, initialSection, initialRequest, openBudget, registry, receipt, endpoint, providers, settings, onSources, onRefresh, onRead, onUpdate, onInspect, onReconnect, onClose, onKeepDraft, onDraftChanged }: SourceProps & {
  initialDraft?: NewConnectionDraft; id: string; initialName: string; initialSection?: number;
  initialRequest?: string; openBudget?: boolean; registry: Registry; receipt: LastReceipt | null | undefined; endpoint: string;
  onRead: () => Promise<Registry>; onUpdate: (row: Connection) => void; onInspect: (row: Connection) => void; onReconnect: (name: string, lifetime: LifetimeDays) => string | void; onClose: () => void;
  onKeepDraft: (name: string, draft: NewConnectionDraft, section: number) => void;
  onDraftChanged: (draft: ManualConnectionDraft) => void;
}) {
  const row = registry.connections.find(item => item.id === id);
  const [draft, setDraft] = useState(() => initialDraft?.protection ?? everyday());
  const [pane, setPane] = useState<ProfilePane>(initialDraft?.pane ?? null);
  const { freeOnly, models, lifetime } = draft;
  const profile = toProfile(draft);
  const options = registry.literal_models ?? [];
  const modelsValid = !modelIssue(models, options);
  const [suggestion,setSuggestion]=useState<{revision:number;model:string}>();
  const clientModel = row && suggestion?.revision===row.revision && (!row.allowed_models || row.allowed_models.includes(suggestion.model))
    ? suggestion.model : (row ? row.allowed_models : models)?.[0] ?? "aubridge";
  const [protocol, setProtocol] = useState<ConnectionProtocol>("chat");
  const template = clientTemplate(protocol, endpoint, clientModel);
  const addressChange = registry.address_change && {
    previous: clientTemplate(protocol, registry.address_change.previous.replace(/\/v1\/?$/, ""), clientModel).base,
    current: template.base,
  };
  const status = row && clientStatus(row);
  const inactive = !!row && status !== "已授权";
  const reconnectLifetime = row?.expires_at == null ? null : row.expires_at - row.created_at > 86400 ? 7 : 1;
  const managed = row != null && row.kind !== "generic";
  const [name, setName] = useState(initialName);
  const [issued, setIssued] = useState<{ revision: number; secret: string } | null>(null);
  const [confirm, setConfirm] = useState<{ action: "disable"; revision: number } | null>(null);
  const [protectionAction, setProtectionAction] = useState<"copy" | "rotate" | null>(null);
  const [busy, setBusy] = useState(false);
  const [costBusy, setCostBusy] = useState(false);
  const [editingCost, setEditingCost] = useState(Boolean(settings && !settings.cost_intent && !row));
  const [previewRevision, setPreviewRevision] = useState(0);
  const [routeReady, setRouteReady] = useState<boolean | null>(null);
  const [received,setReceived] = useState<string>();
  const [receiptPlan, setReceiptPlan] = useState<{observe:boolean;includeExisting?:boolean}>({ observe: false });
  const [budgetRevision, setBudgetRevision] = useState(0);
  const budgetSaved = () => setBudgetRevision(value => value + 1);
  const [section, setSection] = useState<{index: number; focus?: "start" | "costs"}>({
    index: initialSection ?? (openBudget ? 1 : initialRequest ? 3 : 0),
  });
  const sectionIndex = section.index;
  // Load secondary panels on first use, then retain in-progress edits between tabs.
  const [visited, setVisited] = useState(() => new Set([sectionIndex]));
  const bodyRef = useRef<HTMLDivElement>(null);
  const connectionSection = useRef<HTMLElement>(null);
  const sourceSection = useRef<HTMLElement>(null);
  const globalCost = useRef<HTMLElement>(null);
  const appName = useRef<HTMLInputElement>(null);
  const budgetSection = useRef<HTMLDivElement>(null);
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
  const pausedAtStart = !!profile && blockedAtStart(profile.policy);
  const canIssue = pane !== "import" && Boolean(name.trim()) && !!profile && modelsValid && authorized && !blocked && !stateUnknown;
  const keep = () => onKeepDraft(name, { protection: draft, pane: pane === "import" ? "library" : pane }, sectionIndex);
  useEffect(() => {
    if (!row) onDraftChanged({ id, name, protection: draft, section: sectionIndex });
  }, [id, name, draft, sectionIndex, row, onDraftChanged]);
  function showSection(index: number, focusCosts = false) {
    setSection({ index, focus: focusCosts ? "costs" : "start" });
    setVisited(current => current.has(index) ? current : new Set([...current, index]));
  }
  useLayoutEffect(() => {
    if (!section.focus) return;
    const panel = [connectionSection, budgetSection, sourceSection, receipts][section.index].current;
    if (!panel?.getClientRects().length) return;
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    if (section.focus === "costs") jump(appCosts.current);
    else panel.focus({ preventScroll: true });
  }, [section]);
  const jump = (section: HTMLElement | null) => {
    section?.focus({preventScroll:true});
    section?.scrollIntoView({block:"start"});
  };
  useEffect(() => {
    if (!row && editingCost && !authorized) jump(globalCost.current);
  }, [editingCost, authorized, row]);
  function observeReceipts() {
    setReceiptPlan({ observe: true });
    showSection(3);
  }
  function openReceipt(request:string) {
    setReceived(request);setReceiptPlan({observe:false});showSection(3);
  }

  async function change(edit: Edit) {
    const { action } = edit;
    if (pending.current || stateUnknown || (action === "create" && !canIssue)) return;
    pending.current = true; setBusy(true); setError(""); setScopeSaved(false); setConfirm(null);
    if (action !== "cost-scope") setIssued(null);
    try {
      const target = action === "create" ? path : `${path}/${encodeURIComponent(id)}/${action}`;
      const body = action === "create" ? { id, name: name.trim(), lifetime_days: lifetime,
        initial_policy: profile?.policy, free_only: freeOnly, allowed_models: models } : action === "cost-scope"
        ? { expected_revision: edit.revision, free_only: edit.freeOnly }
        : action === "pause" ? {expected_revision:edit.revision, paused:edit.paused}
        : { expected_revision: edit.revision };
      const result = await postJson<Change>(target, body, AbortSignal.timeout(15_000));
      if (result.connection?.id !== id || (action === "create" && (!result.secret || result.connection.free_only !== freeOnly))) throw new Error();
      if(action==="create")studyConnection(id,"issued");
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

  const importing = !row && pane === "import";
  const close = () => {
    if (blocked) return;
    if (importing) setPane("library");
    else onClose();
  };
  if (protectionAction) return <ConnectionProtectionAction mode={protectionAction} sourceId={id} endpoint={endpoint}
    onUpdate={onUpdate} onInspect={onInspect} onClose={onClose} onCancel={() => {
      setProtectionAction(null);
      void onRead().catch(()=>{setStateUnknown(true); setError("暂时无法刷新连接，请重新读取。");});
    }}
    onRotated={({connection, secret}) => {
      onUpdate(connection); setIssued({ revision:connection.revision, secret }); setProtectionAction(null);
    }}/>;
  if (secret && row) return <IssuedCredentialDialog connectionId={id} initialProtocol={row.revision === 1 && draft.protocol !== "auto" ? draft.protocol : undefined}
    newConnectionId={row.revision === 1 && row.rotated_at == null ? id : undefined} name={row.name} model={clientModel} secret={secret} endpoint={endpoint} expiresAt={row.expires_at ?? null}
    notice={pausedAtStart && row.revision === 1 ? "当前上限为 0。可以先填写应用，调高「用量保护」里的上限后再发消息。" :
      readySources?.length === 0 ? "发消息前请先配好模型源。填好这三项后，到「模型源」添加或检查账号和厂商 Key。" :
      routeReady === false ? "当前还不能发送消息。填好后，请按「发消息前检查」的提示处理。" : undefined}
    onComplete={request => {
      const observe = !request && routeReady === true && !pausedAtStart;
      setReceived(request); setIssued(null);
      setReceiptPlan({ observe, includeExisting: row.revision === 1 && !row.rotated_at });
      if (request || observe) { setSection({index:3}); setVisited(current => new Set([...current, 3])); }
      else showSection(0);
    }} onClose={onClose} />;
  const isMagpie = row && /magpie/i.test(row.name);
  const magpieSetup = row && !managed && <MagpieSetup key={row.revision} id={row.id} onBusy={setBusy}
    onObserve={observeReceipts} onChanged={model=>setSuggestion({revision:row.revision,model})}/>;
  return <Dialog className={"modal-wide client-editor" + (row ? "" : " new-connection")} labelledBy="client-editor-title" busy={blocked} onClose={close}>
    <div className="modal-header"><h2 id="client-editor-title">{row ? row.name : importing ? "导入用量方案" : "连接其他应用"}</h2>
      {row && <nav className="connection-jumps" aria-label="连接详情导航">
        {["连接与 Key","用量保护","费用与模型","调用回执"].map((label,index) =>
          <button key={label} className="ghost" aria-current={sectionIndex === index ? "location" : undefined}
            onClick={() => showSection(index)}>{label}</button>)}
      </nav>}
    </div>
    <div className="modal-body" ref={bodyRef}>
      {error && <div className="alert error" role="alert">{error}{stateUnknown && <button className="ghost" disabled={blocked} onClick={async () => {
        setBusy(true);
        try { await onRead(); setStateUnknown(false); setError(""); } catch { setError("状态仍无法读取，请稍后再试。"); }
        finally { setBusy(false); }
      }}>重新读取连接</button>}</div>}
      {!row && <div className="issue-form">
        {!importing && <form id="issue-client" className="profile-name" onSubmit={event => {
          event.preventDefault(); if (canIssue) void change({ action: "create" });
        }}>
          <label htmlFor="client-name">应用名称</label>
          <input id="client-name" ref={appName} autoComplete="off" maxLength={80} disabled={blocked} placeholder="输入名称，或直接选择" value={name} onChange={e => setName(e.target.value)} />
          {["Cherry Studio", "Magpie"].map(app => <button type="button" className="ghost" key={app} disabled={blocked}
            onClick={() => setName(app)}>{app}</button>)}
        </form>}
        <IssueProtection draft={draft} pane={pane} onPane={setPane} onChange={setDraft} disabled={blocked} options={options}/>
      </div>}
      {row && <>
        <section className="client-section" tabIndex={-1} ref={connectionSection} hidden={sectionIndex !== 0}>
          <div className="panel-heading"><h3>应用连接设置</h3><span className={inactive ? "badge off" : "badge success"}>{status}</span></div>
          <ConnectionProgress row={row} last={receipt} budget={registry.budgets?.[id]}
            onReceipt={openReceipt} onObserve={observeReceipts} onBudget={()=>showSection(1)}
            onHistory={()=>{setReceiptPlan({observe:false});showSection(3);}}/>
          <ConnectionDiagnosis key={row.revision + "-" + budgetRevision} id={id} onJump={showSection} disabled={blocked}/>
          {isMagpie && magpieSetup}
          <p className="muted">连接 ID <code>{id}</code></p>
          {!managed && <p>Key 有效期 · {keyLifetime(row.expires_at)}</p>}
          {status === "已暂停" ? <><p>原 Key 暂时不能发送新请求。继续使用后，原 Key、允许的模型与已用额度都会保留。</p>
            <button className="button-primary" disabled={blocked || stateUnknown} onClick={()=>void change({action:"pause",revision:row.revision,paused:false})}>继续使用原 Key</button></> : inactive ? <><p>{status === "已停用" ? `${fmtTime(row.disabled_at)} 已停用。此凭据的新请求将被拒绝。历史回执仍可查阅。` :
            "原 Key 已到期，新请求将被拒绝。历史回执仍可查阅。继续使用时，请创建新连接，将新 Key 填回原应用，并为新连接设置所需的模型范围与限额。"}</p>
            {managed ? <p>原工具配置中的凭据已失效。</p> :
              <button className="ghost" disabled={blocked} onClick={() => { const issue = onReconnect(row.name, reconnectLifetime); if (issue) setError(issue); }}>重新连接并领取新凭据</button>}</> : <>
            {managed ? <><p>此凭据由工具配置管理。请在应用首页核对代理状态，按提示开启新会话后查看「调用回执」。</p>
              {sectionIndex===0&&<AppModelAdvice key={row.revision+"-"+budgetRevision} id={id} endpoint={endpoint} managed onReceipt={openReceipt} onObserve={observeReceipts} onHistory={()=>{setReceiptPlan({observe:false});showSection(3);}}/>}</> : <>
            <p>选择与原应用一致的接口，将以下连接信息填入它的服务商设置。</p>
            <label>客户端接口 <select value={protocol} onChange={event => setProtocol(event.target.value as ConnectionProtocol)}>
              {(Object.keys(connectionProtocols) as ConnectionProtocol[]).map(value => <option key={value} value={value}>{connectionProtocols[value]}</option>)}
            </select></label>
            <ClientSetupHelp model={clientModel} endpoint={endpoint} protocol={protocol} onProtocolChange={setProtocol}/>
            {addressChange ? <AddressChangeNotice change={addressChange} onObserve={observeReceipts} /> :
              <div className="client-field"><span>API 地址（Base URL）</span><code>{template.base}</code><CopyBtn key={template.base} text={template.base} label="复制地址" /></div>}
            <div className="client-field"><span>模型 ID</span><code>{clientModel}</code><CopyBtn text={clientModel} label="复制模型" /></div>
            <div className="client-field"><span>应用访问凭据（API Key）</span><span>已签发。需要新值时可换发。</span></div>
            <div className="template-preview"><span>{template.protocol} · {template.auth}</span>
              <code>POST {template.url}</code><CopyBtn key={template.text} text={template.text} label="复制配置说明（不含 Key）"/></div>
            {row.rotated_at != null && <p>此连接在 {fmtTime(row.rotated_at)} 换发过凭据。若原应用仍使用旧 Key，请更新这个连接的 API Key。</p>}
            {sectionIndex===0&&<AppModelAdvice key={row.revision+"-"+budgetRevision} id={id} endpoint={endpoint}
              onReceipt={openReceipt} onObserve={observeReceipts} onHistory={()=>{setReceiptPlan({observe:false});showSection(3);}}
              onSelect={model=>setSuggestion({revision:row.revision,model})}
              onInitial={row.allowed_models?.length?model=>setSuggestion(old=>old?.revision===row.revision?old:{revision:row.revision,model}):undefined}/>}
            <ClientConnectionCheck key={row.revision} endpoint={endpoint} clientId={row.id} />
            <details><summary>原应用连不上，怎么恢复？</summary>
              <p><strong>连接超时或被拒绝</strong>　先确认 Aubridge 正在运行，再对照上方完整 API 地址。若端口已变化，只更新原应用中的地址，保留现有 Key。</p>
              <p><strong>提示 401 或无效 Key</strong>　先核对地址和所选服务商。若刚换发过凭据，请把新领的应用 Key 填回原应用，保留厂商 Key。</p>
              <p><strong>提示 429 或已达上限</strong>　打开「用量保护」。若是 Magpie 自己的密钥上限，请在 Magpie 核对该密钥的用量。若是厂商限流，请等到它给出的重试时间。</p>
              <p>已调高 Aubridge 的上限，但 Magpie 仍提示原来的上限时，打开 Magpie「供应商」中的对应来源，点「立即重试」。</p>
              <p>修正后打开「调用回执」，点「开始等待回执」，再切到 {row.name} 发送消息。</p>
            </details>
            </>}
          </>}
          {!isMagpie && magpieSetup}
          {row.disabled_at == null && <>
            {confirm ? <div className="client-confirm"><p>停用将拒绝这份凭据的新请求；已准入的请求可以完成，其他授权单独保留。</p>
              <button className="ghost" onClick={() => setConfirm(null)}>取消</button> <button className="button-primary" disabled={blocked || stateUnknown} onClick={() => void change(confirm)}>确认停用</button></div> :
              <div className="actions">{!managed && !inactive && <>
                <button className="ghost" disabled={blocked || stateUnknown} onClick={() => setProtectionAction("copy")}>复用保护新建应用</button>
                <button className="ghost" disabled={blocked || stateUnknown} onClick={() => setProtectionAction("rotate")}>换发访问凭据</button>
              </>}
              {!managed && !inactive && <button className="ghost" disabled={blocked || stateUnknown} title="暂停新请求，随后可继续使用原 Key" onClick={()=>void change({action:"pause",revision:row.revision,paused:true})}>暂停此连接</button>}
              <button className="button-danger" disabled={blocked || stateUnknown} onClick={() => setConfirm({ action: "disable", revision: row.revision })}>单独停用此连接</button></div>}
          </>}
        </section>
        <div className="budget-section" ref={budgetSection} tabIndex={-1} hidden={sectionIndex !== 1}>
          {visited.has(1) && <ClientBudget id={id} disabled={inactive} focusOnOpen={openBudget} onObserve={observeReceipts} refreshRevision={budgetRevision} onSaved={budgetSaved}/>}
        </div>
      </>}
      {(!row || visited.has(2)) && <div className="connection-sources" hidden={importing || (!!row && sectionIndex !== 2)}>
      {!row && authorized && !editingCost ? <div className="profile-sources">
        <span>全局费用 · {settings.cost_intent === "confirmed_free_only" ? "只用确认免费" :
          "免费优先，可使用已授权订阅"}</span>
        <button className="ghost" disabled={blocked || !providers} onClick={() => setEditingCost(true)}>选择费用范围</button>
        <button className="ghost" disabled={blocked} onClick={() => {keep(); onSources(providers != null && !providers.some(hasCredential));}}>添加或查看来源</button>
      </div> : <>
      <section className="client-section" tabIndex={-1} ref={sourceSection}>
        <div className="panel-heading"><h3>账号和厂商 Key</h3><button className="ghost" disabled={blocked} onClick={() => { keep(); onSources(providers != null && !providers.some(hasCredential)); }}>添加或查看来源</button></div>
        <p>{!readySources ? "来源状态暂未确认。" : readySources.length ? `本机凭据已就绪 · ${readySources.map(source => sourceName(source.id)).join("、")}` : "还没有就绪的来源。可以添加自己的厂商 Key、核对已有登录或恢复已暂停的来源。"}</p>
      </section>
      <section className="client-section" tabIndex={-1} ref={globalCost}>
        <div className="panel-heading"><h3>全局费用范围</h3><button className="ghost" aria-expanded={editingCost} disabled={blocked || !settings || !providers} onClick={() => setEditingCost(!editingCost)}>{editingCost ? "收起费用设置" : "选择费用范围"}</button></div>
        <p>{!settings ? "暂时无法确认费用设置。" : settings.cost_policy_issue ? "费用配置读取异常，请先修正全局设置。" : settings.cost_intent === "confirmed_free_only" ?
          "只用确认免费的模型。免费候选耗尽后停止。" : settings.cost_intent === "free_then_subscription" ?
          `优先使用确认免费的模型，耗尽后可尝试已授权的订阅来源（${(settings.subscription_authorizations ?? []).map(item => item.provider).join("、") || "目前未授权"}）。` :
          "尚未选择费用范围，新登记的应用无法发送推理请求。"}</p>
        {editingCost && settings && providers && <div>
          <CostIntentEditor key={JSON.stringify([settings.cost_intent, settings.cost_policy_issue, settings.subscription_authorizations, providers.map(p => [p.id, p.source_health?.cost.connection_identity])])} settings={settings} providers={providers} onBusyChange={setCostBusy}
            activeConnections={registry.connections.filter(connection => clientStatus(connection) === "已授权").length}
            onSaved={() => {
              void onRefresh().catch(() => {}); setPreviewRevision(value => value + 1); setEditingCost(false);
              if (!row && !name.trim()) requestAnimationFrame(()=>jump(appName.current));
            }} />
        </div>}
      </section>
      </>}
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
        {authorized && !inactive && (row || modelsValid) && <div className="client-preview">{row && <><h3>发消息前检查</h3><p className="muted">预览 {clientModel} 的普通文本请求，检查不调用厂商。{row && "此处只检查模型来源，发送时还会检查用量限制。"}</p></>}
          <RoutePreviewResult compact={!row} key={JSON.stringify([previewRevision, clientModel, freeOnly, row?.free_only, settings.cost_intent, settings.subscription_authorizations, readySources?.map(p => p.id)])}
            name={clientModel} tools={false} clientAccess={!row && freeOnly ? "registered_free_only" : "registered"} clientId={row?.id} onReady={setRouteReady} />
        </div>}
      </section>}
      {row && <>
        {!inactive && !managed && <AppModelScope row={row} options={registry.literal_models ?? []} onSaved={next=>{
          setIssued(current=>current?.revision===row.revision ? {...current,revision:next.revision}:null);
          onUpdate(next);setPreviewRevision(v=>v+1);
        }}/>}
      </>}
      </div>}
      {row && visited.has(3) && <div hidden={sectionIndex !== 3}>
        <ClientReceipts key={id} client={id} name={row.name} initialRequest={received ?? initialRequest} disabled={inactive}
          sectionRef={receipts} readPlan={receiptPlan} setReadPlan={setReceiptPlan} budgetRevision={budgetRevision} onBudgetSaved={budgetSaved}
          onAppCosts={() => showSection(2, true)}
          onConnection={()=>showSection(0)}
          onSources={() => { if (!blocked) { keep(); onSources(); } }} />
      </div>}
    </div>
    <div className="modal-actions">
      {!row && !importing && (!authorized ? <button className="ghost issue-summary" onClick={()=>{setEditingCost(true);jump(globalCost.current);}}>请先保存全局费用选择</button> :
        <span className="issue-summary">{!modelsValid ? "请核对模型范围" : !profile ? "请检查限制值" : pausedAtStart ? "当前限额不允许发消息" :
          routeReady === false ? "暂无可用模型，可先领取 Key" : !name.trim() ? "请选择或输入应用名称" : "只给这个应用使用，可单独停用"}</span>)}
      <button disabled={blocked} onClick={close}>{importing ? "取消导入" : "关闭"}</button>
      {!row && !importing && <button disabled={blocked} onClick={() => { keep(); onClose(); }}>稍后继续</button>}
      {!row && !importing && <button form="issue-client" type="submit" className="button-primary" disabled={!canIssue}>创建应用访问凭据</button>}
    </div>
  </Dialog>;
}

export function ClientConnections({ active, view = "manage", readFailed, serving, onGateway, onTools, onTaskBusyChange, onViewUsage, usageButtonRef, onManage, onUsage, onOpenSource, ...sources }: SourceProps & {
  readFailed: boolean; serving?: boolean; onGateway: () => void; onTools: (agentId?: string) => void; onTaskBusyChange?: (busy: boolean) => void; active: boolean; onViewUsage: () => void; usageButtonRef: Ref<HTMLButtonElement>;
  view?: "home" | "manage"; onManage: () => void; onUsage: () => void; onOpenSource: (target: SourceDestination) => void;
}) {
  const watch = useWatch();
  const [registry, setRegistry] = useState<Registry | null>(null);
  const [endpoint, setEndpoint] = useState("");
  const [error, setError] = useState(false);
  const [reading, setReading] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [editing, setEditing] = useState<{ id: string; name: string; draft?: NewConnectionDraft; section?: number; request?: string; budget?: boolean } | null>(null);
  const [manualDraft, setManualDraft] = useState<ManualConnectionDraft | null>(null);
  const [draftStorageFailed, setDraftStorageFailed] = useState(false);
  const draftScope = useRef("");
  const rememberDraft = useCallback((draft: ManualConnectionDraft) => {
    setManualDraft(draft);
    setEditing(current => current?.id === draft.id ? { ...current, name: draft.name, draft: { protection: draft.protection, pane: current.draft?.pane ?? null }, section: draft.section } : current);
    setDraftStorageFailed(!writeManualDraft(endpoint, draft));
  }, [endpoint]);
  useEffect(() => {
    if (!endpoint || draftScope.current === endpoint) return;
    draftScope.current = endpoint;
    setManualDraft(readManualDraft(endpoint, registry?.address_change?.previous));
  }, [endpoint, registry?.address_change?.previous]);
  useEffect(() => {
    if (!manualDraft || !registry?.connections.some(row => row.id === manualDraft.id)) return;
    setManualDraft(null);
    setDraftStorageFailed(!writeManualDraft(endpoint, null));
  }, [registry, manualDraft, endpoint]);
  const [batch, setBatch] = useState(false);
  const [migration, setMigration] = useState(false);
  const generation = useRef(0);
  const connectionRevisions = useRef(new Map<string, number>());
  const registryRequest = useRef<AbortController | null>(null);
  const organizationRequest = useRef<OrganizationRequest | null>(null);
  const unknownOrganization = useRef<OrganizationRequest | null>(null);
  const [organizing, setOrganizing] = useState<OrganizationRequest["action"] | null>(null);
  const [organizeUnknown, setOrganizeUnknown] = useState(false);
  const [organizeError, setOrganizeError] = useState("");
  const [renaming, setRenaming] = useState<Connection | null>(null);
  const [draftName, setDraftName] = useState("");
  const savingName = organizing === "rename";
  useEffect(() => () => {
    generation.current++;
    registryRequest.current?.abort();
    registryRequest.current = null;
    organizationRequest.current?.controller.abort();
    organizationRequest.current = null;
  }, []);
  async function read(signal?: AbortSignal) {
    const version = ++generation.current;
    registryRequest.current?.abort();
    const request = new AbortController();
    registryRequest.current = request;
    const deadline = AbortSignal.any([request.signal, AbortSignal.timeout(8_000), ...(signal ? [signal] : [])]);
    const unknown = unknownOrganization.current;
    setReading(true);
    try {
      const next = await fetchJson<Registry>(path + "?calendar=true", { signal: deadline, cache: "no-store" });
      const address = await gatewayEndpoint(deadline);
      deadline.throwIfAborted();
      if (version !== generation.current || registryRequest.current !== request) throw new DOMException("Superseded", "AbortError");
      connectionRevisions.current = new Map(next.connections.map(row => [row.id, row.revision]));
      watch.update(next); setRegistry(next); setEndpoint(address.replace(/\/$/, "")); setError(false);
      // Only a read begun after the uncertain write can reconcile that write.
      if (unknown && unknownOrganization.current === unknown) {
        unknownOrganization.current = null;
        setOrganizeUnknown(false);
        setOrganizeError("已重新读取列表，请核对当前名称和归档状态后再操作。");
      }
      return next;
    } catch (failure) {
      if (version === generation.current && registryRequest.current === request && !request.signal.aborted && !signal?.aborted) setError(true);
      throw failure;
    } finally {
      if (registryRequest.current === request) {
        registryRequest.current = null;
        setReading(false);
      }
    }
  }
  function updateConnection(updated: Connection) {
    if (updated.revision < (connectionRevisions.current.get(updated.id) ?? -1)) return false;
    connectionRevisions.current.set(updated.id, updated.revision);
    generation.current++;
    registryRequest.current?.abort();
    registryRequest.current = null;
    setReading(false);
    setRegistry(current => current && { ...current, connections: [...current.connections.filter(item => item.id !== updated.id), updated] });
    return true;
  }
  useEffect(() => {
    if (!active) return;
    const request = new AbortController();
    void read(request.signal).catch(() => {});
    return () => request.abort();
  }, [active, refresh]);
  useEffect(() => {
    if (!active || !watch.focus || !registry) return;
    const { row, section } = watch.focus;
    const current = registry.connections.find(c => c.id === row.id);
    watch.target(undefined);
    if (current) setEditing({ id: current.id, name: current.name, section });
  }, [active, watch.focus, registry]);
  const hasBudget = !!registry?.budgets && Object.keys(registry.budgets).length > 0;
  useEffect(() => {
    if (!active || !hasBudget || editing || renaming || organizing || organizeUnknown) return;
    const reload = () => { if (!document.hidden) setRefresh(n => n + 1); };
    const timer = window.setInterval(reload, 10000);
    window.addEventListener("focus", reload);
    return () => { window.clearInterval(timer); window.removeEventListener("focus", reload); };
  }, [active, hasBudget, editing, renaming, organizing, organizeUnknown]);
  async function reconcile() {
    resetGatewayAccess();
    const [current] = await Promise.all([read(AbortSignal.timeout(12_000)), sources.onRefresh()]);
    return current;
  }
  const create = (name = "", lifetime: LifetimeDays = null) => {
    if (error || !registry) return;
    const pending = manualDraft && !registry.connections.some(row => row.id === manualDraft.id) ? manualDraft : null;
    const draft = pending ?? { id: crypto.randomUUID(), name, protection: everyday(lifetime), section: 0 };
    rememberDraft(draft);
    setEditing({ id: draft.id, name: draft.name, draft: { protection: draft.protection, pane: null }, section: draft.section });
  };
  const reconnect = (name: string, lifetime: LifetimeDays) => {
    if (manualDraft) return `还有“${manualDraft.name || "其他应用"}”的接入草稿。请先关闭此窗口，在首页继续该草稿，或到“我的应用”清除草稿后再为 ${name} 重新接入。`;
    create(name, lifetime);
  };
  const connections = registry?.connections ?? [];
  const [, updateClock] = useState(0);
  const now = Date.now();
  const nextExpiry = connections.reduce((earliest, row) => {
    const deadline = (row.expires_at ?? 0) * 1000;
    const next = deadline - 86_400_000 > now ? deadline - 86_400_000 : deadline;
    return row.disabled_at == null && next > now ? Math.min(earliest, next) : earliest;
  }, Infinity);
  useEffect(() => {
    if (!active || !Number.isFinite(nextExpiry)) return;
    const tick = () => updateClock(value => value + 1);
    const timer = window.setTimeout(tick, Math.min(2_147_483_647, Math.max(0, nextExpiry - Date.now())));
    window.addEventListener("focus", tick);
    return () => { window.clearTimeout(timer); window.removeEventListener("focus", tick); };
  }, [active, nextExpiry]);
  const calendar = registry?.calendar_usage;
  const today = new Map(calendar?.today.map(usage => [usage.id, usage]));
  const month = new Map(calendar?.month.map(usage => [usage.id, usage]));
  const [query,setQuery] = useState(""), [filter,setFilter] = useState("current");
  const stopOrganization = () => {
    const request = organizationRequest.current;
    if (request) {
      organizationRequest.current = null;
      request.controller.abort();
      unknownOrganization.current = request;
      setOrganizeUnknown(true);
      setOrganizing(null);
      setOrganizeError("已停止等待，更改可能已生效。请重新读取列表核对，避免重复提交。");
    }
    setRenaming(null);
  };
  useEffect(() => { if (!active) stopOrganization(); }, [active]);
  const organize = async (row: Connection, change: { action: "rename"; name: string } | { action: "archive"; archived: boolean }) => {
    if (organizationRequest.current || unknownOrganization.current || error) return;
    const request: OrganizationRequest = { action: change.action, controller: new AbortController() };
    organizationRequest.current = request;
    setOrganizing(change.action); setOrganizeError("");
    // A list read already in progress must not restore the pre-write revision.
    generation.current++;
    registryRequest.current?.abort(); registryRequest.current = null; setReading(false);
    const deadline = AbortSignal.any([request.controller.signal, AbortSignal.timeout(12_000)]);
    try {
      const body = change.action === "rename" ? { expected_revision: row.revision, name: change.name }
        : { expected_revision: row.revision, archived: change.archived };
      const result = await postJson<Change>(path + "/" + encodeURIComponent(row.id) + "/" + change.action, body, deadline);
      if (organizationRequest.current !== request) return;
      deadline.throwIfAborted();
      if (result.connection?.id !== row.id || (change.action === "rename" ? result.connection.name !== change.name : result.connection.archived !== change.archived)) throw new Error();
      const updated = updateConnection(result.connection);
      if (change.action === "rename") setRenaming(null);
      if (updated) setRefresh(n => n + 1);
    } catch {
      if (organizationRequest.current !== request) return;
      unknownOrganization.current = request;
      setOrganizeUnknown(true);
      if (change.action === "rename") setRenaming(null);
      setOrganizeError(`${change.action === "rename" ? "改名" : "归档"}结果未确认，更改可能已生效。请重新读取列表核对，避免重复提交。`);
    } finally {
      if (organizationRequest.current === request) {
        organizationRequest.current = null;
        setOrganizing(null);
      }
    }
  };
  const archive = (row: Connection) => organize(row, { action: "archive", archived: !row.archived });
  const rename = async () => {
    if(!renaming || savingName || !draftName.trim())return;
    await organize(renaming, { action: "rename", name: draftName.trim() });
  };
  const notices = new Map<string, string>();
  for (const row of connections) {
    const budget = registry?.budgets?.[row.id];
    const notice = clientStatus(row) === "已授权" && budget && budgetNotice(budget, watch.prefs.threshold);
    if (notice) notices.set(row.id, notice);
  }
  const lastFor = (id: string) => registry?.latest_receipts == null ? undefined : registry.latest_receipts[id] ?? null;
  const signals = new Map(connections.map(row => [row.id, appSignal(row, lastFor(row.id), registry?.budgets?.[row.id], Math.floor(now / 1000), watch.prefs.threshold)]));
  const unresolved = (row: Connection) => signals.get(row.id)!.priority <= 4 && (!row.archived || clientStatus(row)==="已授权");
  const issues = connections.filter(unresolved).length;
  const [sorting,setSorting] = useState("default");
  const matches=connections.filter(c=>{
    if (!(c.name+" "+c.id).toLocaleLowerCase().includes(query.trim().toLocaleLowerCase())) return false;
    switch(filter){
      case "all": return true;
      case "attention": return notices.has(c.id);
      case "issues": return unresolved(c);
      case "pending": return clientStatus(c)==="已授权" && currentReceipt(c,lastFor(c.id))===null;
      case "failed": {
        const current = currentReceipt(c,lastFor(c.id));
        return clientStatus(c)==="已授权" && current && current.outcome!=="ok" && current.outcome!=="cancelled";
      }
      case "soon": return clientStatus(c) === "已授权" && c.expires_at != null && c.expires_at <= now/1000 + 86400;
      case "archived": return c.archived;
      case "disabled": return !c.archived && c.disabled_at!=null;
      case "paused": return !c.archived && clientStatus(c)==="已暂停";
      case "expired": return !c.archived && clientStatus(c)==="已到期";
      case "active": return !c.archived && clientStatus(c)==="已授权";
      default: return !c.archived;
    }
  });
  if (sorting === "recent") matches.sort((a,b) => (lastFor(b.id)?.ts ?? 0) - (lastFor(a.id)?.ts ?? 0));
  if (sorting === "usage") matches.sort((a,b) => (today.get(b.id)?.requests ?? 0) - (today.get(a.id)?.requests ?? 0));
  if (sorting === "expiry") matches.sort((a,b) => (a.expires_at ?? Infinity) - (b.expires_at ?? Infinity));
  if (filter === "issues" && sorting === "default") matches.sort((a,b)=>signals.get(a.id)!.priority-signals.get(b.id)!.priority);
  if (filter === "attention" && sorting === "default") matches.sort((a,b)=>Number(!!registry?.budgets?.[b.id]?.block)-Number(!!registry?.budgets?.[a.id]?.block));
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
  const needsSource = sources.providers != null && !sources.providers.some(sourceReady);
  const hasSource = sources.providers?.some(hasCredential);
  const refreshAccess = () => { setRefresh(value => value + 1); void sources.onRefresh().catch(() => {}); };
  const stage = error || readFailed ? "error" : !sources.providers || !sources.settings ? "loading" : needsSource ? "source" :
    sources.settings.cost_intent && !sources.settings.cost_policy_issue ? "issue" : "cost";
  const show = (value: string) => { setQuery(""); setSorting("default"); setFilter(value); };
  return <section className="client-connections" aria-label="应用连接" data-has-connections={connections.length > 0}>
    <div className="task-workspace-pane" hidden={view !== "home"}>
      <ApplicationHome active={active && view === "home"} registry={registry} endpoint={endpoint} readFailed={readFailed || error} reading={reading}
        serving={serving} providers={sources.providers} settings={sources.settings} onRefresh={reconcile}
        onSources={sources.onSources} onOpenSource={onOpenSource} onGateway={onGateway} onTools={onTools} onManage={onManage} onUsage={onUsage} onBusyChange={onTaskBusyChange}
        manualDraftName={manualDraft ? manualDraft.name || "其他应用" : undefined} onResumeManual={() => create()}
        onCreateGeneric={() => create()} onOpen={(row, section, request) => setEditing({ id: row.id, name: row.name, section, request })} />
    </div>
    <div className="task-workspace-pane" hidden={view !== "manage"}>
    <div className="page-heading connection-heading">
      <div><h2>我的应用</h2>
        <p className="gateway-state" data-serving={serving}>{serving == null ? "网关状态待确认" : serving ? "本机网关运行中" : "本机网关已暂停"}
          {!first && registry && <span> · {connections.filter(c => clientStatus(c) === "已授权").length} 份有效授权</span>}
        </p>
      </div>
      <div className="actions">
        <button className="ghost" onClick={() => onTools()}><SymbolIcon name="tools"/>命令行工具</button>
        {!first && <button className="ghost" ref={usageButtonRef} onClick={onViewUsage}><SymbolIcon name="usage"/>按应用看用量</button>}
        <button className={first ? "ghost" : "button-primary"} disabled={error || !registry} onClick={() => create()}><SymbolIcon name="plus"/>连接其他应用</button>
      </div>
    </div>
    {serving === false && <aside className="alert gateway-paused">所有应用的新消息已暂停。现有 Key 可以保留。
      <button onClick={onGateway}>前往代理恢复</button></aside>}
    {error && <div role="alert">暂时无法读取应用连接。{registry && "当前保留上次读取的列表，状态可能已变化。"} <button className="ghost" disabled={reading} onClick={() => { resetGatewayAccess(); setRefresh(value => value + 1); }}>重新读取</button></div>}
    {reading && registry && <p role="status">正在刷新应用连接，当前显示上次读取结果…</p>}
    {manualDraft && <div className="alert" role="status">继续连接 {manualDraft.name || "其他应用"} · 草稿已保留
      <button className="ghost" disabled={error || !registry} onClick={() => create()}>继续手工连接</button>
      <button className="ghost" onClick={() => { setManualDraft(null); setDraftStorageFailed(!writeManualDraft(endpoint, null)); }}>清除草稿</button>
    </div>}
    {!registry ? !error && <p role="status">正在读取应用连接…</p> : <>

        {registry.mode === "compat" && <div className="panel-heading"><p className="muted">当前兼容旧接入。单独停用只影响应用专属凭据，旧凭据在切换严格模式后失效。</p>
          <button className="ghost" onClick={() => setMigration(true)}>预览旧安装迁移</button></div>}
        <div className="home-summary">
          <InstalledAgents active={active && view === "manage"} serving={serving} settings={sources.settings} providers={sources.providers}
            hasSource={!!hasSource} ready={!needsSource} onSources={sources.onSources} onTools={onTools} onChanged={refreshAccess}
            fallback={first && <FirstConnection stage={stage} hasSource={!!hasSource} onSources={sources.onSources} create={()=>create()} />} />
          {active && view === "manage" && <AnalyticsOverview />}
        </div>
        {connections.length > 0 &&
          <>
            {registry.address_change && connections.some(connection => connection.kind === "generic" && clientStatus(connection)==="已授权") &&
              <AddressChangeNotice change={registry.address_change} />}
            <div className="client-list-tools">
              <label className="find-connection"><SymbolIcon name="search" size={15}/><input aria-label="查找应用" type="search" value={query} placeholder="搜索应用或连接编号" onChange={e=>setQuery(e.target.value)}/></label>
              <select aria-label="显示范围" value={filter} onChange={e=>setFilter(e.target.value)}>
                <option value="current">未归档</option><option value="issues">待处理</option><option value="attention">有用量提醒</option>
                <option value="pending">待发消息核对</option><option value="failed">上次未成功</option><option value="soon">24 小时内到期</option>
                <option value="active">已授权且未归档</option><option value="paused">已暂停且未归档</option>
                <option value="expired">已到期且未归档</option><option value="disabled">已停用且未归档</option>
                <option value="archived">已归档</option><option value="all">全部连接</option>
              </select>
              <select aria-label="连接排序" value={sorting} onChange={e=>setSorting(e.target.value)}>
                <option value="default">默认排序</option><option value="recent" disabled={!registry.latest_receipts}>最近调用</option>
                <option value="usage" disabled={!calendar}>今日回执最多</option><option value="expiry">最早到期</option>
              </select>
              <button className="ghost" title="刷新连接状态" aria-label="刷新连接状态" disabled={reading || organizing !== null} onClick={() => setRefresh(n => n + 1)}><SymbolIcon name="refresh" /></button>
            </div>
            <div className="connection-filters">
              <button aria-pressed={filter==="issues"} className="ghost" onClick={()=>show(filter==="issues" ? "current" : "issues")}>待处理（{issues}）</button>
              {notices.size>0 && filter!=="attention" && <button className="ghost" onClick={()=>show("attention")}>用量提醒（{notices.size}）</button>}
              {(query || filter!=="current" || sorting!=="default") && <button className="ghost" onClick={()=>show("current")}>清除筛选</button>}
              <small>找到 {matches.length} / {connections.length} 份连接</small>
              <button className="ghost watch-trigger" aria-label="用量管家" onClick={()=>watch.show(true)}
                title={watch.pending[0] ? watch.pending[0].row.name + " · " + watch.pending[0].title : "设置额度和到期提醒"}>
                用量管家{watch.pending.length > 0 && <span role="status" aria-label={watch.pending.length + " 条未读提醒"}>{watch.pending.length}</span>}
              </button>
              {connections.length > 1 && <button className="ghost" disabled={!registry.budgets} onClick={()=>setBatch(true)}>批量保护</button>}
              <FindAppReceipt connections={connections} endpoint={endpoint} onOpen={(row, request) => setEditing({id: row.id, name: row.name, request, section: 3})} />
            </div>
            {organizing === "archive" && <p role="status">正在保存归档状态… <button className="ghost" onClick={stopOrganization}>停止等待</button></p>}
            {organizeError && <p role="alert">{organizeError}{organizeUnknown && <button className="ghost" disabled={reading} onClick={() => { resetGatewayAccess(); setRefresh(n => n + 1); }}>重新读取列表</button>}</p>}
            {filter==="attention" && !registry.budgets ? <p role="status">暂时无法读取用量提醒，请刷新连接状态。</p> :
              !matches.length && <p className="empty-state">{filter==="attention" && !query.trim() ? "当前没有触发用量提醒的已授权应用。" : "没有符合条件的应用。可更换关键词或查看全部连接。"}</p>}
            <ul className="client-registry">{matches.map(row =>
              <ConnectionRow key={row.id} row={row} signal={signals.get(row.id)!} notice={notices.get(row.id)}
                number={duplicateNames.has(row.name) ? duplicatePrefixes.has(row.id.slice(0,8)) ? row.id : row.id.slice(0,8) : undefined}
                last={lastFor(row.id)} budget={registry.budgets?.[row.id]}
                today={calendar ? today.get(row.id) ?? null : undefined} month={calendar ? month.get(row.id) ?? null : undefined}
                onRename={()=>{if (organizationRequest.current || unknownOrganization.current || error) return; setRenaming(row);setDraftName(row.name);setOrganizeError("");}} onArchive={()=>void archive(row)}
                onOpen={budget => setEditing({
                  id: row.id, name: row.name, budget, request: lastFor(row.id)?.request_id,
                  section: budget ? 1 : clientStatus(row) !== "已授权" ? 0 : undefined,
                })}
              />)}</ul>
            <p className="muted registry-footnote">授权仅表示 Key 有效。今日按本机日期统计回执，限额按 UTC 重置。展开用量明细可核对差异。</p>
          </>}
      </>}
    </div>
    {draftStorageFailed && <p role="status">当前草稿暂未保存到本机。此窗口内可继续；关闭或重启前，请核对名称与限制值，并确认本机存储可用。</p>}
    {active && renaming && <Dialog label="修改应用名称" onClose={stopOrganization}><div className="modal-header"><h2>修改应用名称</h2></div><div className="modal-body">
      <p>连接编号 <code>{renaming.id}</code>。改名会保留原凭据、用量和限额。</p><label>新名称<input maxLength={80} value={draftName} disabled={savingName} onChange={e=>setDraftName(e.target.value)}/></label>
      {savingName && <p role="status">正在保存名称… 停止等待不会撤回已发送的更改。</p>}</div>
      <div className="modal-actions"><button onClick={stopOrganization}>{savingName ? "停止等待" : "取消"}</button><button className="button-primary" disabled={savingName||!draftName.trim()} onClick={()=>void rename()}>保存名称</button></div></Dialog>}
    {active && batch && registry && <BatchProfiles registry={registry} onRead={reconcile} onClose={()=>setBatch(false)}/>}
    {active && migration && <ConnectionMigration settings={sources.settings} onChanged={refreshAccess}
      onClose={() => { setMigration(false); refreshAccess(); }}
      onConnect={() => { setMigration(false); create(); }} />}
    {active && registry && editing && <ClientEditor key={editing.id} {...sources} registry={registry} receipt={lastFor(editing.id)} endpoint={endpoint} id={editing.id} initialName={editing.name} initialDraft={editing.draft} initialSection={editing.section} initialRequest={editing.request} openBudget={editing.budget}
      onKeepDraft={(name, draft, section) => setEditing({ ...editing, name, draft, section })} onDraftChanged={rememberDraft} onReconnect={reconnect} onRead={reconcile}
      onInspect={row => setEditing({id:row.id, name:row.name})} onClose={() => { setEditing(null); setRefresh(n => n + 1); }} onUpdate={updated => {
        updateConnection(updated);
        if (updated.kind !== "generic") void sources.onRefresh().catch(() => {});
      }} />}
  </section>;
}
