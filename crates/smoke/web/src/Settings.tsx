import { openTaskStudy } from "./TaskStudy";
import { useEffect, useRef, useState } from "react";
import { BuildInfo, SettingsPage, fetchJson, postJson } from "./api";
import { fmtTime } from "./format";
import { Dialog } from "./Dialog";
import { WorkConfigBackup } from "./WorkConfigBackup";
import { UpdatePanel } from "./UpdatePanel";
import { TaskView } from "./TaskView";
import { MacLoginItem } from "./MacLoginItem";
import "./SettingsPresentation.css";

const CATEGORIES = [
  ["connections", "登录与连接"], ["backup", "备份与恢复"],
  ["updates", "版本与更新"],
] as const;
type SettingsCategory = typeof CATEGORIES[number][0];
type SettingsWrite = "source" | "share" | "restore";
type SettingsOperation = { controller: AbortController; kind: "read" | SettingsWrite };

async function waitForSettings<T>(task: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([task, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally { if (abort) signal.removeEventListener("abort", abort); }
}

const CAPABILITIES: Record<string, string> = {
  messages: "Messages 请求", chat: "Chat 请求", "responses-http": "Codex HTTP 请求",
  "quota-windows": "后台额度窗口", "model-directory": "厂商模型目录", "request-limits": "长请求保护",
  "cache-usage": "缓存用量", "price-snapshots": "价格快照", "request-id": "请求诊断", "opencode-cli-test": "OpenCode 测试",
  "codex-compaction": "Codex 原生压缩与续聊",
  "claude-cli-transport": "Claude 订阅 CLI 通道（默认关闭，待实机验证）",
  "session-diagnostics": "会话诊断与缓存估值",
  "media-preflight": "图片文件透传与能力预检",
  "benchmark-snapshots": "独立用户对标价与历史快照",
  "client-connections-v1": "独立应用凭据与调用记录",
  "managed-client-connections-v1": "旧安装接线迁移和严格模式",
};

export function Settings({ setErr, onOpenSources, onOpenAgents }: { setErr: (s: string) => void; onOpenSources: () => void; onOpenAgents: () => void }) {
  const [data, setData] = useState<SettingsPage | null>(null);
  const [pending, setPending] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [draftSource, setDraftSource] = useState<"codex" | "opencode" | "">("");
  const [savingSource, setSavingSource] = useState(false);
  const [sourceSaved, setSourceSaved] = useState(false);
  const [build, setBuild] = useState<BuildInfo | null>(null);
  const [buildError, setBuildError] = useState("");
  const infoTrigger = useRef<HTMLElement | null>(null);
  const [infoTask, setInfoTask] = useState<"login" | "share" | "backup" | "build" | null>(null);
  const [infoVisited, setInfoVisited] = useState<Record<string, boolean>>({});
  const [category, setCategory] = useState<SettingsCategory>("connections");
  const [backupTaskActive, setBackupTaskActive] = useState(false);
  const [updateTaskActive, setUpdateTaskActive] = useState(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [backupBusy, setBackupBusy] = useState(false);
  const [updateError, setUpdateError] = useState("");
  const [backupError, setBackupError] = useState("");
  const [operationMessage, setOperationMessage] = useState("");
  const [unknownWrite, setUnknownWrite] = useState<SettingsWrite | null>(null);
  const [unknownChecked, setUnknownChecked] = useState(false);
  const [buildLoading, setBuildLoading] = useState(false);
  const operation = useRef<SettingsOperation | null>(null);
  const buildRequest = useRef<AbortController | null>(null);
  const dirtySource = useRef(false);
  const unconfirmed = useRef<SettingsWrite | null>(null);
  const mounted = useRef(false);
  const markUnknown = (kind: SettingsWrite | null) => {
    unconfirmed.current = kind; setUnknownWrite(kind); setUnknownChecked(false);
  };
  const begin = (kind: SettingsOperation["kind"]) => {
    if (operation.current || !mounted.current) return null;
    const request = { controller: new AbortController(), kind };
    operation.current = request; setPending(true); setOperationMessage("");
    return request;
  };
  const finish = (request: SettingsOperation) => {
    if (operation.current !== request) return;
    operation.current = null; setPending(false); setSavingSource(false);
  };
  const loadBuild = async () => {
    buildRequest.current?.abort();
    const request = new AbortController(); buildRequest.current = request;
    setBuildLoading(true);
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    try {
      const info = await waitForSettings(fetchJson<BuildInfo>("/admin/build", { cache: "no-store", signal }), signal);
      if (!info || typeof info.version !== "string" || !Array.isArray(info.capabilities)) throw new Error("构建信息不完整");
      if (buildRequest.current === request) { setBuild(info); setBuildError(""); }
    } catch (error) {
      if (buildRequest.current === request) setBuildError(String(error).includes("404") ? "当前网关版本尚未提供构建信息。" : "构建信息暂不可读。可重新读取；已显示的版本信息保留。");
    } finally {
      if (buildRequest.current === request) { buildRequest.current = null; setBuildLoading(false); }
    }
  };
  const refresh = async () => {
    const request = begin("read"); if (!request) return;
    setLoadFailed(false);
    if (unconfirmed.current) setUnknownChecked(false);
    const signal = AbortSignal.any([request.controller.signal, AbortSignal.timeout(8000)]);
    try {
      const value = await waitForSettings(fetchJson<SettingsPage>("/admin/settings", { cache: "no-store", signal }), signal);
      if (operation.current !== request) return;
      if (!value || typeof value.wired !== "boolean" || typeof value.share_login !== "boolean" ||
          !["codex", "opencode", null].includes(value.chatgpt_login_source) ||
          !["ready", "missing", "unavailable"].includes(value.chatgpt_login_status)) throw new Error("设置状态不完整");
      setData(value); setLoadFailed(false);
      if (!dirtySource.current) setDraftSource(value.chatgpt_login_source === "codex" || value.chatgpt_login_source === "opencode" ? value.chatgpt_login_source : "");
      if (unconfirmed.current) {
        setUnknownChecked(true);
        setOperationMessage(unconfirmed.current === "restore"
          ? "当前设置已读取，但不能据此确认 Codex 凭据文件是否已还原。请先在 Codex 核对登录。"
          : "当前设置已读取。请核对页面显示的当前来源与共享状态；上次写入仍可能稍后完成，不会自动重复保存。");
      }
    } catch (error) {
      if (operation.current !== request) return;
      setLoadFailed(true); setOperationMessage("设置暂不可读取，已保留上次状态和未保存的选择。可重新读取。");
      if (!signal.aborted) setErr(`刷新设置元信息失败:${error}`);
    } finally { finish(request); }
  };
  useEffect(() => {
    mounted.current = true;
    void refresh();
    void loadBuild();
    return () => {
      mounted.current = false;
      const request = operation.current; operation.current = null; request?.controller.abort();
      const build = buildRequest.current; buildRequest.current = null; build?.abort();
    };
  }, [setErr]);

  useEffect(() => {
    if (updateBusy && !backupBusy && !pending && !confirmRestore) setCategory("updates");
    else if (backupBusy && !updateBusy && !pending && !confirmRestore) setCategory("backup");
  }, [updateBusy, backupBusy, pending, confirmRestore]);

  useEffect(() => { if (updateBusy || backupBusy) setInfoTask(null); }, [updateBusy, backupBusy]);

  if (!data) return <p className="status-loading" role="status">{loadFailed ? "设置暂不可读取。" : "正在读取设置…"}{pending && <button className="ghost" onClick={() => operation.current?.controller.abort()}>停止等待设置</button>}{loadFailed && <button className="ghost" disabled={pending} onClick={() => void refresh()}>重试</button>}</p>;

  const codexSelected = data.chatgpt_login_source === "codex";
  const openCodeSelected = data.chatgpt_login_source === "opencode";

  const writeSettings = async (kind: SettingsWrite, body: Record<string, unknown>) => {
    if (unconfirmed.current || !data.wired || kind !== "source" && !codexSelected ||
        kind === "restore" && (backupBusy || updateBusy)) return;
    const request = begin(kind); if (!request) return;
    setSavingSource(kind === "source"); setSourceSaved(false);
    const signal = AbortSignal.any([request.controller.signal, AbortSignal.timeout(15000)]);
    let saved = false;
    try {
      const receipt = await waitForSettings(postJson<Partial<SettingsPage>>(
        kind === "restore" ? "/admin/settings/restore" : "/admin/settings", body, signal), signal);
      if (operation.current !== request) return;
      if (kind === "source") {
        if (receipt.chatgpt_login_source !== body.chatgpt_login_source) throw new Error("登录来源回执不匹配");
        setData(current => current && { ...current, chatgpt_login_source: receipt.chatgpt_login_source!,
          chatgpt_login_status: "unavailable", chatgpt_login_path: null });
        dirtySource.current = false; setDraftSource(receipt.chatgpt_login_source ?? ""); setSourceSaved(true);
      } else if (kind === "share") {
        if (receipt.share_login !== body.share_login) throw new Error("共享登录回执不匹配");
        setData(current => current && { ...current, share_login: receipt.share_login! });
      }
      saved = true;
      if (kind === "restore") setConfirmRestore(false);
    } catch (error) {
      if (operation.current !== request) return;
      markUnknown(kind);
      setOperationMessage(kind === "restore"
        ? "还原结果尚未确认。停止等待不代表文件写入已停止；请先重新读取设置并在 Codex 核对登录，避免重复还原。"
        : "保存结果尚未确认。停止等待不代表写入已停止；请先重新读取当前设置并核对，避免重复保存。");
      if (kind === "restore") setConfirmRestore(false);
      if (!signal.aborted) setErr(`设置操作结果尚未确认:${error}`);
    } finally { finish(request); }
    if (saved && mounted.current) await refresh();
  };
  const applySource = () => {
    if (!draftSource || draftSource === data.chatgpt_login_source) return;
    return writeSettings("source", { chatgpt_login_source: draftSource });
  };
  const toggleShare = (next: boolean) => writeSettings("share", { share_login: next });
  const restoreStash = () => writeSettings("restore", {});
  const writesBlocked = pending || !!unknownWrite;

  const closeInfo = () => { setInfoTask(null); window.requestAnimationFrame(() => infoTrigger.current?.focus()); };
  const categoryLocked = pending || confirmRestore || updateBusy || backupBusy;
  const openInfo = (task: "login" | "share" | "backup" | "build") => {
    if (categoryLocked || task === "backup" && backupTaskActive || task === "build" && updateTaskActive) return;
    infoTrigger.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setInfoVisited(current => ({ ...current, [task]: true })); setInfoTask(task);
  };
  const openStashRestore = () => {
    if (categoryLocked || unknownWrite || backupTaskActive || !codexSelected || !data.wired) return;
    setConfirmRestore(true);
  };
  return (
    <div className="settings-page management-page settings-sections settings-presentation">
      <div className="page-heading"><h2 className="page-title">设置</h2></div>
      <nav className="settings-nav" aria-label="设置分类">
        {CATEGORIES.map(([id, label]) => <button key={id} id={`settings-category-${id}`}
          type="button" aria-pressed={category === id} aria-controls={`settings-content-${id}`}
          disabled={categoryLocked && category !== id} onClick={() => setCategory(id)}>{label}</button>)}
      </nav>
      {categoryLocked && <p className="settings-category-notice muted" role="status">请先完成当前操作或关闭确认窗口，再切换设置分类。</p>}
      {pending && !confirmRestore && <p role="status">{operation.current?.kind === "read" ? "正在读取设置…" : "正在保存设置…"}<button className="ghost" onClick={() => operation.current?.controller.abort()}>停止等待设置</button></p>}
      {operationMessage && <p className="settings-category-notice alert warn" role="status">{operationMessage}</p>}
      {unknownWrite && <div className="settings-category-notice">
        <button className="ghost" disabled={pending} onClick={() => void refresh()}>重新读取当前设置</button>
        {unknownChecked && <button className="ghost" disabled={pending} onClick={() => {
          markUnknown(null); setOperationMessage("已恢复操作入口；请按当前状态操作，不会自动重试上次写入。");
        }}>{unknownWrite === "restore" ? "已在 Codex 核对，继续操作" : "已核对，继续操作"}</button>}
      </div>}
      {(category !== "backup" || infoTask === "backup") && backupError && <p className="settings-category-notice alert error" role="alert">
        备份与恢复：{backupError}<button className="ghost" disabled={categoryLocked} onClick={() => { setInfoTask(null); setCategory("backup"); }}>查看</button>
      </p>}
      {(category !== "updates" || infoTask === "build") && (updateError || buildError) && <p className="settings-category-notice alert error" role="alert">
        版本与更新：{updateError || buildError}<button className="ghost" disabled={categoryLocked} onClick={() => { setInfoTask(null); setCategory("updates"); }}>查看</button>
      </p>}
      <div id="settings-content-connections" className="settings-content" role="region" aria-labelledby="settings-category-connections" hidden={category !== "connections"}>
        <div className="task-workspace-pane" hidden={infoTask === "login" || infoTask === "share"}>
        <div className="settings-login-workspace">
      {category === "connections" && infoTask === null && <MacLoginItem />}
      <section className="panel chatgpt-login-panel" aria-labelledby="chatgpt-login-title">
        <div className="panel-header">
          <h3 id="chatgpt-login-title">ChatGPT 登录来源</h3>
          <button className={data.chatgpt_login_status !== "ready" && draftSource === data.chatgpt_login_source ? "button-primary" : "ghost"} disabled={pending} onClick={() => void refresh()}>刷新登录状态</button>
        </div>
        <div className="panel-body">
          <p className="settings-current-state" role="status">
            当前来源：{codexSelected ? "Codex" : openCodeSelected ? "OpenCode" : "未知"} · {data.chatgpt_login_status === "ready" ? "凭据已读取；上游授权与额度未验证。"
              : data.chatgpt_login_status === "missing" ? "未找到所选来源的登录凭据，请在对应 CLI 中登录。"
              : "登录来源或凭据暂不可读，请刷新状态；也可明确选择来源后应用。"}
          </p>
          <div className="chatgpt-login-controls">
            <label className="field">登录来源
              <select aria-label="ChatGPT 登录来源" value={draftSource} disabled={!data.wired || writesBlocked}
                onChange={event => {
                  const next = event.target.value;
                  dirtySource.current = next !== data.chatgpt_login_source;
                  setDraftSource(next === "codex" || next === "opencode" ? next : "");
                  setSourceSaved(false);
                }}>
                {!draftSource && <option value="">来源未知，请选择</option>}
                <option value="codex">Codex（默认）</option>
                <option value="opencode">OpenCode</option>
              </select>
            </label>
            <button className={draftSource && draftSource !== data.chatgpt_login_source ? "button-primary" : "ghost"} disabled={!data.wired || writesBlocked || !draftSource || draftSource === data.chatgpt_login_source}
              onClick={() => void applySource()}>{savingSource ? "应用中…" : "应用"}</button>
          </div>
          {draftSource && draftSource !== data.chatgpt_login_source && <p className="muted">有未保存的登录来源选择。刷新状态会保留此选择。</p>}
          {draftSource === data.chatgpt_login_source && data.chatgpt_login_status === "ready" && <div className="settings-next-action"><span className="muted">核对可用模型源后，就可以连接工具。</span><button className="button-primary" disabled={categoryLocked} onClick={onOpenSources}>去模型源核对</button></div>}
          {draftSource === data.chatgpt_login_source && data.chatgpt_login_status !== "ready" && <p className="muted">下一步：{data.chatgpt_login_status === "missing" ? "在当前 CLI 登录后，刷新登录状态。" : "刷新登录状态，或明确选择来源后应用。"}</p>}
          {sourceSaved && <p className="muted" role="status">来源已保存，后续请求跟随此 CLI 的当前登录，不会自动切换到其他来源。</p>}
          {openCodeSelected && <p className="muted">OpenCode 始终只读。自动更新仅保存在本应用内；同时在 OpenCode 使用同一登录时可能需要重新登录。</p>}
          <button className="ghost" disabled={categoryLocked} onClick={() => openInfo("login")}>查看登录文件与同步说明</button>
          {!data.wired && <p className="muted">设置存储未接线，暂时无法应用登录来源。</p>}
        </div>
      </section>
      <div className="settings-secondary-status">
        <p>使用体验 · <span className="muted">自愿计时，记录只保留在本机</span></p>
        <button className="ghost" disabled={categoryLocked} onClick={openTaskStudy}>新手任务评测</button>
      </div>
      <div className="settings-secondary-status">
        <p>与 Codex 共享登录 · <span className="muted">{codexSelected ? data.share_login ? "已开启" : "已关闭" : `Codex 偏好${data.share_login ? "开启" : "关闭"} · 当前不生效`}</span></p>
        <button className="ghost" disabled={categoryLocked} onClick={() => openInfo("share")}>共享登录说明与设置</button>
      </div>
        </div>
        </div>
        {infoVisited.share && <div className="task-workspace-pane" hidden={infoTask !== "share"}><TaskView title="与 Codex 共享登录" onBack={closeInfo} busy={categoryLocked}>
          <p>默认只读。开启后将更新的登录凭据写回 Codex，并先保存凭据备份。</p>
          <p className="muted">进入此说明不会更改设置；下方开关会立即应用你的选择。</p>
          {!codexSelected && <p className="muted">{openCodeSelected ? "OpenCode 始终只读；Codex 共享偏好已保留，切回 Codex 后才生效。" : "当前来源未确认；确认使用 Codex 后可更改共享登录。"}</p>}
          {data.risk && <p className="alert warn" role="status">Codex 共享登录：{data.risk}</p>}
          {!data.wired && <p className="alert warn" role="status">设置存储未接线，暂时无法更改共享登录或还原备份。</p>}
          <div className="settings-share-control"><span>与 Codex 共享登录 · {data.share_login ? "已开启" : "已关闭"}</span>
            <label className="switch">
              <input aria-label="与 Codex 共享登录" type="checkbox" disabled={!data.wired || writesBlocked || !codexSelected}
                checked={data.share_login} onChange={e => toggleShare(e.target.checked)} />
              <i></i>
            </label></div>
        </TaskView></div>}
        {infoVisited.login && <div className="task-workspace-pane" hidden={infoTask !== "login"}><TaskView title="登录文件与同步说明" onBack={closeInfo} busy={categoryLocked}><p>当前来源：{codexSelected ? "Codex" : openCodeSelected ? "OpenCode" : "未知"}</p><p className="muted">跟随此 CLI 的当前登录，文件更新无需重启；不会自动切换来源，更改选择不会发送测试请求。</p><p>{data.chatgpt_login_path ? <code>{data.chatgpt_login_path}</code> : "路径未知，请返回后刷新登录状态。"}</p>{data.risk && <p className="alert warn" role="status">Codex 共享登录：{data.risk}</p>}{!data.wired && <p className="alert warn" role="status">设置存储未接线，暂时无法更改登录与共享设置。</p>}</TaskView></div>}
      </div>
      <div id="settings-content-backup" className="settings-content settings-backup-content" role="region" aria-labelledby="settings-category-backup" hidden={category !== "backup"}>
        <div className="task-workspace-pane" hidden={infoTask === "backup"}>
        <WorkConfigBackup onChanged={() => void refresh()} onOpenSources={onOpenSources} onOpenAgents={onOpenAgents}
          onBusyChange={setBackupBusy} onErrorChange={setBackupError} onTaskActiveChange={setBackupTaskActive} />
      <section className="panel task-workspace-pane" hidden={backupTaskActive}>
        <div className="panel-header">
          <h3>Codex 登录凭据备份</h3>
          {data.wired && data.stash && <button disabled={categoryLocked || !!unknownWrite || backupTaskActive || !codexSelected} onClick={openStashRestore}>还原备份</button>}
        </div>
        <div className="panel-body">
          <p className="muted">{data.stash ? `Codex 开启共享前备份 · ${fmtTime(data.stash.mtime)}` : "暂无 Codex 备份；开启 Codex 共享登录时会自动创建。"}</p>
          {!codexSelected && data.stash && <p className="muted">备份仅用于恢复 Codex 登录；请切回 Codex 后还原。</p>}
          <button className="ghost" disabled={categoryLocked} onClick={() => openInfo("backup")}>查看凭据备份信息</button>
        </div>
      </section>
        </div>
        {infoVisited.backup && <div className="task-workspace-pane" hidden={infoTask !== "backup"}><TaskView title="Codex 凭据备份信息" onBack={closeInfo} busy={categoryLocked}><p>{data.wired ? "设置存储已接线。" : "独立网关默认设置路径：~/.aubridge/config.json"}</p>{data.stash ? <><p>备份时间：{fmtTime(data.stash.mtime)}</p><p>SHA-256：<code>{data.stash.sha256}</code></p></> : <p>当前没有 Codex 凭据备份。</p>}</TaskView></div>}
      </div>
      <div id="settings-content-updates" className="settings-content" role="region" aria-labelledby="settings-category-updates" hidden={category !== "updates"}>
        <div className="task-workspace-pane" hidden={infoTask === "build"}>
      <section className="panel task-workspace-pane" aria-labelledby="build-info-title" hidden={updateTaskActive}>
        <div className="panel-header"><h3 id="build-info-title">当前运行版本</h3>
          <button className="ghost" disabled={buildLoading} onClick={() => void loadBuild()}>刷新版本</button>
          {buildLoading && <button className="ghost" onClick={() => buildRequest.current?.abort()}>停止等待版本</button>}</div>
        <div className="panel-body">
          {build ? <>
            <p>{build.version} · {build.mode === "development" ? "开发包" : build.mode === "distribution" ? "发行构建" : "源码运行"}</p>
            <button className="ghost" disabled={categoryLocked} onClick={() => openInfo("build")}>查看构建身份与能力</button>
          </> : <p className="muted" role="status">{buildError || "正在读取运行版本…"}</p>}
          {build && buildError && <p className="alert error" role="alert">{buildError}</p>}
        </div>
      </section>
      <UpdatePanel onBusyChange={setUpdateBusy} onErrorChange={setUpdateError} onTaskActiveChange={setUpdateTaskActive} />
        </div>
        {infoVisited.build && <div className="task-workspace-pane" hidden={infoTask !== "build"}><TaskView title="当前构建身份与能力" onBack={closeInfo} busy={categoryLocked}>{build ? <><p>版本 {build.version} · {build.profile}</p><p>构建提交：<code>{build.git_revision || "未知"}</code> · 进程 {build.pid}</p><p>{build.source_verified ? "此包来自通过源码门禁的固定检出。" : "此构建未附带干净检出验收标记。"}</p><p className="muted">{build.capabilities.map(capability => CAPABILITIES[capability] || capability).join(" · ")}</p></> : <p>{buildError || "构建信息尚未读取。"}</p>}</TaskView></div>}
      </div>
      {confirmRestore && <Dialog labelledBy="restore-settings-title" role="alertdialog" busy={pending} onClose={() => setConfirmRestore(false)}>
        <div className="modal-header"><h2 id="restore-settings-title">还原 Codex 登录凭据备份？</h2></div>
        <div className="modal-body"><p>将 Codex 登录凭据恢复为开启共享登录前的备份。当前 Codex 凭据文件会被备份内容替换，不更改 OpenCode 登录文件。</p></div>
        <div className="modal-actions">
          <button autoFocus disabled={pending} onClick={() => setConfirmRestore(false)}>取消</button>
          {pending && <button onClick={() => operation.current?.controller.abort()}>停止等待还原</button>}
          <button className="button-danger" disabled={writesBlocked || backupBusy || updateBusy} onClick={() => void restoreStash()}>{pending ? "还原中…" : "确认还原"}</button>
        </div>
      </Dialog>}
    </div>
  );
}
