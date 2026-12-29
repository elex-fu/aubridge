import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { fetchJson, postJson, type CostSettings, type HealthProvider, type ModelGroupPreview } from "./api";
import type { Connection, Registry } from "./ClientConnections";
import { appSignal, currentReceipt } from "./ConnectionHome";
import { clientStatus } from "./client-access";
import { readHistory } from "./ClientReceipts";
import { CostIntentEditor } from "./CostIntent";
import { RoutePreviewResult } from "./Models";
import { CopyBtn } from "./CopyButton";
import { diagnoseReceipt, type Finding } from "./receipt-diagnosis";
import { fmtRouteReason, fmtTime } from "./format";
import { sourceName } from "./SourcePicker";
import { SymbolIcon } from "./Symbol";
import { newApplicationTask, parseTask, serializeTask, taskReceipt, taskStorageKey, validInstalledApplications,
  type ApplicationTask, type InstalledApplication } from "./application-task";
import "./ApplicationHome.css";

export type ApplicationHomeProps = {
  active: boolean; registry: Registry | null; endpoint: string; readFailed: boolean; reading: boolean;
  serving?: boolean; providers: HealthProvider[] | null; settings: CostSettings | null;
  onRefresh: () => Promise<Registry>; onSources: (add?: boolean) => void;
  onOpenSource: (target: { id: string; section: "manage" | "quota" }) => void;
  onTools: (agentId?: string) => void; onManage: () => void; onUsage: () => void; onGateway: () => void;
  onBusyChange?: (busy: boolean) => void;
  onOpen: (row: Connection, section?: number, request?: string) => void; onCreateGeneric: () => void;
  manualDraftName?: string; onResumeManual?: () => void;
};

type Recovery = { finding: Finding; action: "resume" | "reconnect" | "connection" | "budget" | "source" | "scope" | "gateway" | "receipt" | "tools";
  label: string; source?: string; request?: string; canObserve?: boolean; previousFailure?: Finding };
const changes: Record<string, string> = {
  "claude-code": "将 Claude Code 的服务地址和专属凭据指向本机网关，保留其他设置。",
  codex: "创建独立的 aubridge 配置，不改变 Codex 默认配置。之后使用下方启动命令进入代理会话。",
  opencode: "添加 aubridge 服务商，并把默认模型设为 aubridge/aubridge。",
  gemini: "更新 Gemini CLI 的登录方式、模型和本机地址，并保存专属凭据。",
};
const reviewReasons: Record<string, string> = {
  config_target_unsafe: "无法安全更新应用配置，请先核对配置文件的位置与权限。",
  config_unreadable: "应用配置暂不可读取，请核对文件权限后重新检测。",
  config_drifted: "受管配置与当前文件不一致，请先核对配置变化。",
  credential_mismatch: "配置中的凭据与登记不一致，需要核对现有连接。",
  pending_conflict: "检测到尚未完成的连接操作，请核对现有配置与登记。",
  connection_paused: "这份连接已暂停，可恢复原连接而不用重建。",
  connection_expired: "原连接已到期，请核对原连接并恢复授权。",
  connection_disabled: "原连接已停用，请核对原连接后继续。",
  connection_archived: "这份连接已归档，可在原连接中查看配置与消息。",
};
const connectionErrors: Record<string, string> = {
  "agent-preview-changed": "连接条件发生变化，已停止配置。请重新核对预览。",
  "agent-config-conflict": "配置存在冲突，请核对现有设置。",
  "agent-no-route": "当前没有可供这个应用调用的模型，请检查来源与使用范围。",
  "gateway-paused": "网关已暂停，请先恢复接收消息。",
  "cost-intent-required": "请先选择允许使用的来源范围。",
  "cost-policy-invalid": "来源授权需要核对，请先检查费用范围。",
};
const hasCredential = (p: HealthProvider) => p.ready || p.source_health?.credential.present || p.source_health?.credential.required === false;
const readySource = (p: HealthProvider) => (p.source_health?.credential.usable ?? p.ready) && !p.paused && !p.routing_disabled;
const sameTask = (a: ApplicationTask | null, b: ApplicationTask) => a?.id === b.id;
const managedKind = (kind: string) => ["claude-code", "codex", "opencode", "gemini"].includes(kind) ? kind : undefined;

function TaskCard({ title, step, children, onPause, onEnd, busy }: { title: string; step: string; children: ReactNode; onPause: () => void; onEnd?: () => void; busy: boolean }) {
  return <section className="application-task" aria-label={title}>
    <div className="application-task-head"><span>{title}</span><span>{step}</span></div>
    {children}
    <div className="application-task-exit">{onEnd && <><small>结束只清除本次进度，已有连接会保留</small><button className="ghost" disabled={busy} onClick={onEnd}>结束本次任务</button></>}<button className="ghost" disabled={busy} onClick={onPause}>稍后继续</button></div>
  </section>;
}

export function ApplicationHome(props: ApplicationHomeProps) {
  const { active, registry, endpoint, readFailed, reading, serving, providers, settings, onRefresh, onSources,
    onOpenSource, onTools, onManage, onUsage, onGateway, onOpen, onCreateGeneric, manualDraftName, onResumeManual, onBusyChange } = props;
  const [task, setTask] = useState<ApplicationTask | null>(null);
  const taskRef = useRef<ApplicationTask | null>(null);
  const storageKey = useRef("");
  const migratedKey = useRef("");
  const [storageIssue, setStorageIssue] = useState("");
  const [agents, setAgents] = useState<InstalledApplication[] | null>(null);
  const [scanState, setScanState] = useState<"loading" | "ready" | "error">("loading");
  const scanRequest = useRef<AbortController | null>(null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [costBusy, setCostBusy] = useState(false);
  const [editingCost, setEditingCost] = useState(false);
  const [refreshingCost, setRefreshingCost] = useState(false);
  const [routeRevision, setRouteRevision] = useState(0);
  const [routeState, setRouteState] = useState<{ scope: string; available: boolean | null }>({ scope: "", available: null });
  const operation = useRef<AbortController | null>(null);
  const [issue, setIssue] = useState("");
  const [recovery, setRecovery] = useState<Recovery | null>(null);
  const [checking, setChecking] = useState(false);
  const diagnosisRequest = useRef<AbortController | null>(null);
  const baselineRequest = useRef<AbortController | null>(null);
  const [observeRevision, setObserveRevision] = useState(0);
  const [receiptState, setReceiptState] = useState<"waiting" | "reading" | "error">("waiting");
  useEffect(() => {
    onBusyChange?.(active && (busy || costBusy || refreshingCost));
    return () => onBusyChange?.(false);
  }, [active, busy, costBusy, refreshingCost, onBusyChange]);

  const save = useCallback((next: ApplicationTask | null) => {
    taskRef.current = next; setTask(next);
    if (!storageKey.current) return;
    try {
      if (next) localStorage.setItem(storageKey.current, serializeTask(next));
      else localStorage.removeItem(storageKey.current);
      setStorageIssue("");
    } catch { setStorageIssue("当前无法在本机保存进度。保持此窗口打开可继续，关闭应用后需重新核对连接。"); }
  }, []);
  const updateTask = useCallback((current: ApplicationTask, change: Partial<ApplicationTask>) => {
    if (sameTask(taskRef.current, current)) save({ ...taskRef.current!, ...change });
  }, [save]);

  useEffect(() => {
    if (!endpoint) return;
    try {
      const key = taskStorageKey(endpoint);
      const changedAddress = registry?.address_change;
      const oldKey = changedAddress && taskStorageKey(changedAddress.current.replace(/\/v1\/?$/, "")) === key
        ? taskStorageKey(changedAddress.previous.replace(/\/v1\/?$/, "")) : null;
      const newScope = storageKey.current !== key;
      const mayMigrate = oldKey && oldKey !== key && migratedKey.current !== key + oldKey;
      if (!newScope && (taskRef.current || !mayMigrate)) return;
      storageKey.current = key;
      let stored = localStorage.getItem(key);
      let migrating = false;
      if (!stored && mayMigrate) {
        stored = localStorage.getItem(oldKey); migrating = !!stored;
        migratedKey.current = key + oldKey;
      }
      const next = stored ? parseTask(stored) : null;
      if (stored && !next) setStorageIssue("已忽略无法读取的旧进度。现有应用连接仍保留，可从“我的应用”继续。");
      else setStorageIssue("");
      // A preview is intentionally not persisted; it must be read and confirmed again.
      const restored = next?.phase === "confirm" ? { ...next, phase: "prepare" as const } : next;
      if (migrating && restored && oldKey) {
        localStorage.setItem(key, serializeTask(restored)); localStorage.removeItem(oldKey);
      }
      taskRef.current = restored; setTask(restored); setPreviewId(null); setIssue(""); setRecovery(null);
    } catch { setStorageIssue("当前无法读取本机进度。请在“我的应用”核对已有连接，避免重复创建。"); }
  }, [endpoint, registry?.address_change?.current, registry?.address_change?.previous]);

  const scan = useCallback(async () => {
    scanRequest.current?.abort();
    const request = new AbortController(); scanRequest.current = request; setScanState("loading");
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    try {
      const data = await fetchJson<unknown>("/admin/agents/installed", { signal, cache: "no-store" });
      signal.throwIfAborted();
      if (scanRequest.current !== request) throw new DOMException("Superseded", "AbortError");
      const next = validInstalledApplications(data);
      setAgents(next); setScanState("ready"); return next;
    } catch (error) {
      if (scanRequest.current === request && !request.signal.aborted) setScanState("error");
      throw error;
    } finally { if (scanRequest.current === request) scanRequest.current = null; }
  }, []);
  useEffect(() => {
    if (!active || !endpoint) return;
    void scan().catch(() => {});
    return () => { scanRequest.current?.abort(); scanRequest.current = null; };
  }, [active, endpoint, scan]);
  useEffect(() => {
    if (active) return;
    diagnosisRequest.current?.abort(); diagnosisRequest.current = null; setChecking(false);
    baselineRequest.current?.abort(); baselineRequest.current = null;
    if (operation.current) {
      operation.current.abort(); operation.current = null; setBusy(false);
      const current = taskRef.current;
      if (current?.operation === "pending") save({ ...current, operation: "unknown" });
    }
  }, [active, save]);
  useEffect(() => () => {
    scanRequest.current?.abort(); operation.current?.abort(); diagnosisRequest.current?.abort(); baselineRequest.current?.abort();
  }, []);

  const selected = agents?.find(agent => agent.id === task?.agentId);
  const connection = registry?.connections.find(row => row.id === task?.clientId);
  const authorized = !!settings?.cost_intent && !settings.cost_policy_issue;
  const availableSources = providers?.filter(readySource) ?? [];
  // A pending first connection can have an ID before it is registered. Only an
  // existing, usable registry row may scope the route preflight to that ID.
  const routeConnection = registry?.connections.find(row => row.id === selected?.connection_id && !row.archived && clientStatus(row) === "已授权");
  const routeScope = JSON.stringify([active, task?.id, task?.agentId, routeRevision, routeConnection?.id, routeConnection?.revision,
    settings?.cost_intent, settings?.cost_policy_issue, settings?.subscription_authorizations, serving,
    providers?.map(provider => [provider.id, provider.ready, provider.paused, provider.routing_disabled,
      provider.source_health?.credential.usable, provider.source_health?.cost.connection_identity])]);
  const routeScopeRef = useRef(routeScope);
  routeScopeRef.current = routeScope;
  const routeReady = routeState.scope === routeScope ? routeState.available : null;
  const receiveRouteReady = useCallback((available: boolean | null) => {
    if (routeScopeRef.current === routeScope) setRouteState({ scope: routeScope, available });
  }, [routeScope]);
  useEffect(() => {
    setPreviewId(null);
    const current = taskRef.current;
    if (current?.phase === "confirm" && current.operation === "idle") updateTask(current, { phase: "prepare" });
  }, [routeScope, updateTask]);
  const ready = active && serving === true && authorized && availableSources.length > 0 && !readFailed && !!registry
    && routeReady === true && !editingCost && !refreshingCost;
  const locked = busy || costBusy || checking || refreshingCost;

  async function refreshAfterCost(reconciled = false) {
    const current = taskRef.current;
    setPreviewId(null); setRouteRevision(value => value + 1); setRefreshingCost(true); setIssue("");
    if (current?.phase === "confirm") updateTask(current, { phase: "prepare" });
    try {
      await onRefresh();
      await scan();
      if (current && sameTask(taskRef.current, current)) setEditingCost(false);
    } catch {
      setIssue(reconciled ? "费用选择已核对，其他连接状态仍需重新读取。" : "费用选择已保存，其他连接状态仍需重新读取。");
    } finally { setRefreshingCost(false); }
  }
  function editCost() {
    if (locked) return;
    setEditingCost(true); setPreviewId(null); setRouteRevision(value => value + 1);
    const current = taskRef.current;
    if (current?.phase === "confirm") updateTask(current, { phase: "prepare" });
  }

  async function reconcile(current = taskRef.current) {
    if (!current || operation.current || diagnosisRequest.current) return;
    setChecking(true); setIssue("");
    try {
      const [found, fresh] = await Promise.all([scan(), onRefresh()]);
      if (!sameTask(taskRef.current, current)) return;
      const agent = found.find(item => item.id === current.agentId);
      const row = fresh.connections.find(item => item.id === (agent?.connection_id ?? current.clientId));
      if (agent?.review_reason?.startsWith("connection_") && row) {
        updateTask(current, { kind: "recover", phase: "recovery", operation: "idle", clientId: row.id, clientRevision: row.revision });
        setRecovery(null);
      } else if (current.agentId && agent?.status === "connected" && row && clientStatus(row) === "已授权") {
        updateTask(current, { phase: "verify", operation: "idle", clientId: row.id, clientRevision: row.revision,
          after: Math.max(current.after, row.rotated_at ?? 0) });
      } else if (!current.agentId && row && clientStatus(row) === "已授权") {
        updateTask(current, { phase: "recovery", operation: "idle", clientRevision: row.revision });
      } else {
        updateTask(current, { phase: current.kind === "recover" ? "recovery" : "prepare", operation: "idle",
          ...(row ? { clientId: row.id, clientRevision: row.revision } : {}) });
        setIssue(agent?.status === "review" ? "现有配置需要核对，尚未重新写入。" : "已重新读取当前状态。请核对下面的内容后继续。");
      }
      setPreviewId(null);
    } catch { setIssue("暂时无法核对操作是否完成，请重新读取。不会重复提交连接。"); }
    finally { setChecking(false); }
  }

  function begin() {
    setIssue(""); setRecovery(null);
    if (taskRef.current) save({ ...taskRef.current, paused: false });
    else save(newApplicationTask("connect"));
  }
  async function beginForConnection(row: Connection, kind: "connect" | "recover", agent?: InstalledApplication) {
    if (baselineRequest.current || locked) return;
    const previous = taskRef.current;
    const request = new AbortController(); baselineRequest.current = request; setChecking(true); setIssue("");
    try {
      const history = await readHistory(row.id, request.signal);
      request.signal.throwIfAborted();
      if (taskRef.current?.id !== previous?.id) return;
      const next = previous ?? newApplicationTask(kind);
      save({ ...next, kind, name: agent?.name ?? row.name, clientId: row.id, clientRevision: row.revision,
        agentId: agent?.id ?? managedKind(row.kind), phase: kind === "recover" ? "recovery" : "verify",
        after: Math.max(Math.floor(Date.now() / 1000), row.rotated_at ?? 0), baselineIds: history.requests.map(item => item.request_id!).slice(0, 100),
        failedRequest: undefined, completedRequest: undefined, operation: "idle", paused: false });
      setRecovery(null); setPreviewId(null);
    } catch { if (!request.signal.aborted) setIssue("暂时无法读取这份连接的观察起点。请重新读取后继续，已有连接不会改变。"); }
    finally { if (baselineRequest.current === request) { baselineRequest.current = null; setChecking(false); } }
  }
  function choose(agent: InstalledApplication) {
    if (!active || locked || baselineRequest.current) return;
    const next = taskRef.current ?? newApplicationTask("connect");
    const row = registry?.connections.find(item => item.id === agent.connection_id);
    const recoverAccess = agent.status === "review" && agent.review_reason?.startsWith("connection_") && row;
    if (row && (recoverAccess || agent.status === "connected")) { void beginForConnection(row, recoverAccess ? "recover" : "connect", agent); return; }
    save({ ...next, agentId: agent.id, name: agent.name, clientId: agent.connection_id ?? undefined,
      clientRevision: row?.revision, kind: "connect", phase: "prepare",
      operation: "idle", after: Math.max(Math.floor(Date.now() / 1000), row?.rotated_at ?? 0),
      baselineIds: [], failedRequest: undefined, completedRequest: undefined, paused: false });
    setPreviewId(null); setEditingCost(false); setIssue(""); setRecovery(null);
  }
  async function preview() {
    const current = taskRef.current;
    if (!current?.agentId || !ready || locked) return;
    setChecking(true); setIssue("");
    try {
      const found = (await scan()).find(item => item.id === current.agentId);
      if (!sameTask(taskRef.current, current)) return;
      if (!found) throw new Error();
      if (found.status === "connected") {
        if (!found.connection_id) throw new Error();
        const history = await readHistory(found.connection_id, AbortSignal.timeout(8000));
        updateTask(current, { clientId: found.connection_id, phase: "verify", operation: "idle", after: Math.floor(Date.now() / 1000),
          baselineIds: history.requests.map(item => item.request_id!).slice(0, 100) });
        void onRefresh().catch(() => {});
      } else if (found.status === "review" || !found.preview_id) {
        setIssue("现有配置需要核对，不能直接覆盖。请先查看工具配置。");
      } else { setPreviewId(found.preview_id); updateTask(current, { phase: "confirm" }); }
    } catch { setIssue("未能取得当前配置预览，请重新检测。"); }
    finally { setChecking(false); }
  }

  async function connect() {
    const current = taskRef.current;
    if (!current?.agentId || !previewId || current.operation !== "idle" || operation.current || !ready || locked) return;
    const request = new AbortController(); operation.current = request; setBusy(true); setIssue("");
    let submitted = false;
    try {
      const found = (await scan()).find(item => item.id === current.agentId);
      request.signal.throwIfAborted();
      if (!found || found.preview_id !== previewId || found.status === "review" || found.status === "connected") {
        setPreviewId(null); updateTask(current, { phase: "prepare" });
        setIssue("连接条件已变化，请重新核对配置预览。"); return;
      }
      let baselineIds: string[] = [];
      if (found.connection_id) {
        const history = await readHistory(found.connection_id, request.signal);
        baselineIds = history.requests.map(row => row.request_id!).slice(0, 100);
      }
      const after = Math.floor(Date.now() / 1000);
      updateTask(current, { operation: "pending", after, baselineIds, clientId: found.connection_id ?? undefined });
      submitted = true;
      const result = await postJson<InstalledApplication>(`/admin/agents/${encodeURIComponent(found.id)}/connect`, {
        confirmed: true, preview_id: previewId,
      }, AbortSignal.any([request.signal, AbortSignal.timeout(15000)]));
      request.signal.throwIfAborted();
      if (result.id !== found.id || result.status !== "connected" || !result.connection_id) throw new Error();
      setAgents(items => items?.map(item => item.id === result.id ? result : item) ?? [result]);
      updateTask(current, { phase: "verify", operation: "idle", clientId: result.connection_id, after, baselineIds });
      setPreviewId(null);
      void onRefresh().catch(() => {});
    } catch (error) {
      if (operation.current !== request || !sameTask(taskRef.current, current)) return;
      const code = error instanceof Error ? error.message : "";
      updateTask(current, { operation: submitted ? "unknown" : "idle" });
      setIssue(submitted ? (connectionErrors[code] ?? "未能确认配置结果。先重新检测已完成的步骤，避免重复创建连接。") : "配置前的核对未完成，尚未提交配置。请重新读取后再试。");
    } finally { if (operation.current === request) { operation.current = null; setBusy(false); } }
  }

  function startRecovery(row: Connection) {
    if (taskRef.current && !taskRef.current.paused) return;
    if (taskRef.current) { save({ ...taskRef.current, paused: false }); return; }
    void beginForConnection(row, "recover");
  }
  async function diagnose() {
    const current = taskRef.current;
    if (!current?.clientId || diagnosisRequest.current || operation.current) return;
    const request = new AbortController(); diagnosisRequest.current = request; setChecking(true); setIssue(""); setRecovery(null);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(12000)]);
    try {
      const data = await fetchJson<Registry>("/admin/client-connections", { signal, cache: "no-store" });
      const row = data.connections.find(item => item.id === current.clientId);
      if (!row) throw new Error();
      const agentId = managedKind(row.kind);
      const found = agentId ? (await scan()).find(item => item.id === agentId) : undefined;
      signal.throwIfAborted();
      const localIssue = agentId ? inspectManagedRecovery(row, found) : undefined;
      const result = localIssue ?? await inspectRecovery(row, data, providers, signal);
      signal.throwIfAborted();
      if (diagnosisRequest.current !== request || !sameTask(taskRef.current, current)) return;
      setRecovery(result);
      updateTask(current, { agentId, clientRevision: row.revision, operation: "idle",
        after: Math.max(current.after, row.rotated_at ?? 0) });
      void onRefresh().catch(() => {});
    } catch { if (!request.signal.aborted) setIssue("本机核对未完成，暂时不能确认故障原因。请重新检查，保留原连接。"); }
    finally { if (diagnosisRequest.current === request) { diagnosisRequest.current = null; setChecking(false); } }
  }
  useEffect(() => {
    if (active && task && !task.paused && task.phase === "recovery" && task.operation === "idle" && !recovery && !checking && !issue)
      void diagnose();
  }, [active, task?.id, task?.phase, task?.paused, task?.operation]);

  async function resumeConnection() {
    const current = taskRef.current;
    if (!active || readFailed || !current?.clientId || !connection || current.operation !== "idle" || locked || operation.current) return;
    const request = new AbortController(); operation.current = request; setBusy(true); setIssue("");
    let submitted = false;
    try {
      const history = await readHistory(current.clientId, request.signal);
      request.signal.throwIfAborted();
      updateTask(current, { operation: "pending", after: Math.floor(Date.now() / 1000), baselineIds: history.requests.map(item => item.request_id!).slice(0, 100) });
      submitted = true;
      const result = await postJson<{ connection: Connection }>(`/admin/client-connections/${encodeURIComponent(current.clientId)}/pause`, {
        expected_revision: connection.revision, paused: false,
      }, AbortSignal.any([request.signal, AbortSignal.timeout(12000)]));
      request.signal.throwIfAborted();
      if (result.connection?.id !== current.clientId || clientStatus(result.connection) !== "已授权") throw new Error();
      updateTask(current, { operation: "idle", phase: managedKind(connection.kind) ? "recovery" : "verify", clientRevision: result.connection.revision });
      setRecovery(null); void onRefresh().catch(() => {});
    } catch {
      if (operation.current === request) {
        updateTask(current, { operation: submitted ? "unknown" : "idle" });
        setIssue(submitted ? "未能确认恢复结果。请先重新读取当前连接状态，不要重复提交。" : "未能读取观察起点，尚未提交恢复操作。请重新读取后继续。");
      }
    } finally { if (operation.current === request) { operation.current = null; setBusy(false); } }
  }
  function recoveryAction() {
    if (!recovery || !connection) return;
    if (recovery.action === "resume") { void resumeConnection(); return; }
    if (recovery.action === "reconnect" && taskRef.current) {
      updateTask(taskRef.current, { phase: "prepare", agentId: managedKind(connection.kind) }); setRecovery(null); setPreviewId(null);
    } else if (recovery.action === "gateway") onGateway();
    else if (recovery.action === "source" && recovery.source) onOpenSource({ id: recovery.source, section: "manage" });
    else if (recovery.action === "source") onSources(false);
    else if (recovery.action === "tools") { setRecovery(null); onTools(taskRef.current?.agentId ?? managedKind(connection.kind)); }
    else {
      if (recovery.action === "connection" && (connection.archived || ["已停用", "已到期"].includes(clientStatus(connection)))) save(null);
      onOpen(connection, recovery.action === "budget" ? 1 : recovery.action === "scope" ? 2 : recovery.action === "receipt" ? 3 : 0, recovery.request);
    }
  }

  useEffect(() => {
    if (!active || !task || task.paused || task.phase !== "verify" || task.operation !== "idle" || !task.clientId) return;
    if (readFailed || !connection || clientStatus(connection) !== "已授权" || task.agentId &&
      (scanState !== "ready" || selected?.status !== "connected" || selected.connection_id !== task.clientId)) { setReceiptState("error"); return; }
    const current = { ...task, after: Math.max(task.after, connection.rotated_at ?? 0) };
    const request = new AbortController(); let timer: number | undefined;
    async function observe() {
      if (request.signal.aborted || !sameTask(taskRef.current, current)) return;
      if (document.hidden) { timer = window.setTimeout(observe, 3000); return; }
      setReceiptState("reading");
      try {
        const history = await readHistory(current.clientId!, request.signal);
        if (request.signal.aborted || !sameTask(taskRef.current, current)) return;
        const fresh = taskReceipt(current, history.requests);
        setReceiptState("waiting");
        if (fresh?.outcome === "ok") {
          updateTask(current, { phase: "done", completedRequest: fresh.request_id!, failedRequest: undefined });
          void onRefresh().catch(() => {}); return;
        }
        if (fresh) updateTask(current, { failedRequest: fresh.request_id! });
      } catch { if (!request.signal.aborted) setReceiptState("error"); }
      if (!request.signal.aborted) timer = window.setTimeout(observe, 3000);
    }
    void observe();
    return () => { request.abort(); window.clearTimeout(timer); };
  }, [active, task?.id, task?.clientId, task?.phase, task?.paused, task?.operation, task?.after, observeRevision,
    readFailed, connection?.id, connection?.revision, connection?.paused, connection?.disabled_at, connection?.expires_at,
    selected?.status, selected?.connection_id, scanState, updateTask]);

  const pause = () => {
    const current = taskRef.current;
    if (current && !locked) save(current.phase === "choose" && !current.agentId && !current.clientId ? null : { ...current, paused: true });
  };
  const end = () => { if (!locked && taskRef.current?.operation === "idle") { save(null); setIssue(""); setRecovery(null); } };
  const rows = registry?.connections ?? [];
  const lastFor = (row: Connection) => registry?.latest_receipts == null ? undefined : registry.latest_receipts[row.id] ?? null;
  const attention = rows.filter(row => !row.archived && ["limit", "failed", "expired"].includes(
    appSignal(row, lastFor(row), registry?.budgets?.[row.id], Math.floor(Date.now() / 1000)).kind));
  const recent = rows.filter(row => !row.archived && clientStatus(row) === "已授权" && lastFor(row))
    .sort((a, b) => (lastFor(b)?.ts ?? 0) - (lastFor(a)?.ts ?? 0)).slice(0, 4);
  const pending = rows.filter(row => !row.archived && clientStatus(row) === "已授权" && currentReceipt(row, lastFor(row)) === null);
  const usage = registry?.calendar_usage?.today;
  const calls = usage?.reduce((total, row) => total + row.requests, 0);
  const tokens = usage?.reduce((total, row) => total + (row.input ?? 0) + (row.output ?? 0), 0);
  const incompleteUsage = usage?.some(row => row.missing_tokens || row.input == null || row.output == null);
  const name = task?.name || "应用";
  const unknownOperation = task?.operation === "unknown";

  function content() {
    if (!task || task.paused) return <>
      <div className="application-home-intro"><div>
        <p className="application-status">{readFailed ? "连接状态待重新读取" : serving === false ? "本机网关已暂停" :
          task || manualDraftName ? "有未完成的任务可继续" : attention.length ? "有应用需要处理" : pending.length ? "有应用等待首次消息" : "直接回到常用应用使用"}</p>
        <h2>{rows.length ? "连接在后台，使用在原应用" : "你想在哪个应用里使用 AI？"}</h2>
        <p className="application-description">{rows.length ? "连接、用量保护和需要处理的事项，在这里管理。" : "自动寻找这台电脑上的应用，确认后完成连接。"}</p>
      </div><button className="button-primary" disabled={!endpoint || locked} onClick={begin}><SymbolIcon name="plus"/>{task ? "继续当前任务" : "连接应用"}</button></div>
      {task && <div className="application-resume"><div><strong>{task.kind === "recover" ? "继续恢复" : "继续连接"} {task.name || "应用"}</strong><p>{task.operation === "unknown" ? "上次操作结果待核对，先检查是否已完成。" : task.phase === "verify" ? "配置已保留，等待原应用的新消息。" : "已保留进度，可以从这里继续。"}</p></div><button className="ghost" onClick={begin}>继续 →</button></div>}
      {manualDraftName && onResumeManual && <div className="application-resume"><div><strong>继续连接 {manualDraftName}</strong><p>手工接入进度已保留。</p></div><button className="ghost" onClick={onResumeManual}>继续手工接入 →</button></div>}
      {serving === false && <div className="application-attention"><div><strong>恢复接收应用消息</strong><p>现有连接和 Key 会保留。</p></div><button className="button-primary" onClick={onGateway}>恢复接收消息</button></div>}
      {!task && attention[0] && <div className="application-attention"><div><strong>{attention[0].name} · {appSignal(attention[0], lastFor(attention[0]), registry?.budgets?.[attention[0].id], Math.floor(Date.now() / 1000)).label}</strong><p>{clientStatus(attention[0]) === "已到期" ? "原凭据已到期，先核对原连接与后续接入方式。" : "从当前连接继续处理，保留已有授权与记录。"}</p></div><button className="button-primary" disabled={locked} onClick={() => startRecovery(attention[0])}>恢复使用</button>{attention.length > 1 && <button className="ghost" onClick={onManage}>另有 {attention.length - 1} 项</button>}</div>}
      <section className="application-recent"><div className="application-section-head"><h3>常用应用</h3><button className="ghost" onClick={onManage}>管理应用 →</button></div>
        {recent.length ? <div className="application-recent-grid">{recent.map(row => <button className="application-recent-item" key={row.id} onClick={() => onOpen(row)}>
          <span className="application-avatar" aria-hidden="true">{row.name.slice(0, 1).toUpperCase()}</span><span><strong>{row.name}</strong><small>{appSignal(row, lastFor(row), registry?.budgets?.[row.id], Math.floor(Date.now() / 1000)).label} · {fmtTime(lastFor(row)?.ts)}</small></span><span aria-hidden="true">›</span>
        </button>)}</div> : <p className="muted">{!registry ? "正在读取应用连接…" : "成功使用过的应用会显示在这里。"}</p>}
      </section>
      {pending.length > 0 && <section className="application-pending"><div className="application-section-head"><h3>继续接入</h3>{pending.length > 3 && <button className="ghost" onClick={onManage}>查看全部 {pending.length} 项</button>}</div>
        {pending.slice(0, 3).map(row => <div className="application-pending-row" key={row.id}><div><strong>{row.name}</strong><small>连接已保留，等待原应用的消息</small></div><button className="ghost" onClick={() => {
          if (taskRef.current) { begin(); return; }
          void beginForConnection(row, "connect");
        }}>继续接入 →</button></div>)}
      </section>}
      <div className="application-usage"><span>{usage ? `今天 · ${calls?.toLocaleString()} 次请求 · ${incompleteUsage ? "已知 " : "已报告 "}${tokens?.toLocaleString()} Token${incompleteUsage ? "（部分未报告）" : ""}` : "今日用量待读取"}</span><button className="ghost" onClick={onUsage}>查看用量 →</button></div>
      <p className="application-scan-summary">{scanState === "loading" ? "正在自动扫描本地应用…" : scanState === "error" ? "本地扫描未完成，可重新扫描后连接。" : `已找到 ${agents?.length ?? 0} 个支持自动连接的本地应用`}
        <button className="ghost" disabled={scanState === "loading"} onClick={() => void scan().catch(() => {})}>重新扫描</button></p>
    </>;

    if (unknownOperation) return <TaskCard title={`核对 ${name} 的连接`} step="上次操作结果待确认" busy={locked} onPause={pause}>
      <h2>先检查是否已经完成</h2><p className="application-description">上次操作可能已写入配置。重新检测只读取本机状态，不会再次创建连接或重发消息。</p>
      <div className="application-task-actions"><button className="button-primary" disabled={locked} onClick={() => void reconcile()}>{checking ? "正在核对…" : "检查是否已完成"}</button></div>
    </TaskCard>;
    if (task.phase === "choose") return <TaskCard title="连接应用" step="1 / 3 · 选择应用" busy={locked} onPause={pause} onEnd={end}>
      <h2>你想连接哪个应用？</h2><p className="application-description">扫描只读取本地安装情况，不会更改配置。</p>
      <div className="application-choices">{agents?.map(agent => <button className="application-choice" key={agent.id} disabled={scanState !== "ready" || locked} onClick={() => choose(agent)}>
        <span className="application-avatar" aria-hidden="true">{agent.id === "codex" ? ">_" : agent.name.slice(0, 1)}</span><span><strong>{agent.name}</strong><small>{agent.status === "connected" ? "已配置 · 继续核对消息" : agent.status === "review" ? "已发现 · 现有配置需核对" : "已在这台电脑上找到"}</small></span><span aria-hidden="true">→</span>
      </button>)}</div>
      {scanState !== "ready" && <p role="status">{scanState === "loading" ? "正在扫描本地应用…" : "扫描未完成，当前结果不能用于配置。"}</p>}
      {scanState === "ready" && !agents?.length && <p>未找到支持自动配置的命令行应用，仍可手工连接聊天软件。</p>}
      <div className="application-task-actions"><button className="ghost" disabled={scanState === "loading"} onClick={() => void scan().catch(() => {})}>重新扫描</button><button className="ghost" onClick={() => { save(null); onCreateGeneric(); }}>连接其他应用</button></div>
    </TaskCard>;
    if (task.phase === "prepare" || task.phase === "confirm") return <TaskCard title={`连接 ${name}`} step={selected?.status === "review" ? "核对现有配置" : task.phase === "confirm" ? "3 / 3 · 确认连接" : "2 / 3 · 核对来源"} busy={locked} onPause={pause} onEnd={end}>
      <h2>{selected?.status === "review" ? `先核对 ${name} 的配置` : task.phase === "confirm" ? `准备连接 ${name}` : "使用你已有的模型来源"}</h2>
      {selected?.status === "connected" && !selected.connection_id ? <><p className="application-description">当前使用旧版连接，尚无可单独核对的应用登记。先到“我的应用”预览旧安装迁移，完成后返回继续。</p><button className="button-primary" onClick={onManage}>管理旧连接与迁移</button><button className="ghost" disabled={locked} onClick={() => void reconcile()}>已处理，重新检测</button></> :
        selected?.status === "review" ? <><p className="application-description">{reviewReasons[selected.review_reason ?? ""] ?? "已有配置或授权需要核对。先查看当前设置，避免覆盖其他更改。"}</p><button className="button-primary" onClick={() => onTools(selected.id)}>核对工具配置</button><button className="ghost" disabled={locked} onClick={() => void reconcile()}>已处理，重新检测</button></> :
        !providers || !settings || readFailed ? <><p className="application-description">来源与授权状态尚未读到。保留当前任务，重新读取后继续。</p><button className="button-primary" disabled={reading || locked} onClick={() => void onRefresh().catch(() => setIssue("暂时无法读取连接状态。"))}>重新读取状态</button></> :
        !availableSources.length ? <><p className="application-description">{providers.some(hasCredential) ? "已发现已有来源，请先检查凭据或暂停状态。" : "先接入已有账号或厂商 Key，回来后继续连接这个应用。"}</p><button className="button-primary" onClick={() => onSources(!providers.some(hasCredential))}>{providers.some(hasCredential) ? "检查已有来源" : "连接一个模型来源"}</button></> :
        !authorized || editingCost ? <><p className="application-description">选择允许使用的来源范围。这项授权适用于所有应用；应用自己的限制仍会保留。</p><CostIntentEditor compact settings={settings} providers={providers} disabled={refreshingCost} onBusyChange={setCostBusy} onReconciled={() => { void refreshAfterCost(true); }} onSaved={() => { void refreshAfterCost(); }}/>{refreshingCost && <p role="status">正在核对保存后的来源与配置…</p>}{authorized && <button className="ghost" disabled={locked} onClick={() => setEditingCost(false)}>返回连接核对</button>}</> :
        serving !== true ? <><p className="application-description">{serving === false ? "网关已暂停，恢复接收消息后即可继续配置。" : "网关状态待确认，请先重新读取。"}</p><button className="button-primary" onClick={serving === false ? onGateway : () => void onRefresh().catch(() => {})}>{serving === false ? "恢复接收消息" : "重新读取状态"}</button></> : <>
          <p className="application-description">{task.phase === "confirm" ? changes[task.agentId ?? ""] : "沿用已经确认的来源范围，不重复授权。具体来源由当前路由和应用限制共同选择。"}</p>
          <dl className="application-review"><div><dt>来源范围</dt><dd>{settings.cost_intent === "confirmed_free_only" ? "仅用有有效免费依据的模型" : "确认免费优先，可用已授权的个人订阅"}</dd></div><div><dt>已连接来源</dt><dd>{availableSources.map(provider => sourceName(provider.id)).join("、")}</dd></div><div><dt>原有设置</dt><dd>按受管字段保存备份，可在工具管理中预览恢复</dd></div></dl>
          <button className="ghost" disabled={locked} onClick={editCost}>调整费用范围</button>
          {active && <RoutePreviewResult key={routeScope} name="aubridge" tools clientAccess="registered" clientId={routeConnection?.id} compact onReady={receiveRouteReady}
            emptyAdvice="请调整费用范围，或检查模型来源的凭据、暂停状态与额度。有可用模型后才能确认自动连接；当前没有写入应用配置。" />}
          {selected?.status === "reconnect" && <p className="application-notice">这次将换发此应用的专属凭据，并保留原有限额和调用记录。</p>}
          {selected?.status === "resume" && <p className="application-notice">本机已有未完成登记的配置，将继续原来的连接步骤。</p>}
          <details><summary>费用与连接说明</summary><p>只修改这个应用。不会自动启用未授权的按量来源，也不会自动发送模型消息。来源可用不代表这份连接已发通。</p></details>
          <div className="application-task-actions"><button className="button-primary" disabled={!ready || locked || task.phase === "confirm" && !previewId} onClick={() => void (task.phase === "confirm" ? connect() : preview())}>{busy ? "正在配置…" : checking ? "正在核对…" : task.phase === "confirm" ? `确认连接 ${name}` : "核对配置预览"}</button><button className="ghost" disabled={locked} onClick={() => { setPreviewId(null); updateTask(task, { phase: "choose" }); }}>重新选择应用</button></div>
        </>}
    </TaskCard>;
    if (task.phase === "recovery") return <TaskCard title={`恢复 ${name}`} step="保留原连接" busy={locked} onPause={pause} onEnd={end}>
      <h2>{recovery?.finding.area ?? "核对当前连接"}</h2><p className="application-description">{checking ? "正在检查授权、用量、路由和最近回执，不发送模型消息…" : recovery ? recovery.finding.fact + recovery.finding.advice : "读取当前状态后，给出这份连接的下一步。"}</p>
      {recovery?.previousFailure && <details><summary>上次失败：{recovery.previousFailure.area}</summary><p>{recovery.previousFailure.fact}</p><p>当时建议：{recovery.previousFailure.advice}</p></details>}
      <div className="application-task-actions">{recovery && <button className="button-primary" disabled={locked || !connection} onClick={recoveryAction}>{busy ? "正在恢复…" : recovery.label}</button>}<button className="ghost" disabled={locked} onClick={() => void diagnose()}>{checking ? "正在核对…" : "已处理，检查恢复状态"}</button></div>
      {recovery?.canObserve && <div className="application-next"><p>本机预检允许尝试。回到原应用发一条消息，再确认这次使用已恢复。</p><button className="button-primary" disabled={locked} onClick={() => { updateTask(task, { phase: "verify", failedRequest: undefined }); setRecovery(null); }}>等待新的应用回复</button></div>}
    </TaskCard>;
    if (task.phase === "done") return <section className="application-task" aria-label="任务已完成"><div className="application-success" aria-hidden="true"><SymbolIcon name="check"/></div><h2>{name} 已收到成功回执</h2><p className="application-description">网关已记录这份连接的新成功回复。请在原应用核对内容，以后直接使用原应用即可。</p><div className="application-task-actions"><button className="button-primary" onClick={() => { save(null); setIssue(""); }}>完成，回到首页</button>{connection && <button className="ghost" onClick={() => onOpen(connection, 3, task.completedRequest)}>查看这次回执</button>}</div></section>;
    return <TaskCard title={`${task.kind === "recover" ? "恢复" : "连接"} ${name}`} step="等待原应用的消息" busy={locked} onPause={pause} onEnd={end}>
      <h2>回到 {name}，发一条消息</h2><p className="application-description">连接配置已保留。这里只观察这份连接的新回执，不会自动替你发送消息。</p>
      {selected?.launch_command && <div className="application-launch"><p>使用此命令打开代理会话</p><code>{selected.launch_command}</code><CopyBtn text={selected.launch_command} label="复制启动命令"/></div>}
      {!task.agentId && connection && <button className="ghost" onClick={() => onOpen(connection, 0)}>查看原连接的地址与操作说明</button>}
      <div className="application-message">你好</div><p role="status" className="application-wait">{task.agentId && (scanState !== "ready" || selected?.status !== "connected" || selected.connection_id !== task.clientId) ? "本地应用配置尚未核对通过，请先检查连接。" : receiptState === "error" ? "回执暂时读取失败，进度已保留；重新读取后继续核对。" : task.failedRequest ? "收到了一条未成功的应用回执，请先查看原因。" : "等待这份连接新的成功回复…"}</p>
      <div className="application-task-actions"><button className="ghost" onClick={() => setObserveRevision(value => value + 1)}>重新读取回执</button>{connection && <button className="ghost" onClick={() => {
        updateTask(task, { kind: "recover", phase: "recovery" }); setRecovery(null); setIssue("");
      }}>没有收到回复，检查连接</button>}{task.failedRequest && connection && <button className="button-primary" onClick={() => onOpen(connection, 3, task.failedRequest)}>查看失败回执</button>}</div>
    </TaskCard>;
  }

  return <section className="application-home" aria-label="应用首页">
    {readFailed && <div className="application-notice" role="alert">连接状态暂不可读取，当前信息可能已变化。<button className="ghost" disabled={reading} onClick={() => void onRefresh().catch(() => {})}>重新读取</button></div>}
    {storageIssue && <p className="application-notice" role="status">{storageIssue}</p>}
    {content()}
    {issue && <p className="application-notice" role="alert">{issue}</p>}
    <footer className="application-home-footer"><span>{serving == null ? "本机网关状态待确认" : serving ? "本机网关运行中" : "本机网关已暂停"}</span><span>完整连接、限额和历史记录保留在“我的应用”</span></footer>
  </section>;
}

function inspectManagedRecovery(row: Connection, agent: InstalledApplication | undefined): Recovery | undefined {
  // Deliberate access changes are handled by the original connection controls.
  if (row.archived || clientStatus(row) !== "已授权") return undefined;
  if (!agent) return { finding: { area: "本地应用未找到", fact: "未能在本机发现这个命令行应用。", advice: "请在工具管理中核对安装与配置，原连接会保留。" }, action: "tools", label: "核对本地工具" };
  if (agent.connection_id !== row.id) return { finding: { area: "连接登记待核对", fact: "当前工具配置未能对应这份应用连接。", advice: "先核对原配置与登记，不会自动覆盖或新建连接。" }, action: "tools", label: "核对工具配置" };
  if (agent.status === "connected") return undefined;
  if (agent.status === "reconnect" || agent.status === "resume") return {
    finding: { area: "继续原连接配置", fact: agent.status === "resume" ? "本机配置已经写入，连接登记尚未完成。" : "原登记仍保留，本地应用配置需要重新接入。", advice: "确认预览后继续这份连接，保留原限额与历史。" },
    action: "reconnect", label: agent.status === "resume" ? "核对并完成原连接" : "预览恢复应用配置",
  };
  return { finding: { area: "本地配置需要核对", fact: reviewReasons[agent.review_reason ?? ""] ?? "本地工具配置与登记不一致。", advice: "先核对受管配置变化，保留原连接。" }, action: "tools", label: "核对工具配置变化" };
}

async function inspectRecovery(row: Connection, data: Registry, providers: HealthProvider[] | null, signal: AbortSignal): Promise<Recovery> {
  const status = clientStatus(row);
  if (row.archived) return { finding: { area: "连接已归档", fact: "这份连接已从常用列表归档。", advice: "归档不会改变授权。可结束当前任务，在原连接中管理或取消归档。" }, action: "connection", label: "结束任务并查看原连接" };
  if (status === "已停用" || status === "已到期") return { finding: { area: `连接${status}`, fact: "原凭据不能再发送新请求，历史记录仍然保留。",
    advice: row.kind === "generic" ? "如需继续使用，请在原连接详情重新接入，新连接会使用新的凭据。" : "目前不能在此恢复这份受管授权。可结束当前任务，查看原连接记录并在工具管理中核对配置。" },
    action: "connection", label: row.kind === "generic" ? "结束任务并查看重新接入" : "结束任务并查看原连接" };
  if (status !== "已授权") return { finding: { area: "应用连接", fact: `这份连接${status}。`, advice: status === "已暂停" ? "可以恢复原 Key，保留限额和记录。" : "请在原连接里核对并恢复授权。" },
    action: status === "已暂停" ? "resume" : "connection", label: status === "已暂停" ? "恢复使用原连接" : "核对原连接" };
  const block = data.budgets?.[row.id]?.block;
  if (block) return { finding: { area: "用量保护", fact: `${fmtRouteReason(block.code)}。`, advice: "核对额度与重置时间，保留原 Key。" }, action: "budget", label: "处理用量限制" };
  if (!data.budgets?.[row.id]) return { finding: { area: "用量状态待确认", fact: "暂时没有读到这份连接的用量保护状态。", advice: "先重新读取用量，避免把未知状态当成可以继续。" }, action: "budget", label: "重新读取用量保护" };
  let model = row.allowed_models?.[0] ?? "aubridge";
  if (row.allowed_models && row.allowed_models.length > 1) {
    const advice = await fetchJson<{ choices: { model: string }[] }>(`/admin/client-connections/${encodeURIComponent(row.id)}/recommendations`, { signal, cache: "no-store" });
    if (row.allowed_models.includes(advice.choices?.[0]?.model)) model = advice.choices[0].model;
  }
  const query = new URLSearchParams({ model, client_access: "registered", client_id: row.id });
  const route = await fetchJson<ModelGroupPreview>("/admin/routing/preview?" + query, { signal, cache: "no-store" });
  if (route.serving === false) return { finding: { area: "本机网关", fact: "网关已暂停接收新消息。", advice: "恢复后继续使用现有连接。" }, action: "gateway", label: "恢复接收消息" };
  if (route.model !== model || route.serving !== true || !Array.isArray(route.candidates) || !Array.isArray(route.skipped)) throw new Error();
  if (!route.cost_policy_issue && !route.candidates.length) {
    const connectedSources = new Set(providers?.filter(hasCredential).map(provider => provider.id));
    const lastSource = data.latest_receipts?.[row.id]?.provider;
    if (lastSource) connectedSources.add(lastSource);
    const cooling = route.skipped.filter(item => item.reason === "circuit-open" && connectedSources.has(item.id));
    if (cooling.length) {
      const ids = [...new Set(cooling.map(item => item.id))];
      const retryTimes = cooling.map(item => item.retry_at).filter((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
      const retry = retryTimes.length ? `最早可在 ${fmtTime(Math.min(...retryTimes))} 后重新检查。` : "请稍后重新检查。";
      const source = ids.length === 1 && providers?.some(provider => provider.id === ids[0]) ? ids[0] : undefined;
      return { finding: { area: "模型来源正在冷却", fact: `${ids.map(sourceName).join("、")} 因连续失败进入临时冷却，当前没有可尝试的模型。`,
        advice: `${retry}可以先查看来源状态；冷却结束不代表应用已经恢复，需要再核对新回复。` },
        action: "source", label: source ? `查看 ${sourceName(source)} 状态` : "查看来源状态", source };
    }
    const credentialIssues = [...new Set(route.skipped.filter(item => ["missing-credential", "credential-rejected"].includes(item.reason)
      && (!connectedSources.size || connectedSources.has(item.id))).map(item => item.id))];
    if (credentialIssues.length) {
      const source = credentialIssues.length === 1 && providers?.some(provider => provider.id === credentialIssues[0]) ? credentialIssues[0] : undefined;
      return { finding: { area: "来源凭据需要处理", fact: source ? `${sourceName(source)} 的凭据缺失或被拒绝。` : "当前候选来源的凭据缺失或被拒绝。", advice: "核对原来源的登录与凭据，保留现有应用连接。" }, action: "source", label: source ? `处理 ${sourceName(source)} 登录` : "检查来源登录", source };
    }
  }
  if (route.cost_policy_issue || !route.candidates.length) return { finding: { area: "来源与使用范围", fact: route.cost_policy_issue ? "全局费用范围需要核对。" : "当前模型没有可尝试的来源。", advice: "检查已有来源、模型和授权范围。" }, action: "scope", label: "核对费用与模型" };
  const history = await readHistory(row.id, signal);
  const last = history.requests.find(item => item.request_path !== "/v1/aubridge/verify-model" && (row.rotated_at == null || item.ts > row.rotated_at));
  if (!last || last.outcome === "ok") return { finding: { area: "本机预检可继续", fact: "授权、用量和当前路由允许尝试。", advice: "这还不是恢复成功的证明，需要核对原应用的新回复。" }, action: "connection", label: "查看连接说明", canObserve: true };
  const finding = diagnoseReceipt(last);
  const attempts = Array.isArray(last.attempts) ? last.attempts : [];
  const source = attempts.at(-1)?.id || last.provider;
  const knownSource = providers?.some(provider => provider.id === source) ? source : undefined;
  return { finding: { area: "本机预检可继续", fact: "授权、用量和当前路由允许尝试。", advice: "上次失败保留在下方；是否恢复仍需核对原应用的新回复。" }, previousFailure: finding,
    action: finding.area === "模型来源" ? "source" : finding.section === 1 ? "budget" : finding.section === 2 ? "scope" : "receipt",
    label: finding.area === "模型来源" ? "查看上次失败的来源" : finding.section === 1 ? "查看上次用量限制" : finding.section === 2 ? "查看上次费用与模型限制" : "查看上次失败与处理建议",
    source: knownSource, request: last.request_id ?? undefined, canObserve: true };
}
