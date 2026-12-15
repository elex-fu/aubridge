import { useEffect, useReducer } from "react";

export type ClientAccess = { disabled_at: number | null; expires_at?: number | null; paused?: boolean };
export type LifetimeDays = 1 | 7 | null;

export function keyExpired(expiresAt: number | null | undefined, now = Math.floor(Date.now() / 1000)) {
  return expiresAt != null && expiresAt <= now;
}

export function clientStatus(row: ClientAccess, now = Math.floor(Date.now() / 1000)) {
  if (row.disabled_at != null) return "已停用";
  if (keyExpired(row.expires_at, now)) return "已到期";
  return row.paused ? "已暂停" : "已授权";
}

export function useExpiryClock(deadlines: ReadonlyArray<number | null | undefined>) {
  const [, refresh] = useReducer((tick: number) => tick + 1, 0);
  const now = Math.floor(Date.now() / 1000);
  let next = Infinity;
  for (const deadline of deadlines) {
    if (deadline != null && deadline > now && deadline < next) next = deadline;
  }
  useEffect(() => {
    if (!Number.isFinite(next)) return;
    let timer: number;
    const remaining = () => Math.min(2_147_483_647, Math.max(0, next * 1000 - Date.now()));
    const sync = () => {
      window.clearTimeout(timer);
      refresh();
      const delay = remaining();
      if (delay > 0) timer = window.setTimeout(sync, delay);
    };
    timer = window.setTimeout(sync, remaining());
    window.addEventListener("focus", sync);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", sync);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [next]);
  return { now, refresh };
}

export function keyLifetime(expiresAt: number | null | undefined) {
  if (expiresAt == null) return "长期有效";
  const local = new Date(expiresAt * 1000).toLocaleString("zh-CN", {
    year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit",
  });
  return `到期时间 ${local}（本机时间）`;
}
