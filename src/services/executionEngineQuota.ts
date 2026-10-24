import { invoke } from "@tauri-apps/api/core";

export type QuotaWindow = { remaining: number; resetsAt: number | null };
export type EngineQuota = { fiveHour: QuotaWindow | null; weekly: QuotaWindow | null; updatedAt: number | null; unavailable: boolean };
export const EMPTY_ENGINE_QUOTA: EngineQuota = { fiveHour: null, weekly: null, updatedAt: null, unavailable: false };

/** 按窗口长度识别五小时与周额度，避免把不同产品的主/次窗口混用。 */
export function parseEngineQuota(raw: unknown, now = Date.now()): EngineQuota {
  const data = raw as { rateLimits?: unknown; rateLimitsByLimitId?: Record<string, unknown> } | null;
  const bucket = (data?.rateLimitsByLimitId?.codex ?? data?.rateLimits) as { primary?: unknown; secondary?: unknown } | undefined;
  const result: EngineQuota = { ...EMPTY_ENGINE_QUOTA, updatedAt: now };
  for (const item of [bucket?.primary, bucket?.secondary]) {
    const window = item as { usedPercent?: unknown; windowDurationMins?: unknown; resetsAt?: unknown } | null;
    if (typeof window?.usedPercent !== "number" || !Number.isFinite(window.usedPercent)) continue;
    const value = {
      remaining: Math.max(0, Math.min(100, 100 - window.usedPercent)),
      resetsAt: typeof window.resetsAt === "number" && Number.isFinite(window.resetsAt) ? window.resetsAt * 1000 : null,
    };
    if (window.windowDurationMins === 300) result.fiveHour = value;
    if (window.windowDurationMins === 10080) result.weekly = value;
  }
  result.unavailable = !result.fiveHour && !result.weekly;
  return result;
}
let cached: EngineQuota = EMPTY_ENGINE_QUOTA;
let lastAttempt = 0;
let pending: Promise<EngineQuota> | null = null;
export function readCodexQuota(force = false): Promise<EngineQuota> {
  if (pending) return pending;
  if (Date.now() - lastAttempt < (force ? 10_000 : 300_000)) return Promise.resolve(cached);
  lastAttempt = Date.now();
  pending = invoke<unknown>("read_codex_account_rate_limits")
    .then(raw => cached = parseEngineQuota(raw))
    .catch(() => cached = { ...cached, unavailable: true })
    .finally(() => { pending = null; });
  return pending;
}
