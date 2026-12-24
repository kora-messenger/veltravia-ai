/**
 * Truthful reporting of what the agents actually did (Step 79).
 *
 * The engine returns evidence; this module turns it into the status the product may show.
 * The rules are deliberately strict, because the failure this guards against is the pleasant
 * lie: a screen that says "completed" when a sub-agent failed, or a summary that presents an
 * unverified finding as a fact.
 */

import type { EngineOutcome, OrchestrationStatus, TaskOutcome, UsageReport } from './types.js';

export interface OrchestrationReport {
  readonly status: OrchestrationStatus;
  readonly answer: string;
  readonly completedTaskIds: readonly string[];
  readonly failedTaskIds: readonly string[];
  readonly skippedTaskIds: readonly string[];
  readonly unverifiedTaskIds: readonly string[];
  readonly contradictions: readonly string[];
  readonly confidence: 'high' | 'medium' | 'low';
  readonly usage: UsageReport;
  readonly approvalsRequired: boolean;
  /** Set when the run cannot be called finished, in words the UI can show as-is. */
  readonly incompleteReason: string | null;
}

const ZERO_USAGE: UsageReport = {
  inputTokens: 0,
  outputTokens: 0,
  credits: 0,
  modelCalls: 0,
  provider: null,
  model: null,
};

export function addUsage(left: UsageReport, right: UsageReport): UsageReport {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    credits: left.credits + right.credits,
    modelCalls: left.modelCalls + right.modelCalls,
    provider: right.provider ?? left.provider,
    model: right.model ?? left.model,
  };
}

export function aggregateUsage(results: readonly TaskOutcome[]): UsageReport {
  return results.reduce((total, result) => addUsage(total, result.usage), ZERO_USAGE);
}

/**
 * The status this platform is allowed to publish, which may be stricter than the engine's
 * own status: a failed task never becomes "completed" because the rest succeeded.
 */
export function reportOutcome(outcome: EngineOutcome): OrchestrationReport {
  const completed = outcome.results.filter((result) => result.status === 'completed');
  const failed = outcome.results.filter(
    (result) => result.status === 'failed' || result.status === 'cancelled',
  );
  const skipped = outcome.results.filter((result) => result.status === 'skipped');
  const unverified = completed.filter((result) => result.verification.state !== 'verified');
  const usage = aggregateUsage(outcome.results);

  let status: OrchestrationStatus = outcome.status;
  if (outcome.results.length === 0) {
    status = 'failed';
  } else if (completed.length === 0) {
    status = outcome.status === 'cancelled' ? 'cancelled' : 'failed';
  } else if (failed.length > 0 || skipped.length > 0) {
    status = outcome.status === 'cancelled' ? 'cancelled' : 'partially_completed';
  }

  const reasons: string[] = [];
  if (failed.length > 0) reasons.push(`${failed.length} task(s) did not complete`);
  if (skipped.length > 0) reasons.push(`${skipped.length} task(s) were skipped`);
  if (unverified.length > 0) reasons.push(`${unverified.length} result(s) are unverified`);
  if (outcome.synthesis.contradictions.length > 0) {
    reasons.push(`${outcome.synthesis.contradictions.length} contradiction(s) to resolve`);
  }

  const confidence: 'high' | 'medium' | 'low' =
    status === 'completed' &&
    unverified.length === 0 &&
    outcome.synthesis.contradictions.length === 0
      ? 'high'
      : completed.length > 0
        ? 'medium'
        : 'low';

  return {
    status,
    answer: outcome.synthesis.answer,
    completedTaskIds: completed.map((result) => result.taskId),
    failedTaskIds: failed.map((result) => result.taskId),
    skippedTaskIds: skipped.map((result) => result.taskId),
    unverifiedTaskIds: unverified.map((result) => result.taskId),
    contradictions: outcome.synthesis.contradictions,
    confidence,
    usage,
    approvalsRequired: outcome.approvals.length > 0,
    incompleteReason: reasons.length === 0 ? null : reasons.join('; '),
  };
}

/** A single sentence the UI can show above a result, true by construction. */
export function headline(report: OrchestrationReport, outcome: EngineOutcome): string {
  const agents = outcome.plan.agentIds.length;
  if (outcome.plan.primaryHandles) {
    return 'The primary agent answered this directly, without delegating.';
  }
  switch (report.status) {
    case 'completed':
      return `${agents} agent(s) completed all ${report.completedTaskIds.length} task(s).`;
    case 'partially_completed':
      return `${report.completedTaskIds.length} of ${outcome.results.length} task(s) completed.`;
    case 'cancelled':
      return 'The orchestration was cancelled.';
    case 'budget_exhausted':
      return 'The orchestration stopped because its budget ran out.';
    default:
      return 'The orchestration failed and produced no result.';
  }
}
