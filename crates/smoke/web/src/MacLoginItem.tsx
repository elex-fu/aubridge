import { useCallback, useEffect, useRef, useState } from "react";

const labels = {
  off: "系统登录项已关闭",
  on: "系统登录项已开启",
  approval: "等待你在系统设置中允许 Aubridge",
  "not-found": "系统未找到此应用的登录项。可尝试开启，如登记失败，请将 Aubridge 安装到「应用程序」并重新打开。",
  unbundled: "当前运行的是独立开发程序。请从安装好的 Aubridge.app 设置登录启动。",
  temporary: "当前应用位于只读磁盘或临时安全位置。请拖至「应用程序」并从那里打开。",
  "older-macos": "此设置需要 macOS 13 或更高版本。",
};
type Status = keyof typeof labels;
type Action = "status" | "enable" | "disable" | "settings";

function core() {
  return (window as Window & { __TAURI__?: { core?: {
    invoke: (name: string, args: { action: Action }) => Promise<string>;
  } } }).__TAURI__?.core;
}

export function MacLoginItem() {
  const desktop = !!core() && /Mac/.test(navigator.platform);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const mutating = useRef(false);
  const sequence = useRef(0);
  const run = useCallback(async (action: Action) => {
    const bridge = core();
    if (!bridge || mutating.current) return;
    const id = ++sequence.current;
    mutating.current = action !== "status";
    setBusy(true);
    setError("");
    try {
      const value = await bridge.invoke("mac_login_item", { action });
      if (!Object.hasOwn(labels, value)) throw new Error("无法识别系统登录项状态。");
      if (id === sequence.current) setStatus(value as Status);
    } catch (e) {
      if (id === sequence.current) {
        setStatus(null);
        const detail = e instanceof Error ? e.message : String(e);
        setError(/^(macOS 未完成|暂时无法读取|无法识别系统)/.test(detail)
          ? detail : "暂时无法读取系统登录项。请重试，或打开系统设置核对。");
      }
    } finally {
      if (id === sequence.current) { mutating.current = false; setBusy(false); }
    }
  }, []);
  useEffect(() => {
    if (!desktop) return;
    const refresh = () => { void run("status"); };
    refresh();
    window.addEventListener("focus", refresh);
    return () => { ++sequence.current; mutating.current = false; window.removeEventListener("focus", refresh); };
  }, [desktop, run]);
  if (!desktop) return null;
  return <section className="panel" aria-labelledby="mac-login-item-title">
    <div className="panel-header"><h3 id="mac-login-item-title">登录 Mac 时启动网关</h3></div>
    <div className="panel-body">
      <p>开启后，macOS 会在你登录时打开 Aubridge。关闭窗口后网关会留在菜单栏，已连接的应用可继续使用原地址。</p>
      <p className="settings-current-state" role="status">{status ? labels[status] : error || "正在读取系统登录项…"}</p>
      <div className="actions">
        {(status === "off" || status === "not-found") && <button disabled={busy} onClick={() => void run("enable")}>开启登录启动</button>}
        {(status === "on" || status === "approval") && <button disabled={busy} onClick={() => void run("disable")}>关闭登录启动</button>}
        {(status === "approval" || status === "on" || error) && <button className="ghost" disabled={busy} onClick={() => void run("settings")}>打开系统登录项</button>}
        <button className="ghost" disabled={busy} onClick={() => void run("status")}>重新读取登录项</button>
      </div>
    </div>
  </section>;
}
