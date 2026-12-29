import { useEffect, useRef, useState, type ReactNode } from "react";
import { fetchJson, postJson, supportsWiring, type CostSettings, type HealthProvider } from "./api";
import { CopyBtn } from "./CopyButton";
import { CostIntentEditor } from "./CostIntent";
import { Dialog } from "./Dialog";
import { SymbolIcon } from "./Symbol";

type Installed = {
  id: string; name: string; status: "new" | "connected" | "review" | "resume" | "reconnect";
  preview_id: string | null; launch_command: string | null;
};

const changes: Record<string, string> = {
  "claude-code": "将 Claude Code 的服务地址和访问凭据改为本机网关，保留其他设置。",
  codex: "创建独立的 aubridge 配置，保留 Codex 默认设置。用 codex --profile aubridge 启动代理会话。",
  opencode: "添加 aubridge 服务商，并将默认模型设为 aubridge/aubridge。",
  gemini: "更新 Gemini 的登录方式、模型和本机地址，并将专属凭据写入用户配置。",
};
const errors: Record<string, string> = {
  "agent-preview-changed": "工具或连接条件已变化。请重新检测，核对后再确认。",
  "agent-config-conflict": "无法安全更新工具配置。请在命令行工具中核对现有设置。",
  "agent-no-route": "当前没有可供 Agent 调用工具的模型。请检查模型源和使用范围。",
  "gateway-paused": "网关已暂停，请在代理页恢复新请求。",
  "cost-intent-required": "请先选择要使用的模型来源。",
  "cost-policy-invalid": "来源授权暂不可用，请在模型源中核对。",
};

export function InstalledAgents({ active, serving, settings, providers, hasSource, ready, onSources, onTools, onChanged, fallback }: {
  active: boolean; serving?: boolean; settings: CostSettings | null; providers: HealthProvider[] | null;
  hasSource: boolean; ready: boolean; onSources: (add?: boolean) => void; onTools: () => void;
  onChanged: () => void; fallback: ReactNode;
}) {
  const [agents, setAgents] = useState<Installed[]>();
  const [expanded, setExpanded] = useState(Boolean(fallback));
  const [selected, setSelected] = useState("");
  const [revision, setRevision] = useState(0);
  const [failed, setFailed] = useState(false);
  const [scanning, setScanning] = useState(active);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const [permission, setPermission] = useState(false);
  const [saving, setSaving] = useState(false);
  const pending = useRef(false);
  const scanRequest = useRef<AbortController | null>(null);
  // No version probes on startup. Returning from source setup needs a fresh preview.
  useEffect(() => {
    if (!active) { setScanning(false); return; }
    const controller = new AbortController();
    scanRequest.current = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    setScanning(true); setFailed(false); setIssue("");
    fetchJson<{ agents: Installed[] }>("/admin/agents/installed", { signal, cache: "no-store" })
      .then(data => {
        if (scanRequest.current === controller && !signal.aborted) setAgents(data.agents.filter(a => supportsWiring(a.id)));
      })
      .catch(() => { if (scanRequest.current === controller && !controller.signal.aborted) setFailed(true); })
      .finally(() => {
        if (scanRequest.current === controller) { scanRequest.current = null; setScanning(false); }
      });
    return () => {
      controller.abort();
      if (scanRequest.current === controller) scanRequest.current = null;
    };
  }, [active, revision]);
  const rescan = () => {
    scanRequest.current?.abort();
    scanRequest.current = null;
    setScanning(true); setFailed(false); setIssue(""); setRevision(n => n + 1);
  };
  const scan = <button className="ghost rescan" disabled={busy} onClick={rescan}><SymbolIcon name="refresh" size={14}/>重新检测</button>;
  if (!agents?.length) return <>
    <div className="agent-scan-note" role="status">{scanning ? "正在检测本机 Agent…" : failed ? "暂时无法检测本机 Agent，请重新检测。" : "未找到支持的 Agent 命令行工具"}{scan}</div>
    {fallback}
  </>;
  const stale = scanning || failed;
  const scanStatus = scanning ? "正在重新检测，当前为上次检测结果。" : "检测失败，当前为上次检测结果。请重新检测后再确认代理。";
  const agent = agents.find(a => a.id === selected) ?? agents.find(a => a.preview_id) ?? agents[0];
  const connected = agent.status === "connected";
  const review = agent.status === "review";
  const connect = async () => {
    if (pending.current || stale || !active || !agent.preview_id || !serving || !ready || !settings?.cost_intent || settings.cost_policy_issue) return;
    pending.current = true;
    setBusy(true); setIssue(""); setSelected(agent.id);
    try {
      const next = await postJson<Installed>("/admin/agents/" + agent.id + "/connect", {
        confirmed: true, preview_id: agent.preview_id,
      }, AbortSignal.timeout(15000));
      if (next.id !== agent.id || next.status !== "connected") throw new Error();
      setAgents(current => current?.map(a => a.id === next.id ? next : a));
    } catch (error) {
      const code = error instanceof Error ? error.message : "";
      setIssue(errors[code] ?? "未能确认配置结果，请重新检测后再操作。");
    } finally {
      pending.current = false; setBusy(false); onChanged();
    }
  };
  if (!expanded) return <section className="agent-scan-note collapsed" aria-label="本机 Agent">
    <span title={agents.map(a => a.name).join("、")}>已发现 {agents.length} 个 Agent{stale && "（上次检测）"}</span>
    {stale && <span role="status">{scanStatus}</span>}
    {stale && scan}
    <button className="ghost" onClick={() => setExpanded(true)}>设置 Agent 代理</button>
  </section>;
  return <section className="installed-agents" aria-label="本机 Agent">
    <div className="agent-strip">
      <h3><SymbolIcon name="tools"/>已发现 {agents.length} 个 Agent</h3>
      <div className="actions">{scan}
        {!fallback && <button className="ghost" disabled={busy} onClick={() => setExpanded(false)}>收起</button>}
      </div>
    </div>
    {stale && <p role="status">{scanStatus}也可用“连接其他应用”继续手工接入。</p>}
    <div className="agent-options" role="group" aria-label="选择要代理的 Agent">
      {agents.map(item => <button key={item.id} aria-pressed={item.id === agent.id} disabled={busy}
        onClick={() => { setSelected(item.id); setIssue(""); }}>
        {item.name}{item.status === "connected" && <span className="agent-checked"><SymbolIcon name="check" size={13}/>已配置</span>}
      </button>)}
    </div>
    <div className="agent-decision">
      {connected ? <>
        <div role="status"><strong>{stale ? "上次检测：" : ""}{agent.name} 代理已配置</strong>
          <p>{agent.id === "codex" || agent.id === "claude-code" ? "请用下方命令开启代理会话，发一条消息后核对回执。" : "重新打开工具后发送一条消息，核对调用回执。"}</p>
          {agent.launch_command && <div className="agent-launch"><code>{agent.launch_command}</code><CopyBtn text={agent.launch_command} label="复制启动命令" /></div>}
        </div>
        <button className="ghost" onClick={onTools}>管理代理</button>
      </> : review ? <>
        <p>已有配置或授权需核对。将保留现有设置。</p>
        <button className="ghost" onClick={onTools}>核对工具配置</button>
      </> : !providers || !settings || serving == null ? <p>等待连接状态确认</p> :
        !serving ? <p>恢复新请求后即可继续设置。</p> :
        !ready ? <>
          <p>{hasSource ? "先检查现有模型源，恢复可用后再确认代理。" : "先连接一个模型源。返回这里后，就能为 " + agent.name + " 开启代理。"}</p>
          <button className="button-primary" onClick={() => onSources(!hasSource)}>{hasSource ? "检查已有来源" : "选择账号或厂商 Key"}</button>
        </> : !settings.cost_intent || settings.cost_policy_issue ? <>
          <p>代理前，请选择允许使用的模型来源。</p>
          <button className="button-primary" onClick={() => setPermission(true)}>选择使用范围</button>
        </> : issue ? <>
          <p role="alert">{issue}</p>
          <button className="ghost" onClick={() => onSources(false)}>查看模型源</button>
        </> : <>
          <div><p>{agent.status === "resume" ? "配置已写入，确认后将完成专属凭据登记。" : changes[agent.id]}</p>
            <small>{agent.status === "reconnect" ? "将换发凭据并保留原限额和记录。" : "仅修改所选工具，可在「命令行工具」中断开恢复。"}</small></div>
          <button className="button-primary" disabled={busy || stale || !agent.preview_id} onClick={() => void connect()}>
            {busy ? "配置中…" : "确认代理 " + agent.name}
          </button>
        </>}
    </div>
    {permission && settings && providers && <Dialog label="选择使用范围" active={active} busy={saving} onClose={() => setPermission(false)}>
      <div className="modal-header"><h2>选择使用范围</h2></div>
      <div className="modal-body"><CostIntentEditor settings={settings} providers={providers} compact onBusyChange={setSaving}
        onSaved={() => { setPermission(false); onChanged(); rescan(); }} /></div>
      <div className="modal-actions"><button className="ghost" disabled={saving} onClick={() => setPermission(false)}>取消</button></div>
    </Dialog>}
  </section>;
}
