import { useEffect, useRef, useState } from "react";
import { fetchJson, postJson, resetGatewayAccess, type CostSettings } from "./api";
import { Dialog } from "./Dialog";

const migrationPath = "/admin/client-connections/migration";
const statusText = {
  unwired: "未发现受管接线，无需迁移",
  legacy: "使用旧凭据，可以迁移",
  pending: "上次迁移尚未完成，可以继续",
  migrated: "已写入并核对专属凭据",
  disabled: "这份专属凭据已停用",
  drifted: "受管配置已被改动。请核对工具配置，或在工具卡预览断开并检查可撤回的字段，再重新读取。",
  unreadable: "受管配置暂时无法读取。请检查文件与访问权限，再重新读取。",
};

type MigrationAgent = { id: string; name: string; status: keyof typeof statusText; connection_id: string | null };
type Preview = {
  mode: "compat" | "registered"; revision: number; preview_id: string;
  can_switch: boolean; manual_legacy_unknown: boolean; agents: MigrationAgent[];
};

function readPreview(signal: AbortSignal) {
  return fetchJson<Preview>(migrationPath, { cache: "no-store", signal });
}

export function ConnectionMigration({ settings, onChanged, onClose, onConnect }: {
  settings: CostSettings | null; onChanged: () => void; onClose: () => void; onConnect: () => void;
}) {
  const [preview, setPreview] = useState<Preview | null>(null);
  const [busy, setBusy] = useState(true);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [confirming, setConfirming] = useState(false);
  const [acknowledged, setAcknowledged] = useState(false);
  const pending = useRef(false);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    const request = new AbortController();
    const timer = window.setTimeout(() => request.abort(), 12_000);
    let current = true;
    readPreview(request.signal)
      .then(next => { if (current) setPreview(next); })
      .catch(() => { if (current) setError("暂时无法读取迁移状态，请重新读取。"); })
      .finally(() => { window.clearTimeout(timer); if (current) setBusy(false); });
    return () => { current = false; alive.current = false; request.abort(); window.clearTimeout(timer); };
  }, []);

  async function update(action: "read" | "migrate" | "switch", agent?: MigrationAgent) {
    if (pending.current || busy) return;
    if (action === "migrate" && (!preview || preview.mode !== "compat" || !agent || !["legacy", "pending"].includes(agent.status))) return;
    if (action === "switch" && (!preview || preview.mode !== "compat" || !preview.can_switch || !confirming || !acknowledged)) return;
    pending.current = true; setBusy(true); setError(""); setNotice("");
    setConfirming(false); setAcknowledged(false);
    let received = false;
    let updating = false;
    try {
      if (action !== "read" && preview) {
        const switching = action === "switch";
        const path = switching ? "/admin/client-connections/mode" : `${migrationPath}/${encodeURIComponent(agent!.id)}`;
        const body = switching
          ? { target: "registered", expected_revision: preview.revision, preview_id: preview.preview_id, confirmed: true }
          : { preview_id: preview.preview_id };
        await postJson<Preview>(path, body, AbortSignal.timeout(15_000));
        received = true;
      }
    } catch (cause) {
      // A lost response can follow a successful commit. Never repeat a migration implicitly.
      updating = cause instanceof Error && cause.message === "update-in-progress";
    }
    if (!received) resetGatewayAccess();
    try {
      const next = await readPreview(AbortSignal.timeout(12_000));
      if (!alive.current) return;
      setPreview(next);
      if (updating && next.mode === "compat") setError("桌面更新正在进行。请等更新结束，再重新读取迁移状态。");
      else if (action === "migrate") {
        const row = next.agents.find(item => item.id === agent?.id);
        if (row?.status === "migrated") setNotice(`${row.name} 已使用专属凭据。请重新启动这个工具，让新会话读取配置。`);
        else if (row?.status === "unwired" && agent?.status === "pending") setNotice(`${row.name} 已断开，未完成的迁移记录已清理。`);
        else setError("已重新核对接线，当前状态见列表。请根据这次预览继续。");
      } else if (action === "switch" && next.mode !== "registered") {
        setError("当前仍处于兼容模式。请按最新预览核对接线，再确认切换。");
      }
      onChanged();
    } catch {
      if (!alive.current) return;
      setPreview(null);
      setError(action === "read" ? "暂时无法读取迁移状态，请检查网关后重试。" : "写入结果尚未核实。请先重新读取，确认当前状态后再继续。");
      onChanged();
    } finally {
      pending.current = false;
      if (alive.current) setBusy(false);
    }
  }

  const selectedCost = settings && !settings.cost_policy_issue &&
    (settings.cost_intent === "confirmed_free_only" || settings.cost_intent === "free_then_subscription");
  return <Dialog className="modal-wide" label="旧安装接线迁移" busy={busy} onClose={onClose}>
    <div className="modal-header"><h2>旧安装接线迁移</h2></div>
    <div className="modal-body">
      {busy && <p role="status">正在核对本机接线…</p>}
      {error && <p className="alert error" role="alert">{error}</p>}
      {notice && <p role="status">{notice}</p>}
      {preview && <>
        <p>{preview.mode === "registered" ? "严格模式已启用。旧通用凭据和旧工具凭据都已失效。" :
          "当前为兼容模式。逐个迁移工具后，仍可使用旧凭据，直到你确认切换严格模式。"}</p>
        {!selectedCost && <p className="alert">当前尚未确认有效的全局费用范围。迁移后的工具需要在应用连接卡选择并保存费用范围，才能发送模型请求。</p>}
        <h3>本机受管工具</h3>
        <ul className="client-registry">{preview.agents.map(row => <li key={row.id}>
          <div><strong>{row.name}</strong><span>{statusText[row.status]}</span></div>
          {preview.mode === "compat" && (row.status === "legacy" || row.status === "pending") &&
            <button className="ghost" disabled={busy} onClick={() => void update("migrate", row)}>
              {row.status === "pending" ? "继续迁移" : "迁移此工具"}
            </button>}
        </li>)}</ul>
        {preview.mode === "compat" && <>
          <h3>其他手工接入的应用</h3>
          <p>手工填写旧凭据的应用无法自动列出。请给仍要使用的应用各领一份专属凭据，填回应用并发送消息核对。</p>
          <button className="ghost" disabled={busy} onClick={onConnect}>为手工应用创建连接</button>
          {preview.can_switch ? <div className="client-confirm">
            {confirming ? <>
              <p>切换后，仅已登记的应用和桌面内置短测可发起新请求。旧会话如仍保留旧凭据，需要重新打开。</p>
              <label><input type="checkbox" checked={acknowledged} disabled={busy} onChange={event => setAcknowledged(event.target.checked)} /> 我已检查其他手工应用，同意停用全部旧凭据。</label>
              <div className="actions"><button className="ghost" disabled={busy} onClick={() => { setConfirming(false); setAcknowledged(false); }}>暂不切换</button>
                <button className="button-primary" disabled={busy || !acknowledged} onClick={() => void update("switch")}>确认切换严格模式</button></div>
            </> : <button className="button-primary" disabled={busy} onClick={() => setConfirming(true)}>准备切换严格模式</button>}
          </div> : <p>请先处理上表中待迁移、未完成或需要核对的工具，再切换严格模式。</p>}
        </>}
      </>}
    </div>
    <div className="modal-actions"><button className="ghost" disabled={busy} onClick={() => void update("read")}>重新读取迁移状态</button>
      <button disabled={busy} onClick={onClose}>关闭</button></div>
  </Dialog>;
}
