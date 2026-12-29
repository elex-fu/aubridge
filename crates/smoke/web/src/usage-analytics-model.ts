import type { AnalyticsGroup, AnalyticsMetrics, AnalyticsRange, AnalyticsReport, AnalyticsWindow, RequestMetrics } from "./analytics-types";
import { analyticsQuery, presetRange, validDate } from "./analytics-types";

export type UsagePreset = "today" | "7" | "30" | "custom";
export function usageRefreshRange(preset: UsagePreset, range: AnalyticsRange): AnalyticsRange {
  return preset === "custom" ? range : presetRange(preset);
}

// Native file dialogs cannot be cancelled through the CSV bridge. Bound only
// this view's wait; a late native completion must not overwrite a newer view.
export async function waitForUsageExport<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  let abort: (() => void) | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason);
      if (signal.aborted) abort();
      else signal.addEventListener("abort", abort, { once: true });
    })]);
  } finally { if (abort) signal.removeEventListener("abort", abort); }
}

export const isCount = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value) && value >= 0;
export const usageCount = (value: unknown): string => isCount(value) ? value.toLocaleString() : "未报告";
export const usagePercent = (value: unknown): string => isCount(value) && value <= 1 ? `${(value * 100).toFixed(1)}%` : "未报告";
export function usageDuration(value: unknown): string {
  return isCount(value) ? value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(1)} s` : "未报告";
}
export function compactCount(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`;
  if (value >= 10_000) return `${(value / 1000).toFixed(1)}K`;
  return value.toLocaleString();
}
export function usageTokens(metrics: AnalyticsMetrics): { value: number | null; partial: boolean } {
  const usage = metrics.usage, input = usage.reported_input ?? usage.input;
  const knownInput = isCount(input.tokens), knownOutput = isCount(usage.output.tokens);
  if (!knownInput && !knownOutput) return {
    value: usage.records === 0 && metrics.requests.total === 0 ? 0 : null,
    partial: usage.records > 0,
  };
  return {
    value: (knownInput ? input.tokens! : 0) + (knownOutput ? usage.output.tokens! : 0),
    partial: !knownInput || !knownOutput || input.missing > 0 || usage.output.missing > 0 || usage.partial > 0,
  };
}
export function usageSuccess(requests: RequestMetrics): string {
  if (requests.total === 0) return "暂无请求";
  if (requests.total === requests.cancelled) return "无有效样本";
  return usagePercent(requests.success_rate);
}
export function analyticsGroupName(group: AnalyticsGroup): string {
  return group.other ? "其余分组" : group.key === null ? "未记录 / 未确认" : group.key;
}
function metricsPresent(metrics: AnalyticsMetrics): boolean {
  return Boolean(metrics?.requests?.duration && metrics.usage?.input && metrics.usage.output && metrics.usage.cache && metrics.usage.prices &&
    [metrics.usage.prices.directory, metrics.usage.prices.declared, metrics.usage.prices.legacy, metrics.usage.prices.benchmark].every(Boolean));
}
export function usageReportMatches(report: AnalyticsReport, range: AnalyticsRange): boolean {
  return report?.window?.start === range.start && report.window.end === range.end &&
    report.window.timezone === "local" && report.window.scope === "retained_ledger" &&
    isCount(report.window.observed_at) && metricsPresent(report.summary) && Array.isArray(report.applications) &&
    Array.isArray(report.days) && report.days.length <= 31 && report.days.every(day =>
      validDate(day.date) && day.date >= range.start && day.date < range.end && metricsPresent(day.metrics)) &&
    new Set(report.days.map(day => day.date)).size === report.days.length &&
    [report.groups?.agents, report.groups?.providers, report.groups?.models].every(groups =>
      Array.isArray(groups) && groups.every(group => metricsPresent(group) && typeof group.other === "boolean" && (group.key === null || typeof group.key === "string")));
}

export interface UsageRequestFilters {
  client_id: string; agent: string; provider: string; model: string; protocol: string; outcome: string; session_id: string;
  model_field: "model" | "requested_model" | "served_model";
}
export const emptyUsageFilters: UsageRequestFilters = { client_id: "", agent: "", provider: "", model: "", protocol: "", outcome: "", session_id: "", model_field: "model" };

export interface UsageRequestBreakdown { key: string | null; other: boolean; requests: RequestMetrics }
export interface UsageNamedCount { key: string | null; other?: boolean; count: number }
export interface UsageActivity {
  sessions: { observed: number; identified_requests: number; missing_id_requests: number };
  protocols: UsageRequestBreakdown[];
  outcomes: UsageRequestBreakdown[];
  requested_models: UsageRequestBreakdown[];
  recorded_models: UsageRequestBreakdown[];
  model_evidence: { reported: number; requested: number; conflict: number; unknown: number };
  routing: {
    known_requests: number; unknown_requests: number; attempts: number;
    retried_requests: number; retry_attempts: number; provider_switch_requests: number;
    skipped_known_requests: number; skipped_unknown_requests: number; skipped_candidates: number;
    attempt_outcomes: UsageNamedCount[]; attempt_protocols: UsageNamedCount[]; skipped_reasons: UsageNamedCount[];
  };
  coverage: {
    request_id_missing: number; client_id_missing: number; request_path_missing: number;
    recorded_model_missing: number; duration_missing: number; first_content_missing: number;
  };
}
export interface UsageAnalyticsReport extends AnalyticsReport { activity?: UsageActivity }
export interface UsageSession {
  agent: string | null; session_id: string; parent_session_ids: string[];
  first_ts: number; last_ts: number; requests: RequestMetrics;
  input_tokens: number | null; output_tokens: number | null; missing_tokens: number;
  providers: UsageNamedCount[]; requested_models: UsageNamedCount[];
  recorded_models: UsageNamedCount[]; purposes: UsageNamedCount[];
}
export interface UsageSessionPage { window: AnalyticsWindow; sessions: UsageSession[]; next: string | null }
export function sessionAgentSelectable(agent: string | null): boolean {
  return agent !== null && agent.length > 0 && agent === agent.trim();
}

export function usageProtocolLabel(key: string | null): string {
  return ({ messages: "Messages", chat_completions: "Chat Completions", responses: "Responses", gemini: "Gemini", verify_model: "模型验证", other: "其他路径" } as Record<string, string>)[key ?? ""] ?? key ?? "路径未记录";
}
export function usageRequestQuery(range: AnalyticsRange, filters: UsageRequestFilters): string {
  const query = new URLSearchParams(analyticsQuery(range));
  for (const [key, value] of Object.entries(filters)) {
    if (key === "model_field" || !value.trim()) continue;
    const exact = key === "agent" || key === "session_id" || (key === "model" && filters.model_field !== "model");
    query.set(key === "model" ? filters.model_field : key, exact ? value : value.trim());
  }
  return query.toString();
}
export function requestProtocol(path: string | null | undefined): string {
  if (path === "/v1/responses" || path === "/v1/responses/compact") return "Responses";
  if (path === "/v1/messages" || path === "/v1/messages/count_tokens") return "Messages";
  if (path === "/v1/chat/completions") return "Chat Completions";
  if (path?.startsWith("/v1beta/models/")) return "Gemini";
  if (path === "/v1/aubridge/verify-model") return "模型验证";
  return path?.trim() ? path : "未记录";
}
