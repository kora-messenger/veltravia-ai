/**
 * Postgres storage for Trash entries and their audit trail (Step 64).
 *
 * The same two properties the lifecycle store keeps apply here, for the same
 * reasons: every statement carries the owner predicate from the async scope (never
 * from a request body), and every write is a compare-and-set on `revision` so two
 * callers cannot both pass a check and then overwrite each other.
 *
 * One difference is deliberate. These tables have no foreign key to `projects`,
 * because a Trash entry has to outlive a permanent deletion - it is the tombstone.
 * The consequence is that this repository cannot lean on the database to prove a
 * project exists; it proves ownership itself, on every row it touches.
 */

import type {
  AppTrashStore,
  TrashChangeSet,
  TrashEntry,
  TrashEvent,
  TrashQuery,
  TrashStatus,
} from '@veltravia/app-lifecycle-core';
import { TrashRevisionConflictError } from '@veltravia/app-lifecycle-core';

import type { Queryable } from '../pool.js';
import { assertOwnerMatch, requireOwner } from '../owner-scope.js';

interface TrashRow {
  project_id: string;
  owner_ref: string;
  app_name: string;
  app_description: string;
  project_type: string;
  workspace_id: string | null;
  state_before_deletion: string;
  lifecycle_revision_at_deletion: number;
  project_revision_at_deletion: number;
  deleted_at: Date;
  deleted_by: string;
  purge_after: Date;
  status: string;
  purge_attempts: number;
  last_purge_attempt_at: Date | null;
  last_failure_code: string | null;
  restored_at: Date | null;
  restored_by: string | null;
  purged_at: Date | null;
  purged_by: string | null;
  revision: number;
  updated_at: Date;
}

interface EventRow {
  id: string;
  project_id: string;
  owner_ref: string;
  actor: string;
  operation: string;
  result: string;
  failure_code: string | null;
  detail: unknown;
  occurred_at: Date;
}

const ENTRY_COLUMNS =
  'project_id, owner_ref, app_name, app_description, project_type, workspace_id, ' +
  'state_before_deletion, lifecycle_revision_at_deletion, project_revision_at_deletion, ' +
  'deleted_at, deleted_by, purge_after, status, purge_attempts, last_purge_attempt_at, ' +
  'last_failure_code, restored_at, restored_by, purged_at, purged_by, revision, updated_at';

const EVENT_COLUMNS =
  'id, project_id, owner_ref, actor, operation, result, failure_code, detail, occurred_at';

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function toEntry(row: TrashRow): TrashEntry {
  return {
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    appName: row.app_name,
    appDescription: row.app_description,
    projectType: row.project_type,
    workspaceId: row.workspace_id,
    stateBeforeDeletion: row.state_before_deletion as TrashEntry['stateBeforeDeletion'],
    lifecycleRevisionAtDeletion: row.lifecycle_revision_at_deletion,
    projectRevisionAtDeletion: row.project_revision_at_deletion,
    deletedAt: row.deleted_at.toISOString(),
    deletedBy: row.deleted_by,
    purgeAfter: row.purge_after.toISOString(),
    status: row.status as TrashStatus,
    purgeAttempts: row.purge_attempts,
    lastPurgeAttemptAt: iso(row.last_purge_attempt_at),
    lastFailureCode: row.last_failure_code,
    restoredAt: iso(row.restored_at),
    restoredBy: row.restored_by,
    purgedAt: iso(row.purged_at),
    purgedBy: row.purged_by,
    revision: row.revision,
    updatedAt: row.updated_at.toISOString(),
  };
}

function toEvent(row: EventRow): TrashEvent {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    actor: row.actor,
    operation: row.operation as TrashEvent['operation'],
    result: row.result as TrashEvent['result'],
    failureCode: row.failure_code,
    detail: (row.detail ?? {}) as Readonly<Record<string, unknown>>,
    occurredAt: row.occurred_at.toISOString(),
  };
}

export class PostgresAppTrashStore implements AppTrashStore {
  constructor(private readonly query: Queryable) {}

  async create(entry: TrashEntry): Promise<TrashEntry> {
    const owner = assertOwnerMatch(entry.ownerRef);
    const rows = await this.query.query<TrashRow>(
      `insert into app_trash_entries (${ENTRY_COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
               $19, $20, $21, $22)
       on conflict (project_id) do nothing
       returning ${ENTRY_COLUMNS}`,
      [
        entry.projectId,
        owner,
        entry.appName,
        entry.appDescription,
        entry.projectType,
        entry.workspaceId,
        entry.stateBeforeDeletion,
        entry.lifecycleRevisionAtDeletion,
        entry.projectRevisionAtDeletion,
        entry.deletedAt,
        entry.deletedBy,
        entry.purgeAfter,
        entry.status,
        entry.purgeAttempts,
        entry.lastPurgeAttemptAt,
        entry.lastFailureCode,
        entry.restoredAt,
        entry.restoredBy,
        entry.purgedAt,
        entry.purgedBy,
        entry.revision,
        entry.updatedAt,
      ],
    );
    const created = rows.rows[0];
    if (created !== undefined) return toEntry(created);
    // Already there: a retried delete finds the original entry instead of a second.
    const existing = await this.get(entry.projectId);
    if (existing === null) throw new TrashRevisionConflictError();
    return existing;
  }

  async get(projectId: string): Promise<TrashEntry | null> {
    const owner = requireOwner();
    const rows = await this.query.query<TrashRow>(
      `select ${ENTRY_COLUMNS} from app_trash_entries where project_id = $1 and owner_ref = $2`,
      [projectId, owner],
    );
    const row = rows.rows[0];
    return row === undefined ? null : toEntry(row);
  }

  async list(query: TrashQuery): Promise<TrashEntry[]> {
    const owner = assertOwnerMatch(query.ownerRef);
    const values: unknown[] = [owner];
    const where: string[] = ['owner_ref = $1'];
    if (query.statuses !== undefined && query.statuses.length > 0) {
      values.push([...query.statuses]);
      where.push(`status = any($${values.length}::text[])`);
    }
    if (query.search !== undefined && query.search.trim() !== '') {
      values.push(`%${query.search.trim().toLowerCase()}%`);
      where.push(
        `(lower(app_name) like $${values.length} or lower(app_description) like $${values.length})`,
      );
    }
    if (query.deletedFrom !== undefined) {
      values.push(query.deletedFrom);
      where.push(`deleted_at >= $${values.length}`);
    }
    if (query.deletedTo !== undefined) {
      values.push(query.deletedTo);
      where.push(`deleted_at < $${values.length}`);
    }
    const sort =
      query.sort === 'name'
        ? 'lower(app_name)'
        : query.sort === 'deadline'
          ? 'purge_after'
          : 'deleted_at';
    const direction = query.direction === 'asc' ? 'asc' : 'desc';
    values.push(Math.min(Math.max(query.limit ?? 200, 1), 200));
    const rows = await this.query.query<TrashRow>(
      `select ${ENTRY_COLUMNS} from app_trash_entries
        where ${where.join(' and ')}
        order by ${sort} ${direction}, project_id ${direction}
        limit $${values.length}`,
      values,
    );
    return rows.rows.map(toEntry);
  }

  async update(projectId: string, change: TrashChangeSet): Promise<TrashEntry> {
    const owner = requireOwner();
    const rows = await this.query.query<TrashRow>(
      `update app_trash_entries
          set status = coalesce($3, status),
              purge_attempts = coalesce($4, purge_attempts),
              last_purge_attempt_at = case when $5::boolean then $6 else last_purge_attempt_at end,
              last_failure_code = case when $7::boolean then $8 else last_failure_code end,
              restored_at = case when $9::boolean then $10 else restored_at end,
              restored_by = case when $11::boolean then $12 else restored_by end,
              purged_at = case when $13::boolean then $14 else purged_at end,
              purged_by = case when $15::boolean then $16 else purged_by end,
              revision = revision + 1,
              updated_at = $17
        where project_id = $1 and owner_ref = $2 and revision = $18
        returning ${ENTRY_COLUMNS}`,
      [
        projectId,
        owner,
        change.status ?? null,
        change.purgeAttempts ?? null,
        change.lastPurgeAttemptAt !== undefined,
        change.lastPurgeAttemptAt ?? null,
        change.lastFailureCode !== undefined,
        change.lastFailureCode ?? null,
        change.restoredAt !== undefined,
        change.restoredAt ?? null,
        change.restoredBy !== undefined,
        change.restoredBy ?? null,
        change.purgedAt !== undefined,
        change.purgedAt ?? null,
        change.purgedBy !== undefined,
        change.purgedBy ?? null,
        change.updatedAt,
        change.expectedRevision,
      ],
    );
    const updated = rows.rows[0];
    if (updated !== undefined) return toEntry(updated);
    // Nothing written: either the row is not this owner's, or the revision moved.
    throw new TrashRevisionConflictError();
  }

  /**
   * Entries that are due and may still be purged.
   *
   * With an `ownerRef` the query is owner-scoped like every other read. Without
   * one it is the sweep's cross-account read, and it returns nothing but the
   * entries themselves - no project data, no other account's app names beyond the
   * rows it is about to purge.
   */
  async listDue(now: string, limit: number, ownerRef?: string): Promise<TrashEntry[]> {
    const values: unknown[] = [now];
    let scope = '';
    if (ownerRef !== undefined) {
      values.push(assertOwnerMatch(ownerRef));
      scope = ` and owner_ref = $${values.length}`;
    }
    values.push(Math.min(Math.max(limit, 1), 500));
    const rows = await this.query.query<TrashRow>(
      `select ${ENTRY_COLUMNS} from app_trash_entries
        where purge_after <= $1
          and status in ('in_trash', 'purge_failed')${scope}
        order by purge_after asc
        limit $${values.length}`,
      values,
    );
    return rows.rows.map(toEntry);
  }

  async remove(projectId: string): Promise<void> {
    const owner = requireOwner();
    // A purged entry is the tombstone and is never removed.
    await this.query.query(
      `delete from app_trash_entries
        where project_id = $1 and owner_ref = $2 and status = 'restored'`,
      [projectId, owner],
    );
  }

  async listDueOwners(now: string): Promise<string[]> {
    const rows = await this.query.query<{ owner_ref: string }>(
      `select distinct owner_ref from app_trash_entries
        where purge_after <= $1 and status in ('in_trash', 'purge_failed')
        order by owner_ref`,
      [now],
    );
    return rows.rows.map((row) => row.owner_ref);
  }

  async appendEvent(event: TrashEvent): Promise<void> {
    await this.query.query(
      `insert into app_trash_events (${EVENT_COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)
       on conflict (id) do nothing`,
      [
        event.id,
        event.projectId,
        event.ownerRef,
        event.actor,
        event.operation,
        event.result,
        event.failureCode,
        JSON.stringify(event.detail),
        event.occurredAt,
      ],
    );
  }

  async listEvents(projectId: string, limit: number): Promise<TrashEvent[]> {
    const owner = requireOwner();
    const rows = await this.query.query<EventRow>(
      `select ${EVENT_COLUMNS} from app_trash_events
        where project_id = $1 and owner_ref = $2
        order by occurred_at desc, id desc
        limit $3`,
      [projectId, owner, Math.min(Math.max(limit, 1), 200)],
    );
    return rows.rows.map(toEvent);
  }
}
