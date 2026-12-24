/**
 * The rules of a background job, with no database and no clock of its own.
 *
 * Everything here is a pure function so the invariants can be read in one place and
 * tested without a server: which moves are legal, when a job may be cancelled, how a
 * retry is spaced, what progress is allowed to claim, and what must never be written
 * to a record.
 */

import { BackgroundJobError } from './errors.js';
import type {
  BackgroundJobLimits,
  BackgroundJobProgress,
  BackgroundJobStage,
  BackgroundJobStatus,
} from './types.js';

export const BACKGROUND_JOB_LIMITS: BackgroundJobLimits = {
  titleMaxLength: 120,
  instructionMaxLength: 8000,
  listLimit: 50,
  maxAttempts: 3,
  backoffMs: 60_000,
  leaseMs: 120_000,
  maxPriority: 9,
  maxOpenJobs: 25,
  noteMaxLength: 400,
};

/**
 * The lifecycle, as a table.
 *
 * `blocked` is not a failure and not a pause: it is a job that cannot proceed until
 * something outside it changes, and the only ways out are a granted approval, a
 * retry, or a cancellation. `queued` is reachable from live states on purpose: a
 * retry puts the work back in the queue rather than inventing a new status for it.
 */
const TRANSITIONS: Readonly<Record<BackgroundJobStatus, readonly BackgroundJobStatus[]>> = {
  queued: ['planning', 'cancelled', 'failed'],
  planning: ['assigned', 'blocked', 'failed', 'cancelled', 'queued'],
  assigned: ['running', 'awaiting_review', 'blocked', 'failed', 'cancelled', 'queued'],
  running: ['partially_completed', 'awaiting_review', 'blocked', 'failed', 'cancelled', 'queued'],
  blocked: ['running', 'planning', 'failed', 'cancelled', 'queued'],
  partially_completed: ['running', 'awaiting_review', 'failed', 'cancelled', 'queued'],
  awaiting_review: ['completed', 'running', 'failed', 'cancelled'],
  completed: [],
  failed: ['queued'],
  cancelled: [],
};

export const BACKGROUND_JOB_STATUSES = Object.keys(TRANSITIONS) as BackgroundJobStatus[];

export const TERMINAL_STATUSES: readonly BackgroundJobStatus[] = ['completed', 'cancelled'];

/** A failed job is terminal for the owner, but a retry may re-open it as queued. */
export function isTerminal(status: BackgroundJobStatus): boolean {
  return TERMINAL_STATUSES.includes(status) || status === 'failed';
}

export function canTransition(from: BackgroundJobStatus, to: BackgroundJobStatus): boolean {
  return TRANSITIONS[from].includes(to);
}

export function assertTransition(from: BackgroundJobStatus, to: BackgroundJobStatus): void {
  if (from === to) return;
  if (!canTransition(from, to)) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_TRANSITION_REFUSED',
      `A background job cannot move from ${from} to ${to}.`,
      { from, to },
    );
  }
}

/** Only unfinished work can be cancelled, and a finished job is left alone. */
export function isCancellable(status: BackgroundJobStatus): boolean {
  return status !== 'completed' && status !== 'cancelled';
}

/**
 * Progress, honestly.
 *
 * A percentage exists only when the work said how many stages it has, and it never
 * reaches 100 before the job is finished: an unfinished job at "100%" is a lie the
 * screen would repeat.
 */
export function progressOf(input: {
  readonly stage: BackgroundJobStage;
  readonly stagesCompleted?: number;
  readonly stagesTotal?: number | null;
  readonly note?: string | null;
  readonly at: string;
}): BackgroundJobProgress {
  const completed = Math.max(0, Math.trunc(input.stagesCompleted ?? 0));
  const total =
    input.stagesTotal === undefined || input.stagesTotal === null
      ? null
      : Math.trunc(input.stagesTotal);
  if (total !== null && (total < 0 || total > 100)) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_PROGRESS_INVALID',
      'A stage count must be between 0 and 100.',
      { stagesTotal: total },
    );
  }
  if (total !== null && completed > total) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_PROGRESS_INVALID',
      'A job cannot have completed more stages than it declared.',
      { stagesCompleted: completed, stagesTotal: total },
    );
  }
  const percent =
    total === null || total === 0 ? null : Math.min(99, Math.round((completed / total) * 100));
  return {
    stage: input.stage,
    stagesCompleted: completed,
    stagesTotal: total,
    percent,
    note: input.note === undefined || input.note === null ? null : redactText(input.note),
    updatedAt: input.at,
  };
}

/** Attempts are spaced, bounded and always further apart than the last one. */
export function retryDelayMs(attempt: number, backoffMs: number = BACKGROUND_JOB_LIMITS.backoffMs) {
  const step = Math.max(0, Math.trunc(attempt) - 1);
  return backoffMs * 2 ** Math.min(step, 6);
}

export function nextAttemptAt(attempt: number, nowIso: string, backoffMs?: number): string {
  return new Date(Date.parse(nowIso) + retryDelayMs(attempt, backoffMs)).toISOString();
}

/** One reservation per job and attempt, however many times it is asked for. */
export function creditKey(jobId: string, attempt: number): string {
  return `bgjob:${jobId}:attempt:${attempt}`;
}

const SECRET_KEY =
  /(pass(word|phrase)?|secret|token|api[-_]?key|apikey|credential|authorization|cookie|private[-_]?key|access[-_]?key)/i;
const SECRET_VALUE =
  /(sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]+PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,})/;

export function looksLikeSecret(value: string): boolean {
  return SECRET_VALUE.test(value);
}

/** A note or message with anything credential-shaped taken out, and bounded. */
export function redactText(value: string, limit: number = BACKGROUND_JOB_LIMITS.noteMaxLength) {
  const trimmed = value.replace(/\s+/g, ' ').trim();
  const withoutSecrets = SECRET_VALUE.test(trimmed)
    ? trimmed.replace(new RegExp(SECRET_VALUE.source, 'g'), '[redacted]')
    : trimmed;
  return withoutSecrets.length > limit ? `${withoutSecrets.slice(0, limit - 1)}…` : withoutSecrets;
}

/** Detail objects are walked, so a secret cannot hide one level down. */
export function redactDetail(
  detail: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const walk = (value: unknown, depth: number): unknown => {
    if (depth > 4) return '[truncated]';
    if (typeof value === 'string') return redactText(value);
    if (Array.isArray(value)) return value.slice(0, 20).map((entry) => walk(entry, depth + 1));
    if (value !== null && typeof value === 'object') {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
        out[key] = SECRET_KEY.test(key) ? '[redacted]' : walk(entry, depth + 1);
      }
      return out;
    }
    return value;
  };
  return walk(detail, 0) as Readonly<Record<string, unknown>>;
}

export interface NormalisedJobDraft {
  readonly title: string;
  readonly instruction: string;
  readonly priority: number;
  readonly maxAttempts: number;
}

/** A submitted job, validated once, so no route has to remember the rules. */
export function normaliseJobDraft(input: {
  readonly title: unknown;
  readonly instruction: unknown;
  readonly priority?: unknown;
  readonly maxAttempts?: unknown;
  readonly limits?: BackgroundJobLimits;
}): NormalisedJobDraft {
  const limits = input.limits ?? BACKGROUND_JOB_LIMITS;
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const instruction = typeof input.instruction === 'string' ? input.instruction.trim() : '';
  if (title.length === 0) {
    throw new BackgroundJobError('BACKGROUND_JOB_INVALID_REQUEST', 'A job needs a title.');
  }
  if (title.length > limits.titleMaxLength) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_INVALID_REQUEST',
      `A job title is at most ${limits.titleMaxLength} characters.`,
    );
  }
  if (instruction.length === 0) {
    throw new BackgroundJobError('BACKGROUND_JOB_INVALID_REQUEST', 'A job needs an instruction.');
  }
  if (instruction.length > limits.instructionMaxLength) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_INVALID_REQUEST',
      `A job instruction is at most ${limits.instructionMaxLength} characters.`,
    );
  }
  if (looksLikeSecret(instruction) || looksLikeSecret(title)) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_SECRET_REJECTED',
      'That looks like a credential. Background jobs never store secrets; connect the service instead.',
    );
  }
  const priority =
    input.priority === undefined || input.priority === null
      ? 0
      : Number.isInteger(input.priority)
        ? (input.priority as number)
        : Number.NaN;
  if (!Number.isInteger(priority) || priority < 0 || priority > limits.maxPriority) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_INVALID_REQUEST',
      `Priority must be a whole number from 0 to ${limits.maxPriority}.`,
    );
  }
  const maxAttempts =
    input.maxAttempts === undefined || input.maxAttempts === null
      ? limits.maxAttempts
      : Number(input.maxAttempts);
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > limits.maxAttempts) {
    throw new BackgroundJobError(
      'BACKGROUND_JOB_INVALID_REQUEST',
      `A job may be attempted between 1 and ${limits.maxAttempts} times.`,
    );
  }
  return { title, instruction, priority, maxAttempts };
}

/** What the owner is shown, in one sentence, for a status. */
export function statusSummary(status: BackgroundJobStatus): string {
  switch (status) {
    case 'queued':
      return 'Waiting for a worker to pick it up.';
    case 'planning':
      return 'A worker is planning the work.';
    case 'assigned':
      return 'Assigned to a worker and about to start.';
    case 'running':
      return 'Running now.';
    case 'blocked':
      return 'Blocked until something outside the job changes.';
    case 'partially_completed':
      return 'Part of the work is done.';
    case 'awaiting_review':
      return 'Finished the work and waiting for your review.';
    case 'completed':
      return 'Completed.';
    case 'failed':
      return 'Failed.';
    case 'cancelled':
      return 'Cancelled.';
  }
}
