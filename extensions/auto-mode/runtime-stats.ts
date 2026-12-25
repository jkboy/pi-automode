import type { ClassifyResult, DecisionStageResult } from "./types.ts";

/**
 * Process-wide review counters for a host that embeds Pi, such as a web UI
 * settings page. Published on `globalThis` because a host cannot import the
 * extension instance Pi loaded; in-memory only, reset with the process.
 */
export type AutomodeRuntimeStats = {
  since: number;
  /** Bash commands allowed locally as read-only. */
  readOnlyBash: number;
  decisionJudge: Record<DecisionStageResult["outcome"], number> & { totalMs: number };
  /** Reviews that reached the generative classifier. */
  classifier: { allow: number; block: number; unavailable: number; totalMs: number };
  lastDecisionError?: { at: number; reason: string; misconfigured: boolean };
};

export const RUNTIME_STATS_KEY = Symbol.for("pi-automode.runtime-stats");

export function runtimeStats(): AutomodeRuntimeStats {
  const host = globalThis as { [RUNTIME_STATS_KEY]?: AutomodeRuntimeStats };
  return host[RUNTIME_STATS_KEY] ??= {
    since: Date.now(),
    readOnlyBash: 0,
    decisionJudge: { allow: 0, block: 0, escalate: 0, unavailable: 0, totalMs: 0 },
    classifier: { allow: 0, block: 0, unavailable: 0, totalMs: 0 },
  };
}

export function recordReview(result: ClassifyResult, durationMs: number): void {
  const stats = runtimeStats();
  const stage = result.decisionStage;
  if (stage) {
    stats.decisionJudge[stage.outcome] += 1;
    stats.decisionJudge.totalMs += stage.durationMs;
    if (stage.outcome === "unavailable") {
      stats.lastDecisionError = {
        at: Date.now(),
        reason: stage.reason,
        misconfigured: stage.misconfigured === true,
      };
    }
    if (stage.outcome === "allow" || stage.outcome === "block") return;
  }
  stats.classifier[result.unavailable ? "unavailable" : result.decision] += 1;
  stats.classifier.totalMs += durationMs - (stage?.durationMs ?? 0);
}
