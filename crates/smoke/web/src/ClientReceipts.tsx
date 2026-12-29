import { studyConnection } from "./TaskStudy";
import { ReceiptDiagnosis } from "./ClientDiagnosis";
import { useEffect, useRef, useState, type Ref } from "react";
import { fetchJson, type DecisionRow, type ValueEstimate } from "./api";
import { isCherryStudioName, OpenCherryStudio } from "./OpenCherryStudio";
import { fmtRouteReason, fmtTime } from "./format";
import { projectTrace, RequestTrace } from "./Proxy";
import { ClientBudget } from "./ClientBudget";
import { ReceiptSourceLimits } from "./ReceiptSourceLimits";
import { ReceiptSupportDiagnostic } from "./ReceiptSupportDiagnostic";
import { ModelCheckEvidence } from "./ModelCheckEvidence";
import { receiptDuration } from "./receipt-diagnosis";

type ClientDecision = DecisionRow & { client_id: string };
type Usage = {
  provider: string; model: string; accounting: string;
  input_tokens: number | null; output_tokens: number | null;
  cache_read_tokens: number | null; cache_write_tokens: number | null;
  estimate?: ValueEstimate | null;
};
type History = {
  history_status: "available" | "unavailable"; requests: ClientDecision[] | null;
  next?: string | null; usage?: Usage[] | null;
};

export async function readHistory(client: string, signal: AbortSignal, filters: Record<string, string> = {}) {
  const query = new URLSearchParams({ client_id: client, limit: "20", ...filters });
  signal = AbortSignal.any([signal, AbortSignal.timeout(8000)]);
  const page = await fetchJson<History>(`/admin/gateway?${query}`, { signal, cache: "no-store" });
  signal.throwIfAborted();
  if (page.history_status !== "available" || !Array.isArray(page.requests) ||
      page.requests.some(row => row.client_id !== client || !row.request_id) ||
      (filters.request_id && (!Array.isArray(page.usage) || page.requests.some(row => row.request_id !== filters.request_id)))) {
    throw new Error("无法读取这份连接的回执");
  }
  if(page.requests.some(row=>row.outcome==="ok"&&row.provider&&row.request_path&&
    (["/v1/messages","/v1/chat/completions","/v1/responses"].includes(row.request_path)||row.request_path.endsWith(":generateContent")||row.request_path.endsWith(":streamGenerateContent")))){
    studyConnection(client,"receipt");
  }
  return { ...page, requests: page.requests };
}

function outcomeLabel(outcome: string) {
  return outcome === "failed" ? "失败" : fmtRouteReason(outcome);
}

function ReceiptModels({ row }: { row: ClientDecision }) {
  const attempts = projectTrace(row).attempts;
  const chosen = attempts?.filter(item => item.chosen);
  const sent = chosen?.length === 1 && chosen[0].id === row.provider && row.provider ? chosen[0] : undefined;
  if (!sent) return <p>请求模型 <bdi>{row.model || "未记录"}</bdi> · {attempts?.length === 0 ? "没有记录上游尝试" : "无法确认来源回报的模型"}</p>;
  const confirmed = sent.model_evidence === "reported" && sent.model && sent.model === row.served_model;
  const mismatch = confirmed && sent.requested_model && sent.requested_model !== sent.model;
  return <section className="receipt-models" aria-label="模型核对">
    <strong>{sent.model_evidence === "conflict" ? "同一回复出现多个模型 ID，无法确认" :
      sent.model_evidence === "requested" ? "来源未回报模型" :
      mismatch ? "来源回报的 ID 与发送值不同" :
      confirmed && sent.requested_model ? "来源回报与网关发送一致" : "回执缺少模型核对依据"}</strong>
    <p>请求模型 <bdi>{row.model || "未记录"}</bdi> · 网关发送 <bdi>{sent.requested_model || "未记录"}</bdi>
      {confirmed && <> · 来源回报 <bdi>{sent.model}</bdi></>}</p>
    {mismatch && <p>版本快照或别名映射可能改变 ID，请核对来源目录和费用。</p>}
  </section>;
}

export function ReceiptDetail({ client, requestId, focusVersion = 0, disabled = false, onSources, onAppCosts, onConnection, onObserve, onReceipt, budgetRevision, onBudgetSaved }: {
  client: string; requestId: string; onSources?: () => void; onAppCosts?: () => void;
  disabled?: boolean; onObserve: () => void; budgetRevision?: number; onBudgetSaved?: () => void; focusVersion?: number;
  onConnection?:()=>void;onReceipt?:(id:string)=>void;
}) {
  const [detail, setDetail] = useState<History | null>(null);
  const [error, setError] = useState(false);
  const [revision, setRevision] = useState(0);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    const request = new AbortController();
    setError(false); setDetail(null);
    readHistory(client, request.signal, { request_id: requestId })
      .then(page => { if (!request.signal.aborted) setDetail(page); })
      .catch(() => { if (!request.signal.aborted) setError(true); });
    return () => request.abort();
  }, [client, requestId, revision]);
  useEffect(() => {
    title.current?.focus({preventScroll:true});
    title.current?.scrollIntoView({block:"start"});
  }, [client, requestId, focusVersion]);
  useEffect(() => {
    // The loading placeholder may be too short to align the selected receipt.
    // Once its body is available, respect anyone who has already moved on.
    if ((detail || error) && title.current === document.activeElement) {
      title.current?.scrollIntoView({block:"start"});
    }
  }, [detail, error]);
  const row = detail?.requests?.[0];
  const appFreeOnly = row?.outcome === "cost-client-free-only";
  const guidance = appFreeOnly ? "这次请求受此应用的免费限制。可在此应用的费用范围核对设置和候选。" :
    row?.outcome === "no-candidate" ? "当时没有符合条件的模型。请核对来源凭据、目录和费用范围。" :
    row?.outcome === "cost-unconfirmed-free" ? "费用保护已阻止调用。OpenRouter 可刷新免费模型目录，智谱可重新核对官方价格，再检查可用模型。" :
    row?.outcome === "cost-subscription-not-authorized" || row?.outcome === "cost-intent-required" || row?.outcome === "cost-policy-invalid" ?
      "费用保护已阻止调用。请在模型源核对并明确保存全局费用范围。" : null;
  return <section className="client-detail" aria-label="本次调用详情">
    <div className="panel-heading"><h4 ref={title} tabIndex={-1}>本次调用</h4><button className="ghost" onClick={() => setRevision(value => value + 1)}>重新读取详情</button></div>
    <p>请求 ID <code>{requestId}</code></p>
    {error ? <p role="alert">回执暂不可读取，请稍后重试。</p> : !detail ? <p role="status">正在读取回执…</p> : !row ?
      <p role="status">这份连接下没有找到该请求。请核对请求 ID，已清除的历史无法再关联。</p> :
      <>
        <p>{fmtTime(row.ts)} · {outcomeLabel(row.outcome)} · 网关记录的来源 {row.provider || "未记录"}</p>
        <ReceiptModels row={row}/>
        <ModelCheckEvidence client={client} request={requestId} revision={revision} onReceipt={onReceipt}/>
        <ReceiptDiagnosis row={row} onSources={onSources} onAppCosts={onAppCosts} onConnection={onConnection}/>
        <dl className="request-facts">
          <div className="request-fact"><dt>总耗时</dt><dd>{receiptDuration(row.duration_ms)}</dd></div>
          <div className="request-fact"><dt>首段就绪</dt><dd>{receiptDuration(row.first_content_ms)}</dd></div>
        </dl>
        <p className="muted">首段就绪从进入推理路由开始计算；非流式请求表示完整响应就绪，不代表原应用已显示回复。</p>
        <ReceiptSupportDiagnostic decision={row}/>
        <ReceiptSourceLimits key={requestId} decision={row}/>
        {(row.outcome === "client-token-limit" || row.outcome === "client-call-limit") &&
          <ClientBudget id={client} disabled={disabled} receiptLimit={row.outcome} onObserve={onObserve}
            refreshRevision={budgetRevision} onSaved={onBudgetSaved}/>}
        {row.outcome === "client-model-denied" && <p className="alert">这个应用没有获准使用请求中的模型。请在应用连接设置中核对允许的模型，把其中一个模型 ID 填回原应用。</p>}
        {guidance && <div className="alert">这次请求已到达本机网关。{guidance}
          {(appFreeOnly ? onAppCosts : onSources) && <button className="ghost" onClick={appFreeOnly ? onAppCosts : onSources}>{appFreeOnly ? "查看此应用费用范围" : "查看模型源与费用"}</button>}
        </div>}
        <p>请求用途 {row.request_path === "/v1/aubridge/verify-model" ? "模型验证（计入用量）" : row.purpose ?? "未知（客户端未提供）"}</p><RequestTrace decision={row} />
        <h4>本次用量</h4>
        {detail.usage?.length ? <ul className="client-usage-list">{detail.usage.map((usage, index) => <li key={index}>
          <strong>{usage.provider || "未知来源"} / {usage.model || "未知模型"}</strong>
          <span>{({ reported: "已报告", partial: "部分报告", estimated: "估算" })[usage.accounting] ?? "报告状态未知"}</span>
          <p>输入 {usage.input_tokens ?? "未报告"} · 输出 {usage.output_tokens ?? "未报告"} · 缓存读取 {usage.cache_read_tokens ?? "未报告"} · 缓存创建 {usage.cache_write_tokens ?? "未报告"} token</p>
          <p>API 等值估算 {usage.estimate ? `$${usage.estimate.api_equivalent_usd.toLocaleString(undefined, { maximumFractionDigits: 8 })}${usage.estimate.partial_usage ? "（仅已知部分）" : ""}` : "未定价或用量不足"}</p>
        </li>)}</ul> : <p>已有请求回执，尚无可关联的用量记录。</p>}
      </>}
  </section>;
}

export function ClientReceipts({ client, name, disabled, onSources, onAppCosts, onConnection, initialRequest, sectionRef, readPlan, setReadPlan, budgetRevision, onBudgetSaved }: {
  client: string; name: string; disabled: boolean; onSources?: () => void; initialRequest?: string;
  onAppCosts?: () => void; budgetRevision?: number; onBudgetSaved?: () => void;
  onConnection?:()=>void;
  sectionRef?: Ref<HTMLElement>; readPlan: { observe: boolean; includeExisting?: boolean }; setReadPlan: (plan: { observe: boolean }) => void;
}) {
  const [rows, setRows] = useState<ClientDecision[]>([]);
  const [before, setBefore] = useState<string | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [watching, setWatching] = useState(false);
  const [message, setMessage] = useState("");
  const [newIds, setNewIds] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState(readPlan.observe ? "" : initialRequest ?? "");
  const [focusVersion, setFocusVersion] = useState(0);
  function showRequest(id: string) {
    setSelected(id);
    setFocusVersion(version => version + 1);
  }
  useEffect(()=>{if(initialRequest&&!readPlan.observe)showRequest(initialRequest);},[initialRequest,readPlan]);
  const [lookup, setLookup] = useState("");
  const loadMore = useRef<AbortController | null>(null);
  const heading = useRef<HTMLHeadingElement>(null);

  useEffect(() => {
    const request = new AbortController();
    let timer: number | undefined;
    // A brand new ID may already have received a reply while the one-time Key was visible.
    let baseline: Set<string> | undefined = readPlan.includeExisting ? new Set<string>() : undefined;
    const deadline = Date.now() + 60_000;
    let ended = false;
    let received = false;
    let loaded = false;
    const observe = readPlan.observe && !disabled;
    setWatching(observe);
    setNewIds(new Set());
    if (observe) {
      setSelected(""); setMessage("正在读取观察起点…"); heading.current?.focus(); heading.current?.scrollIntoView({block:"start"});
    } else setMessage("");
    setStatus("loading"); setRows([]); setBefore(null);
    async function read() {
      if (request.signal.aborted || ended) return;
      try {
        const page = await readHistory(client, request.signal);
        if (request.signal.aborted || ended) return;
        loaded = true;
        setRows(page.requests); setBefore(page.next ?? null); setStatus("ready");
        if (!observe) return;
        const ids = page.requests.filter(row=>row.request_path!=="/v1/aubridge/verify-model").map(row => row.request_id!);
        if (!baseline || (baseline.size === 0 && !ids.length)) {
          baseline = new Set(ids);
          setMessage(`请切到「${name}」发一条消息。正在等待这份连接的新回执…`);
        } else {
          const fresh = ids.filter(id => !baseline!.has(id));
          if (fresh.length) {
            received = true;
            setNewIds(prior => new Set([...prior, ...fresh]));
            fresh.forEach(id => baseline!.add(id));
            const latest = page.requests.find(row => row.request_id === fresh[0])!;
            setMessage(`已收到新回执，最近一次结果为「${outcomeLabel(latest.outcome)}」。请选择对应记录核对。`);
          }
        }
        if (Date.now() < deadline) timer = window.setTimeout(read, Math.min(2000, deadline - Date.now()));
      } catch {
        if (!request.signal.aborted && !ended) { ended = true; setStatus("error"); setMessage(""); setWatching(false); }
      }
    }
    void read();
    const end = observe ? window.setTimeout(() => {
      if (ended) return;
      ended = true; setWatching(false); request.abort();
      window.clearTimeout(timer);
      setStatus(loaded ? "ready" : "error");
      if (!received) setMessage(`等候已结束，尚未看到新回执。请核对「${name}」中的地址、凭据和模型，或在长回复结束后刷新。`);
    }, 60_000) : undefined;
    return () => { request.abort(); loadMore.current?.abort(); loadMore.current = null; window.clearTimeout(timer); window.clearTimeout(end); };
  }, [client, name, readPlan, disabled]);

  const older = async () => {
    if (!before || loadMore.current) return;
    const request = new AbortController(); loadMore.current = request;
    setStatus("loading");
    try {
      const page = await readHistory(client, request.signal, { before });
      if (request.signal.aborted || loadMore.current !== request) return;
      setRows(prior => {
        const seen = new Set(prior.map(row => row.request_id));
        return [...prior, ...page.requests.filter(row => !seen.has(row.request_id))];
      });
      setBefore(page.next ?? null); setStatus("ready");
    } catch { if (!request.signal.aborted) setStatus("error"); }
    finally { if (loadMore.current === request) loadMore.current = null; }
  };
  return <section ref={sectionRef} tabIndex={-1} className="client-section" aria-label="应用调用回执">
    <div className="panel-heading"><h3 ref={heading} tabIndex={-1}>调用回执</h3><button className="ghost" disabled={watching} onClick={() => setReadPlan({ observe: false })}>刷新回执</button></div>
    {!disabled && <div className="actions"><button className="ghost" disabled={watching || status !== "ready"} onClick={() => setReadPlan({ observe: true })}>{watching ? "正在等待回执" : "开始等待回执"}</button>
      {isCherryStudioName(name) && <OpenCherryStudio/>}</div>}
    {message && <p role="status">{message}</p>}
    {selected && <ReceiptDetail key={selected} client={client} requestId={selected} focusVersion={focusVersion} disabled={disabled} onSources={onSources} onAppCosts={onAppCosts}
      onConnection={onConnection} onReceipt={showRequest}
      onObserve={() => setReadPlan({observe:true})} budgetRevision={budgetRevision} onBudgetSaved={onBudgetSaved} />}
    {selected && <h4>回执列表</h4>}
    {status === "loading" && <p role="status">正在读取回执…</p>}
    {status === "error" && <p className="alert error" role="alert">调用历史暂不可读取，请重新刷新。</p>}
    {!rows.length && status === "ready" && <p>尚未找到这份连接的调用回执。只读取模型列表不会产生消息回执。若应用显示 401，请核对应用专属凭据。若发消息失败，请先查看模型检查结果，再刷新回执。</p>}
    {!!rows.length && <ul className="client-receipts">{rows.map(row => <li key={row.request_id}>
      <button className="ghost" aria-pressed={selected === row.request_id} onClick={() => showRequest(row.request_id!)}>
        {row.request_path==="/v1/aubridge/verify-model"&&<strong>模型验证 · </strong>}{newIds.has(row.request_id!) && <strong>新回执 · </strong>}{fmtTime(row.ts)} · {outcomeLabel(row.outcome)} · {row.provider || "来源未记录"} <code>{row.request_id}</code>
      </button>
    </li>)}</ul>}
    {before && <button className="ghost" disabled={watching || status === "loading"} onClick={() => void older()}>读取更早的回执</button>}
    <form className="client-lookup" onSubmit={event => { event.preventDefault(); showRequest(lookup.trim()); }}>
      <label>按请求 ID 查找<input value={lookup} onChange={event => setLookup(event.target.value)} placeholder="x-aubridge-request-id" /></label>
      <button type="submit" className="ghost" disabled={!lookup.trim()}>查找</button>
    </form>
  </section>;
}
