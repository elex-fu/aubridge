import { useEffect, useRef, useState } from "react";
import { fetchJson, type DecisionRow, type GatewayPage } from "./api";
import { Dialog } from "./Dialog";
import { CopyBtn } from "./CopyButton";
import { ReceiptDiagnosis } from "./ClientDiagnosis";
import { RequestTrace } from "./Proxy";
import { receiptDuration } from "./receipt-diagnosis";

const count = (value: number | null | undefined) => value == null ? "未报告" : value.toLocaleString();

export function UsageRequestDetail({ requestId, onClose }: { requestId: string; onClose: () => void }) {
  const [row, setRow] = useState<DecisionRow | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [revision, setRevision] = useState(0);
  const loadedId = useRef("");
  useEffect(() => {
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(8000)]);
    if (loadedId.current !== requestId) setRow(null);
    setLoading(true); setError("");
    const query = new URLSearchParams({ request_id: requestId });
    void fetchJson<GatewayPage>(`/admin/gateway?${query}`, {
      signal, cache: "no-store",
    }).then(page => {
      signal.throwIfAborted();
      if (controller.signal.aborted) return;
      const matches = page.requests?.filter(item => item.request_id === requestId) ?? [];
      if (page.history_status !== "available" || matches.length !== 1 || page.requests?.length !== 1)
        throw new Error("request-not-confirmed");
      loadedId.current = requestId; setRow(matches[0]);
    }).catch(() => {
      if (!controller.signal.aborted) setError("暂时无法核对这条请求。记录可能已清理，也可能尚未完成写入，请稍后重新读取。");
    }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [requestId, revision]);
  const copy = row && JSON.stringify({
    request_id: row.request_id, ts: row.ts, agent: row.agent, client_id: row.client_id,
    request_path: row.request_path, model: row.model, served_model: row.served_model,
    outcome: row.outcome, duration_ms: row.duration_ms, first_content_ms: row.first_content_ms,
    input_tokens: row.input_tokens, output_tokens: row.output_tokens,
    cache_read_tokens: row.cache_read_tokens, cache_write_tokens: row.cache_write_tokens,
    session_id: row.session_id, parent_session_id: row.parent_session_id,
    attempts: row.attempts, skipped: row.skipped,
  }, null, 2);
  return <Dialog label="使用分析请求详情" onClose={onClose}>
    <div className="modal-header"><h2>请求详情</h2></div>
    <div className="modal-body">
      <p><code>{requestId}</code></p>
      {loading && <p role="status">正在读取请求记录…</p>}
      {error && <div className="alert error" role="alert"><p>{error}</p>
        {row && <p>以下保留上次读取的记录，本次尚未确认。</p>}
        <button className="ghost" disabled={loading} onClick={() => setRevision(value => value + 1)}>重新读取请求</button>
      </div>}
      {row && <>
        <ReceiptDiagnosis row={row} />
        <dl className="request-facts">
          <div className="request-fact"><dt>请求时间</dt><dd>{new Date(row.ts * 1000).toLocaleString()}</dd></div>
          <div className="request-fact"><dt>结果</dt><dd>{row.outcome === "ok" ? "成功" : row.outcome === "cancelled" ? "已取消" : "失败"}</dd></div>
          <div className="request-fact"><dt>应用 / Agent</dt><dd>{row.client_id || "未关联应用"} / {row.agent || "未记录"}</dd></div>
          <div className="request-fact"><dt>入口</dt><dd>{row.request_path || "未记录"}</dd></div>
          <div className="request-fact"><dt>请求模型 / 记录模型</dt><dd>{row.model || "未记录"} / {row.served_model || "未记录"}</dd></div>
          <div className="request-fact"><dt>来源</dt><dd>{row.provider || "未记录"}</dd></div>
          <div className="request-fact"><dt>总耗时</dt><dd>{receiptDuration(row.duration_ms)}</dd></div>
          <div className="request-fact"><dt title="非流式请求表示完整响应就绪">首段就绪</dt><dd>{receiptDuration(row.first_content_ms)}</dd></div>
          <div className="request-fact"><dt>输入 / 输出 Token</dt><dd>{count(row.input_tokens)} / {count(row.output_tokens)}</dd></div>
          <div className="request-fact"><dt>缓存读取 / 写入 Token</dt><dd>{count(row.cache_read_tokens)} / {count(row.cache_write_tokens)}</dd></div>
          <div className="request-fact"><dt>会话 / 父会话</dt><dd>{row.session_id || "未上报"} / {row.parent_session_id || "未上报"}</dd></div>
        </dl>
        <p className="muted">记录模型可能沿用请求模型，是否由来源确认请查看各次尝试。缓存 Token 单列，不能直接累加到输入与输出总数。</p>
        <h3>模型调度记录</h3><RequestTrace decision={row} />
        <CopyBtn text={copy || null} label="复制请求诊断" />
      </>}
    </div>
    <div className="modal-footer"><button onClick={onClose}>关闭</button></div>
  </Dialog>;
}
