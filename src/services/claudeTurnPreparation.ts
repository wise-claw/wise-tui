import type { SessionContextMetrics } from "./claudeSessionContext";

type PreparationResult =
  | { ok: true; value: SessionContextMetrics }
  | { ok: false; error: unknown };

/** Start the estimate immediately; only publish its plan while the turn still owns it. */
export function startClaudeTurnPreparation(input: {
  estimate: () => Promise<SessionContextMetrics>;
  isCurrent: () => boolean;
  onReady: (metrics: SessionContextMetrics) => void;
}) {
  let cancelled = false;
  const result: Promise<PreparationResult> = (async () => {
    const metrics = await input.estimate();
    if (cancelled || !input.isCurrent()) throw new Error("会话轮次已结束");
    input.onReady(metrics);
    return metrics;
  })().then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  );
  return {
    result,
    cancel: () => { cancelled = true; },
    beforeSpawn: async () => {
      const prepared = await result;
      if (!prepared.ok) throw prepared.error;
    },
  };
}
