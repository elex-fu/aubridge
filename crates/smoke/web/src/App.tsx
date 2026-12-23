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
import type { AgentPrerequisite } from "./agent-flow";
import type { AnalyticsRange } from "./analytics-types";
import type { SourceDestination } from "./SourceAttention";
import { SymbolIcon } from "./Symbol";

export type AppTab = "agents" | "tools" | "providers" | "models" | "proxy" | "plugins" | "settings";

const TABS: { key: AppTab; label: string }[] = [
  { key: "agents", label: "应用" },
  { key: "providers", label: "模型源" },
  { key: "models", label: "模型" },
  { key: "proxy", label: "代理" },
  { key: "plugins", label: "插件" },
  { key: "settings", label: "设置" },
];

export function App() {
  const watch = useWatchState();
  const [tab, setTab] = useState<AppTab>("agents");
  const [err, setErr] = useState("");
  const originTab = useRef<"agents" | "tools">("agents");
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
  const navigationBusy = sourceBusy || modelsBusy || pluginsBusy;
  const [historyEntry, setHistoryEntry] = useState<{ range: AnalyticsRange; sequence: number } | null>(null);
  const resumeOrigin = () => {
    if (!returnIntent || navigationBusy) return;
    const returningToReport = returnIntent.kind === "analytics";
    const focus = returningToReport ? reportFocus.current : sourceFocus.current;
    setTab(originTab.current); setReturnIntent(null); setRefreshRevision(current => current + 1);
    window.requestAnimationFrame(() => {
      if (main.current) main.current.scrollTop = originScroll.current;
      if (focus?.isConnected) focus.focus({ preventScroll: true });
    });
  };
  const navigate = (next: AppTab) => {
    if (navigationBusy || next === tab) return;
    if (next === originTab.current && returnIntent) { resumeOrigin(); return; }
    setReturnIntent(null); setHistoryEntry(null); setTab(next);
    window.requestAnimationFrame(() => { if (main.current) main.current.scrollTop = 0; });
  };
  const prepareSources = (agent?: AgentPrerequisite, startAdding = false, target?: SourceDestination) => {
    originTab.current = tab === "tools" ? "tools" : "agents";
    originScroll.current = main.current?.scrollTop || 0;
    sourceFocus.current = target && document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReturnIntent({ kind: "source", agent, startAdding, target }); setTab("providers");
    window.requestAnimationFrame(() => { if (main.current) main.current.scrollTop = 0; });
  };
  const inspectRange = (range: AnalyticsRange) => {
    originTab.current = tab === "tools" ? "tools" : "agents";
    originScroll.current = main.current?.scrollTop || 0;
    reportFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setReturnIntent({ kind: "analytics" }); setHistoryEntry({ range, sequence: ++sequence.current }); setTab("proxy");
    window.requestAnimationFrame(() => { if (main.current) main.current.scrollTop = 0; });
  };
  const selectedTab = tab === "tools" ? "agents" : tab;
  const workspaceActive = selectedTab === "agents";
  return (
    <WatchContext.Provider value={watch}>
    <DialogErrorContext.Provider value={{ message: err, clear: () => setErr("") }}>
      <div className="app-shell">
        <header className="app-header">
          <h1 className="brand"><img src={appIcon} alt="" width="24" height="24" />aubridge</h1>
          <nav className="app-nav" aria-label="主导航">
            {TABS.map(t => (
              <button key={t.key} data-page={t.key} className={selectedTab === t.key ? "on" : ""} aria-current={selectedTab === t.key ? "page" : undefined} disabled={navigationBusy && t.key !== tab} onClick={() => navigate(t.key)}>
                <SymbolIcon name={t.key} /><span>{t.label}</span>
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
        <main ref={main} className={`app-main ${tab}-view`} aria-label={tab === "tools" ? "命令行工具" : TABS.find(item => item.key === tab)?.label}>
          <TaskStudy/>
          <ModelChanges tab={tab} go={()=>navigate("agents")} disabled={navigationBusy}/>
          <WatchBanner onHome={tab === "agents"} go={()=>navigate("agents")} disabled={navigationBusy}/>
          {(workspaceActive || returnIntent !== null) && <div className="task-workspace-pane" hidden={!workspaceActive}><Agents key={workspaceActive ? tab : originTab.current} toolsOnly={(workspaceActive ? tab : originTab.current) === "tools"} setErr={setErr} go={navigate}
            active={workspaceActive} refreshRevision={refreshRevision} onPrerequisites={prepareSources} onOpenRequests={inspectRange}
            onOpenSource={target => prepareSources(undefined, false, target)} /></div>}
          {tab === "providers" && <Providers setErr={setErr} onBusyChange={setSourceBusy} startAdding={returnIntent?.kind === "source" && returnIntent.startAdding}
            target={returnIntent?.kind === "source" ? returnIntent.target : undefined} onReturn={returnIntent?.kind === "source" ? resumeOrigin : undefined}
            returnLabel={returnIntent?.kind === "source" ? returnIntent.agent ? `返回 ${returnIntent.agent.agentName} 验证` : returnIntent.target ? "返回应用概览" : "返回应用连接" : undefined} />}
          {tab === "models" && <Models setErr={setErr} onBusyChange={setModelsBusy} onSources={() => navigate("providers")} />}
          {tab === "proxy" && <Proxy setErr={setErr} go={navigate} initialHistoryRange={historyEntry?.range} historyEntryKey={historyEntry?.sequence} onBackToAnalytics={returnIntent?.kind === "analytics" ? resumeOrigin : undefined} />}
          {tab === "plugins" && <Plugins setErr={setErr} onBusyChange={setPluginsBusy} />}
          {tab === "settings" && <Settings setErr={setErr} onOpenSources={() => navigate("providers")} onOpenAgents={() => navigate("agents")} />}
        </main>
      </div>
    </DialogErrorContext.Provider>
    </WatchContext.Provider>
  );
}
