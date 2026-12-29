import { useWatch } from "./UsageWatch";
import { useEffect, useRef, useState } from "react";
import { AgentRow, AgentsPage, DisconnectPreview, GatewayPage, ProvidersPage, SettingsPage, fetchJson, postJson, supportsWiring } from "./api";
import { CopyBtn } from "./CopyButton";
import { ClientConnections } from "./ClientConnections";
import { SourceAttention, type SourceDestination } from "./SourceAttention";
import { Dialog } from "./Dialog";
import { AgentConfigModal } from "./AgentConfig";
import { CliConnectionGuide } from "./CliConnectionGuide";
import { TaskView } from "./TaskView";
import { FirstTask } from "./FirstTask";
import { Analytics } from "./Analytics";
import type { AnalyticsRange } from "./analytics-types";
import { agentStep, cliInstallations, cliPreparation, type AgentEntry, type AgentPrerequisite, type AgentTarget } from "./agent-flow";

function AgentStatus({ agent, unknown = false }: { agent: AgentRow; unknown?: boolean }) {
  const step = agentStep(agent, !unknown);
  return <span className={`badge ${step.tone}`}>{step.status}</span>;
}

function AgentEditor({ agent, models, providers, gateway, settings, configured, failed, loading, connectionBusy, preview, disconnectBusy, disconnectUnknown, reconnectPreview, onCancelDisconnect, onConfirmDisconnect, onReconcileDisconnect, onReconnect, onClose, onReload, onToggle, go, setErr, active, entry, refreshRevision, onPrerequisites }: {
  agent: AgentRow; models: string[]; providers: ProvidersPage | null; gateway: GatewayPage | null;
  settings: SettingsPage | null; configured: boolean; failed: boolean; loading: boolean; connectionBusy: boolean;
  preview: DisconnectPreview | null; disconnectBusy: boolean; onCancelDisconnect: () => void; onConfirmDisconnect: () => void;
  disconnectUnknown: boolean; reconnectPreview: boolean; onReconcileDisconnect: () => void; onReconnect: () => void;
  onClose: () => void; onReload: () => void; onToggle: (on: boolean) => void;
  go: (tab: "providers" | "proxy") => void; setErr: (message: string) => void;
  active: boolean; entry?: AgentEntry; refreshRevision: number; onPrerequisites?: (intent: AgentPrerequisite) => void;
}) {
  const [model, setModel] = useState(agent.model || "");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [showToken, setShowToken] = useState(false);
  const [view, setView] = useState<"connection" | "validation" | "manual" | "config">(entry && entry.target !== "connection" ? "validation" : "connection");
  const [visited, setVisited] = useState({ validation: Boolean(entry && entry.target !== "connection"), config: false });
  const [configBusy, setConfigBusy] = useState(false);
  const [validationBusy, setValidationBusy] = useState(false);
  const [checkingCli, setCheckingCli] = useState(false);
  const workspace = useRef<HTMLDivElement>(null);
  const resumeFocus = useRef<HTMLElement | null>(null);
  const resumePending = useRef(false);
  const pending = useRef(false);
  const manualTrigger = useRef<HTMLButtonElement>(null);
  const configTrigger = useRef<HTMLButtonElement>(null);
  const busy = saving || connectionBusy || configBusy || validationBusy || disconnectBusy || disconnectUnknown || checkingCli;
  const cli = cliPreparation(agent);
  const managedRepair = agent.access === "registered" && (!agent.wired || agent.drift === "port-changed" || agent.drift === "replaced");
  const simpleModel = agent.id === "opencode" || agent.id === "gemini";
  const canEditModel = simpleModel && configured && !failed && agent.wired && agent.drift === "clean";
  useEffect(() => { setModel(agent.model || ""); setSaved(false); }, [agent.model]);
  const enter = (next: typeof view) => {
    if (busy) return;
    setShowToken(false);
    if (next === "validation" || next === "config") setVisited(current => ({ ...current, [next]: true }));
    setView(next);
  };
  useEffect(() => {
    if (!entry) return;
    if (entry.target === "connection") setView("connection");
    else { setVisited(current => ({ ...current, validation: true })); setView("validation"); }
  }, [entry?.sequence]);
  useEffect(() => {
    if (!active || loading || failed || !resumePending.current) return;
    const previous = resumeFocus.current;
    const fallback = Array.from(workspace.current?.querySelectorAll<HTMLElement>("[data-validation-primary], button:not(:disabled)") || []).find(node => node.getClientRects().length > 0 && !node.matches(":disabled"));
    (previous?.isConnected && previous.getClientRects().length && !previous.matches(":disabled") ? previous : fallback)?.focus();
    resumePending.current = false;
  }, [active, loading, failed, refreshRevision]);
  const navigate = (tab: "providers" | "proxy") => {
    if (busy) return;
    if (tab === "providers" && onPrerequisites) {
      resumeFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      resumePending.current = true;
      onPrerequisites({ agentId: agent.id, agentName: agent.name, task: "validation" });
    } else go(tab);
  };
  const returnToConnection = (trigger: "manual" | "config") => {
    enter("connection");
    window.requestAnimationFrame(() => (trigger === "manual" ? manualTrigger : configTrigger).current?.focus());
  };
  const saveModel = async () => {
    if (pending.current || !canEditModel || !model) return;
    pending.current = true; setSaving(true); setSaved(false);
    try {
      await postJson(`/admin/agents/${agent.id}/model`, { model });
      setSaved(true); onReload();
    } catch (error) { setErr(`设置 ${agent.name} 模型失败：${error}`); }
    finally { pending.current = false; setSaving(false); }
  };
  const checkCli = async () => {
    if (pending.current || busy || failed) return;
    pending.current = true; setCheckingCli(true);
    try { await postJson(`/admin/agents/${agent.id}/discovery`, {}); onReload(); }
    catch { setErr(`暂时无法检测 ${agent.name} CLI 与版本，请重新读取本机状态后再试。`); }
    finally { pending.current = false; setCheckingCli(false); }
  };
  return <Dialog label={preview ? `预览${reconnectPreview ? "重新接入" : "断开"} ${agent.name}` : `编辑 ${agent.name}`} busy={busy} active={active} onClose={preview ? onCancelDisconnect : onClose} className="modal-wide agent-editor">
    <div className="modal-header"><h2>{preview ? `${reconnectPreview ? "重新接入" : "断开"} ${agent.name}` : `编辑 ${agent.name}`}</h2><AgentStatus agent={agent} unknown={failed} /></div>
    <div className="modal-body" ref={workspace}>
      {preview && <DisconnectView agent={agent} preview={preview} busy={disconnectBusy} unknown={disconnectUnknown} reconnect={reconnectPreview} onClose={onCancelDisconnect} onConfirm={onConfirmDisconnect} onReconcile={onReconcileDisconnect} />}
      <div className="task-workspace-nav task-workspace-pane" aria-label={`${agent.name} 编辑工作区`} hidden={Boolean(preview)}>
        <button className="ghost" aria-pressed={view !== "validation"} disabled={busy} onClick={() => enter("connection")}>连接与模型</button>
        <button className="ghost" aria-pressed={view === "validation"} disabled={busy} onClick={() => enter("validation")}>验证</button>
      </div>
      <section className="task-workspace-pane agent-editor-section" hidden={Boolean(preview) || view !== "connection"} aria-label={`${agent.name} 连接与模型`}>
        <p role="status">{cli.message}{agent.discovery?.version ? ` · ${agent.discovery.version}` : ""}</p>
        <div className="actions"><button className="ghost" disabled={busy || loading || failed} onClick={() => void checkCli()}>{checkingCli ? "本地检测中…" : "重新检测 CLI 与版本"}</button>{cliInstallations[agent.id] && <a href={cliInstallations[agent.id]} target="_blank" rel="noreferrer">{agent.name} 官方安装说明</a>}</div>
        <p className="muted">检测只在本机执行 --version，不调用模型、不改写接线。CLI 未就绪时仍可手动预配或预览断开。</p>
        <div className="section-head"><h3>连接与模型</h3>
          <button className={agent.wired ? "ghost" : "button-primary"} disabled={busy || loading || failed || !configured || !managedRepair && !agent.wired && agent.drift === "replaced"} onClick={() => managedRepair ? onReconnect() : onToggle(!agent.wired)}>{connectionBusy ? "处理中…" : managedRepair ? "预览移除并重新接入" : agent.wired ? "预览断开" : "连接到 aubridge"}</button>
        </div>
        <p className="muted">连接会将此 Agent 的请求指向本机网关；连接成功不代表文件工具任务已经通过。</p>
        {failed && <p className="alert error" role="alert">连接状态尚未确认，请重新读取后再操作。<button className="ghost" disabled={loading} onClick={onReload}>重新读取</button></p>}
        {agent.drift === "replaced" && <p className="alert">接线字段已被改写，请核对当前配置。断开前会预览受管字段的恢复操作。</p>}
        {managedRepair && <p className="alert">受管配置与当前连接不一致。先核对移除预览，再返回首页重新接入原连接；原限额和历史记录会保留。<button className="ghost" disabled={busy || loading} onClick={onReload}>重新读取连接状态</button></p>}
        {!managedRepair && !agent.wired && agent.drift && agent.drift !== "unwired" && <button className="ghost" disabled={busy || failed || !configured} onClick={() => onToggle(false)}>预览清理受管连接</button>}
        {agent.access !== "registered" && agent.drift === "port-changed" && <button className="ghost" disabled={busy || failed || !configured} onClick={() => onToggle(true)}>按当前网关重新连接</button>}
        {simpleModel ? <>
          <div className="field"><label htmlFor={`agent-model-${agent.id}`}>使用模型</label>
            <select id={`agent-model-${agent.id}`} aria-label={`${agent.name} 使用模型`} value={model} disabled={busy || loading || !canEditModel} onChange={event => { setModel(event.target.value); setSaved(false); }}>
              {!agent.model && <option value="" disabled>{agent.id === "opencode" ? "沿用 OpenCode 原默认" : "选择模型"}</option>}
              {agent.model && !models.includes(agent.model) && <option value={agent.model}>{agent.model}</option>}
              {models.map(value => <option key={value} value={value}>{value === "aubridge" ? "自动(aubridge)" : value}</option>)}
            </select>
          </div>
          <div className="row"><button className="ghost" disabled={busy || loading || !canEditModel || !model} onClick={() => void saveModel()}>{saving ? "保存中…" : "保存模型"}</button>{saved && <span role="status" className="muted">模型已保存，实际任务尚需验证</span>}</div>
          {agent.id === "gemini" && <p className="muted">保存后请重启已打开的 Gemini CLI 会话。</p>}
          {agent.id === "opencode" && agent.wired && agent.drift !== "replaced" && <button className="ghost" disabled={busy || failed || !configured} onClick={() => onToggle(true)}>同步模型目录</button>}
        </> : <>
          <p className="muted">当前模型：{failed ? "尚未确认" : agent.model === "aubridge" ? "自动(aubridge)" : agent.model || "尚未选择"}</p>
          <button ref={configTrigger} className="ghost" disabled={busy || failed || !configured} onClick={() => enter("config")}>编辑模型与参数</button>
        </>}
        {agent.launch_command && <p className="task-inline-command">启动命令：<code>{agent.launch_command}</code> <CopyBtn text={agent.launch_command} /></p>}
        {agent.hint && <p className="muted">{agent.hint}</p>}
        {agent.token === `aubridge-${agent.id}` && <button ref={manualTrigger} className="ghost" disabled={busy} onClick={() => enter("manual")}>手动接入信息</button>}
      </section>
      {visited.validation && <section className="task-workspace-pane" hidden={Boolean(preview) || view !== "validation"}>
        <FirstTask agent={agent} configured={configured} settings={settings} providers={providers} gateway={gateway} failed={failed} loading={loading} onReload={onReload} go={navigate} entry={entry} refreshRevision={refreshRevision} onBusyChange={setValidationBusy} />
      </section>}
      {visited.config && <section className="task-workspace-pane" hidden={Boolean(preview) || view !== "config"}>
        <AgentConfigModal agent={agent} models={models} embedded onBusyChange={setConfigBusy} setErr={setErr} onClose={() => returnToConnection("config")} onSaved={onReload} />
      </section>}
      {view === "manual" && !preview && <TaskView title={`${agent.name} 手动接入信息`} onBack={() => returnToConnection("manual")} busy={busy}>
        <p className="muted">只读查看此 Agent 的本地连接标识；此处不会改写客户端配置。</p>
        {agent.token === `aubridge-${agent.id}` && <div className="row"><code>{showToken ? agent.token : "••••••••"}</code><button className="ghost" aria-pressed={showToken} onClick={() => setShowToken(value => !value)}>{showToken ? "隐藏" : "显示"}</button><CopyBtn key={`${agent.id}:${agent.token}`} text={agent.token} id={`复制 ${agent.name} Agent token`} /></div>}
      </TaskView>}
    </div>
    {!preview && <div className="modal-actions"><button className="ghost" disabled={busy} onClick={onClose}>关闭</button></div>}
  </Dialog>;
}

function DisconnectView({ agent, preview, busy, unknown = false, reconnect = false, onClose, onConfirm, onReconcile }: {
  agent: AgentRow; preview: DisconnectPreview; busy: boolean; onClose: () => void; onConfirm: () => void;
  unknown?: boolean; reconnect?: boolean; onReconcile?: () => void;
}) {
  return <TaskView title={`预览${reconnect ? "重新接入" : "断开"} ${agent.name}`} busy={busy || unknown} onBack={onClose}>
    <p className="muted">{reconnect ? "确认后先移除以下受管配置，再返回首页为原连接重新接入。原连接的限额和历史保留，重新接入需要再次确认。" : "确认前，核对以下配置恢复操作。"}</p>
    {reconnect && agent.id === "codex" && <p className="alert">这会删除独立的 aubridge.config.toml，其中自定义模型和高级参数也会移除；重新接入会创建默认 profile。Codex 默认 config.toml 不变。</p>}
    {preview.changes.length ? <ul>{preview.changes.map(change => <li key={change.field}><code>{change.field}</code>{" "}{change.action === "restore" ? "恢复备份值" : change.action === "remove" ? "移除接线时添加的值" : "保留现值"}</li>)}</ul> : <p>没有受 aubridge 管理的字段。</p>}
    {preview.blocked && <p className="alert error">无法确认当前配置可安全移除。请先备份并手动核对被修改的字段，保留不认识的设置；取消后重新读取连接状态，再查看新的移除预览。</p>}
    {unknown && <p className="alert error" role="alert">尚未确认移除结果。请先读取当前配置核对，核对前不会重复提交。</p>}
    <div className="actions"><button className="ghost" disabled={busy || unknown} onClick={onClose}>取消</button>{unknown
      ? <button className="button-primary" disabled={busy} onClick={onReconcile}>{busy ? "核对中…" : "核对移除结果"}</button>
      : <button className="button-danger" disabled={busy || preview.blocked} onClick={onConfirm}>{busy ? "移除中…" : reconnect ? "确认移除，保留原连接" : "确认断开"}</button>}</div>
  </TaskView>;
}

// D57: cards are the entry point; selections and actions stay inside one Agent.
// Reads refresh status only. Opening an editor never applies settings or runs a test.
export function Agents({
  toolsOnly, setErr,
  connectionView = "home",
  go,
  active = true,
  refreshRevision = 0,
  onPrerequisites,
  onOpenSource,
  onOpenRequests,
  onBusyChange,
}: {
  toolsOnly: boolean; connectionView?: "home" | "manage"; setErr: (s: string) => void;
  go: (t: "agents" | "applications" | "tools" | "providers" | "models" | "usage" | "proxy" | "plugins") => void;
  active?: boolean; refreshRevision?: number; onPrerequisites?: (intent?: AgentPrerequisite, startAdding?: boolean) => void;
  onOpenSource: (destination: SourceDestination) => void;
  onOpenRequests?: (range: AnalyticsRange) => void;
  onBusyChange?: (busy: boolean) => void;
}) {
  const [data, setData] = useState<AgentsPage | null>(null);
  const [provs, setProvs] = useState<ProvidersPage | null>(null);
  const [costSettings, setCostSettings] = useState<SettingsPage | null>(null);
  const [gateway, setGateway] = useState<GatewayPage | null>(null);
  const [connectionFailed, setConnectionFailed] = useState(false);
  const [loading, setLoading] = useState(true);
  const loadGeneration = useRef(0);
  const loadRequest = useRef<AbortController | null>(null);
  const [readIssue, setReadIssue] = useState("");
  const [readRevision, setReadRevision] = useState<number | null>(null);
  const [entry, setEntry] = useState<AgentEntry>({ target: "connection", sequence: 0 });
  const [editingId, setEditingId] = useState<string | null>(null);
  const [usageView, setUsageView] = useState(false);
  const { focus: watchFocus } = useWatch();
  useEffect(() => {
    if (active && !toolsOnly && watchFocus) setUsageView(false);
  }, [watchFocus, active, toolsOnly]);
  const [usageVisited, setUsageVisited] = useState(false);
  const [usageRange, setUsageRange] = useState<AnalyticsRange | undefined>();
  const [usageEntry, setUsageEntry] = useState(0);
  const usageTrigger = useRef<HTMLButtonElement>(null);
  const appUsageTrigger = useRef<HTMLButtonElement>(null);
  const [appUsageEntry,setAppUsageEntry] = useState(false);
  const reportTrigger = useRef<HTMLElement | null>(null);
  const [connectionBusy, setConnectionBusy] = useState(false);
  const connectionPending = useRef(false);
  const [disconnect, setDisconnect] = useState<{ agent: AgentRow; preview: DisconnectPreview; reconnect: boolean; unknown: boolean } | null>(null);
  const [disconnectBusy, setDisconnectBusy] = useState(false);
  const disconnectPending = useRef(false);
  const [reconnectReady, setReconnectReady] = useState<string | null>(null);
  const [taskBusy, setTaskBusy] = useState(false);
  useEffect(() => {
    onBusyChange?.(taskBusy || connectionBusy || disconnectBusy || disconnect?.unknown === true);
    return () => onBusyChange?.(false);
  }, [taskBusy, connectionBusy, disconnectBusy, disconnect?.unknown, onBusyChange]);
  const openUsage = (range?: AnalyticsRange, apps = false) => {
    reportTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : usageTrigger.current;
    const scroll = reportTrigger.current?.closest(".app-main");
    setAppUsageEntry(apps); setUsageRange(range); setUsageEntry(current => current + 1); setUsageVisited(true); setUsageView(true);
    window.requestAnimationFrame(() => scroll?.scrollTo({top:0}));
  };
  const closeUsage = () => {
    setUsageView(false);
    window.requestAnimationFrame(() => (reportTrigger.current?.isConnected ? reportTrigger.current : appUsageEntry ? appUsageTrigger.current : usageTrigger.current)?.focus());
  };

  const load = async () => {
    if (!active) throw new DOMException("Inactive", "AbortError");
    const generation = ++loadGeneration.current;
    loadRequest.current?.abort();
    const request = new AbortController();
    loadRequest.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8_000)]);
    setLoading(true);
    try {
      const [agents, providers, gateway, settings] = await Promise.all([
        toolsOnly ? fetchJson<AgentsPage>("/admin/agents", { signal, cache: "no-store" }) : null,
        fetchJson<ProvidersPage>("/admin/providers?sample=0", { signal, cache: "no-store" }),
        fetchJson<GatewayPage>("/admin/gateway?limit=1", { signal, cache: "no-store" }),
        fetchJson<SettingsPage>("/admin/settings", { signal, cache: "no-store" }),
      ]);
      signal.throwIfAborted();
      if (generation !== loadGeneration.current || loadRequest.current !== request) throw new DOMException("Superseded", "AbortError");
      setReadRevision(refreshRevision);
      if (agents) setData(agents);
      setProvs(providers); setGateway(gateway); setCostSettings(settings);
      setConnectionFailed(false); setReadIssue("");
    } catch (error) {
      if (generation === loadGeneration.current && !request.signal.aborted) {
        setConnectionFailed(true);
        setReadIssue(signal.aborted ? "来源与连接状态读取超时，当前任务已保留。" : "暂时无法读取来源与连接状态，当前任务已保留。");
      }
      throw error;
    } finally {
      request.abort();
      if (loadRequest.current === request) { loadRequest.current = null; setLoading(false); }
    }
  };
  const refreshContext = () => { void load().catch(() => {}); };
  useEffect(() => {
    if (!active || usageView) return;
    refreshContext();
    const timer = window.setInterval(refreshContext, 20_000);
    return () => { window.clearInterval(timer); loadGeneration.current++; loadRequest.current?.abort(); loadRequest.current = null; };
  }, [setErr, active, refreshRevision, usageView, toolsOnly]);

  useEffect(() => { setUsageView(false); }, [toolsOnly, connectionView]);

  const agents: AgentRow[] = [
    ["claude-code", "Claude Code"], ["codex", "Codex"], ["opencode", "OpenCode"], ["gemini", "Gemini CLI"],
  ].map(([id, name]) => data?.agents?.find(agent => agent.id === id) || {
    id, name, wired: false, detected: false, drift: null, hint: null, model: null, token: null,
  });
  const manualOnly = (agent: AgentRow) => agent.access === "unavailable" || (data?.registered_only === true && agent.access !== "registered");
  const selected = agents.find(agent => agent.id === editingId);
  const editing = selected && !manualOnly(selected) ? selected : null;
  const manualAgent = selected && manualOnly(selected) ? selected : null;
  const confirmed = (id: string) => active && readRevision === refreshRevision && !connectionFailed && data?.agents?.some(agent => agent.id === id) === true;
  const models = data?.models || ["aubridge"];

  const toggle = async (a: AgentRow, on: boolean, reconnect = false) => {
    if (connectionPending.current || disconnectPending.current || disconnect?.unknown) return;
    connectionPending.current = true; setConnectionBusy(true);
    try {
      if (supportsWiring(a.id) && !on) {
        const preview = await fetchJson<DisconnectPreview>(`/admin/agents/${a.id}/disconnect-preview`, { signal: AbortSignal.timeout(8_000), cache: "no-store" });
        setDisconnect({ agent: a, preview, reconnect, unknown: false });
        return;
      }
      await postJson(`/admin/agents/${a.id}/enable`, { on });
      refreshContext();
    } catch (e) {
      setErr(`切换 ${a.name} 失败:${e}`);
    } finally { connectionPending.current = false; setConnectionBusy(false); }
  };

  const closeDisconnect = () => {
    if (!disconnectPending.current && !disconnect?.unknown) setDisconnect(null);
  };
  const finishDisconnect = (current: NonNullable<typeof disconnect>) => {
    setDisconnect(null);
    if (current.reconnect) {
      setEditingId(null);
      setReconnectReady(current.agent.name);
    }
    refreshContext();
  };
  const confirmDisconnect = async () => {
    if (!disconnect || disconnect.preview.blocked || disconnect.unknown || disconnectPending.current) return;
    disconnectPending.current = true; setDisconnectBusy(true);
    try {
      await postJson(`/admin/agents/${disconnect.agent.id}/enable`, { on: false, preview: disconnect.preview }, AbortSignal.timeout(15_000));
      finishDisconnect(disconnect);
    } catch {
      setDisconnect({ ...disconnect, unknown: true });
    } finally {
      disconnectPending.current = false; setDisconnectBusy(false);
    }
  };
  const reconcileDisconnect = async () => {
    if (!disconnect?.unknown || disconnectPending.current) return;
    disconnectPending.current = true; setDisconnectBusy(true);
    try {
      const fresh = await fetchJson<AgentsPage>("/admin/agents", { signal: AbortSignal.timeout(8_000), cache: "no-store" });
      const agent = fresh.agents?.find(item => item.id === disconnect.agent.id);
      if (!agent) throw new Error();
      if (!agent.wired && agent.drift === "unwired") {
        setData(fresh);
        finishDisconnect(disconnect);
      } else {
        const preview = await fetchJson<DisconnectPreview>(`/admin/agents/${agent.id}/disconnect-preview`, { signal: AbortSignal.timeout(8_000), cache: "no-store" });
        setData(fresh);
        setDisconnect({ ...disconnect, agent, preview, unknown: false });
      }
    } catch {
      setErr("仍无法确认移除结果，请再次核对当前配置。尚未重复提交。");
    } finally { disconnectPending.current = false; setDisconnectBusy(false); }
  };

  return (
    <div className="agents-page">
      <section className="task-workspace-pane" hidden={usageView}>
      {!toolsOnly && connectionView === "manage" && !usageView && !connectionFailed && provs && <SourceAttention data={provs} onOpen={onOpenSource} />}
      <div className="task-workspace-pane" hidden={toolsOnly}><ClientConnections active={active && !usageView && !toolsOnly} view={connectionView} onManage={() => go("applications")} onOpenSource={onOpenSource} onUsage={() => go("usage")} readFailed={connectionFailed} serving={connectionFailed ? undefined : gateway?.serving} onGateway={() => go("proxy")} onTools={agentId => {
        setEntry(current => ({ target: "connection", sequence: current.sequence + 1 }));
        setEditingId(agentId ?? null); go("tools");
      }} onTaskBusyChange={setTaskBusy} providers={connectionFailed ? null : provs?.providers ?? null} settings={connectionFailed ? null : costSettings} onSources={startAdding => onPrerequisites ? onPrerequisites(undefined, startAdding) : go("providers")} onRefresh={load}
        usageButtonRef={appUsageTrigger} onViewUsage={() => openUsage(undefined, true)}/></div>
      {connectionFailed && <p className="alert error" role="alert">{readIssue}<button className="ghost" disabled={loading} onClick={refreshContext}>重新读取</button></p>}
      {toolsOnly && <>
      <div className="page-heading"><h2>命令行工具</h2><button className="ghost" onClick={()=>go("agents")}>返回应用连接</button></div>
      {reconnectReady && <p className="alert" role="status">已移除 {reconnectReady} 的受管配置，原连接及记录保留。<button className="button-primary" disabled={connectionBusy || disconnectBusy || loading} onClick={() => { setReconnectReady(null); go("agents"); }}>返回首页继续重新接入</button></p>}
      {data?.registered_only && <p className="muted">已安装的工具可在应用首页确认代理。在这里可以核对配置、验证工具或预览断开。</p>}
      <div className="agent-grid">
        {agents.map(agent => {
          if (manualOnly(agent)) {
            return <article className="agent-card" key={agent.id}>
              <h3>{agent.name}</h3>
              <button className="ghost" disabled={!confirmed(agent.id) || !gateway?.endpoint} onClick={() => setEditingId(agent.id)}>查看手动配置</button>
              {(agent.wired || agent.drift && agent.drift !== "unwired") &&
                <button className="ghost" disabled={!confirmed(agent.id) || connectionBusy} onClick={() => void toggle(agent, false)}>预览断开受管配置</button>}
            </article>;
          }
          const step = agentStep(agent, confirmed(agent.id));
          const open = (target: AgentTarget) => { setEntry(current => ({ target, sequence: current.sequence + 1 })); setEditingId(agent.id); };
          return <article className="agent-card" key={agent.id}>
            <h3>{agent.name}</h3>
            <div className="agent-card-status"><AgentStatus agent={agent} unknown={!confirmed(agent.id)} /></div>
            <p className="agent-card-model muted">{!confirmed(agent.id) ? "模型尚未确认" : agent.model ? agent.model === "aubridge" ? "自动(aubridge)" : agent.model : agent.id === "opencode" ? "沿用原默认模型" : "尚未选择模型"}</p>
            <div className="agent-actions"><button className="ghost" aria-label={`${agent.name}：连接与配置`} disabled={!confirmed(agent.id)} onClick={() => open("connection")}>连接与配置</button><button className="button-primary" aria-label={`${agent.name}：${step.action}`} onClick={() => step.refresh ? refreshContext() : open(step.target)}>{step.action}</button></div>
          </article>;
        })}
      </div>
      </>}
      {!toolsOnly && connectionView === "manage" && <div className="home-reports">
      <button ref={usageTrigger} className="ghost" onClick={() => openUsage()}>查看完整使用统计</button>
      </div>}
      </section>
      {usageVisited && <section className="task-workspace-pane" hidden={!usageView}>
        <Analytics active={active && usageView} key={appUsageEntry ? usageEntry : "report"} applicationsToday={appUsageEntry} initialRange={usageRange} entryKey={usageEntry}
          backLabel={appUsageEntry ? "返回应用连接" : "返回应用概览"} onOpenRequests={onOpenRequests} onBack={closeUsage} />
      </section>}
      {active && toolsOnly && manualAgent && gateway && !disconnect && <CliConnectionGuide agent={manualAgent} endpoint={gateway.endpoint} onClose={() => setEditingId(null)} />}
      {!editing && disconnect && <Dialog label={`断开 ${disconnect.agent.name}`} active={active && toolsOnly} busy={disconnectBusy || disconnect.unknown} onClose={closeDisconnect}>
        <DisconnectView agent={disconnect.agent} preview={disconnect.preview} busy={disconnectBusy} unknown={disconnect.unknown} reconnect={disconnect.reconnect} onClose={closeDisconnect} onConfirm={confirmDisconnect} onReconcile={reconcileDisconnect} />
      </Dialog>}
      {editing && <AgentEditor key={editing.id}
        agent={editing} models={models} providers={provs} gateway={gateway} settings={costSettings}
        configured={data?.configured === true && data.agents?.some(agent => agent.id === editing.id) === true}
        failed={!confirmed(editing.id)} loading={loading} connectionBusy={connectionBusy}
        preview={disconnect?.agent.id === editing.id ? disconnect.preview : null} disconnectBusy={disconnectBusy}
        disconnectUnknown={disconnect?.unknown === true} reconnectPreview={disconnect?.reconnect === true}
        onCancelDisconnect={closeDisconnect} onConfirmDisconnect={confirmDisconnect} onReconcileDisconnect={reconcileDisconnect}
        onReconnect={() => void toggle(editing, false, true)}
        onClose={() => setEditingId(null)} onReload={refreshContext} onToggle={on => void toggle(editing, on)}
        go={go} setErr={setErr} active={active && toolsOnly} entry={entry} refreshRevision={refreshRevision} onPrerequisites={onPrerequisites} />}
    </div>
  );
}

