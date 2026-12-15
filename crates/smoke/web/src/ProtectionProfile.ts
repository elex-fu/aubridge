import type { LifetimeDays } from "./client-access";

export const windows = [
  { label: "日", calls: "daily_calls", tokens: "daily_tokens" },
  { label: "周", calls: "weekly_calls", tokens: "weekly_tokens" },
  { label: "月", calls: "monthly_calls", tokens: "monthly_tokens" },
] as const;
export const protocols = {
  auto: "按应用名称推荐", other: "OpenAI Chat Completions",
  responses: "OpenAI Responses", anthropic: "Anthropic Messages",
};
type Protocol = keyof typeof protocols;
const fields = [...windows.flatMap(w => [w.calls, w.tokens]), "monthly_usd_alert"] as const;
type Limit = typeof fields[number];
type Policy = Record<Limit, number | null> & { stop_at_tokens: boolean };

// Only settings that can be applied to a fresh connection belong in a profile.
// Never serialize a connection, the source settings, or an issued credential.
export type Profile = {
  version: 1; lifetime_days: LifetimeDays; free_only: boolean; allowed_models: string[] | null;
  protocol: Protocol; policy: Policy;
};
export type ProtectionDraft = {
  lifetime: LifetimeDays; freeOnly: boolean; models: string[] | null; protocol: Protocol;
  limits: Record<Limit, string>; stop: boolean;
};
export type SavedProfile = { name: string; profile: Profile };

function mapLimits<T>(fn: (field: Limit) => T): Record<Limit, T> {
  return Object.fromEntries(fields.map(key => [key, fn(key)])) as Record<Limit, T>;
}
export function everyday(lifetime: LifetimeDays = null): ProtectionDraft {
  return { lifetime, freeOnly: false, models: null, protocol: "auto", limits: mapLimits(() => ""), stop: true };
}
export function trial(draft: ProtectionDraft): ProtectionDraft {
  const min = (v: string, limit: number) => v === "" || Number(v) > limit ? String(limit) : v;
  return { ...draft, lifetime: 1, stop: true, limits: {
    ...draft.limits, daily_calls: min(draft.limits.daily_calls, 10), daily_tokens: min(draft.limits.daily_tokens, 5000),
  } };
}
export function toDraft(p: Profile): ProtectionDraft {
  return { lifetime: p.lifetime_days, freeOnly: p.free_only, models: p.allowed_models, protocol: p.protocol,
    limits: mapLimits(k => String(p.policy[k] ?? "")),
    stop: p.policy.stop_at_tokens || windows.every(w => p.policy[w.tokens] == null) };
}
export function validValue(key: Limit, value: string) {
  if (value === "") return true;
  return key === "monthly_usd_alert"
    ? /^(?:\d+\.?\d*|\.\d+)(?:e-?\d+)?$/i.test(value) && Number(value) > 0 && Number(value) <= 1e9
    : /^\d+$/.test(value) && Number(value) <= 1e12;
}
function validLimit(key: Limit, value: unknown) {
  return value === null || (typeof value === "number" && validValue(key, String(value)));
}
export function toProfile(draft: ProtectionDraft): Profile | null {
  if (!fields.every(k => validValue(k, draft.limits[k]))) return null;
  const limits = mapLimits(k => draft.limits[k] === "" ? null : Number(draft.limits[k]));
  return { version: 1, lifetime_days: draft.lifetime, free_only: draft.freeOnly, allowed_models: draft.models,
    protocol: draft.protocol, policy: { ...limits, stop_at_tokens: draft.stop && windows.some(w => limits[w.tokens] !== null) } };
}
export function modelIssue(models: string[] | null, options: string[]) {
  if (models === null) return "";
  if (models.length === 0 || models.length > 128) return "请勾选 1 至 128 个可用模型。";
  if (!models.every(m => options.includes(m))) return "有模型已不可用，请重新选择或恢复来源。";
  if (!validModels(models)) return "请核对模型 ID，请勿填写凭据或地址。";
  return "";
}
export function blockedAtStart(policy: Policy) {
  return windows.some(w => policy[w.calls] === 0 || policy.stop_at_tokens && policy[w.tokens] === 0);
}
export function describe(p: Profile) {
  const parts = [p.lifetime_days ? p.lifetime_days + " 天有效" : "长期有效",
    p.free_only ? "只用确认免费" : "遵循全局费用范围", p.allowed_models?.join("、") ?? "全部模型"];
  const { policy } = p;
  for (const w of windows) {
    const calls = policy[w.calls], tokens = policy[w.tokens];
    if (calls !== null) parts.push("每" + w.label + " " + calls.toLocaleString("zh-CN") + " 次");
    if (tokens !== null) parts.push("每" + w.label + " " + tokens.toLocaleString("zh-CN") + " token " + (policy.stop_at_tokens ? "暂停" : "提醒"));
  }
  if (parts.length === 3) parts.push("不限次数和 token");
  if (policy.monthly_usd_alert != null) parts.push("每月 API 等值 $" + policy.monthly_usd_alert + " 提醒");
  if (p.protocol !== "auto") parts.push(protocols[p.protocol]);
  return parts.join(" · ");
}

function exact<K extends string>(value: unknown, keys: K[]): value is Record<K, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(value, k));
}
const safeLabel = (s: string) => !/[\p{Cc}\p{Cf}]|abk1_|(?:^|[^\p{L}0-9])sk-|bearer\s|:\/\//iu.test(s);
function validModels(value: unknown): value is string[] | null {
  return value === null || Array.isArray(value) && value.length > 0 && value.length <= 128 &&
    new Set(value).size === value.length && value.every(m => typeof m === "string" && m && m === m.trim() &&
      new TextEncoder().encode(m).length <= 512 && m !== "aubridge" && !m.startsWith("group/") && safeLabel(m));
}
function validProfile(value: unknown): value is Profile {
  if (!exact(value, ["version", "lifetime_days", "free_only", "allowed_models", "protocol", "policy"])) return false;
  const { policy, protocol, lifetime_days: days } = value;
  return value.version === 1 && (days === null || days === 1 || days === 7) && typeof value.free_only === "boolean" &&
    validModels(value.allowed_models) && typeof protocol === "string" && Object.prototype.hasOwnProperty.call(protocols, protocol) &&
    exact(policy, [...fields, "stop_at_tokens"]) && fields.every(k => validLimit(k, policy[k])) &&
    typeof policy.stop_at_tokens === "boolean" && (!policy.stop_at_tokens || windows.some(w => policy[w.tokens] !== null));
}
export const maxProfileLength = 100_000;
export function parseProfile(raw: string): Profile | null {
  if (raw.length > maxProfileLength) return null;
  try {
    const value: unknown = JSON.parse(raw);
    return validProfile(value) ? value : null;
  } catch { return null; }
}

const storageKey = "aubridge.protectionProfiles.v1";
export function validName(name: string) {
  return name.length > 0 && name.length <= 32 && name === name.trim() && safeLabel(name);
}
export function loadProfiles(): SavedProfile[] | null {
  try {
    const list: unknown = JSON.parse(localStorage.getItem(storageKey) ?? "[]");
    if (!Array.isArray(list) || list.length > 24 || !list.every(item =>
      exact(item, ["name", "profile"]) && typeof item.name === "string" && validName(item.name) && validProfile(item.profile)
    ) || new Set(list.map(item => item.name)).size !== list.length) return null;
    return list;
  } catch { return null; }
}
export function saveProfiles(previous: SavedProfile[], next: SavedProfile[]) {
  try {
    if (JSON.stringify(loadProfiles()) !== JSON.stringify(previous)) return false;
    localStorage.setItem(storageKey, JSON.stringify(next));
    return true;
  } catch { return false; }
}
