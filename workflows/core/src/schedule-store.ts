/**
 * Storage contract for schedules and their occurrences (Step 76).
 *
 * The interesting operation is `claim`: it is the one that must be atomic,
 * because it is what stops two workers starting the same occurrence. Everything
 * else is ordinary CRUD and compare-and-set.
 */

import type { WorkflowSchedule } from './schedules.js';

export type OccurrenceStatus =
  'claimed' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'exhausted';

export interface ScheduleOccurrence {
  readonly id: string;
  readonly scheduleId: string;
  readonly workflowId: string;
  readonly ownerRef: string;
  readonly projectId: string;
  /** The instant this occurrence was scheduled for, not when it ran. */
  readonly occurrenceAt: string;
  /** `occurrenceKey(scheduleId, occurrenceAt)`: the identity a retry reuses. */
  readonly idempotencyKey: string;
  readonly status: OccurrenceStatus;
  readonly attempt: number;
  readonly claimOwner: string | null;
  readonly leaseExpiresAt: string | null;
  readonly runId: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly nextRetryAt: string | null;
  readonly claimedAt: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly revision: number;
}

export type ScheduleAuditKind =
  | 'created'
  | 'updated'
  | 'paused'
  | 'resumed'
  | 'cancelled'
  | 'completed'
  | 'claimed'
  | 'started'
  | 'succeeded'
  | 'failed'
  | 'skipped'
  | 'exhausted'
  | 'lease-recovered';

export interface ScheduleAuditRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly workflowId: string;
  readonly ownerRef: string;
  readonly kind: ScheduleAuditKind;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export interface ClaimRequest {
  readonly scheduleId: string;
  readonly ownerRef: string;
  readonly occurrenceAt: string;
  readonly idempotencyKey: string;
  readonly workerId: string;
  readonly nowIso: string;
  readonly leaseMs: number;
  readonly maxAttempts: number;
}

export interface ClaimResult {
  readonly claimed: boolean;
  readonly occurrence: ScheduleOccurrence | null;
  /** Why it was not claimed, for the log and the audit row. */
  readonly reason: 'ok' | 'already-settled' | 'held-by-another-worker' | 'attempts-exhausted';
}

export interface WorkflowScheduleStore {
  insert(schedule: WorkflowSchedule): Promise<WorkflowSchedule>;
  update(schedule: WorkflowSchedule, expectedRevision: number): Promise<WorkflowSchedule>;
  get(ownerRef: string, scheduleId: string): Promise<WorkflowSchedule | null>;
  /** Internal: the worker is not acting for one owner. */
  getById(scheduleId: string): Promise<WorkflowSchedule | null>;
  list(
    ownerRef: string,
    filter?: { readonly workflowId?: string | null; readonly projectId?: string | null },
  ): Promise<readonly WorkflowSchedule[]>;
  /** Active schedules whose next run is due, oldest first. */
  due(nowIso: string, limit: number): Promise<readonly WorkflowSchedule[]>;
  claim(request: ClaimRequest): Promise<ClaimResult>;
  finish(
    occurrenceId: string,
    expectedRevision: number,
    patch: Partial<ScheduleOccurrence>,
  ): Promise<ScheduleOccurrence>;
  listOccurrences(
    ownerRef: string,
    scheduleId: string,
    limit: number,
  ): Promise<readonly ScheduleOccurrence[]>;
  /** Occurrences whose lease has expired and that still have attempts left. */
  expiredLeases(nowIso: string, limit: number): Promise<readonly ScheduleOccurrence[]>;
  /** Failed occurrences whose retry is now due. */
  retryDue(nowIso: string, limit: number): Promise<readonly ScheduleOccurrence[]>;
  audit(record: ScheduleAuditRecord): Promise<void>;
  listAudit(
    ownerRef: string,
    scheduleId: string,
    limit: number,
  ): Promise<readonly ScheduleAuditRecord[]>;
}
