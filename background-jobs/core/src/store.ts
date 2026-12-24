/**
 * Storage contract for background jobs.
 *
 * Three operations carry the reliability, and they are the reason this is a port and
 * not an array: `claim` must hand a job to exactly one worker, `recover` must return
 * abandoned work to the queue exactly once, and `update` must lose a race rather than
 * overwrite one.
 */

import type { BackgroundJob, BackgroundJobEvent, BackgroundJobStatus } from './types.js';

/** The statuses that mean "a worker is supposed to be holding this". */
export const LEASED_STATUSES: readonly BackgroundJobStatus[] = [
  'planning',
  'assigned',
  'running',
  'partially_completed',
];

export interface BackgroundJobPatch {
  readonly status?: BackgroundJobStatus;
  readonly stage?: BackgroundJob['stage'];
  readonly taskId?: string | null;
  readonly attempts?: number;
  readonly claimOwner?: string | null;
  readonly claimToken?: string | null;
  readonly leaseExpiresAt?: string | null;
  readonly heartbeatAt?: string | null;
  readonly nextAttemptAt?: string | null;
  readonly cancelRequestedAt?: string | null;
  readonly cancelRequestedBy?: string | null;
  readonly cancelReason?: string | null;
  readonly approvalId?: string | null;
  readonly blockedReason?: string | null;
  readonly blockedDetail?: string | null;
  readonly progress?: BackgroundJob['progress'];
  readonly usage?: BackgroundJob['usage'];
  readonly result?: BackgroundJob['result'];
  readonly errorCode?: string | null;
  readonly errorMessage?: string | null;
  readonly startedAt?: string | null;
  readonly finishedAt?: string | null;
  readonly updatedAt?: string;
}

export interface BackgroundJobListQuery {
  readonly status?: readonly BackgroundJobStatus[];
  readonly projectId?: string | null;
  readonly limit?: number;
}

export interface ClaimInput {
  readonly workerId: string;
  readonly nowIso: string;
  readonly leaseMs: number;
}

export interface ClaimResult {
  /** The job this worker now holds, or `null` when the queue was empty. */
  readonly job: BackgroundJob | null;
}

export interface RecoveryResult {
  readonly recovered: readonly BackgroundJob[];
  readonly exhausted: readonly BackgroundJob[];
}

export interface BackgroundJobStore {
  create(job: BackgroundJob): Promise<BackgroundJob>;
  get(ownerRef: string, jobId: string): Promise<BackgroundJob | null>;
  list(ownerRef: string, query?: BackgroundJobListQuery): Promise<readonly BackgroundJob[]>;
  countOpen(ownerRef: string): Promise<number>;
  /**
   * The owner of a job, by id alone.
   *
   * A worker writes with the claim token it was given, not with an identity, so it
   * has to resolve the owner before it can address the row. This is not an
   * authorization path: every caller of it checks the token and the lease
   * immediately afterwards, and no owner-facing route uses it.
   */
  findOwner(jobId: string): Promise<string | null>;
  /** Compare-and-set on revision. `null` means somebody else wrote first. */
  update(
    ownerRef: string,
    jobId: string,
    expectedRevision: number,
    patch: BackgroundJobPatch,
  ): Promise<BackgroundJob | null>;
  /**
   * Claim one job for this worker, atomically. A worker is given the highest
   * priority, oldest job that is queued and due; nobody else can be given it.
   */
  claim(input: ClaimInput & { readonly claimToken: string }): Promise<ClaimResult>;
  /**
   * Return abandoned work to the queue, and fail what has run out of attempts.
   * Both halves are single statements, so a crash cannot leave a job half-recovered.
   */
  recover(input: { readonly nowIso: string; readonly backoffMs: number }): Promise<RecoveryResult>;
  appendEvent(event: BackgroundJobEvent): Promise<void>;
  listEvents(
    ownerRef: string,
    jobId: string,
    limit?: number,
  ): Promise<readonly BackgroundJobEvent[]>;
}
