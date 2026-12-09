/**
 * Application Trash & Recovery (Step 64).
 *
 * A deleted application is not destroyed: it moves into Trash, keeps its identity,
 * its owner, its files and its history, and can be restored until a deadline. This
 * file owns the rules that make that safe - how long the deadline is, who may
 * restore or purge, when an entry becomes eligible for automatic purging, and how
 * many times a failed purge may be retried.
 *
 * WHY THESE RULES ARE HERE AND NOT IN A ROUTE: the same questions are asked by the
 * HTTP surface, by the sweep timer and by the lifecycle manager when a delete is
 * requested. One table, one set of answers.
 *
 * The distinction the whole feature turns on:
 *
 *   - **Soft delete** (ordinary deletion) = lifecycle state `deleted` + a Trash
 *     entry. Nothing is removed. The project row stays, its workspaces and files
 *     stay, and the project's own status becomes `deleted` so every ordinary
 *     project route refuses it.
 *   - **Permanent deletion** = the application's own records are removed and a
 *     tombstone stays behind. It is irreversible, so it needs its own confirmation
 *     and cannot be undone by a restore.
 */

import type { AppLifecycleState } from './states.js';
import { AppLifecycleError } from './errors.js';

/** Thirty days: long enough to notice a mistake, short enough to bound storage. */
export const DEFAULT_TRASH_RETENTION_DAYS = 30;
export const MIN_TRASH_RETENTION_DAYS = 1;
export const MAX_TRASH_RETENTION_DAYS = 365;

/** Three tries, five minutes apart: a failed purge is retried, not hammered. */
export const MAX_PURGE_ATTEMPTS = 3;
export const PURGE_RETRY_BACKOFF_MS = 5 * 60_000;

export interface TrashPolicy {
  /** Days an application stays recoverable after deletion. */
  readonly retentionDays: number;
  readonly maxPurgeAttempts: number;
  readonly retryBackoffMs: number;
}

/**
 * The retention policy this deployment runs with.
 *
 * Configuration rather than a constant, because how long a product keeps deleted
 * work is a business decision, not a code one. An unusable value falls back to the
 * documented default instead of silently becoming "delete immediately" or "keep
 * forever".
 */
export function resolveTrashPolicy(env: NodeJS.ProcessEnv = process.env): TrashPolicy {
  const raw = env['VELTRAVIA_TRASH_RETENTION_DAYS'];
  const parsed = raw === undefined || raw.trim() === '' ? NaN : Number(raw);
  const retentionDays =
    Number.isFinite(parsed) && Number.isInteger(parsed)
      ? Math.min(Math.max(parsed, MIN_TRASH_RETENTION_DAYS), MAX_TRASH_RETENTION_DAYS)
      : DEFAULT_TRASH_RETENTION_DAYS;
  return {
    retentionDays,
    maxPurgeAttempts: MAX_PURGE_ATTEMPTS,
    retryBackoffMs: PURGE_RETRY_BACKOFF_MS,
  };
}

/**
 * Where an entry stands.
 *
 * `restoring` and `purge_failed` exist because an operation can be interrupted:
 * a row that says only "in_trash" cannot describe a restore that started and never
 * finished, and a purge that threw would otherwise look like it never ran.
 */
export const TRASH_STATUSES = [
  'in_trash',
  'restoring',
  'restored',
  'purge_failed',
  'purged',
] as const;
export type TrashStatus = (typeof TRASH_STATUSES)[number];

export interface TrashEntry {
  readonly projectId: string;
  readonly ownerRef: string;
  /** A copy of the name at deletion time: the listing must work if the app cannot be read. */
  readonly appName: string;
  readonly appDescription: string;
  readonly projectType: string;
  readonly workspaceId: string | null;
  /** The lifecycle state the application held before it went into Trash. */
  readonly stateBeforeDeletion: AppLifecycleState;
  /** Revisions at the moment of deletion, for the recovery record. */
  readonly lifecycleRevisionAtDeletion: number;
  readonly projectRevisionAtDeletion: number;
  readonly deletedAt: string;
  readonly deletedBy: string;
  /** The permanent-deletion deadline. Never null: an entry in Trash always expires. */
  readonly purgeAfter: string;
  readonly status: TrashStatus;
  readonly purgeAttempts: number;
  readonly lastPurgeAttemptAt: string | null;
  readonly lastFailureCode: string | null;
  readonly restoredAt: string | null;
  readonly restoredBy: string | null;
  readonly purgedAt: string | null;
  readonly purgedBy: string | null;
  /** Compare-and-set counter, independent of the application's own revision. */
  readonly revision: number;
  readonly updatedAt: string;
}

/** A Trash entry plus the two numbers and the two permissions a screen needs. */
export interface TrashSummary extends TrashEntry {
  readonly retentionDays: number;
  /** Milliseconds left before permanent deletion; 0 once the deadline has passed. */
  readonly remainingMs: number;
  readonly expired: boolean;
  readonly actions: TrashActions;
}

export interface TrashActions {
  readonly restore: boolean;
  readonly purge: boolean;
}

export type TrashSort = 'name' | 'deleted' | 'deadline';

export interface TrashQuery {
  readonly ownerRef: string;
  readonly search?: string;
  /** Inclusive lower bound on the deletion date. */
  readonly deletedFrom?: string;
  /** Exclusive upper bound on the deletion date. */
  readonly deletedTo?: string;
  readonly statuses?: readonly TrashStatus[];
  readonly sort?: TrashSort;
  readonly direction?: 'asc' | 'desc';
  readonly limit?: number;
}

export interface TrashChangeSet {
  readonly status?: TrashStatus;
  readonly purgeAttempts?: number;
  readonly lastPurgeAttemptAt?: string | null;
  readonly lastFailureCode?: string | null;
  readonly restoredAt?: string | null;
  readonly restoredBy?: string | null;
  readonly purgedAt?: string | null;
  readonly purgedBy?: string | null;
  readonly expectedRevision: number;
  readonly updatedAt: string;
}

/**
 * What happened to a Trash entry.
 *
 * These records live in their own table, with no foreign key to the project, so
 * they survive a permanent deletion - the tombstone is the only thing left of a
 * purged application, and losing it would make the deletion unauditable.
 */
export const TRASH_OPERATIONS = [
  'trash.enter',
  'trash.restore',
  'trash.purge',
  'trash.purge_attempt',
  'trash.denied',
] as const;
export type TrashOperation = (typeof TRASH_OPERATIONS)[number];

export interface TrashEvent {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly actor: string;
  readonly operation: TrashOperation;
  readonly result: 'applied' | 'refused' | 'failed';
  readonly failureCode: string | null;
  /** Counts, ids and state names only - never a file's contents or a secret. */
  readonly detail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

/** Persistence port for Trash entries. The manager owns every rule above it. */
export interface AppTrashStore {
  appendEvent(event: TrashEvent): Promise<void>;
  listEvents(projectId: string, limit: number): Promise<TrashEvent[]>;
  /** Creates the entry; returns the existing one when the id is already there. */
  create(entry: TrashEntry): Promise<TrashEntry>;
  get(projectId: string): Promise<TrashEntry | null>;
  list(query: TrashQuery): Promise<TrashEntry[]>;
  /** Compare-and-set on `revision`; a stale revision rejects the write. */
  update(projectId: string, change: TrashChangeSet): Promise<TrashEntry>;
  /**
   * Entries whose deadline has passed and which may still be purged, oldest first.
   * `ownerRef` narrows it to one account; omitting it is the sweep's cross-account
   * read and returns owner refs only through the entries themselves.
   */
  listDue(now: string, limit: number, ownerRef?: string): Promise<TrashEntry[]>;
  /** Every owner that currently has an entry due, so the sweep can scope itself. */
  listDueOwners(now: string): Promise<string[]>;
  /**
   * Drops a restored entry so a second deletion of the same application starts a
   * fresh window. Only `restored` entries are removed; a purged one is the
   * tombstone and must never be.
   */
  remove(projectId: string): Promise<void>;
}

export class TrashRevisionConflictError extends Error {
  constructor() {
    super('trash revision conflict');
    this.name = 'TrashRevisionConflictError';
  }
}

/** How long is left, measured from the deadline rather than a stored countdown. */
export function trashRemaining(
  entry: Pick<TrashEntry, 'purgeAfter'>,
  now: Date,
): { remainingMs: number; expired: boolean } {
  const deadline = Date.parse(entry.purgeAfter);
  if (!Number.isFinite(deadline)) return { remainingMs: 0, expired: true };
  const remainingMs = deadline - now.getTime();
  return { remainingMs: remainingMs > 0 ? remainingMs : 0, expired: remainingMs <= 0 };
}

/** The deadline for a deletion happening now, under this policy. */
export function purgeDeadline(deletedAt: Date, policy: TrashPolicy): string {
  return new Date(deletedAt.getTime() + policy.retentionDays * 86_400_000).toISOString();
}

/**
 * Whether this entry may be restored right now.
 *
 * Two refusals matter and both are honest answers rather than errors to hide:
 * an entry that has been purged cannot come back, and one whose deadline has
 * passed is no longer recoverable even if the purge has not run yet - otherwise a
 * slow sweep would be a way to restore past the retention window.
 */
export function canRestoreEntry(
  entry: Pick<TrashEntry, 'status' | 'purgeAfter'>,
  now: Date,
): { allowed: boolean; reason?: string } {
  if (entry.status === 'purged') {
    return {
      allowed: false,
      reason: 'This application was permanently deleted and cannot be restored.',
    };
  }
  if (entry.status === 'restored') {
    return { allowed: false, reason: 'This application was already restored.' };
  }
  if (entry.status === 'restoring') {
    return { allowed: false, reason: 'A restore of this application is already in progress.' };
  }
  if (trashRemaining(entry, now).expired) {
    return {
      allowed: false,
      reason:
        'The recovery period for this application has ended, so it can no longer be restored.',
    };
  }
  return { allowed: true };
}

/**
 * Whether this entry may be purged.
 *
 * A manual permanent delete is allowed at any point inside the window - it is the
 * owner's choice, and it is confirmed twice. Automatic purging only ever takes
 * entries whose deadline has passed, and stops after the attempt ceiling so a
 * resource that cannot be deleted is reported instead of retried forever.
 */
export function canPurgeEntry(
  entry: Pick<TrashEntry, 'status' | 'purgeAttempts'>,
  options: { readonly automatic: boolean; readonly maxAttempts: number },
): { allowed: boolean; reason?: string } {
  if (entry.status === 'purged') {
    return { allowed: false, reason: 'This application was already permanently deleted.' };
  }
  if (entry.status === 'restored') {
    return {
      allowed: false,
      reason: 'This application was restored, so there is nothing to delete.',
    };
  }
  if (entry.purgeAttempts >= options.maxAttempts) {
    return {
      allowed: false,
      reason: `Permanent deletion has already been attempted ${entry.purgeAttempts} times without success.`,
    };
  }
  if (options.automatic && entry.status === 'restoring') {
    return { allowed: false, reason: 'A restore of this application is in progress.' };
  }
  return { allowed: true };
}

/** True when a retry may start: the backoff has elapsed since the last attempt. */
export function purgeRetryAllowed(
  entry: Pick<TrashEntry, 'lastPurgeAttemptAt'>,
  policy: TrashPolicy,
  now: Date,
): boolean {
  if (entry.lastPurgeAttemptAt === null) return true;
  const last = Date.parse(entry.lastPurgeAttemptAt);
  if (!Number.isFinite(last)) return true;
  return now.getTime() - last >= policy.retryBackoffMs;
}

/** The summary a screen receives: the entry, the countdown and what the actor may do. */
export function toTrashSummary(
  entry: TrashEntry,
  policy: TrashPolicy,
  now: Date,
  role: 'owner' | 'admin' | 'member',
): TrashSummary {
  const { remainingMs, expired } = trashRemaining(entry, now);
  const restore = canRestoreEntry(entry, now).allowed && role === 'owner';
  const purge = canPurgeEntry(entry, {
    automatic: false,
    maxAttempts: policy.maxPurgeAttempts,
  }).allowed;
  return {
    ...entry,
    retentionDays: policy.retentionDays,
    remainingMs,
    expired,
    actions: { restore, purge: purge && role === 'owner' },
  };
}

/**
 * Refuses a restore that the entry's own state forbids, with the reason the screen
 * should show. Kept as a throw so a route cannot forget to check the answer.
 */
export function assertRestorable(
  entry: Pick<TrashEntry, 'status' | 'purgeAfter'>,
  now: Date,
): void {
  const verdict = canRestoreEntry(entry, now);
  if (verdict.allowed) return;
  const code = entry.status === 'purged' ? 'TRASH_ALREADY_PURGED' : 'TRASH_RETENTION_EXPIRED';
  throw new AppLifecycleError(code, verdict.reason ?? 'This application cannot be restored.');
}

export function assertPurgeable(
  entry: Pick<TrashEntry, 'status' | 'purgeAttempts'>,
  options: { readonly automatic: boolean; readonly maxAttempts: number },
): void {
  const verdict = canPurgeEntry(entry, options);
  if (verdict.allowed) return;
  throw new AppLifecycleError(
    entry.status === 'purged' ? 'TRASH_ALREADY_PURGED' : 'TRASH_PURGE_BLOCKED',
    verdict.reason ?? 'This application cannot be permanently deleted.',
  );
}

/** Sorts entries the way a Trash screen offers to sort them. */
export function sortTrashEntries(
  entries: readonly TrashEntry[],
  sort: TrashSort,
  direction: 'asc' | 'desc',
): TrashEntry[] {
  const sign = direction === 'asc' ? 1 : -1;
  const pick = (entry: TrashEntry): string =>
    sort === 'name'
      ? entry.appName.toLowerCase()
      : sort === 'deleted'
        ? entry.deletedAt
        : entry.purgeAfter;
  return [...entries].sort((left, right) => {
    const a = pick(left);
    const b = pick(right);
    if (a === b) return left.projectId.localeCompare(right.projectId) * sign;
    return (a < b ? -1 : 1) * sign;
  });
}
