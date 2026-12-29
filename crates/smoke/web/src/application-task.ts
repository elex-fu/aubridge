export type InstalledApplication = {
  id: string;
  name: string;
  status: "new" | "connected" | "review" | "resume" | "reconnect";
  preview_id: string | null;
  launch_command: string | null;
  connection_id: string | null;
  review_reason: string | null;
  observed_at?: number;
  connection_revision?: number | null;
  connection_rotated_at?: number | null;
};

export type ApplicationTask = {
  version: 1;
  id: string;
  kind: "connect" | "recover";
  phase: "choose" | "prepare" | "confirm" | "recovery" | "verify" | "done";
  name: string;
  agentId?: string;
  clientId?: string;
  clientRevision?: number;
  after: number;
  baselineIds: string[];
  operation: "idle" | "pending" | "unknown";
  paused: boolean;
  completedRequest?: string;
  failedRequest?: string;
};

export type TaskReceipt = {
  request_id?: string | null;
  client_id?: string | null;
  ts: number;
  outcome: string;
  provider?: string | null;
  request_path?: string | null;
};

const supportedAgents = new Set(["claude-code", "codex", "opencode", "gemini"]);
const phases = new Set(["choose", "prepare", "confirm", "recovery", "verify", "done"]);
const installedStates = new Set(["new", "connected", "review", "resume", "reconnect"]);
const operations = new Set(["idle", "pending", "unknown"]);
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max: number, empty = false): value is string =>
  typeof value === "string" && value.length <= max && (empty || value.trim().length > 0);
const optionalText = (value: unknown, max: number) => value === undefined || text(value, max);
const nullableText = (value: unknown, max: number) => value == null || text(value, max);
const finiteTime = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value) && value >= 0;
const safeName = (name: string) => /abk1_|bearer\s+|(?:^|[^a-z0-9])sk-/i.test(name) ? "应用" : name;

/** Scope progress to a gateway address, never to an authentication value. */
export function taskStorageKey(endpoint: string): string {
  const url = new URL(endpoint.trim());
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) {
    throw new Error("任务存储需要有效的网关地址");
  }
  const path = url.pathname.replace(/\/+$/, "");
  return "aubridge.application-task.v1:" + encodeURIComponent(url.origin + path);
}

/** Only harmless progress metadata may survive a reload. */
export function parseTask(value: unknown): ApplicationTask | null {
  if (typeof value === "string") {
    if (value.length > 32_768) return null;
    try { value = JSON.parse(value); } catch { return null; }
  }
  if (!record(value) || value.version !== 1 || !text(value.id, 160) ||
      (value.kind !== "connect" && value.kind !== "recover") ||
      typeof value.phase !== "string" || !phases.has(value.phase) ||
      !text(value.name, 160, true) || typeof value.after !== "number" ||
      !Number.isFinite(value.after) || value.after < 0 || value.after > 8_640_000_000_000 ||
      !Array.isArray(value.baselineIds) || value.baselineIds.length > 100 ||
      value.baselineIds.some(id => !text(id, 256)) ||
      typeof value.operation !== "string" || !operations.has(value.operation) ||
      typeof value.paused !== "boolean" ||
      (value.agentId !== undefined && (typeof value.agentId !== "string" || !supportedAgents.has(value.agentId))) ||
      !optionalText(value.clientId, 256) ||
      (value.clientRevision !== undefined && (typeof value.clientRevision !== "number" ||
        !Number.isSafeInteger(value.clientRevision) || value.clientRevision < 0)) ||
      !optionalText(value.completedRequest, 256) || !optionalText(value.failedRequest, 256)) return null;

  return {
    version: 1,
    id: value.id,
    kind: value.kind,
    phase: value.phase as ApplicationTask["phase"],
    name: safeName(value.name),
    ...(value.agentId === undefined ? {} : { agentId: value.agentId as string }),
    ...(value.clientId === undefined ? {} : { clientId: value.clientId as string }),
    ...(value.clientRevision === undefined ? {} : { clientRevision: value.clientRevision as number }),
    after: value.after,
    baselineIds: [...new Set(value.baselineIds as string[])],
    // A previous request may have committed even when its response was lost.
    operation: value.operation === "pending" ? "unknown" : value.operation as ApplicationTask["operation"],
    paused: value.paused,
    ...(value.completedRequest === undefined ? {} : { completedRequest: value.completedRequest as string }),
    ...(value.failedRequest === undefined ? {} : { failedRequest: value.failedRequest as string }),
  };
}

export function serializeTask(task: ApplicationTask): string {
  const safe = parseTask(task);
  if (!safe) throw new Error("无法保存无效的连接进度");
  return JSON.stringify(safe);
}

export function newApplicationTask(kind: "connect" | "recover", now = Date.now()): ApplicationTask {
  if (!Number.isFinite(now) || now < 0 || now > 8_640_000_000_000_000) {
    throw new Error("无法使用无效时间建立连接任务");
  }
  return {
    version: 1,
    id: crypto.randomUUID(),
    kind,
    phase: kind === "connect" ? "choose" : "recovery",
    name: "",
    after: Math.floor(now / 1000),
    baselineIds: [],
    operation: "idle",
    paused: false,
  };
}

function businessPath(path: unknown): path is string {
  return typeof path === "string" && (["/v1/messages", "/v1/chat/completions", "/v1/responses"].includes(path) ||
    /^\/v1(?:beta)?\/models\/[^?#]+:(?:generateContent|streamGenerateContent)$/.test(path));
}

/** Return the newest business result, including failure; never search only for success. */
export function taskReceipt<T extends TaskReceipt>(task: ApplicationTask, rows: readonly T[]): T | undefined {
  if (!task.clientId || !Number.isFinite(task.after)) return undefined;
  const baseline = new Set(task.baselineIds);
  let latest: T | undefined;
  for (const row of rows) {
    if (row.client_id !== task.clientId || !text(row.request_id, 256) ||
        !Number.isFinite(row.ts) || row.ts < task.after || baseline.has(row.request_id) ||
        !text(row.outcome, 256) || !businessPath(row.request_path)) continue;
    if (!latest || row.ts > latest.ts) latest = row;
  }
  // Missing provenance on the newest success cannot be replaced by an older success.
  if (latest?.outcome === "ok" && !text(latest.provider, 256)) return undefined;
  return latest;
}

export function validInstalledApplications(value: unknown): InstalledApplication[] {
  if (!record(value) || !Array.isArray(value.agents) || value.agents.length > 100) {
    throw new Error("本机应用检测结果无效");
  }
  const result: InstalledApplication[] = [];
  const seen = new Set<string>();
  for (const item of value.agents) {
    if (!record(item) || !text(item.id, 160)) throw new Error("本机应用检测结果无效");
    // Older and newer gateways can expose other tools; this flow only wires supported tools.
    if (!supportedAgents.has(item.id)) continue;
    if (seen.has(item.id) || !text(item.name, 160) ||
        typeof item.status !== "string" || !installedStates.has(item.status) ||
        !nullableText(item.preview_id, 512) || !nullableText(item.launch_command, 4096) ||
        !nullableText(item.connection_id, 256) || !nullableText(item.review_reason, 1024)) {
      throw new Error("本机应用检测结果无效");
    }
    seen.add(item.id);
    result.push({
      id: item.id,
      name: item.name,
      status: item.status as InstalledApplication["status"],
      preview_id: item.preview_id as string | null | undefined ?? null,
      launch_command: item.launch_command as string | null | undefined ?? null,
      connection_id: item.connection_id as string | null | undefined ?? null,
      review_reason: item.review_reason as string | null | undefined ?? null,
      ...(finiteTime(item.observed_at) ? { observed_at: item.observed_at } : {}),
      ...(item.connection_revision === null ? { connection_revision: null } :
        finiteTime(item.connection_revision) && Number.isSafeInteger(item.connection_revision)
          ? { connection_revision: item.connection_revision } : {}),
      ...(item.connection_rotated_at === null ? { connection_rotated_at: null } :
        finiteTime(item.connection_rotated_at) ? { connection_rotated_at: item.connection_rotated_at } : {}),
    });
  }
  return result;
}
