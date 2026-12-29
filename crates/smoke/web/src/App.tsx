import { TaskStudy } from "./TaskStudy";
import { ModelChanges } from "./ModelChanges";
import { WatchBanner, WatchContext, useWatchState } from "./UsageWatch";
import { useRef, useState } from "react";
import appIcon from "../../icons/app-icon.svg";
import { Agents } from "./Agents";
import { DialogErrorContext } from "./Dialog";
import { Models } from "./Models";
import { Plugins } from "./Plugins";
import { Providers } from "./Providers";
import { Proxy } from "./Proxy";
import { Settings } from "./Settings";
import { UsageAnalytics } from "./UsageAnalytics";
import { UsageRequestDetail } from "./UsageRequestDetail";
import type { AgentPrerequisite } from "./agent-flow";
import type { AnalyticsRange } from "./analytics-types";
import type { SourceDestination } from "./SourceAttention";
import { SymbolIcon } from "./Symbol";
import "./TaskNavigation.css";

export type AppTab = "agents" | "applications" | "tools" | "providers" | "models" | "usage" | "proxy" | "plugins" | "settings";
type WorkspaceTab = "agents" | "applications" | "tools";
const isWorkspaceTab = (tab: AppTab): tab is WorkspaceTab => tab === "agents" || tab === "applications" || tab === "tools";

const TABS: { key: AppTab; label: string }[] = [
  { key: "agents", label: "首页" },
  { key: "applications", label: "我的应用" },
  { key: "usage", label: "用量" },
  { key: "settings", label: "设置" },
];
const SETTINGS_TABS: { key: AppTab; label: string }[] = [
  { key: "settings", label: "通用设置" },
  { key: "providers", label: "账号与模型源" },
  { key: "models", label: "模型" },
  { key: "tools", label: "命令行工具" },
  { key: "proxy", label: "代理" },
  { key: "plugins", label: "插件" },
];

export function App() {
  const watch = useWatchState();
  const [tab, setTab] = useState<AppTab>("agents");
  const [workspaceTab, setWorkspaceTab] = useState<WorkspaceTab>("agents");
  const [err, setErr] = useState("");
  const [usageRequest, setUsageRequest] = useState<string | null>(null);
  const originTab = useRef<WorkspaceTab>("agents");
  const main = useRef<HTMLElement>(null);
  const originScroll = useRef(0);
  const reportFocus = useRef<HTMLElement | null>(null);
  const sourceFocus = useRef<HTMLElement | null>(null);
  const sequence = useRef(0);
  const [returnIntent, setReturnIntent] = useState<{ kind: "source"; agent?: AgentPrerequisite; startAdding: boolean; target?: SourceDestination } | { kind: "analytics" } | null>(null);
  const [refreshRevision, setRefreshRevision] = useState(0);
  const [sourceBusy, setSourceBusy] = useState(false);
  const [modelsBusy, setModelsBusy] = useState(false);
  const [pluginsBusy, setPluginsBusy] = useState(false);
  const [applicationBusy, setApplicationBusy] = useState(false);
  const navigationBusy = sourceBusy || modelsBusy || pluginsBusy || applicationBusy;
  const [historyEntry, setHistoryEntry] = useState<{ range: AnalyticsRange; sequence: number } | null>(null);
  const resumeOrigin = () => {
    if (!returnIntent || navigationBusy) return;
    const returningToReport = returnIntent.kind === "analytics";
    const focus = returningToReport ? reportFocus.current : sourceFocus.current;
    setTab(originTab.current); setWorkspaceTab(originTab.current); setReturnIntent(null); setRefreshRevision(current => current + 1);
    window.requestAnimationFrame(() => {
      if (main.current) main.current.scrollTop = originScroll.current;
      if (focus?.isConnected) focus.focus({ preventScroll: true });
    });
  };
  const navigate = (next: AppTab) => {
    if (navigationBusy || next === tab) return;
    if (next === originTab.current && returnIntent) { resumeOrigin(); return; }
    setReturnIntent(null); setHistoryEntry(null); setUsageRequest(null); setTab(next);
    if (isWorkspaceTab(next)) setWorkspaceTab(next);
    window.requestAnimationFrame(() => { if (main.current) main.current.scrollTop = 0; });
  };
  const prepareSources = (agent?: AgentPrerequisite, startAdding = false, target?: SourceDestination) => {
    if (navigationBusy) return;
    originTab.current = workspaceTab;
    originScroll.current = main.current?.scrollTop || 0;
    sourceFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReturnIntent({ kind: "source", agent, startAdding, target }); setTab("providers");
    window.requestAnimationFrame(() => { if (main.current) main.current.scrollTop = 0; });
  };
  const inspectRange = (range: AnalyticsRange) => {
    if (navigationBusy) return;
    originTab.current = workspaceTab;
    originScroll.current = main.current?.scrollTop || 0;
    reportFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReturnIntent({ kind: "analytics" }); setHistoryEntry({ range, sequence: ++sequence.current }); setTab("proxy");
    window.requestAnimationFrame(() => { if (main.current) main.current.scrollTop = 0; });
  };
  const settingsActive = SETTINGS_TABS.some(item => item.key === tab);
  const selectedTab = settingsActive ? "settings" : tab;
  const workspaceActive = isWorkspaceTab(tab);
  const pageTitle = SETTINGS_TABS.find(item => item.key === tab)?.label ?? TABS.find(item => item.key === tab)?.label;
  return (
    <WatchContext.Provider value={watch}>
    <DialogErrorContext.Provider value={{ message: err, clear: () => setErr("") }}>
      <div className="app-shell task-app-shell">
        <header className="app-header">
          <h1 className="brand"><img src={appIcon} alt="" width="24" height="24" />aubridge</h1>
          <nav className="app-nav" aria-label="主导航">
            {TABS.map(t => (
              <button key={t.key} data-page={t.key} className={selectedTab === t.key ? "on" : ""} aria-current={selectedTab === t.key ? "page" : undefined} disabled={navigationBusy && t.key !== tab} onClick={() => navigate(t.key)}>
                <SymbolIcon name={t.key === "applications" ? "agents" : t.key} /><span>{t.label}</span>
              </button>
            ))}
          </nav>
        </header>
        {err && (
          <div className="alert error app-error" role="alert">
            <div className="app-error-message">{err}</div>
            <button className="ghost" aria-label="关闭错误提示" onClick={() => setErr("")}>关闭</button>
          </div>
        )}
        <main ref={main} className={`app-main ${tab}-view`} aria-label={pageTitle}>
          {settingsActive && <nav className="task-settings-nav" aria-label="设置导航">
            {SETTINGS_TABS.map(item => <button key={item.key} data-page={item.key === "settings" ? undefined : item.key} data-settings-page={item.key} className="ghost"
              aria-current={tab === item.key ? "page" : undefined} disabled={navigationBusy && item.key !== tab}
              onClick={() => navigate(item.key)}>{item.label}</button>)}
          </nav>}
          <TaskStudy/>
          <ModelChanges tab={tab === "applications" ? "agents" : tab} go={()=>navigate("applications")} disabled={navigationBusy}/>
          <WatchBanner onHome={tab === "agents"} go={()=>navigate("agents")} disabled={navigationBusy}/>
          <div className="task-workspace-pane" hidden={!workspaceActive}><Agents toolsOnly={workspaceTab === "tools"} connectionView={workspaceTab === "applications" ? "manage" : "home"} setErr={setErr} go={navigate}
            active={workspaceActive} onBusyChange={setApplicationBusy} refreshRevision={refreshRevision} onPrerequisites={prepareSources} onOpenRequests={inspectRange}
            onOpenSource={target => prepareSources(undefined, false, target)} /></div>
          {tab === "providers" && <Providers setErr={setErr} onBusyChange={setSourceBusy} startAdding={returnIntent?.kind === "source" && returnIntent.startAdding}
            target={returnIntent?.kind === "source" ? returnIntent.target : undefined} onReturn={returnIntent?.kind === "source" ? resumeOrigin : undefined}
            returnLabel={returnIntent?.kind === "source" ? returnIntent.agent ? `返回 ${returnIntent.agent.agentName} 验证` : returnIntent.target ? "返回应用概览" : "继续连接应用" : undefined} />}
          {tab === "models" && <Models setErr={setErr} onBusyChange={setModelsBusy} onSources={() => navigate("providers")} />}
          {tab === "usage" && <UsageAnalytics onViewRequest={setUsageRequest} />}
          {tab === "usage" && usageRequest && <UsageRequestDetail requestId={usageRequest} onClose={() => setUsageRequest(null)} />}
          {tab === "proxy" && <Proxy setErr={setErr} go={navigate} initialHistoryRange={historyEntry?.range} historyEntryKey={historyEntry?.sequence} onBackToAnalytics={returnIntent?.kind === "analytics" ? resumeOrigin : undefined} />}
          {tab === "plugins" && <Plugins setErr={setErr} onBusyChange={setPluginsBusy} />}
          {tab === "settings" && <Settings setErr={setErr} onOpenSources={() => navigate("providers")} onOpenAgents={() => navigate("applications")} />}
        </main>
      </div>
    </DialogErrorContext.Provider>
    </WatchContext.Provider>
  );
}
