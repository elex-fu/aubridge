import type { DecisionAttempt, DecisionRow, SkippedCandidate } from "./api";
import { fmtDuration, fmtRouteReason, fmtTime } from "./format";

type TraceEntry<T> = Partial<T> & { recorded_index: number };

function diagnosticEntries(entries: unknown, fields: Record<string, "string" | "number" | "boolean">) {
  if (!Array.isArray(entries)) return null;
  return entries.flatMap((entry, index) => {
    if (entry == null || typeof entry !== "object" || Array.isArray(entry)) return [];
    const result: Record<string, string | number | boolean> = {};
    for (const [field, type] of Object.entries(fields)) {
      const value: unknown = entry[field];
      if (typeof value === type && (typeof value === "string" || typeof value === "boolean" ||
        (typeof value === "number" && Number.isFinite(value)))) {
        result[field] = value;
      }
    }
    return Object.keys(result).length ? [{ ...result, recorded_index: index + 1 }] : [];
  });
}

export function projectTrace(d: DecisionRow) {
  const legacy = typeof d.attempts === "string" ? d.attempts : null;
  const attempts = diagnosticEntries(d.attempts, {
    id: "string", model: "string", requested_model: "string", model_evidence: "string", kind: "string", status: "number",
    reason: "string", stream_limit_reason: "string", chosen: "boolean", duration_ms: "number",
    cache_read_tokens: "number", cache_write_tokens: "number", upstream_request_id: "string",
  }) as TraceEntry<DecisionAttempt>[] | null;
  const skipped = diagnosticEntries(d.skipped, {
    id: "string", model: "string", kind: "string", reason: "string", retry_at: "number",
    context_window: "number", estimated_input_tokens: "number",
  }) as TraceEntry<SkippedCandidate>[] | null;
  const attemptsIncomplete = legacy == null && invalidTrace(d.attempts, attempts);
  const skippedIncomplete = invalidTrace(d.skipped, skipped);
  const unavailable = attemptsIncomplete || skippedIncomplete;
  const partial = unavailable && Boolean(legacy || attempts?.length || skipped?.length);
  return { attempts, skipped, legacy, unavailable, partial, attemptsIncomplete, skippedIncomplete };
}

function invalidTrace(raw: unknown, entries: unknown[] | null): boolean {
  if (raw == null) return false;
  return entries == null || (Array.isArray(raw) && raw.length !== entries.length);
}

export type Finding = { area: string; fact: string; advice: string; section?: 1 | 2 | 3 };
export const local = (fact: string, advice: string, section?: 1 | 2): Finding => ({ area: "本机网关", fact, advice, section });
const source = (fact: string, advice: string): Finding => ({ area: "模型来源", fact, advice, section: 2 });
const client = (fact: string, advice: string): Finding => ({ area: "客户端设置", fact, advice });
export const unknown = (fact: string): Finding => ({ area: "需要更多信息", fact, advice: "重新等待回执，再从原应用发一条短消息。", section: 3 });

export function receiptDuration(ms: number | null | undefined): string {
  return ms == null ? "未记录" : fmtDuration(ms);
}

function transportFailure(reason: string): Finding | undefined {
  if (reason === "connect-failed") return source("网关没能连上模型来源。", "先检查网络或该来源的地址，保留应用 Key。");
  if (reason === "first-content-timeout") return source("等待模型来源的首段有效内容超时。", "先核对原应用的回复和本次用量，再检查来源响应速度与等待超时设置。");
  if (reason === "network-error") return source("与模型来源通信时发生网络错误。", "先核对原应用的回复和本次用量，再检查网络、代理和来源地址。");
  if (reason === "stream-error") return source("回复读取或处理未正常完成。", "先核对原应用已收到的内容和本次用量，再检查来源状态与接口兼容性。");
  if (reason === "response-timeout") return source("等待模型来源的响应完成超时。", "先核对原应用的回复和本次用量，再检查来源响应速度与等待超时设置。");
  if (reason === "stream-stalled") return source("回复中途连续 90 秒没有新内容。", "已停止等待。请先核对收到的内容和用量，再决定是否继续。");
}

export function diagnoseReceipt(row: DecisionRow): Finding {
  const { attempts, skipped, unavailable } = projectTrace(row);
  const outcome = row.outcome;
  if (outcome === "ok") {
    const failed = (a: Partial<DecisionAttempt>) => (a.status != null && a.status >= 400) ||
      ["network-error", "connect-failed", "stream-error", "first-content-timeout", "response-timeout", "stream-stalled"].includes(a.reason ?? "");
    const failures = (attempts ?? []).filter(a => a.chosen !== true && failed(a));
    const recovering = (skipped ?? []).filter(s => s.reason === "circuit-open" || s.reason === "circuit-probing");
    const advice = "请在原应用核对回复，无需重复发送。";
    if (!failures.length && !recovering.length)
      return { area: "网关已完成", fact: "本机记录为成功。", advice };
    const chosen = (attempts ?? []).filter(a => a.chosen === true);
    const selected = chosen.length === 1 ? chosen[0] : undefined;
    // A completed request alone does not identify which source recovered it.
    if (!unavailable && selected?.id && selected.id === row.provider && !failed(selected) &&
        selected.recorded_index === attempts?.length) {
      if (failures.some(a => a.id && a.id !== selected.id))
        return { area: "已自动恢复", fact: "已改用其他来源，这次请求已完成。", advice };
      if (failures.some(a => a.id === selected.id))
        return { area: "已自动恢复", fact: "同一来源重试后，这次请求已完成。", advice };
      if (recovering.length)
        return { area: "已自动恢复", fact: "已跳过暂不可用的候选，这次请求已完成。", advice };
    }
    return { area: "请求已完成", fact: "本次请求已完成，但回执不足以确认重试或切换来源的过程。", advice };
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
  if (outcome === "cancelled") return {
    area: "请求已取消",
    fact: "本机记录请求已取消。" + (row.first_content_ms != null
      ? "取消前已记录首段有效内容就绪（" + receiptDuration(row.first_content_ms) + "），不代表原应用已收到完整回复。"
      : "首段就绪时间未记录，无法据此判断是否已生成内容。"),
    advice: "先到原应用核对回复、停止操作或等待超时提示，并核对本次用量。此回执不能确定取消方或是否计费，请勿直接重复发送。",
    section: 3,
  };
  const last = attempts?.[attempts.length - 1];
  if (last?.stream_limit_reason && Array.isArray(row.attempts) && attempts?.length === row.attempts.length)
    return source("来源在回复途中报告限制。", "检查来源的额度和恢复时间。");
  const failure = transportFailure(outcome);
  if (failure) return failure;
  if (last && Array.isArray(row.attempts) && attempts?.length === row.attempts.length) {
    const lastFailure = transportFailure(last.reason ?? "");
    if (lastFailure) return lastFailure;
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
