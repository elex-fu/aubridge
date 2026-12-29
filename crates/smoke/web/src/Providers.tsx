import { rankModels } from "./modelIdentity";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { clientStatus, type ClientAccess } from "./client-access";
import {
  AddProviderInput,
  AgentsPage,
  CcSwitchCandidate,
  CcSwitchImportResult,
  OpenRouterCatalog,
  ProviderCheck,
  ProviderModelCatalog,
  ProviderSourceRow,
  ProviderKeyNotSaved,
  OpenCodeSyncReceipt,
  ProvidersPage,
  QuotaHistoryItem,
  QuotaHistoryPage,
  deleteJson,
  fetchJson,
  postJson,
  reportOpenCodeSync,
  readableActionError,
  supportsWiring,
} from "./api";
import { fmtRouteReason, fmtTime, fmtUtil } from "./format";
import { ZhipuPrice } from "./ZhipuPrice";
import { DraftModelCatalog } from "./DraftModelCatalog";
import { Dialog } from "./Dialog";
import { TaskView } from "./TaskView";
import { ModelDirectory, ModelFactsText } from "./ModelDirectory";
import { CostIntentPanel } from "./CostIntent";
import { SourceHealthFacts } from "./SourceHealthFacts";
import { SourceModelAdmission } from "./SourceModelAdmission";
import { matchesSource, PresetHelp, SourcePicker, sourceName } from "./SourcePicker";
import { OpenRouterFreeEvidence, OpenRouterKeyFacts } from "./OpenRouterFacts";
import type { SourceDestination } from "./SourceAttention";

// Bound the whole local wait, including a response body that ignores abort.
async function waitForSource<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([operation, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally { if (abort) signal.removeEventListener("abort", abort); }
}

const CATALOG_ISSUES = {
  network: "无法连接到目录",
  "http-status": "目录服务返回错误",
  "invalid-directory": "目录响应无法识别",
  storage: "无法读写本地目录缓存",
};

// 配额窗口曲线(quota-plan-design §3.5):每个窗口一条剩余百分比
// 折线 + 虚线均匀消耗参考线(同起点到 reset 时刻耗尽)。挂载即拉
// 一次(本机 admin 面,本地 SQLite,成本可忽略)。单 series,窗口
// 名即标题;文字用文本 token,不用线的颜色。
function QuotaCurve({ provider, setErr }: { provider: string; setErr: (s: string) => void }) {
  const [data, setData] = useState<QuotaHistoryItem[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (data || failed) return;
    fetchJson<QuotaHistoryPage>(`/admin/quota-history?${new URLSearchParams({ provider })}`)
      .then(page => setData(page.items ?? []))
      .catch(e => {
        setFailed(true);
        setErr(String(e));
      });
  }, [provider, data, failed, setErr]);
  if (failed) return <p className="muted">窗口历史暂不可读。</p>;
  if (!data) return <p className="muted">读取窗口历史…</p>;
  if (!data.length) return <p className="muted">暂无窗口读数历史（使用中会自动采样）。</p>;
  return (
    <div className="quota-curves">
      {data.map(item => (
        <QuotaWindowLine key={`${item.window}:${item.legacy ?? false}`} item={item} />
      ))}
    </div>
  );
}

function QuotaWindowLine({ item }: { item: QuotaHistoryItem }) {
  const points = (item.points ?? []).filter(
    p => p != null && typeof p.at === "number" && typeof p.left === "number",
  );
  if (points.length < 2) return null; // 一点画不了线
  const W = 320;
  const H = 96;
  const PAD = 4;
  const at0 = points[0].at;
  const at1 = points[points.length - 1].at;
  const span = Math.max(at1 - at0, 1);
  // 参考线终点:最后一点的 reset(均匀消耗 = 周期起点满额到 reset
  // 时刻耗尽);超出图范围截到右缘。
  const reset = points[points.length - 1].resets_at;
  const x = (at: number) => PAD + ((at - at0) / span) * (W - 2 * PAD);
  const y = (left: number) => PAD + (1 - Math.max(0, Math.min(100, left)) / 100) * (H - 2 * PAD);
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.at).toFixed(1)},${y(p.left).toFixed(1)}`).join(" ");
  const reference = reset != null && reset > at0
    ? `M${x(at0).toFixed(1)},${y(points[0].left).toFixed(1)} L${x(Math.min(reset, at0 + span * 1.15)).toFixed(1)},${(H - PAD).toFixed(1)}`
    : null;
  return (
    <figure className="quota-curve">
      <figcaption className="muted">
        {item.window === "5h" ? "5 小时窗口" : item.window === "7d" ? "7 天窗口" : item.window}
        {" · 剩余百分比(虚线 = 均匀消耗参考)"}
        {item.legacy && " · 未区分登录身份的旧记录"}
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="quota-curve-svg"
        role="img"
        aria-label={`${item.window} 窗口剩余额度曲线,共 ${points.length} 个读数,当前剩余 ${points[points.length - 1].left.toFixed(0)}%`}
      >
        {/* recessive 网格:0 / 50 / 100 */}
        {[100, 50, 0].map(v => (
          <line key={v} x1={PAD} x2={W - PAD} y1={y(v)} y2={y(v)} className="quota-grid" />
        ))}
        {reference && <path d={reference} className="quota-reference" />}
        <path d={path} className="quota-line" />
        {points.map(p => (
          <circle key={p.at} cx={x(p.at)} cy={y(p.left)} r={3} className="quota-point">
            <title>{`${fmtTime(p.at)} · 剩余 ${p.left.toFixed(0)}%${p.resets_at != null ? ` · 重置 ${fmtTime(p.resets_at)}` : ""}`}</title>
          </circle>
        ))}
      </svg>
    </figure>
  );
}

function QuotaStatus({ quota }: { quota: ProviderSourceRow["quota"] }) {
  if (!quota) return null;
  const issues = {
    authentication: "额度接口拒绝了当前登录或 Key",
    "rate-limited": "额度查询暂时被限速",
    network: "暂时无法连接额度服务",
    timeout: "额度查询超时",
    upstream: "额度服务返回错误",
    "invalid-response": "额度服务返回了无法识别的读数",
    unsupported: "当前来源未提供可查询的套餐窗口",
  };
  return <div className="quota-status">
    <p className="muted">
      最近有效读数：{quota.observed_at == null ? "尚无" : fmtTime(quota.observed_at)}
      {" · 最近查询："}{quota.checked_at == null ? "尚未查询" : fmtTime(quota.checked_at)}
      {quota.observed_at != null && quota.stale && " · 读数已过期，暂不用于额度排序"}
    </p>
    {quota.issue && <p className="muted">{issues[quota.issue] ?? "额度暂不可查询"}；保留上次有效读数。</p>}
    {quota.history_unavailable && <p className="error">额度已更新，本机历史暂不可写，将自动重试。</p>}
    {(quota.windows ?? []).map(window => <p key={window.id}>
      {window.id} 窗口 · 已用 {window.used_percent.toFixed(1)}%
      {" · "}{window.resets_at == null ? "重置时间未知" : `${fmtTime(window.resets_at)} 重置`}
      {" · "}{window.source === "api" ? "官方额度接口" : "推理响应头"}
      {window.stale && " · 读数已过期"}
    </p>)}
  </div>;
}

function RoutingStatus({ provider }: { provider: ProviderSourceRow }) {
  if (!Array.isArray(provider.routing_status)) return null;
  const entries = provider.routing_status.filter(entry => entry != null && typeof entry === "object" &&
    !Array.isArray(entry) && typeof entry.model === "string" && typeof entry.status === "string");
  if (!entries.length) return null;
  const blocked = entries.filter(entry => entry.status !== "eligible").length;

  return (
    <section aria-label={`${provider.id} 的路由状态`}>
      <p>路由状态 · {blocked ? `有模型暂不可用 ${blocked}/${entries.length}` : "当前无路由阻塞"}</p>
      <ul aria-label={`${provider.id} 的逐模型路由状态`}>
        {entries.map((entry, index) => {
          const reason = fmtRouteReason(entry.status);
          const retryDate = typeof entry.retry_at === "number" && Number.isFinite(entry.retry_at)
            ? new Date(entry.retry_at * 1000) : null;
          const retryTime = retryDate && Number.isFinite(retryDate.getTime())
            ? retryDate.toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }) : null;
          return (
            <li key={index}>
              {entry.model} · {entry.status === "eligible" ? "当前无路由阻塞" : typeof reason === "string" ? reason : entry.status}
              {entry.status !== "eligible" && (retryTime != null
                ? ` · ${retryTime} 后可重试` : " · 未提供重试时间")}
            </li>
          );
        })}
      </ul>
      <p className="muted">此为当前路由状态快照，重试时刻不保证恢复。不含请求工具能力、分组筛选、网关开关或实时检测结果。</p>
    </section>
  );
}

// key 设置行内表单:粘贴 → 保存只回布尔回执(key 值永不回显,红线);
// 保存即生效,网关凭据缓存即时失效,无需重启(ui-design §6.2)。
function vendorKeyValue(raw: string) {
  return raw.trim().replace(/^Bearer\s+(?=abk1_)/i, "");
}

function AppKeyDestination({ base, confirmed, disabled, onConfirm }: { base: string; confirmed: boolean; disabled: boolean; onConfirm: (accepted: boolean) => void }) {
  return <div>
    <p role="alert">这是 Aubridge 应用访问凭据。{base ? <>使用此来源时，<code>{base}</code> 会收到该凭据，可在授权范围内使用它。</> : "请先核对上游地址。"} 普通模型厂商请填写其签发的 API Key。</p>
    {base && <label><input type="checkbox" checked={confirmed} disabled={disabled} onChange={e => onConfirm(e.target.checked)} /> 我确认该地址是我信任的 Aubridge 网关，并允许发送此凭据</label>}
  </div>;
}

function KeyForm({ p, onDone, onSaved, inputId, setErr, onBusyChange }: { p: ProviderSourceRow; onDone: () => void; onSaved?: () => void; inputId?: string; setErr: (s: string) => void; onBusyChange: (id: string, busy: boolean) => void }) {
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const pending = useRef(false);
  const [replace,setReplace]=useState(false);
  const [replaceError,setReplaceError]=useState("");
  const [firstError, setFirstError] = useState("");
  const [impact,setImpact]=useState("正在读取可能受影响的应用…");
  const replacing=["saved","environment","opencode"].includes(p.key_source??"");
  const verify=p.source==="preset" && (p.id==="openrouter" || p.id==="zhipu");
  const [confirmedBase, setConfirmedBase] = useState<string | null>(null);
  const appCredential = /^abk1_/i.test(vendorKeyValue(key));
  const blockedKey = appCredential && (p.source !== "custom" || !p.base || confirmedBase !== p.base);
  async function previewReplace(){
    setReplace(true);setReplaceError("");setImpact("正在读取可能受影响的应用…");
    try{const r=await fetchJson<{mode:string;connections:(ClientAccess & {name:string})[]}>("/admin/client-connections",{cache:"no-store",signal:AbortSignal.timeout(6000)});
      const names=r.connections.filter(c=>clientStatus(c)==="已授权").map(c=>c.name);
      setImpact((names.length?"可能经此来源发消息的已授权应用："+names.join("、")+"。":"目前没有已登记且启用的应用。")+(r.mode==="compat"?"旧接入也可能使用此来源。":""));
    }catch{setImpact("应用列表暂不可读。所有使用此来源的连接都可能受影响。");}
  }
  const [confirmClear, setConfirmClear] = useState(false);
  useEffect(()=>{onBusyChange(p.id,saving||confirmClear||replace);},[p.id,saving,confirmClear,replace,onBusyChange]);

  const save = async (verified = false) => {
    if (!key.trim() || blockedKey || pending.current) return;
    pending.current = true; setSaving(true); setSaved(false);
    setFirstError("");
    try {
      await postJson("/admin/keys", { id: p.id, key: vendorKeyValue(key), verify_replacement:verified },AbortSignal.timeout(20000));
      setReplace(false);
      setKey(""); setSaved(true);
      onSaved?.();
      onDone();
    } catch (e) {
      if (replace) setReplaceError(e instanceof Error && !e.message.includes(key.trim()) ? e.message : "无法确认替换，请重新读取来源状态。");
      else if (verified) {
        const message = e instanceof Error ? e.message : "";
        if (message.startsWith("无法连接厂商")) setFirstError("无法连接厂商。本次未保存，请检查网络后重试。");
        else if (message.startsWith("厂商未接受验证")) setFirstError("厂商未接受这次验证。本次未保存，请核对厂商账户、Key 和访问权限后重试。");
        else if (message.startsWith("没有适用的厂商验证依据")) setFirstError("本次未验证或保存。请先刷新官方免费价格依据，再重试。");
        else setFirstError("无法确认验证和保存结果，请重新读取来源状态后重试。");
      } else setErr("保存失败，请重新读取来源状态。");
    }
    pending.current = false; setSaving(false);
  };

  if (p.key_source === "keychain_unavailable") {
    return <>
      <p>暂时无法读取这个来源的系统钥匙串。检查钥匙串是否已解锁，并允许 Aubridge 访问后重试。</p>
      <button id={inputId} disabled={saving} onClick={async () => {
        setSaving(true);
        try {
          await postJson("/admin/keys/reload", { id: p.id });
        } catch (e) {
          setErr(`重新读取 ${p.id} 失败：${e}`);
        } finally {
          setSaving(false);
          onDone();
        }
      }}>{saving ? "读取中…" : "重新读取钥匙串"}</button>
    </>;
  }

  return (
    <>
      <span className="actions">
        <input
          id={inputId}
          aria-label={`${p.id} 的 API Key`}
          type="password"
          autoComplete="off"
          disabled={saving}
          placeholder="粘贴 api key"
          value={key}
          onChange={e => { setKey(e.target.value); setConfirmedBase(null); setSaved(false); setFirstError(""); }}
        />{" "}
        {verify && !replacing && <button className="button-primary" onClick={() => void save(true)} disabled={saving || !key.trim() || blockedKey}>验证并保存</button>}
        <button className={verify && !replacing ? "ghost" : "button-primary"} onClick={()=>replacing?void previewReplace():void save()} disabled={saving || !key.trim() || blockedKey}>
          {saving ? "保存中…" : replacing ? "检查并替换" : "保存"}
        </button>{" "}
        {p.key_source === "saved" && (
          <button className="ghost button-danger" disabled={saving} onClick={() => setConfirmClear(true)}>
            清除已保存 Key
          </button>
        )}
      </span>
      {appCredential && (p.source === "custom" ? <AppKeyDestination base={p.base} confirmed={confirmedBase === p.base} disabled={saving} onConfirm={accepted => setConfirmedBase(accepted ? p.base : null)} />
        : <p role="alert">这是 Aubridge 给聊天应用的访问凭据。请在这里粘贴厂商账户生成的 API Key。</p>)}
      {verify && !replacing && <p className="muted">{p.id === "openrouter"
        ? "验证并保存会向 OpenRouter 查询此 Key 的凭据信息，不发送聊天消息。"
        : "验证并保存会向智谱发送一条极短的文本消息，仅在官方免费价格依据有效时执行。"} 也可以直接保存，稍后再检测连接。</p>}
      {firstError && <p role="alert" className="alert error">{firstError}</p>}
      {saved && p.key_source === "saved" && <p role="status">厂商 Key 已保存在系统钥匙串。接下来确认费用范围，再给应用创建专属凭据。</p>}
      {p.key_source === "saved" && (
        <div className="muted">{p.id === "openrouter"
          ? "仅清除 aubridge 已保存的 Key；如已配置，之后按环境变量 Key、OpenCode Key 的顺序回退，不删除 OpenCode 登录文件。"
          : "如果启动环境中也配置了 Key，清除后将继续使用环境变量 Key。"}</div>
      )}
      {p.key_source === "environment" && (
        <div className="muted">正在使用启动进程的 KEY_* 环境变量。更改或移除该 Key 后，需重启网关。</div>
      )}
      {p.key_source === "opencode" && (
        <div className="muted">来自 OpenCode（只读）。可在此保存 Key 优先使用；此页不会修改或删除 OpenCode 登录文件。</div>
      )}
      {replace && <Dialog labelledBy="replace-provider-key" role="alertdialog" busy={saving} onClose={()=>{setReplace(false);setKey("")}}>
        <div className="modal-header"><h2 id="replace-provider-key">替换厂商 Key</h2></div>
        <div className="modal-body"><p>{impact}</p><p>{verify?(p.id==="openrouter"?"将用新 Key 向 OpenRouter 查询凭据信息，不发送聊天消息。":"将用新 Key 向智谱发送一条极短的基础文本消息。仅在官方免费依据有效时执行。")+"厂商验证通过后才保存。":"此来源尚无独立验证。继续将直接保存新 Key，请先在厂商处确认其有效。"} 本机应用凭据保持不变。</p>
          {replaceError && <p role="alert" className="alert error">{replaceError}</p>}</div>
        <div className="modal-actions"><button autoFocus disabled={saving} onClick={()=>{setReplace(false);setKey("")}}>保留原 Key</button>
        <button className="button-primary" disabled={saving} onClick={()=>void save(verify)}>{saving?"处理中…":verify?"验证通过后替换":"确认手动替换"}</button></div></Dialog>}
      {confirmClear && <Dialog labelledBy="clear-provider-key-title" busy={saving} onClose={() => setConfirmClear(false)} role="alertdialog">
        <div className="modal-header"><h2 id="clear-provider-key-title">清除已保存的 Key？</h2></div>
        <div className="modal-body"><p>仅清除 aubridge 中 {p.id} 的已保存 Key。如有环境变量 Key，网关会继续使用它。{p.id === "openrouter" && "没有环境变量 Key 时，可能继续使用 OpenCode Key；不会删除 OpenCode 登录文件。"}</p></div>
        <div className="modal-actions">
          <button autoFocus disabled={saving} onClick={() => setConfirmClear(false)}>取消</button>
          <button className="button-danger" disabled={saving} onClick={async () => {
            setSaving(true);
            await clearKey(p.id, onDone, setErr);
            setConfirmClear(false);
            setSaving(false);
          }}>{saving ? "清除中…" : "确认清除"}</button>
        </div>
      </Dialog>}
    </>
  );
}

// 清除 key(DELETE /admin/keys 收 JSON body,浏览器 DELETE 带 body
// 走显式 fetch init)。
async function clearKey(id: string, onDone: () => void, setErr: (s: string) => void) {
  try {
    await fetchJson("/admin/keys", {
      method: "DELETE",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id }),
    });
    onDone();
  } catch (e) {
    setErr(`清除 ${id} key 失败:${e}`);
  }
}

// 添加 Provider(cc-switch 式卡片流,字段固定,无自由 JSON 编辑器)。
const sourceProtocols = {
  chat: { name: "Chat Completions", path: "/chat/completions" },
  anthropic: { name: "Anthropic Messages", path: "/messages" },
  responses: { name: "OpenAI Responses", path: "/responses" },
} as const;

function inspectAddress(raw: string): { error?: string; catalogBase?: string; endpoint?: { base: string; protocol: AddProviderInput["protocol"] } } {
  if (!raw.trim()) return {};
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return {error: "请填写完整地址，包含 https:// 或 http://。"}; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password || /[?#]/.test(raw)) {
    return {error: "请使用 HTTP(S) 地址，并移除用户名、密码、查询参数和片段。"};
  }
  const path = url.pathname.replace(/\/+$/, "");
  if (path.endsWith("/models")) return {catalogBase: url.origin + path.slice(0, -"/models".length)};
  for (const protocol of Object.keys(sourceProtocols) as AddProviderInput["protocol"][]) {
    const suffix = sourceProtocols[protocol].path;
    if (path.endsWith(suffix)) return {endpoint: {base: url.origin + path.slice(0, -suffix.length), protocol}};
  }
  return {};
}

function suggestedSourceId(raw: string, existing: string[]) {
  let url: URL;
  try { url = new URL(raw.trim()); } catch { return ""; }
  if (!/^https?:$/.test(url.protocol) || !url.hostname || url.username || url.password) return "";
  const host = url.hostname.toLowerCase();
  const stem = (host === "localhost" || host === "[::1]" || /^127(?:\.\d+){3}$/.test(host) ? "local" : host)
    .replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "source";
  let candidate = stem;
  for (let n = 2; existing.includes(candidate); n++) candidate = stem + "-" + n;
  return candidate;
}

function AddForm({ existing, onDone, setErr, onBusyChange }: { existing: string[]; onDone: (id: string, warning?: string) => void; setErr: (s: string) => void; onBusyChange: (busy:boolean)=>void }) {
  const [unconfirmed, setUnconfirmed] = useState<{id:string; base:string} | null>(null);
  const [manualId, setManualId] = useState<string | null>(null);
  const [kind, setKind] = useState<AddProviderInput["kind"] | "">("");
  const [base, setBase] = useState("");
  const [models, setModels] = useState("");
  const [protocol, setProtocol] = useState<AddProviderInput["protocol"]>("chat");
  const [key, setKey] = useState("");
  const [saving, setSaving] = useState(false);
  const { error: addressError, endpoint, catalogBase } = inspectAddress(base);
  const suggested = suggestedSourceId(base, existing);
  const reconcile = async (draft: { id:string; base:string }) => {
    setSaving(true);
    try {
      const list = await fetchJson<ProvidersPage>("/admin/providers?sample=0", {cache:"no-store",signal:AbortSignal.timeout(8000)});
      if (!Array.isArray(list.providers)) throw new Error();
      const found = list.providers.find(row => row.id===draft.id);
      if (found) {
        const same = found.source==="custom" && found.base.replace(/\/+$/, "")===draft.base.replace(/\/+$/, "");
        onDone(draft.id, same ? "发现相同 ID 与地址的来源。请核对当前凭据状态，未自动重发 Key。" :
          "这个 ID 当前对应另一份配置。请核对地址，不要将 Key 填入其他来源。");
        return;
      }
      setUnconfirmed(null);
      setErr("当前列表没有这个来源。请核对地址、类别和模型，重新填写所需的 Key 后再保存。");
    } catch {
      setUnconfirmed(draft);
    } finally { setSaving(false); }
  };
  const id = manualId ?? suggested;
  const idError = id && !/^[a-z0-9-]+$/.test(id) ? "源 ID 只能使用小写英文字母、数字和短横线。" :
    id && existing.includes(id) ? "这个源 ID 已被使用，请更换或使用建议名称。" : "";
  const [draftRevision, setDraftRevision] = useState(0);
  const invalidateCatalog = () => { setConfirmedKey(false); setDraftRevision(revision => revision + 1); };
  const [confirmedKey, setConfirmedKey] = useState(false);
  const appCredential = /^abk1_/i.test(vendorKeyValue(key));

  useEffect(()=>{onBusyChange(saving);},[saving,onBusyChange]);
  const save = async () => {
    if (unconfirmed || !kind || !id || idError || !models.trim() || !base.trim() || saving || endpoint || catalogBase || addressError || (appCredential && !confirmedKey)) return;
    const body: AddProviderInput = {
      id,
      kind,
      base: base.trim(),
      models: models.split(",").map(m => m.trim()).filter(Boolean),
      protocol,
      auth: protocol === "anthropic" ? "api-key" : "bearer",
    };
    if (key.trim()) body.key = vendorKeyValue(key);
    setSaving(true);
    try {
      const receipt = await postJson<OpenCodeSyncReceipt & {id:string; created:boolean}>("/admin/providers", body, AbortSignal.timeout(20000));
      if (receipt?.id !== id || !receipt.created) throw new Error();
      reportOpenCodeSync(receipt, setErr);
      setKey("");
      onDone(id);
    } catch (e) {
      setKey(""); invalidateCatalog(); setManualId(id);
      if (e instanceof ProviderKeyNotSaved && e.providerId===id) {
        onDone(id, e.message);
        return;
      }
      await reconcile({id,base:body.base});
    }
  };

  if (unconfirmed) return <div className="alert" role="alert">
    无法确认 {unconfirmed.id} 是否已保存。已清空 Key，请先核对本机列表。
    <button disabled={saving} onClick={()=>void reconcile(unconfirmed)}>重新核对来源</button>
  </div>;
  return (
    <form className="add-form custom-source-form" aria-label="添加模型源" onSubmit={e => { e.preventDefault(); void save(); }}>
      <div className="field-grid">
        <label className="field">上游地址
          <input type="url" value={base} disabled={saving} aria-invalid={Boolean(addressError)} aria-describedby="custom-source-address" onChange={e => { setBase(e.target.value); invalidateCatalog(); }} placeholder="https://api.example.dev/v1" />
        </label>
        <div>
          <label className="field">源 ID
            <input value={id} disabled={saving} aria-invalid={Boolean(idError)} aria-describedby="custom-source-id" onChange={e => setManualId(e.target.value)} placeholder="填写上游地址后自动生成" />
          </label>
          <p className="muted" id="custom-source-id">用于在本机区分来源，可自行修改。</p>
          {idError && <p role="alert">{idError}</p>}
          {manualId !== null && suggested && manualId !== suggested && <button type="button" disabled={saving} onClick={() => setManualId(null)}>使用建议名称 {suggested}</button>}
        </div>
        <label className="field">来源类别（你的声明）
          <select aria-label="来源类别" value={kind} disabled={saving} onChange={e => {
            const value = e.target.value;
            setKind(value === "free_tier" || value === "subscription" ? value : "");
          }}>
            <option value="">请选择来源类别</option>
            <option value="free_tier">官方免费档（自行声明）</option>
            <option value="subscription">自有订阅（自行声明）</option>
          </select>
        </label>
        <label className="field">上游协议
          <select aria-label="上游协议" value={protocol} disabled={saving} onChange={e => { setProtocol(e.target.value as AddProviderInput["protocol"]); invalidateCatalog(); }}>
            {Object.entries(sourceProtocols).map(([value, info]) => <option key={value} value={value}>{info.name}</option>)}
          </select>
        </label>
      </div>
      <div id="custom-source-address">
        {addressError ? <p role="alert">{addressError}</p> : catalogBase ? <>
          <p>这是模型目录地址。基础地址是 <code>{catalogBase}</code>，请核对上游协议。</p>
          <button type="button" onClick={() => { setBase(catalogBase); invalidateCatalog(); }}>使用目录的基础地址</button>
        </> : endpoint ? <>
          <p>识别到 {sourceProtocols[endpoint.protocol].name} 消息地址。对应的上游基础地址是 <code>{endpoint.base}</code>。</p>
          <button type="button" onClick={() => { setBase(endpoint.base); setProtocol(endpoint.protocol); invalidateCatalog(); }}>使用此基础地址和协议</button>
        </> : <p className="muted">{base.trim() ? <>消息将发往 <code>{base.trim().replace(/\/+$/, "")}{sourceProtocols[protocol].path}</code></> : "可填写厂商提供的基础地址，或粘贴完整的消息接口地址。"}</p>}
      </div>
      <p className="muted">类别只记录你的声明，不证明免费，也不会自动授权使用订阅。实际可用仍取决于已许可的费用范围、当前模型费用依据及其他可用条件。</p>
      <label className="field">API Key
        <input type="password" value={key} disabled={saving} autoComplete="off" onChange={e => { setKey(e.target.value); invalidateCatalog(); }} placeholder="可选，保存后立即生效" />
      </label>
      {appCredential && <AppKeyDestination base={addressError || endpoint || catalogBase ? "" : base.trim()} confirmed={confirmedKey} disabled={saving} onConfirm={value => { setConfirmedKey(value); setDraftRevision(revision => revision + 1); }} />}
      <DraftModelCatalog key={draftRevision} base={addressError || endpoint || catalogBase ? "" : base.trim()} protocol={protocol}
        credential={vendorKeyValue(key)} confirmed={confirmedKey} disabled={saving || (appCredential && !confirmedKey)} models={models} onSelect={setModels} />
      <label className="field">模型 ID
        <input value={models} disabled={saving} onChange={e => setModels(e.target.value)}
          placeholder="逗号分隔，如 glm-4.5-flash, glm-4.6v-flash" />
      </label>
      <div className="actions">
        <button className="button-primary" type="submit" disabled={saving || !kind || !id || Boolean(idError) || !base.trim() || !models.trim() || Boolean(endpoint || catalogBase || addressError) || (appCredential && !confirmedKey)}>
          {saving ? "保存中…" : "保存模型源"}
        </button>
      </div>
    </form>
  );
}

// 从 cc-switch 导入(勾选即新增,cc-switch-import-design §4.4):
// 候选列表按行勾选,skip 行灰显不可选;提交后逐行报告 added/failed。
function CcSwitchImportDialog({ onClose, onImported, setErr }: {
  onClose: () => void;
  onImported: () => void;
  setErr: (s: string) => void;
}) {
  const [items, setItems] = useState<CcSwitchCandidate[] | null>(null);
  const [loadError, setLoadError] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [importing, setImporting] = useState(false);
  const [result, setResult] = useState<CcSwitchImportResult | null>(null);

  useEffect(() => {
    fetchJson<{ items?: CcSwitchCandidate[] }>("/admin/import/cc-switch", { cache: "no-store" })
      .then(page => setItems(page.items ?? []))
      .catch(e => setLoadError(String(e)));
  }, []);

  const submit = async () => {
    if (!selected.length || importing) return;
    setImporting(true);
    try {
      const receipt = await postJson<CcSwitchImportResult>("/admin/import/cc-switch", { refs: selected });
      setResult(receipt);
      if (receipt.added.length) onImported();
    } catch (e) {
      setErr(`从 cc-switch 导入失败:${e}`);
    } finally {
      setImporting(false);
    }
  };

  const toggle = (reference: string) => {
    setSelected(current => current.includes(reference)
      ? current.filter(ref => ref !== reference)
      : [...current, reference]);
  };

  return (
    <Dialog labelledBy="ccswitch-import-title" busy={importing} onClose={onClose} className="modal-wide">
      <div className="modal-header"><h2 id="ccswitch-import-title">从 cc-switch 导入</h2></div>
      <div className="modal-body">
        {loadError && <p role="alert">读取 cc-switch 配置失败 · {loadError}</p>}
        {items == null && !loadError && <p className="status-loading" role="status">正在读取 cc-switch 配置…</p>}
        {items != null && items.length === 0 && (
          <p className="muted">未找到 cc-switch 配置(需要 ~/.cc-switch/cc-switch.db),或其中没有可导入的第三方模型源。</p>
        )}
        {items != null && items.length > 0 && (
          <>
            <p className="muted">勾选要导入的模型源;官方登录与本地代理行不导入,key 导入后保存在钥匙串。</p>
            <ul className="data-list" aria-label="cc-switch 候选列表">
              {items.map(item => {
                const provider = item.provider;
                return (
                  <li key={item.reference} className={provider ? "" : "muted"}>
                    <label>
                      <input
                        type="checkbox"
                        aria-label={`导入 ${item.name}`}
                        checked={selected.includes(item.reference)}
                        disabled={importing || provider == null || result != null}
                        onChange={() => toggle(item.reference)}
                      />{" "}
                      <strong>{item.name}</strong>
                      <span className="row-meta">
                        {" "}{item.source}
                        {provider ? ` · ${provider.base} · ${provider.protocol === "anthropic" ? "Anthropic Messages" : provider.protocol === "responses" ? "Responses" : "Chat Completions"} · ${provider.models.length} 个模型 → 源 ID ${provider.id}` : null}
                      </span>
                      {provider == null && item.skip && <div className="muted">{item.skip}</div>}
                    </label>
                  </li>
                );
              })}
            </ul>
            {result && (
              <div role="status">
                {result.added.length > 0 && <p>已导入:{result.added.join("、")}</p>}
                {result.failed.map(failure => (
                  <p key={failure.reference} className="alert error" role="alert">导入失败 · {failure.error}</p>
                ))}
                {!result.added.length && !result.failed.length && <p className="muted">没有导入任何源。</p>}
              </div>
            )}
          </>
        )}
      </div>
      <div className="modal-actions">
        <button autoFocus disabled={importing} onClick={onClose}>{result ? "关闭" : "取消"}</button>
        {result == null && (
          <button className="button-primary" disabled={importing || !selected.length} onClick={() => void submit()}>
            {importing ? "导入中…" : `导入 ${selected.length || ""}`}
          </button>
        )}
      </div>
    </Dialog>
  );
}

function ProviderEditor({ provider, onClose, onSaved }: {
  provider: ProviderSourceRow;
  onClose: () => void;
  onSaved: (issue: string | null) => void;
}) {
  const [base, setBase] = useState(provider.base);
  const [text, setText] = useState((provider.models ?? []).join("\n"));
  const [kind, setKind] = useState(provider.kind);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [catalog, setCatalog] = useState<string[] | null>(null);
  const [catalogError, setCatalogError] = useState("");
  const [reading, setReading] = useState(false);
  const [search, setSearch] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const catalogRequest = useRef<AbortController | null>(null);
  useEffect(() => () => catalogRequest.current?.abort(), []);
  const address = base.trim();
  const models = text.split(/[\n,]/).map(model => model.trim()).filter(Boolean);
  const [limit, setLimit] = useState(100);
  const matchingModels = rankModels(catalog ?? [], search, id => provider.model_facts?.[id]?.name).map(hit => hit.id);

  const clearCatalog = () => {
    catalogRequest.current?.abort();
    catalogRequest.current = null;
    setLimit(100);
    setReading(false);
    setCatalog(null);
    setCatalogError("");
    setSearch("");
    setSelected([]);
  };

  const readCatalog = async () => {
    if (saving || address !== provider.base || provider.model_discovery_supported !== true) return;
    clearCatalog();
    const request = new AbortController();
    catalogRequest.current = request;
    setReading(true);
    try {
      const result = await fetchJson<ProviderModelCatalog>(
        `/admin/providers/${encodeURIComponent(provider.id)}/model-catalog`,
        { signal: request.signal, cache: "no-store" },
      );
      if (!request.signal.aborted) setCatalog(result.models);
    } catch (e) {
      if (!request.signal.aborted) setCatalogError(String(e));
    } finally {
      if (!request.signal.aborted) setReading(false);
    }
  };

  const save = async () => {
    if (saving || reading) return;
    setSaving(true);
    setError("");
    try {
      const result = await postJson<{ opencode_issue: string | null }>(
        `/admin/providers/${encodeURIComponent(provider.id)}/models`, {
          models,
          kind,
          base: address === provider.base ? undefined : address,
        },
      );
      onSaved(result.opencode_issue);
    } catch (e) {
      setError(String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog labelledBy="provider-editor-title" busy={saving} onClose={onClose} className="modal-wide">
      <div className="modal-header"><h2 id="provider-editor-title">编辑来源 {provider.id}</h2></div>
      <div className="modal-body">
        <label className="field">上游地址
          <input
            name="base"
            type="url"
            value={base}
            onChange={e => { clearCatalog(); setBase(e.target.value); }}
            aria-describedby="provider-editor-base-hint"
            disabled={saving}
          />
        </label>
        <p className="muted" id="provider-editor-base-hint">只可修改路径，地址须使用相同的协议、主机和端口。</p>
        <label className="field">来源类别（你的声明）
          <select value={kind} onChange={e => setKind(e.target.value)} disabled={saving}>
            <option value="free_tier">官方免费档（自行声明）</option>
            <option value="subscription">自有订阅（自行声明）</option>
          </select>
        </label>
        <p className="muted">类别只记录你的声明，不证明免费，也不会自动授权使用订阅。实际可用仍取决于已许可的费用范围、当前模型费用依据及其他可用条件。</p>
        <label className="field">模型 ID，按行或逗号分隔
          <textarea rows={5} value={text} onChange={e => setText(e.target.value)} autoFocus disabled={saving} />
        </label>
        {provider.model_discovery_supported === true && (
          <div>
            <button type="button" className="ghost" disabled={saving || reading || address !== provider.base}
              onClick={() => void readCatalog()}>{reading ? "读取中…" : "读取来源模型"}</button>{" "}
            {reading && <button type="button" className="ghost" onClick={clearCatalog}>取消读取</button>}
            <p className="muted">读取已保存连接的供应商目录。模型是否有免费额度、支持工具或可推理，需另行确认。</p>
            {address !== provider.base && <p className="muted">请先保存上游地址，再读取来源模型。</p>}
            {reading && <p role="status">正在读取来源模型…</p>}
            {catalogError && <p role="alert">读取来源模型失败 · {catalogError}</p>}
            {catalog && (catalog.length === 0 ? <p role="status">来源模型目录为空。</p> : (
              <>
                <label className="field">搜索来源模型
                  <input aria-label="搜索来源模型" value={search} disabled={saving} onChange={e => {setLimit(100); setSearch(e.target.value);}} />
                </label>
                <p className="muted">匹配 {matchingModels.length} 个 · 已选择 {selected.length} 个。</p>
                <ul className="catalog-list" aria-label="来源模型目录">
                  {matchingModels.slice(0, limit).map(model => (
                    <li key={model}>
                      <label><input type="checkbox" aria-label={`选择模型 ${model}`} checked={selected.includes(model)} disabled={saving}
                        onChange={() => setSelected(current => current.includes(model) ? current.filter(id => id !== model) : [...current, model])} /> {model}</label>
                    </li>
                  ))}
                </ul>
                {matchingModels.length > limit && <button type="button" className="ghost" onClick={() => setLimit(limit + 100)}>显示更多来源模型</button>}
                <button type="button" className="ghost" disabled={saving || selected.length === 0} onClick={() => {
                  setText([...new Set([...models, ...selected])].join("\n"));
                  setSelected([]);
                }}>加入模型草稿</button>
              </>
            ))}
          </div>
        )}
        {error && <p className="alert error" role="alert">{error}</p>}
      </div>
      <div className="modal-actions">
        <button disabled={saving} onClick={onClose}>取消</button>
        <button className="button-primary" disabled={saving || reading || !address || models.length === 0} onClick={save}>{saving ? "保存中…" : "保存"}</button>
      </div>
    </Dialog>
  );
}

// Provider 页(ui-design §6.2):行主体 = 名称/类别/模型/key 布尔/
// 服务 agent 数;[+ 添加 Provider] 卡片流;底部"可反代的 Agents"
// 只读区(设置页已独立为最右页签,2026-11-06 用户拍板)。
function OpenRouterCachedModels({setErr,snapshot}:{setErr:(error:string)=>void;snapshot?:OpenRouterCatalog|null}) {
  const [cache,setCache]=useState<import("./api").ModelDirectory|null>(null);
  const [readFailure,setReadFailure]=useState(false);
  const [reading,setReading]=useState(true);
  const [readAttempt,setReadAttempt]=useState(0);
  useEffect(()=>{
    const request=new AbortController();
    setReading(true);setReadFailure(false);
    fetchJson<import("./api").ModelDirectory>("/admin/providers/openrouter/catalog",{signal:request.signal})
      .then(value=>{if(!request.signal.aborted)setCache(value);})
      .catch(error=>{if(!request.signal.aborted){setReadFailure(true);setErr(`读取OpenRouter缓存目录失败：${error}`);}})
      .finally(()=>{if(!request.signal.aborted)setReading(false);});
    return()=>request.abort();
  },[readAttempt]);
  const currentSnapshot=snapshot && snapshot.fetched_at!==null && snapshot.fetched_at>=(cache?.fetched_at??0) ? snapshot : null;
  const readStatus=readFailure ? <p className="error" role="alert">缓存目录读取失败，当前状态未确认。<button disabled={reading} onClick={()=>setReadAttempt(current=>current+1)}>重试只读缓存</button></p> : null;
  if(currentSnapshot)return <>
    {readStatus}
    <p>获取于 {fmtTime(currentSnapshot.fetched_at!)}{currentSnapshot.stale ? " · 已过期" : ""}{currentSnapshot.issue ? " · 最近读取失败，保留上次结果" : ""}</p>
    <ul className="catalog-list">{currentSnapshot.models.map(model=><li key={model.id}>{model.id} · {model.tools?"支持工具":"工具能力未确认"}{model.context ? ` · ${model.context.toLocaleString()} token 上下文` : ""}</li>)}</ul>
    {!currentSnapshot.models.length && <p>缓存中暂无模型。</p>}
  </>;
  return <>{readStatus}{!cache ? !readFailure && <p role="status">正在读取缓存目录…</p> : <>
    <p>{cache.fetched_at ? `获取于 ${fmtTime(cache.fetched_at)}` : "尚无完整目录"}{cache.stale ? " · 已过期" : ""}{cache.issue ? " · 最近读取失败，保留上次结果" : ""}</p>
    <ul className="catalog-list">{cache.models.map(model=><li key={model.id}>{model.id}<ModelFactsText facts={model.facts} /></li>)}</ul>
    {!cache.models.length && <p>缓存中暂无模型。</p>}
  </>}</>;
}

export function Providers({ setErr, onReturn, returnLabel, onBusyChange, startAdding = false, target }: {
  setErr: (s: string) => void; onReturn?: () => void; returnLabel?: string; onBusyChange?: (busy: boolean) => void; startAdding?: boolean;
  target?: SourceDestination;
}) {
  const [data, setData] = useState<ProvidersPage | null>(null);
  const [agents, setAgents] = useState<AgentsPage | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [agentsFailed, setAgentsFailed] = useState(false);
  const [adding, setAdding] = useState(startAdding);
  const [addChoice, setAddChoice] = useState<string | null>(null);
  const [addBusy,setAddBusy]=useState(false);
  const presetBusy = useCallback((_id: string, busy: boolean) => setAddBusy(busy), []);
  const [costBusy, setCostBusy] = useState(false);
  const [costFrom, setCostFrom] = useState<string | null>(null);
  const costReturn = useRef<HTMLButtonElement>(null);
  const [repair, setRepair] = useState<{ id: string; model: string; identity: string } | null>(null);
  const returnTrigger = useRef<HTMLButtonElement>(null);
  const addTrigger = useRef<HTMLButtonElement>(null);
  const taskTrigger=useRef<HTMLButtonElement|null>(null);
  const [checks, setChecks] = useState<Record<string, ProviderCheck | "checking">>({});
  const checkRequests = useRef(new Map<string, AbortController>());
  const [checkIssues, setCheckIssues] = useState<Record<string, string>>({});
  const providerRead = useRef<AbortController | null>(null);
  const agentsRead = useRef<AbortController | null>(null);
  const routingRequest = useRef<AbortController | null>(null);
  const directoryRequest = useRef<AbortController | null>(null);
  const [directoryIssue, setDirectoryIssue] = useState("");
  const [routingNotice, setRoutingNotice] = useState<{id:string; identity:string; action:"pause"|"resume-routing"; target:boolean; unknown:boolean; message:string} | null>(null);
  const providerConnections=useRef(new Map<string,string>());
  const [checkModels, setCheckModels] = useState<Record<string, string>>({});
  const [refreshing, setRefreshing] = useState(false);
  const [routingPending, setRoutingPending] = useState(false);
  const [editingProvider, setEditingProvider] = useState<ProviderSourceRow | null>(null);
  const [deleteProvider, setDeleteProvider] = useState<ProviderSourceRow | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [ccImporting, setCcImporting] = useState(false);
  // 首次进入额度任务才读取历史，返回保留同一组件。
  const [quotaVisited, setQuotaVisited] = useState<Record<string, boolean>>(target?.section === "quota" ? { [target.id]: true } : {});
  const [directoryVisited, setDirectoryVisited] = useState<Record<string, boolean>>({});
  const [managed, setManaged] = useState<Record<string, boolean>>(target ? { [target.id]: true } : {});
  const [activeProvider, setActiveProvider] = useState<string | null>(target?.id ?? null);
  const [purpose, setPurpose] = useState<string>(target?.section ?? "manage");
  const [catalogVisible, setCatalogVisible] = useState(false);
  const [catalogVisited, setCatalogVisited] = useState(false);
  const [providerBusy,setProviderBusy]=useState<Record<string,boolean>>({});
  const [directoryBusy,setDirectoryBusy]=useState<Record<string,boolean>>({});
  const keyActivity=useCallback((id:string,busy:boolean)=>setProviderBusy(current=>current[id]===busy?current:{...current,[id]:busy}),[]);
  const directoryActivity=useCallback((id:string,busy:boolean)=>setDirectoryBusy(current=>current[id]===busy?current:{...current,[id]:busy}),[]);

  const providerRevision = useRef(0);
  const newlyAdded = useRef<string | null>(null);
  const [savedWarning, setSavedWarning] = useState<{id:string; message:string} | null>(null);
  const [search,setSearch] = useState("");
  const [filter,setFilter] = useState<"all"|"mine"|"attention">("all");
  const loadProviders = (keyOnly = false, externalSignal?: AbortSignal, snapshotOnly = false) => {
    const revision = ++providerRevision.current;
    providerRead.current?.abort();
    const request = new AbortController();
    providerRead.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000), ...(externalSignal ? [externalSignal] : [])]);
    return waitForSource(fetchJson<ProvidersPage>(keyOnly ? "/admin/providers?sample=openrouter" : onReturn || snapshotOnly || externalSignal ? "/admin/providers?sample=0" : "/admin/providers", { signal, cache: "no-store" }), signal).then(value => {
      if (revision !== providerRevision.current) return;
      const changed:string[]=[];
      const nextConnections = new Map<string, string>();
      for(const provider of value.providers??[]) {
        const identity=provider.source_health?.cost.connection_identity??provider.base;
        const previous=providerConnections.current.get(provider.id);
        if(previous!==undefined && previous!==identity) {
          changed.push(provider.id);
          checkRequests.current.get(provider.id)?.abort(); checkRequests.current.delete(provider.id);
        }
        nextConnections.set(provider.id,identity);
      }
      for (const id of providerConnections.current.keys()) {
        if (!nextConnections.has(id)) {
          changed.push(id);
          checkRequests.current.get(id)?.abort(); checkRequests.current.delete(id);
        }
      }
      providerConnections.current = nextConnections;
      setRoutingNotice(current => current && nextConnections.get(current.id) !== current.identity ? null : current);
      if(changed.length) {
        setChecks(current=>Object.fromEntries(Object.entries(current).filter(([id])=>!changed.includes(id))));
        setCheckIssues(current=>Object.fromEntries(Object.entries(current).filter(([id])=>!changed.includes(id))));
      }
      setData(value);
      setLoadFailed(false);
      const id = newlyAdded.current;
      if (id) {
        newlyAdded.current = null;
        setAdding(false); setAddChoice(null); setAddBusy(false);
        if (value.providers?.some(provider => provider.id === id)) {
          taskTrigger.current = addTrigger.current;
          setManaged(current => ({ ...current, [id]: true })); setPurpose("manage"); setActiveProvider(id);
        } else setErr("来源已保存，但在当前列表中找不到，请刷新后核对。");
      }
      return value;
    }).catch(error => {
      if (revision === providerRevision.current) {
        if (newlyAdded.current) {
          newlyAdded.current = null;
          setAdding(false); setAddChoice(null); setAddBusy(false);
          throw new Error("来源已保存，请刷新模型源列表查看。");
        }
        throw error;
      }
    }).finally(() => { if (providerRead.current === request) providerRead.current = null; });
  };
  const load = () => {
    loadProviders().catch(e => { setLoadFailed(true); setErr(String(e)); });
    agentsRead.current?.abort();
    const request = new AbortController(); agentsRead.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    waitForSource(fetchJson<AgentsPage>("/admin/agents", { signal }), signal)
      .then(value => { if (agentsRead.current === request) { setAgents(value); setAgentsFailed(false); } })
      .catch(e => { if (agentsRead.current === request) { setAgentsFailed(true); setErr(String(e)); } });
  };
  useEffect(load, [setErr]);
  useEffect(() => {
    if (onReturn) return;
    const timer = window.setInterval(() => {
      loadProviders().catch(error => { setLoadFailed(true); setErr(String(error)); });
    }, 30_000);
    return () => { window.clearInterval(timer); providerRevision.current += 1; };
  }, [setErr, Boolean(onReturn)]);
  useEffect(() => {
    const requests = checkRequests.current;
    return () => {
      providerRevision.current += 1;
      providerRead.current?.abort(); providerRead.current = null;
      agentsRead.current?.abort(); agentsRead.current = null;
      routingRequest.current?.abort(); routingRequest.current = null;
      directoryRequest.current?.abort(); directoryRequest.current = null;
      for (const request of requests.values()) request.abort();
      requests.clear();
    };
  }, []);

  useEffect(()=>{
    if(data && activeProvider && !data.providers?.some(provider=>provider.id===activeProvider))setActiveProvider(null);
  },[data,activeProvider]);

  const navigationLocked = costBusy || addBusy || refreshing || routingPending || deleting || Boolean(ccImporting || deleteProvider || editingProvider) || Object.values(providerBusy).some(Boolean) || Object.values(directoryBusy).some(Boolean) || Object.values(checks).some(value => value === "checking");
  useEffect(() => { onBusyChange?.(navigationLocked); return () => onBusyChange?.(false); }, [navigationLocked, onBusyChange]);
  const hasReturn = Boolean(onReturn);
  const hasData = Boolean(data);
  useEffect(() => { if (hasReturn) returnTrigger.current?.focus(); }, [hasReturn, hasData]);
  const returnControl = onReturn && <div className="guide setup-guide">
    <p>在这里准备来源和费用范围。返回后会重新读取设置，这一步不会调用模型。</p>
    <button ref={returnTrigger} disabled={navigationLocked} onClick={() => { if (!navigationLocked) onReturn(); }}>{returnLabel || "返回原工具任务"}</button>
  </div>;
  if (!data) return <>{returnControl}<p className="status-loading" role="status">{loadFailed ? "模型源暂不可读取。" : "正在读取模型源…"}{loadFailed && <button className="ghost" onClick={load}>重试</button>}</p></>;

  const rows = data.providers || [];
  const configured = (p: ProviderSourceRow) => p.source === "custom" || p.ready || p.key_set || p.key_source === "keychain_unavailable" ||
    p.source_health?.credential.present || p.source_health?.credential.required === false;
  const needsAttention = (p: ProviderSourceRow) => {
    const check = checks[p.id];
    const selected = p.models?.find(model=>model===checkModels[p.id]) ?? p.models?.[0];
    const failed = check && check !== "checking" && check.model === selected && check.status !== "ok";
    return configured(p) && (failed || p.paused || p.routing_disabled || p.quota?.issue ||
      p.key_source === "keychain_unavailable" || !(p.source_health?.credential.usable ?? p.ready));
  };
  const visibleRows = rows.filter(p => matchesSource(p, search) &&
    (filter === "mine" ? configured(p) : filter === "attention" ? needsAttention(p) : true))
    .sort((a,b)=> Number(!!configured(b))-Number(!!configured(a)));
  const preset = rows.find(p => p.source === "preset" && p.id === addChoice);
  const directory = data.openrouter_catalog;
  const detected = (agents?.agents || []).filter(a => supportsWiring(a.id) && a.detected);
  const wiredCount = detected.filter(a => a.wired).length;
  const showQuota = (id: string) => {
    setPurpose("quota");
    setQuotaVisited(current => ({ ...current, [id]: true }));
  };

  const invalidateCheck = (id: string) => {
    checkRequests.current.get(id)?.abort();
    checkRequests.current.delete(id);
    setChecks(current => {
      const next = { ...current };
      delete next[id];
      return next;
    });
  };

  const remove = async (p: ProviderSourceRow) => {
    if (deleting) return;
    setDeleting(true);
    try {
      const receipt = await deleteJson<OpenCodeSyncReceipt>(`/admin/providers/${p.id}`);
      invalidateCheck(p.id);
      reportOpenCodeSync(receipt, setErr);
      setDeleteProvider(null);
      setActiveProvider(current=>current===p.id?null:current);
      load();
    } catch (e) {
      setErr(`删除 ${p.id} 失败:${e}`);
      setDeleteProvider(null);
      load();
    } finally {
      setDeleting(false);
    }
  };

  const check = async (p: ProviderSourceRow, model: string | undefined) => {
    if (!model || checkRequests.current.has(p.id)) return;
    const request = new AbortController();
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(65000)]);
    checkRequests.current.set(p.id, request);
    setCheckIssues(current => ({ ...current, [p.id]: "" }));
    setChecks(current => ({ ...current, [p.id]: "checking" }));
    try {
      const result = await waitForSource(postJson<ProviderCheck>(`/admin/providers/${encodeURIComponent(p.id)}/check?${new URLSearchParams({model})}`, {}, signal), signal);
      if (checkRequests.current.get(p.id) !== request) return;
      checkRequests.current.delete(p.id);
      setChecks(current => ({ ...current, [p.id]: result }));
    } catch {
      if (checkRequests.current.get(p.id) !== request) return;
      invalidateCheck(p.id);
      setCheckIssues(current => ({ ...current, [p.id]: "检测结果尚未确认。已停止本地等待，模型调用可能仍在进行。请先核对来源状态，避免重复检测。" }));
    }
  };

  const reconcileRouting = async () => {
    if (!routingNotice?.unknown || routingRequest.current) return;
    const notice = routingNotice;
    const request = new AbortController(); routingRequest.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    setRoutingPending(true);
    try {
      const page = await loadProviders(false, signal);
      if (routingRequest.current !== request || providerConnections.current.get(notice.id) !== notice.identity) return;
      const provider = page?.providers?.find(row => row.id === notice.id);
      const actual = notice.action === "pause" ? provider?.paused : provider?.routing_disabled;
      if (typeof actual !== "boolean") throw new Error("missing_routing_state");
      setRoutingNotice({ ...notice, unknown: false, message: actual === notice.target
        ? "已核对，当前路由状态符合刚才的目标。"
        : "已核对，当前路由状态与刚才的目标不同。请按当前状态重新选择操作。" });
    } catch {
      if (routingRequest.current === request && providerConnections.current.get(notice.id) === notice.identity) setRoutingNotice({ ...notice, message: "路由状态尚未确认。读取当前状态失败，请稍后再核对；未重新提交更改。" });
    } finally {
      if (routingRequest.current === request) { routingRequest.current = null; setRoutingPending(false); }
    }
  };

  const updateRouting = async (p: ProviderSourceRow, action: "pause" | "resume-routing") => {
    if (routingRequest.current || routingNotice?.unknown) return;
    const request = new AbortController(); routingRequest.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(8000)]);
    const notice = { id: p.id, identity: p.source_health?.cost.connection_identity ?? p.base,
      action, target: action === "pause" ? !p.paused : false, unknown: true,
      message: "路由状态尚未确认。已停止本地等待，更改可能已经生效；请先核对当前状态，避免重复提交。" };
    setRoutingPending(true); setRoutingNotice(null);
    try {
      await waitForSource(postJson(`/admin/providers/${encodeURIComponent(p.id)}/${action}`, action === "pause" ? { paused: !p.paused } : {}, signal), signal);
      const page = await loadProviders(false, signal);
      if (routingRequest.current !== request || providerConnections.current.get(p.id) !== notice.identity) return;
      const current = page?.providers?.find(row => row.id === p.id);
      const actual = action === "pause" ? current?.paused : current?.routing_disabled;
      if (actual !== notice.target) throw new Error("routing_state_not_confirmed");
      setRoutingNotice({ ...notice, unknown: false, message: "已核对，当前路由状态符合刚才的目标。" });
    } catch {
      if (routingRequest.current === request && providerConnections.current.get(p.id) === notice.identity) setRoutingNotice(notice);
    } finally {
      if (routingRequest.current === request) { routingRequest.current = null; setRoutingPending(false); }
    }
  };

  const readDirectoryState = async () => {
    try { if (await loadProviders(false, undefined, true)) setDirectoryIssue("已重新读取本地目录状态，未重新请求厂商刷新。"); }
    catch { setDirectoryIssue("本地目录状态暂不可读，保留上次目录。请稍后重新读取。"); }
  };
  const refreshDirectory = async () => {
    if (directoryRequest.current) return;
    const request = new AbortController(); directoryRequest.current = request;
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(20000)]);
    setRefreshing(true); setDirectoryIssue("");
    try {
      const result = await waitForSource(postJson<OpenRouterCatalog>("/admin/providers/openrouter/catalog", {}, signal), signal);
      if (directoryRequest.current !== request) return;
      reportOpenCodeSync(result, setErr);
      if (!await loadProviders(false, signal)) throw new Error("directory_read_superseded");
    } catch {
      if (directoryRequest.current === request) setDirectoryIssue("目录刷新结果尚未确认，保留上次目录。已停止本地等待，厂商请求可能仍在进行；可先读取本地目录状态。");
    } finally {
      if (directoryRequest.current === request) { directoryRequest.current = null; setRefreshing(false); }
    }
  };

  const returnFromCost = () => {
    if (!costFrom) return;
    setActiveProvider(rows.some(row => row.id === costFrom) ? costFrom : null);
    setCostFrom(null);
    requestAnimationFrame(() => document.getElementById("admission-" + costFrom)?.focus());
  };

  return (
    <div className="providers-page management-page">
      {returnControl}
      {loadFailed && <p role="alert">来源列表读取失败，保留上次状态。<button onClick={load}>重新读取来源</button></p>}
      {routingPending && <p role="status">正在处理路由状态…<button onClick={() => routingRequest.current?.abort()}>停止等待路由更新</button></p>}
      {routingNotice && <p role="status">{routingNotice.id} · {routingNotice.message}
        {routingNotice.unknown && <button disabled={routingPending} onClick={() => void reconcileRouting()}>核对路由状态</button>}
      </p>}
      {refreshing && <p role="status">正在刷新厂商目录…<button onClick={() => directoryRequest.current?.abort()}>停止等待目录刷新</button></p>}
      {directoryIssue && <p role="status">{directoryIssue}<button disabled={refreshing} onClick={() => void readDirectoryState()}>读取本地目录状态</button></p>}
      <div className="task-workspace-pane" hidden={activeProvider!==null || catalogVisible || adding}>
      {costFrom && <div>
        <button ref={costReturn} disabled={costBusy} onClick={returnFromCost}>返回模型源 · {costFrom}</button>
        <p>保存费用选择后会返回 {costFrom} 查看可选模型。</p>
      </div>}
      {!costFrom && <div className="page-heading">
        <div>
          <h2 className="page-title">模型源</h2>
          <p className="page-description">管理账号和厂商 Key，核对可用模型。</p>
        </div>
        <span className="actions">
          <button className="ghost" onClick={() => setCcImporting(true)}>从 cc-switch 导入</button>
          <button className="button-primary" ref={addTrigger} onClick={event=>{taskTrigger.current=event.currentTarget;setAddChoice(null);setAdding(true);}}>
            添加模型源
          </button>
        </span>
      </div>}
      <CostIntentPanel editing={!!costFrom} providers={rows} onSaved={() => { load(); returnFromCost(); }} onBusyChange={setCostBusy} />
      {!costFrom && <div className="source-tools">
        <input type="search" value={search} onChange={e=>setSearch(e.target.value)} aria-label="搜索模型源" placeholder="搜索厂商、源 ID 或模型"/>
        <div className="source-filters" role="group" aria-label="来源筛选">
          {([["all","全部"],["mine","已配置"],["attention","需检查"]] as const).map(([id,label])=>
            <button key={id} className="ghost" aria-pressed={filter===id} onClick={()=>setFilter(id)}>{label}</button>)}
        </div>
      </div>}
      {!costFrom && <div className="data-list" aria-label="模型源列表">
        {rows.length>0 && !visibleRows.length && <div className="empty-state">没有符合条件的来源。
          <button className="ghost" onClick={()=>{setSearch("");setFilter("all");}}>显示全部来源</button></div>}
        {visibleRows.map(p => {
          const result = checks[p.id];
          const models = p.models ?? [];
          const checkModel = models.find(model => model === checkModels[p.id]) ?? models[0];
          return (
            <div className="data-row provider-row" key={p.id}>
              <div className="provider-summary">
                <span className="row-main">
                  <span className="row-title">
                    <strong>{sourceName(p.id)}</strong>
                    {sourceName(p.id)!==p.id && <span className="muted">{p.id}</span>}
                    <span className={`badge ${p.source_health?.cost.subscription_eligible ? "subscription" : "off"}`}>{
                      p.source_health?.cost.subscription_eligible ? "个人订阅通道" :
                      p.source_health?.cost.basis === "confirmed_free" ? "有已确认的免费模型" :
                      p.kind === "subscription" ? "订阅条件未确认" : "免费条件未确认"}</span>
                    {p.source === "custom" && <span className="badge off">自定义</span>}
                    {p.id === "claude-cli" && p.paused ? (
                      <span className="badge off">来源未启用</span>
                    ) : p.source_health?.credential.required === false ? (
                      <span className="badge off">无需凭据</span>
                    ) : p.key_source === "keychain_unavailable" ? (
                      <span className="badge off">钥匙串暂不可读</span>
                    ) : p.store_key && p.key_source === "saved" ? (
                      <span className="badge success">已保存 Key</span>
                    ) : p.store_key && p.key_source === "environment" ? (
                      <span className="badge success">环境变量 Key</span>
                    ) : p.key_source === "opencode" ? (
                      <span className="badge success">来自 OpenCode（只读）</span>
                    ) : p.key_set ? (
                      <span className="badge success">凭据已设置</span>
                    ) : p.ready ? (
                      <span className="badge success">凭据已就绪</span>
                    ) : (
                      <span className="badge off">凭据未设置</span>
                    )}
                  </span>
                  <span className="row-meta">
                    {models.length} 个模型
                    {(p.util_5h != null || p.util_7d != null) && (
                      <span title="各窗口已用百分比；在额度历史查看重置时间与读数来源">
                        用量 {p.quota?.windows?.length ? p.quota.windows.map(window => `${window.id} ${window.used_percent.toFixed(0)}%${window.stale ? "（旧）" : ""}`).join(" / ") : fmtUtil(p)}
                        {!p.quota?.windows?.length && p.resets_at != null && ` · ${fmtTime(p.resets_at)} 重置`}
                      </span>
                    )}
                    {p.id === "claude-cli" && <span>本机官方 Claude CLI · 待实机验证 · 套餐与额度未知</span>}
                    {p.id === "chatgpt" && <span>登录来源：{p.login_source === "codex" ? "Codex" : p.login_source === "opencode" ? "OpenCode" : "未知"}</span>}
                    {p.paused && <span className="badge warn">推理已暂停</span>}
                    {p.quota?.issue && <span className="badge warn">额度查询暂不可用</span>}
                    {p.free_requests?.some(entry=>entry.status!=="eligible") && <span className="badge warn">免费请求受限 · {fmtRouteReason(p.free_requests.find(entry=>entry.status!=="eligible")!.status)}</span>}
                    {p.routing_disabled && <span className="badge bad">因上游限制已停用</span>}
                    {Array.isArray(p.routing_status) && p.routing_status.some(entry => entry && typeof entry.status === "string" && entry.status !== "eligible") && <span className="badge warn">有模型暂不可用</span>}
                    {result && result !== "checking" && result.model === checkModel && <span>最近检测：{fmtRouteReason(result.status)}</span>}
                  </span>
                </span>
                <span className="row-actions"><button onClick={event => {taskTrigger.current=event.currentTarget;setManaged(current=>({...current,[p.id]:true}));setActiveProvider(p.id);setPurpose("manage");}}>管理</button></span>
              </div>
            </div>
          );
        })}
        {!rows.length && <div className="empty-state">
          <p>还没有模型源，请先准备你有权使用的外部来源。</p>
          <p>已有受支持的 ChatGPT 登录：到“设置 → 登录与连接”核对 Codex 或 OpenCode 登录来源。</p>
          <p>已有 API Key：添加模型源，填写厂商提供的地址、协议与模型。</p>
          <p>两者都没有：先向厂商准备可用账户或 Key；本应用不附送账号或额度。</p>
          <p>准备后仍需可运行的工具、符合条件的模型和明确的费用许可；添加来源不代表已可调用。</p>
        </div>}
      </div>}
      </div>
      {adding && <TaskView title={preset ? `连接 ${sourceName(preset.id)}` : addChoice === "custom" ? "手动添加自定义来源" : "添加模型源"} busy={addBusy || refreshing}
        backLabel={addChoice ? "返回厂商列表" : "返回模型源"}
        onBack={() => { if (addChoice) setAddChoice(null); else { setAdding(false); window.requestAnimationFrame(() => addTrigger.current?.focus()); } }}>
        {addChoice === "custom" ? <AddForm existing={rows.map(row => row.id)} onBusyChange={setAddBusy}
          onDone={(id,warning) => {
            setSearch(""); setFilter("all"); setSavedWarning(warning ? {id,message:warning} : null);
            newlyAdded.current = id; load();
          }}
          setErr={setErr}
        /> : preset ? <section className="preset-connect">
          <PresetHelp provider={preset} />
          {preset.id === "openrouter" && <OpenRouterFreeEvidence provider={preset} catalog={directory} refreshing={refreshing} onRefresh={refreshDirectory} />}
          {preset.id==="zhipu" && <ZhipuPrice provider={preset} onRefresh={load}/>}
          {preset.store_key && <>
            <h4>{preset.source_health?.cost.subscription_eligible ? "订阅专用 Key" : "厂商 API Key"}</h4>
            <p className="muted">这个 Key 仅供 Aubridge 访问厂商。接入聊天应用时，请使用单独签发的应用凭据。</p>
            <KeyForm key={preset.id} p={preset} onBusyChange={presetBusy} onDone={() => { invalidateCheck(preset.id); load(); }} setErr={setErr} />
          </>}
          {preset.id === "openrouter" && preset.key_set && <OpenRouterKeyFacts status={data.openrouter_key_status} onRead={() => loadProviders(true).then(() => {})} />}
          <div className="actions"><button className="ghost" disabled={addBusy} onClick={() => { setAdding(false); setAddChoice(null); setManaged(current=>({...current,[preset.id]:true})); setPurpose("manage"); setActiveProvider(preset.id); }}>查看来源状态与检测</button></div>
        </section> : <SourcePicker rows={rows} onPick={setAddChoice} onCustom={() => setAddChoice("custom")} />}
      </TaskView>}
      {rows.map(p => {
        if(!managed[p.id])return null;
        const result=checks[p.id];
        const models=p.models??[];
        const checkModel=models.find(model=>model===checkModels[p.id])??models[0];
        const lastCheck = result === "checking" ? null : result ?? p.source_health?.last_check;
        const denied = lastCheck?.model === checkModel && (lastCheck?.status === "credential-rejected" || lastCheck?.status === "access-denied") ? lastCheck : null;
        const identity = p.source_health?.cost.connection_identity ?? p.base;
        const retryModel = repair?.id === p.id && repair.identity === identity && models.includes(repair.model) ? repair.model : null;
        const taskKeyId = "managed-source-key-" + p.id;
        return <div className="task-workspace-pane" hidden={activeProvider!==p.id}
        key={`${p.id}:${p.source_health?.cost.connection_identity ?? p.base}`}>
        <TaskView title={`管理模型源 · ${p.id}`} onBack={() => {setActiveProvider(null);window.requestAnimationFrame(()=>taskTrigger.current?.focus());}}
          busy={routingPending || checks[p.id]==="checking" || deleting || providerBusy[p.id] || directoryBusy[p.id]}>
          <nav className="task-workspace-nav" aria-label={`${p.id} 的管理用途`}>
            {[["manage","连接与凭据"],["quota","额度历史"],["directory","厂商目录"],["routing","模型与路由"],["free","免费请求状态"]].filter(([id])=>id!=="free" || !!p.free_requests?.length).map(([id,label])=><button key={id} aria-pressed={purpose===id}
              disabled={routingPending || checks[p.id]==="checking" || deleting || providerBusy[p.id] || directoryBusy[p.id]}
              onClick={()=>{setPurpose(id);if(id==="quota")setQuotaVisited(current=>({...current,[p.id]:true}));if(id==="directory")setDirectoryVisited(current=>({...current,[p.id]:true}));}}>{label}</button>)}
          </nav>
          <div className="task-workspace-pane" hidden={purpose!=="manage"}>
              <div className="detail-panel provider-sections">
                {savedWarning?.id===p.id && <div role="alert" className="alert save-warning">
                  <span>{savedWarning.message} <code>{p.base}</code></span>
                  <button onClick={()=>document.getElementById(taskKeyId)?.focus()}>核对这个来源的凭据</button>
                </div>}
                <SourceModelAdmission provider={p} onCost={() => {
                  setCostFrom(p.id); setActiveProvider(null);
                  requestAnimationFrame(() => costReturn.current?.focus());
                }} onOtherSource={() => { setActiveProvider(null); setAddChoice(null); setAdding(true); }}
                  onRouting={() => document.getElementById("source-toggle-" + p.id)?.focus()} />
                <SourceHealthFacts provider={p} />
                {p.id==="zhipu" && <div tabIndex={-1} id="source-price-zhipu"><ZhipuPrice provider={p} onRefresh={load}/></div>}
                <section>
                  <h3 className="section-label">凭据</h3>
                  {p.store_key ? <KeyForm p={p} inputId={taskKeyId} onBusyChange={keyActivity}
                    onSaved={() => { setSavedWarning(null); if (denied?.model) setRepair({ id: p.id, model: denied.model, identity }); }}
                    onDone={() => { invalidateCheck(p.id); load(); }} setErr={setErr} />
                    : <p className="muted">{p.id === "claude-cli" && p.paused ? "来源未启用，启用后读取本机官方 CLI 登录；真实验收待完成。" : p.ready ? "登录凭据已就绪。" : "登录凭据尚未就绪。"}</p>}
                  {p.id === "chatgpt" && <p className="muted">
                    {p.login_source === "opencode" ? "只读取 OpenCode 的当前登录，自动更新仅保存在本应用内。" : p.login_source === "codex" ? "跟随 Codex 的当前登录。" : "登录来源未知，请在设置中确认。"}
                    {" "}可在设置中更改登录来源，不会自动切换到其他来源。
                  </p>}
                  {p.id === "openrouter" && p.key_set && <button className="ghost" onClick={() => showQuota(p.id)}>查看 Key 与额度</button>}
                </section>
                {p.id === "openrouter" && <div tabIndex={-1} id="source-price-openrouter"><OpenRouterFreeEvidence provider={p} catalog={directory} refreshing={refreshing} onRefresh={refreshDirectory} /></div>}
                <section>
                  <h3 className="section-label">连接检测</h3>
                  <div className="actions">
                    {models.length > 1 && <label className="field">检测模型
                      <select className="provider-check-model" aria-label={`${p.id} 的检测模型`} value={checkModel}
                        disabled={result === "checking"} onChange={e => {
                          const model = e.target.value;
                          setCheckModels(current => ({ ...current, [p.id]: model }));
                        }}>
                        {models.map(model => <option key={model} value={model}>{model}</option>)}
                      </select>
                    </label>}
                    <button disabled={!(p.ready || p.source_health?.credential.required === false && p.source_health.credential.usable) || !checkModel || result === "checking"} onClick={() => { if (checkModel === retryModel) setRepair(null); void check(p, checkModel); }}>
                      {result === "checking" ? "检测中…" : "检测连接"}
                    </button>
                    {result === "checking" && <button onClick={() => checkRequests.current.get(p.id)?.abort()}>停止等待检测</button>}
                  </div>
                  {checkIssues[p.id] && <p role="status">{checkIssues[p.id]}<button onClick={() => void loadProviders(false, undefined, true).catch(() => setErr("来源状态暂不可读，请稍后再核对。"))}>读取来源状态</button></p>}
                  <p className="muted">向选中模型发送一条短请求，可能使用额度或产生费用。此显式检测独立于自动推理的费用范围，不会修改费用选择。</p>
                  {result && result !== "checking" && result.model === checkModel && <p role="status">
                    {fmtRouteReason(result.status)}
                    {result.model && ` · ${result.model}`}
                    {result.upstream_status != null && ` · HTTP ${result.upstream_status}`}
                  </p>}
                  {denied && !retryModel && <div className="guide" aria-label="处理厂商拒绝">
                    <p>{denied.status === "credential-rejected"
                      ? `厂商拒绝了访问 ${denied.model} 的凭据。请核对厂商账户中的 Key 是否已失效、撤销或填错。`
                      : `厂商拒绝访问模型 ${denied.model}。请先在厂商账户核对模型权限与地区限制，再选择已获授权的模型重试。`}</p>
                    {denied.status === "access-denied" && <button onClick={() => setPurpose("routing")}>查看此来源的模型</button>}
                    {p.store_key && p.key_source !== "keychain_unavailable" ? <button onClick={() => document.getElementById(taskKeyId)?.focus()}>更换此来源的 Key</button>
                      : <p>请在原登录工具中核对账户授权，再回来检测。</p>}
                  </div>}
                  {retryModel && <div className="guide" role="status">
                    <p>来源凭据已更新。可再对原模型 {retryModel} 发送一次短请求，可能使用额度。</p>
                    <button disabled={result === "checking"} onClick={() => {
                      setRepair(null); setCheckModels(current => ({ ...current, [p.id]: retryModel })); void check(p, retryModel);
                    }}>重新检测原模型</button>
                  </div>}
                </section>
                <div className="actions">
                  <button id={p.routing_disabled ? undefined : "source-toggle-" + p.id} disabled={routingPending || routingNotice?.unknown} onClick={() => updateRouting(p, "pause")}>{p.id === "claude-cli" ? p.paused ? "启用 Claude CLI（待实机验证）" : "停用" : p.paused ? "恢复推理" : "暂停推理"}</button>
                  {p.routing_disabled && <button id={"source-toggle-" + p.id} disabled={routingPending || routingNotice?.unknown} onClick={() => updateRouting(p, "resume-routing")}
                    title="确认上游限制已解除后，允许该源再次参与路由">重新允许路由</button>}
                  {p.source === "custom" && <>
                    <button onClick={() => setEditingProvider(p)}>编辑来源</button>
                    <button className="ghost button-danger" onClick={() => setDeleteProvider(p)}>删除来源</button>
                  </>}
                </div>
              </div>
          </div>
          <div className="task-workspace-pane" hidden={purpose!=="quota"}>
                  {p.id === "openrouter" && p.key_set && <OpenRouterKeyFacts status={data.openrouter_key_status} onRead={() => loadProviders(true).then(() => {})} />}
                  {(p.util_5h != null || p.util_7d != null) ? (
                    <p className="muted">
                      5 小时 / 7 天窗口已用:{fmtUtil(p)}
                      {p.resets_at != null && ` · ${fmtTime(p.resets_at)} 重置`}
                    </p>
                  ) : (
                    <p className="muted">尚无窗口读数（被动采样与主动查询都会补上）。</p>
                  )}
                  <QuotaStatus quota={p.quota} />
                  {quotaVisited[p.id] && <QuotaCurve key={`${p.id}:${p.quota?.revision ?? 0}`} provider={p.id} setErr={setErr} />}

          </div>
          <div className="task-workspace-pane" hidden={purpose!=="directory"}>
            {directoryVisited[p.id] && <ModelDirectory provider={p} onDone={() => loadProviders().then(() => {})} setErr={setErr} onBusyChange={directoryActivity} />}
          </div>
          <div className="task-workspace-pane" hidden={purpose!=="routing"}>
            {models.length ? <ul className="model-list">{models.map(model=><li key={model}>{model}
              {p.model_availability?.[model]===false && <strong className="error"> · 厂商当前目录未列出</strong>}
              <ModelFactsText facts={p.model_facts?.[model]} /></li>)}</ul> : <p>此源没有模型。</p>}
            {p.kind === "subscription" && <RoutingStatus provider={p} />}
          </div>
          <div className="task-workspace-pane" hidden={purpose!=="free"}>
            {!p.free_requests?.length && <p>当前没有免费请求状态记录。</p>}
            <ul>{p.free_requests?.map(entry=><li key={entry.model}>{entry.model} · {fmtRouteReason(entry.status)}{entry.retry_at ? ` · ${fmtTime(entry.retry_at)} 可重试` : ""}</li>)}</ul>
          </div>
        </TaskView>
      </div>;})}
      {(directory || rows.some(p => p.id === "openrouter")) && <section className="panel" hidden={activeProvider!==null || catalogVisible || adding}>
        <div className="panel-header">
          <h3>OpenRouter 免费模型</h3>
          <button disabled={refreshing} onClick={refreshDirectory}>{refreshing ? "刷新中…" : "刷新目录"}</button>
        </div>
        <div className="panel-body">
          {directory ? <>
          <p className="muted" role="status">
            {directory.fetched_at ? `更新于 ${fmtTime(directory.fetched_at)}` : "使用内置清单"}
            {!!directory.fetched_at && !directory.models.length && " · 暂无免费文本模型"}
            {directory.stale && " · 沿用上次有效目录"}
            {directory.issue && ` · ${CATALOG_ISSUES[directory.issue]}`}
          </p>
          {!!directory.models.length && <button onClick={event=>{taskTrigger.current=event.currentTarget;setCatalogVisited(true);setCatalogVisible(true);}}>浏览 {directory.models.length} 个缓存模型</button>}
          </> : <p className="muted">目录状态未知。</p>}
        </div>
      </section>}
      {catalogVisited && <div className="task-workspace-pane" hidden={!catalogVisible}><TaskView title="OpenRouter 缓存目录" onBack={()=>{setCatalogVisible(false);window.requestAnimationFrame(()=>taskTrigger.current?.focus());}} busy={refreshing}>
        <p className="muted">仅浏览本地已缓存目录。刷新厂商目录需要返回后明确点击刷新。</p>
        <OpenRouterCachedModels setErr={setErr} snapshot={directory} />
      </TaskView></div>}
      {ccImporting && <CcSwitchImportDialog
        onClose={() => setCcImporting(false)}
        onImported={load}
        setErr={setErr}
      />}
      {deleteProvider && <Dialog labelledBy="delete-provider-title" role="alertdialog" busy={deleting} onClose={() => setDeleteProvider(null)}>
        <div className="modal-header"><h2 id="delete-provider-title">删除模型源？</h2></div>
        <div className="modal-body"><p>{deleteProvider.id} 将不再参与路由，使用该源的模型可能受到影响。</p></div>
        <div className="modal-actions">
          <button autoFocus disabled={deleting} onClick={() => setDeleteProvider(null)}>取消</button>
          <button className="button-danger" disabled={deleting} onClick={() => void remove(deleteProvider)}>{deleting ? "删除中…" : "确认删除"}</button>
        </div>
      </Dialog>}
      {editingProvider && <ProviderEditor provider={editingProvider} onClose={() => setEditingProvider(null)} onSaved={issue => {
        invalidateCheck(editingProvider.id);
        setEditingProvider(null);
        reportOpenCodeSync({ opencode_issue: issue }, setErr);
        load();
      }} />}

      <section className="panel" hidden={activeProvider!==null || catalogVisible || adding}>
      <div className="panel-header"><h3>已检测的命令行工具</h3></div>
      <p className="panel-body muted">
        {agentsFailed ? "Agent 配置暂不可读取。" : !agents ? "正在读取 Agent 配置…" : detected.length
          ? detected.map(a => a.name).join(" · ") + `（已接线 ${wiredCount} 个）`
          : "未检测到 Agent 配置（仅检查配置文件，不扫描安装）"}
      </p>
      </section>
    </div>
  );
}

// Explicit request inspection: current local snapshot only, never the sampled source page.
export function SourceInspection({ providerId, onBack, requestFacts }: {
  providerId: string; onBack: () => void; requestFacts?: ReactNode;
}) {
  const [provider, setProvider] = useState<ProviderSourceRow | null>(null);
  const [state, setState] = useState<"reading" | "ready" | "missing" | "failed">("reading");
  const [revision, setRevision] = useState(0);
  const [readProviderId, setReadProviderId] = useState<string | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setProvider(null); setState("reading");
    fetchJson<ProvidersPage>("/admin/providers?sample=0", { signal: controller.signal, cache: "no-store" })
      .then(page => {
        if (controller.signal.aborted) return;
        if (!Array.isArray(page.providers)) throw new Error("invalid_source_snapshot");
        const found = page.providers.find(row => row.id === providerId) || null;
        setReadProviderId(providerId); setProvider(found); setState(found ? "ready" : "missing");
      })
      .catch(() => { if (!controller.signal.aborted) { setReadProviderId(providerId); setState("failed"); } });
    return () => controller.abort();
  }, [providerId, revision]);
  return <TaskView title={`来源快照 · ${providerId}`} backLabel="返回原请求" onBack={onBack}>
    <p className="muted">上方请求事实与当前来源快照分开记录。这里只读取本机状态，不探测额度、刷新目录或调用模型。</p>
    {requestFacts}
    {(state === "reading" || readProviderId !== providerId) && <p role="status">正在读取当前来源快照…</p>}
    {readProviderId === providerId && state === "failed" && <p className="alert error" role="alert">来源快照暂不可读，不能据此判断当前可用性。</p>}
    {readProviderId === providerId && state === "missing" && <p role="status">当前已找不到此来源；原请求记录仍保留当时事实。</p>}
    {state === "ready" && readProviderId === providerId && provider?.id === providerId && <section>
      <h3>当前本机来源状态</h3>
      <dl className="task-facts">
        <div><dt>来源</dt><dd>{provider.id}</dd></div>
        <div><dt>{provider.source === "custom" ? "类别声明" : "类别"}</dt><dd>{provider.kind === "subscription" ? provider.source === "custom" ? "声明订阅" : "订阅" : provider.kind === "free_tier" ? provider.source === "custom" ? "声明免费档" : "免费档类别" : "未知"}</dd></div>
        <div><dt>路由</dt><dd>{provider.paused ? "已暂停" : provider.routing_disabled ? "因上游限制已停用" : "未暂停；仍受模型、费用与当前条件限制"}</dd></div>
        <div><dt>凭据</dt><dd>{provider.source_health?.credential.required === false ? "此本地来源无需凭据" : provider.source_health?.credential.required === true ? provider.source_health.credential.usable === true ? "当前本机凭据可读取，不代表本次推理成功" : provider.source_health.credential.usable === false ? "当前本机凭据不可用" : "尚未确认" : "尚未确认"}</dd></div>
        <div><dt>费用依据</dt><dd>{provider.source_health?.cost.basis === "confirmed_free" ? "此来源至少一个模型有当前确认免费依据；本次请求按其记录核对" : provider.source_health?.cost.basis === "authorized_subscription" ? "订阅费用依据" : "尚未确认"}；订阅使用授权{provider.source_health?.cost.authorized === true ? "已确认" : provider.source_health?.cost.authorized === false ? "未确认" : "状态未知"}，仍受当前费用规则约束</dd></div>
      </dl>
      <RoutingStatus provider={provider} />
      {provider.quota && <details><summary>查看缓存的厂商额度</summary><QuotaStatus quota={provider.quota}/></details>}
    </section>}
    <button className="ghost" disabled={state === "reading"} onClick={() => setRevision(value => value + 1)}>重新读取本机快照</button>
  </TaskView>;
}
