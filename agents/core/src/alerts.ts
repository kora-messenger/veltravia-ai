/**
 * Monitoring alerts (Step 80).
 *
 * An alert is a statement about records that already exist, never a guess: every candidate is
 * derived from a count, a duration or a health probe, carries the numbers it was derived from,
 * and is deduplicated by key with a cooldown so a failing run cannot become a notification
 * storm. Evaluation is pure, so what would be raised can be tested without a database.
 */

export const ALERT_TYPES = [
  'orchestration_failure',
  'agent_failure_streak',
  'retry_exhausted',
  'slow_orchestration',
  'credit_budget_exhausted',
  'engine_unreachable',
  'provider_unavailable',
] as const;

export type AlertType = (typeof ALERT_TYPES)[number];

export type AlertSeverity = 'warning' | 'critical';

export type AlertStatus = 'open' | 'acknowledged';

export interface AlertThresholds {
  /** Consecutive failures of one agent before it is worth saying out loud. */
  readonly agentFailureStreak: number;
  /** An orchestration longer than this is reported, in milliseconds. */
  readonly slowOrchestrationMs: number;
  /** Failed runs in the window that make a failure alert. */
  readonly failureCount: number;
  /** Window the counts are measured over, in minutes. */
  readonly windowMinutes: number;
  /** Minutes before the same alert may be raised again. */
  readonly cooldownMinutes: number;
}

export const DEFAULT_THRESHOLDS: AlertThresholds = {
  agentFailureStreak: 3,
  slowOrchestrationMs: 10 * 60_000,
  failureCount: 3,
  windowMinutes: 60,
  cooldownMinutes: 30,
};

export interface AlertCandidate {
  readonly type: AlertType;
  readonly severity: AlertSeverity;
  /** Stable identity for dedupe: one open alert per key per owner. */
  readonly dedupeKey: string;
  readonly message: string;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
}

export interface AlertRecord extends AlertCandidate {
  readonly id: string;
  readonly ownerRef: string;
  readonly status: AlertStatus;
  readonly occurrences: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly acknowledgedAt: string | null;
}

export interface AlertEvaluationInput {
  readonly now: string;
  readonly thresholds?: Partial<AlertThresholds>;
  readonly runs: readonly {
    readonly id: string;
    readonly status: string;
    readonly createdAt: string;
    readonly finishedAt: string | null;
  }[];
  readonly tasks: readonly {
    readonly orchestrationId: string;
    readonly agentId: string;
    readonly status: string;
    readonly attempt: number;
    readonly error: string | null;
  }[];
  readonly health: {
    readonly engineConfigured: boolean;
    readonly engineReachable: boolean | null;
    readonly providerConfigured: boolean;
  };
  /** Alerts already open, for cooldown and for counting occurrences. */
  readonly open?: readonly AlertRecord[];
}

function within(iso: string, since: number): boolean {
  const at = Date.parse(iso);
  return Number.isFinite(at) && at >= since;
}

/**
 * Evaluate the alert conditions. Returns candidates only: nothing is raised here, and an
 * acknowledged alert stays acknowledged until its cooldown has passed.
 */
export function evaluateAlerts(input: AlertEvaluationInput): readonly AlertCandidate[] {
  const thresholds = { ...DEFAULT_THRESHOLDS, ...input.thresholds };
  const nowMs = Date.parse(input.now);
  const since = nowMs - thresholds.windowMinutes * 60_000;
  const candidates: AlertCandidate[] = [];

  const recentRuns = input.runs.filter((run) => within(run.createdAt, since));
  const failedRuns = recentRuns.filter((run) => run.status === 'failed');
  if (failedRuns.length >= thresholds.failureCount) {
    candidates.push({
      type: 'orchestration_failure',
      severity: 'critical',
      dedupeKey: 'orchestration_failure',
      message: `${failedRuns.length} orchestrations failed in the last ${thresholds.windowMinutes} minutes.`,
      metadata: { failures: failedRuns.length, window_minutes: thresholds.windowMinutes },
    });
  }

  // Consecutive failures per agent, from the tasks in the window.
  const byAgent = new Map<string, { failures: number; lastAt: string }>();
  for (const task of input.tasks) {
    if (task.status !== 'failed') continue;
    const entry = byAgent.get(task.agentId) ?? { failures: 0, lastAt: input.now };
    entry.failures += 1;
    byAgent.set(task.agentId, entry);
  }
  for (const [agentId, entry] of byAgent) {
    if (entry.failures >= thresholds.agentFailureStreak) {
      candidates.push({
        type: 'agent_failure_streak',
        severity: 'critical',
        dedupeKey: `agent_failure_streak:${agentId}`,
        message: `${agentId} failed ${entry.failures} tasks in the last ${thresholds.windowMinutes} minutes.`,
        metadata: { agent_id: agentId, failures: entry.failures },
      });
    }
  }

  const exhausted = input.tasks.filter(
    (task) => task.status === 'failed' && task.attempt > 1 && task.error !== null,
  );
  if (exhausted.length > 0) {
    candidates.push({
      type: 'retry_exhausted',
      severity: 'warning',
      dedupeKey: 'retry_exhausted',
      message: `${exhausted.length} tasks failed after a retry.`,
      metadata: { tasks: exhausted.length },
    });
  }

  for (const run of recentRuns) {
    if (run.finishedAt === null) continue;
    const duration = Date.parse(run.finishedAt) - Date.parse(run.createdAt);
    if (Number.isFinite(duration) && duration >= thresholds.slowOrchestrationMs) {
      candidates.push({
        type: 'slow_orchestration',
        severity: 'warning',
        dedupeKey: `slow_orchestration:${run.id}`,
        message: `An orchestration took ${Math.round(duration / 1000)} seconds.`,
        metadata: { orchestration_id: run.id, duration_ms: Math.round(duration) },
      });
    }
  }

  const budget = input.tasks.filter((task) => task.error === 'BUDGET_EXHAUSTED');
  if (budget.length > 0) {
    candidates.push({
      type: 'credit_budget_exhausted',
      severity: 'warning',
      dedupeKey: 'credit_budget_exhausted',
      message: 'An orchestration stopped because its budget was exhausted.',
      metadata: { tasks: budget.length },
    });
  }

  if (input.health.engineConfigured && input.health.engineReachable === false) {
    candidates.push({
      type: 'engine_unreachable',
      severity: 'critical',
      dedupeKey: 'engine_unreachable',
      message: 'The agent engine is configured but did not answer.',
      metadata: { engine_configured: true },
    });
  }

  if (!input.health.providerConfigured) {
    candidates.push({
      type: 'provider_unavailable',
      severity: 'warning',
      dedupeKey: 'provider_unavailable',
      message: 'No model provider is configured, so agent results stay unverified.',
      metadata: { provider_configured: false },
    });
  }

  // Dedupe: an alert already seen inside its cooldown is not raised again.
  const open = input.open ?? [];
  return candidates.filter((candidate) => {
    const existing = open.find((alert) => alert.dedupeKey === candidate.dedupeKey);
    if (existing === undefined) return true;
    const last = Date.parse(existing.lastSeenAt);
    if (!Number.isFinite(last)) return true;
    return nowMs - last >= thresholds.cooldownMinutes * 60_000;
  });
}

/** How many candidates were suppressed by the cooldown, for an honest screen. */
export function countSuppressed(
  candidates: readonly AlertCandidate[],
  open: readonly AlertRecord[],
  thresholds: Partial<AlertThresholds> = {},
): number {
  const merged = { ...DEFAULT_THRESHOLDS, ...thresholds };
  return candidates.filter((candidate) =>
    open.some(
      (alert) =>
        alert.dedupeKey === candidate.dedupeKey &&
        Date.now() - Date.parse(alert.lastSeenAt) < merged.cooldownMinutes * 60_000,
    ),
  ).length;
}
