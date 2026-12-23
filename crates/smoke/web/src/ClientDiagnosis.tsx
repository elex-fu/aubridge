import { useEffect, useRef, useState } from "react";
import { fetchJson, type DecisionRow, type ModelGroupPreview } from "./api";
import type { Registry } from "./ClientConnections";
import { clientStatus } from "./client-access";
import { projectTrace } from "./Proxy";
import { fmtRouteReason, fmtTime } from "./format";

type Finding = { area: string; fact: string; advice: string; section?: 1 | 2 | 3 };
const local = (fact: string, advice: string, section?: 1 | 2): Finding => ({ area: "本机网关", fact, advice, section });
const source = (fact: string, advice: string): Finding => ({ area: "模型来源", fact, advice, section: 2 });
const client = (fact: string, advice: string): Finding => ({ area: "客户端设置", fact, advice });
const unknown = (fact: string): Finding => ({ area: "需要更多信息", fact, advice: "重新等待回执，再从原应用发一条短消息。", section: 3 });

function diagnose(row: DecisionRow): Finding {
  const { attempts, skipped } = projectTrace(row);
  const outcome = row.outcome;
  if (outcome === "ok") {
    const recovered = attempts?.some(a => a.chosen !== true && ((a.status != null && a.status >= 400) ||
      ["network-error","connect-failed","stream-error","first-content-timeout"].includes(a.reason ?? ""))) ||
      skipped?.some(s => s.reason === "circuit-open" || s.reason === "circuit-probing");
    return { area: recovered ? "已自动恢复" : "网关已完成", fact: recovered ? "已绕过故障来源，这次请求已完成。" : "本机记录为成功。",
      advice: "请在原应用核对回复，无需重复发送。" };
  }
  if (outcome === "provider-recovering") {
    const retry = Math.min(...(skipped ?? []).filter(s => s.reason === "circuit-open" && s.retry_at).map(s => Number(s.retry_at)));
    const wait = Number.isFinite(retry) && retry > Date.now()/1000 ? "预计 " + fmtTime(retry) + " 后可重试。" : "请稍后再试。";
    return source("可用来源正在恢复，网关已暂停重复尝试。", wait + "无需更换应用 Key。");
  }
  if (outcome === "client-model-denied") return client("请求模型超出了此应用的授权范围。", "把获准的模型 ID 填回客户端，再发一条消息。");
  if (["invalid-body", "invalid-encoding", "unsupported-encoding", "request-too-large"].includes(outcome))
    return client(fmtRouteReason(outcome) + "。", "请核对接口类型或缩短输入。");
  if (["client-call-limit", "client-token-limit", "client-usage-pending", "client-usage-unknown", "client-budget-unavailable"].includes(outcome))
    return local("应用用量保护拦截了这次请求。", "先确认用量和重置时间，保留现有 Key。", 1);
  if (outcome.startsWith("cost-")) return local("这次调用未通过费用规则。", "检查应用和全局费用范围。", 2);
  if (outcome === "gateway-busy") return local("本机请求已满。", "等待其他请求完成后再试。");
  if (outcome === "cancelled") return unknown("请求已取消，无法据此认定故障。");
  const last = attempts?.[attempts.length - 1];
  if (last && Array.isArray(row.attempts) && attempts?.length === row.attempts.length) {
    if (last.reason === "connect-failed") return source("网关没能连上模型来源。", "先检查网络或该来源的地址，保留应用 Key。");
    if (last.reason === "stream-stalled") return source("回复中途连续 90 秒没有新内容。", "已停止等待。请先核对收到的内容和用量，再决定是否继续。");
    if (last.stream_limit_reason) return source("来源在回复途中报告限制。", "检查来源的额度和恢复时间。");
    if (last.status === 401 || last.status === 403) return source("最后一个来源返回 HTTP " + last.status + "。", "核对该来源的登录、厂商凭据和模型权限，保留应用 Key。");
    if (last.status === 402 || last.status === 429) return source("最后一个来源返回 HTTP " + last.status + "。", "核对账号额度或限速，暂缓重试。");
    if (last.status != null && last.status >= 500 && last.status < 600)
      return source("最后一个来源返回 HTTP " + last.status + "。", "稍后重试，或核对其他可用来源。");
    if (last.status === 400 || last.status === 422) return unknown("来源拒绝了请求内容，请核对模型和接口兼容性。");
  }
  if (Array.isArray(row.attempts) && row.attempts.length === 0 && skipped?.length)
    return local("路由跳过了候选，本次没有向来源发送。", "展开调用路径，核对当时跳过的原因。", 2);
  if (outcome === "no-candidate") return local("没有匹配的候选模型。", "检查模型、费用和可用来源。", 2);
  return unknown("本次回执不足以确认故障位置。");
}

export function ReceiptDiagnosis({ row }: { row: DecisionRow }) {
  const finding = diagnose(row);
  if (finding.area === "网关已完成") return null;
  return <div className="diagnosis-line" role="group" aria-label="回执诊断">
    <strong>{finding.area}</strong><span>{finding.fact}{finding.advice}</span>
  </div>;
}

async function inspect(id: string, signal: AbortSignal): Promise<Finding> {
  const data = await fetchJson<Registry>("/admin/client-connections", { signal, cache: "no-store" });
  const row = data.connections.find(c => c.id === id);
  if (!row) return unknown("当前列表中找不到此连接，请重新读取。");
  const status = clientStatus(row);
  if (status !== "已授权") return local("此连接" + status + "。", status === "已暂停" ? "确认后可继续使用原 Key。" : "请重新连接，并将新 Key 填回应用。");
  const block = data.budgets?.[id]?.block;
  if (block) return local(fmtRouteReason(block.code) + "。", "检查应用限额和待结算请求。", 1);
  let model = row.allowed_models?.[0] ?? "aubridge";
  if (row.allowed_models && row.allowed_models.length>1) {
    const advice=await fetchJson<{choices:{model:string}[]}>("/admin/client-connections/"+encodeURIComponent(id)+"/recommendations",{cache:"no-store",signal});
    const best=advice.choices[0]?.model;
    if (best && row.allowed_models.includes(best)) model=best;
  }
  const query = new URLSearchParams({ model, client_access: "registered", client_id: id });
  const route = await fetchJson<ModelGroupPreview>("/admin/routing/preview?" + query, { cache: "no-store", signal });
  if (route.serving === false) return local("网关暂停接收新消息。", "到「代理」恢复接收，保留原 Key。");
  if (route.model !== model || !Array.isArray(route.candidates) || !Array.isArray(route.skipped) || route.serving !== true)
    return unknown("暂时无法确认网关和候选模型。");
  if (route.cost_policy_issue) return local("费用规则待确认。", "核对并保存全局费用范围。", 2);
  if (!route.candidates.length) return local("当前没有可尝试的 " + model + " 来源。", "查看费用范围和候选跳过原因。", 2);
  if (!data.budgets?.[id] || !data.latest_receipts) return unknown("暂时无法核实用量或历史回执。");
  const last = data.latest_receipts[id];
  if (!last || (row.rotated_at != null && last.ts <= row.rotated_at)) {
    return unknown("本机预检可尝试 " + model + "。当前 Key 尚无可确认的消息回执，请先核对客户端地址和 Key。");
  }
  const find = new URLSearchParams({ client_id: id, request_id: last.request_id, limit: "1" });
  const page = await fetchJson<{ requests: (DecisionRow & { client_id: string })[]; history_status: string }>("/admin/gateway?" + find, { signal, cache: "no-store" });
  const receipt = page.requests?.[0];
  if (page.history_status !== "available" || receipt?.client_id !== id || receipt.request_id !== last.request_id)
    return unknown("本机预检有候选，但最近回执不可核实。");
  const result = diagnose(receipt);
  return { ...result, fact: "最近回执 · " + fmtTime(receipt.ts) + "。" + result.fact, section: result.section ?? 3 };
}

export function ConnectionDiagnosis({ id, onJump, disabled }: { id: string; onJump: (index: number) => void; disabled: boolean }) {
  const pending = useRef<AbortController | null>(null);
  const [result, setResult] = useState<Finding>();
  const [busy, setBusy] = useState(false);
  useEffect(() => () => pending.current?.abort(), []);
  async function run() {
    if (busy) return;
    const request = new AbortController();
    pending.current = request;
    setBusy(true); setResult(undefined);
    try {
      const next = await inspect(id, AbortSignal.any([request.signal, AbortSignal.timeout(10000)]));
      if (!request.signal.aborted) setResult(next);
    } catch {
      if (!request.signal.aborted) setResult({ area: "需要更多信息", fact: "本机检查未完成。", advice: "检查网关状态并刷新，暂时无法归因。" });
    } finally { if (!request.signal.aborted) setBusy(false); }
  }
  return <div className="connection-diagnosis">
    <button className="ghost" disabled={disabled || busy} onClick={() => void run()}>{busy ? "正在诊断…" : "一键诊断"}</button>
    <small className="control-note">检查授权、用量、路由和最近回执，不发送消息</small>
    {result && <div className="control-card" role="status">
      <strong>{result.area}</strong><span>{result.fact}{result.advice}</span>
      {result.section && <div><button className="ghost" onClick={() => onJump(result.section!)}>{["", "检查用量保护", "核对费用与模型", "前往调用回执"][result.section]}</button></div>}
    </div>}
  </div>;
}
