import { useEffect, useRef, useState } from "react";
import { fetchJson, type DecisionRow, type ModelGroupPreview } from "./api";
import type { Registry } from "./ClientConnections";
import { clientStatus } from "./client-access";
import { diagnoseReceipt, local, unknown, type Finding } from "./receipt-diagnosis";
import { fmtRouteReason, fmtTime } from "./format";

export function ReceiptDiagnosis({ row,onSources,onAppCosts,onConnection }: { row: DecisionRow;
  onSources?:()=>void;onAppCosts?:()=>void;onConnection?:()=>void;
}) {
  const finding = diagnoseReceipt(row);
  if (finding.area === "网关已完成") return null;
  const action=finding.area==="模型来源"?onSources:finding.area==="客户端设置"?
    (row.outcome==="client-model-denied"?onAppCosts:onConnection):finding.section===2?onAppCosts:undefined;
  const label=finding.area==="模型来源"?"检查故障来源":finding.area==="客户端设置"&&row.outcome!=="client-model-denied"?"检查应用连接":"检查模型与费用范围";
  return <div className="diagnosis-line" role="group" aria-label="回执诊断">
    <strong>{finding.area}</strong><span>{finding.fact}{finding.advice}</span>
    {action&&<button type="button" className="ghost" onClick={action}>{label}</button>}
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
  const result = diagnoseReceipt(receipt);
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
