/**
 * Postgres storage for schedules (Step 76).
 *
 * `claim` is the method that matters. It runs in one transaction and relies on
 * `unique (schedule_id, occurrence_at)`: the insert either creates the occurrence
 * or proves another worker already did. A row whose lease has expired and whose
 * attempts remain is taken over with a compare-and-set, so two workers racing for
 * an abandoned lease still produce exactly one winner.
 */
import { WorkflowError } from '@veltravia/workflow-core';
import type {
  ClaimRequest,
  ClaimResult,
  ScheduleAuditRecord,
  ScheduleOccurrence,
  WorkflowSchedule,
  WorkflowScheduleStore,
} from '@veltravia/workflow-core';

import type { Database } from '../index.js';

interface ScheduleRow {
  id: string;
  workflow_id: string;
  workflow_revision: number;
  owner_ref: string;
  project_id: string;
  name: string;
  description: string;
  rule: WorkflowSchedule['rule'];
  time_zone: string;
  status: string;
  starts_at: Date | null;
  ends_at: Date | null;
  next_run_at: Date | null;
  last_run_at: Date | null;
  retry: WorkflowSchedule['retry'];
  last_error: string | null;
  revision: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
}

interface OccurrenceRow {
  id: string;
  schedule_id: string;
  workflow_id: string;
  owner_ref: string;
  project_id: string;
  occurrence_at: Date;
  idempotency_key: string;
  status: string;
  attempt: number;
  claim_owner: string | null;
  lease_expires_at: Date | null;
  run_id: string | null;
  error_code: string | null;
  error_message: string | null;
  next_retry_at: Date | null;
  claimed_at: Date | null;
  started_at: Date | null;
  finished_at: Date | null;
  revision: number;
}

const SCHEDULE_COLUMNS = `id, workflow_id, workflow_revision, owner_ref, project_id, name,
  description, rule, time_zone, status, starts_at, ends_at, next_run_at, last_run_at, retry,
  last_error, revision, created_by, created_at, updated_at`;

const OCCURRENCE_COLUMNS = `id, schedule_id, workflow_id, owner_ref, project_id, occurrence_at,
  idempotency_key, status, attempt, claim_owner, lease_expires_at, run_id, error_code,
  error_message, next_retry_at, claimed_at, started_at, finished_at, revision`;

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

function scheduleOf(row: ScheduleRow): WorkflowSchedule {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    workflowRevision: row.workflow_revision,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    name: row.name,
    description: row.description,
    rule: row.rule,
    timeZone: row.time_zone,
    status: row.status as WorkflowSchedule['status'],
    startsAt: iso(row.starts_at),
    endsAt: iso(row.ends_at),
    nextRunAt: iso(row.next_run_at),
    lastRunAt: iso(row.last_run_at),
    retry: row.retry,
    lastError: row.last_error,
    revision: row.revision,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function occurrenceOf(row: OccurrenceRow): ScheduleOccurrence {
  return {
    id: row.id,
    scheduleId: row.schedule_id,
    workflowId: row.workflow_id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    occurrenceAt: row.occurrence_at.toISOString(),
    idempotencyKey: row.idempotency_key,
    status: row.status as ScheduleOccurrence['status'],
    attempt: row.attempt,
    claimOwner: row.claim_owner,
    leaseExpiresAt: iso(row.lease_expires_at),
    runId: row.run_id,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    nextRetryAt: iso(row.next_retry_at),
    claimedAt: iso(row.claimed_at),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    revision: row.revision,
  };
}

export class PostgresWorkflowScheduleStore implements WorkflowScheduleStore {
  constructor(private readonly database: Database) {}

  async insert(schedule: WorkflowSchedule): Promise<WorkflowSchedule> {
    const result = await this.database.query<ScheduleRow>(
      `insert into workflow_schedules (${SCHEDULE_COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9, $10, $11, $12, $13, $14, $15::jsonb,
               $16, $17, $18, $19, $20)
       returning ${SCHEDULE_COLUMNS}`,
      [
        schedule.id,
        schedule.workflowId,
        schedule.workflowRevision,
        schedule.ownerRef,
        schedule.projectId,
        schedule.name,
        schedule.description,
        JSON.stringify(schedule.rule),
        schedule.timeZone,
        schedule.status,
        schedule.startsAt,
        schedule.endsAt,
        schedule.nextRunAt,
        schedule.lastRunAt,
        JSON.stringify(schedule.retry),
        schedule.lastError,
        schedule.revision,
        schedule.createdBy,
        schedule.createdAt,
        schedule.updatedAt,
      ],
    );
    return scheduleOf(result.rows[0]!);
  }

  async update(schedule: WorkflowSchedule, expectedRevision: number): Promise<WorkflowSchedule> {
    const result = await this.database.query<ScheduleRow>(
      `update workflow_schedules
          set name = $2, description = $3, rule = $4::jsonb, time_zone = $5, status = $6,
              starts_at = $7, ends_at = $8, next_run_at = $9, last_run_at = $10,
              retry = $11::jsonb, last_error = $12, workflow_revision = $13,
              revision = revision + 1, updated_at = $14
        where id = $1 and revision = $15
        returning ${SCHEDULE_COLUMNS}`,
      [
        schedule.id,
        schedule.name,
        schedule.description,
        JSON.stringify(schedule.rule),
        schedule.timeZone,
        schedule.status,
        schedule.startsAt,
        schedule.endsAt,
        schedule.nextRunAt,
        schedule.lastRunAt,
        JSON.stringify(schedule.retry),
        schedule.lastError,
        schedule.workflowRevision,
        schedule.updatedAt,
        expectedRevision,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This schedule changed since you loaded it.',
      );
    }
    return scheduleOf(row);
  }

  async get(ownerRef: string, scheduleId: string): Promise<WorkflowSchedule | null> {
    const result = await this.database.query<ScheduleRow>(
      `select ${SCHEDULE_COLUMNS} from workflow_schedules where id = $1 and owner_ref = $2`,
      [scheduleId, ownerRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : scheduleOf(row);
  }

  async getById(scheduleId: string): Promise<WorkflowSchedule | null> {
    const result = await this.database.query<ScheduleRow>(
      `select ${SCHEDULE_COLUMNS} from workflow_schedules where id = $1`,
      [scheduleId],
    );
    const row = result.rows[0];
    return row === undefined ? null : scheduleOf(row);
  }

  async list(
    ownerRef: string,
    filter: { workflowId?: string | null; projectId?: string | null } = {},
  ): Promise<readonly WorkflowSchedule[]> {
    const result = await this.database.query<ScheduleRow>(
      `select ${SCHEDULE_COLUMNS} from workflow_schedules
        where owner_ref = $1
          and ($2::text is null or workflow_id = $2)
          and ($3::text is null or project_id = $3)
        order by name asc`,
      [ownerRef, filter.workflowId ?? null, filter.projectId ?? null],
    );
    return result.rows.map(scheduleOf);
  }

  async due(nowIso: string, limit: number): Promise<readonly WorkflowSchedule[]> {
    const result = await this.database.query<ScheduleRow>(
      `select ${SCHEDULE_COLUMNS} from workflow_schedules
        where status = 'active' and next_run_at is not null and next_run_at <= $1
        order by next_run_at asc
        limit $2`,
      [nowIso, limit],
    );
    return result.rows.map(scheduleOf);
  }

  /**
   * Win the occurrence, or find out who has it.
   *
   * The insert is the lock: `on conflict do nothing` means the first worker to
   * commit the row owns it and every other worker gets zero rows back. Only an
   * expired lease with attempts remaining can be taken over, and that takeover is
   * itself a compare-and-set on the row revision.
   */
  async claim(request: ClaimRequest): Promise<ClaimResult> {
    const lease = new Date(Date.parse(request.nowIso) + request.leaseMs).toISOString();
    const inserted = await this.database.query<OccurrenceRow>(
      `insert into workflow_schedule_occurrences (${OCCURRENCE_COLUMNS})
       select $1, $2, s.workflow_id, s.owner_ref, s.project_id, $3, $4, 'claimed', 1, $5, $6,
              null, null, null, null, $7, null, null, 1
         from workflow_schedules s
        where s.id = $2 and s.owner_ref = $8
       on conflict (schedule_id, occurrence_at) do nothing
       returning ${OCCURRENCE_COLUMNS}`,
      [
        `occ_${request.idempotencyKey.replace(/[^a-zA-Z0-9]/g, '_')}`,
        request.scheduleId,
        request.occurrenceAt,
        request.idempotencyKey,
        request.workerId,
        lease,
        request.nowIso,
        request.ownerRef,
      ],
    );
    const created = inserted.rows[0];
    if (created !== undefined) {
      return { claimed: true, occurrence: occurrenceOf(created), reason: 'ok' };
    }

    const existing = await this.database.query<OccurrenceRow>(
      `select ${OCCURRENCE_COLUMNS} from workflow_schedule_occurrences
        where schedule_id = $1 and occurrence_at = $2`,
      [request.scheduleId, request.occurrenceAt],
    );
    const row = existing.rows[0];
    if (row === undefined) {
      // The schedule vanished between the insert and the read.
      return { claimed: false, occurrence: null, reason: 'already-settled' };
    }
    const current = occurrenceOf(row);
    if (current.status !== 'claimed' && current.status !== 'running') {
      return { claimed: false, occurrence: current, reason: 'already-settled' };
    }
    const leaseLive =
      current.leaseExpiresAt !== null &&
      Date.parse(current.leaseExpiresAt) > Date.parse(request.nowIso);
    if (leaseLive) {
      return { claimed: false, occurrence: current, reason: 'held-by-another-worker' };
    }
    if (current.attempt >= request.maxAttempts) {
      return { claimed: false, occurrence: current, reason: 'attempts-exhausted' };
    }
    const taken = await this.database.query<OccurrenceRow>(
      `update workflow_schedule_occurrences
          set attempt = attempt + 1, claim_owner = $2, lease_expires_at = $3, claimed_at = $4,
              revision = revision + 1
        where id = $1 and revision = $5
        returning ${OCCURRENCE_COLUMNS}`,
      [current.id, request.workerId, lease, request.nowIso, current.revision],
    );
    const won = taken.rows[0];
    if (won === undefined) {
      return { claimed: false, occurrence: current, reason: 'held-by-another-worker' };
    }
    return { claimed: true, occurrence: occurrenceOf(won), reason: 'ok' };
  }

  async finish(
    occurrenceId: string,
    expectedRevision: number,
    patch: Partial<ScheduleOccurrence>,
  ): Promise<ScheduleOccurrence> {
    const current = await this.database.query<OccurrenceRow>(
      `select ${OCCURRENCE_COLUMNS} from workflow_schedule_occurrences where id = $1`,
      [occurrenceId],
    );
    const row = current.rows[0];
    if (row === undefined) {
      throw new WorkflowError('WORKFLOW_SCHEDULE_CLAIMED', 'That occurrence no longer exists.');
    }
    const merged = { ...occurrenceOf(row), ...patch };
    const result = await this.database.query<OccurrenceRow>(
      `update workflow_schedule_occurrences
          set status = $2, attempt = $3, claim_owner = $4, lease_expires_at = $5, run_id = $6,
              error_code = $7, error_message = $8, next_retry_at = $9, claimed_at = $10,
              started_at = $11, finished_at = $12, revision = revision + 1
        where id = $1 and revision = $13
        returning ${OCCURRENCE_COLUMNS}`,
      [
        occurrenceId,
        merged.status,
        merged.attempt,
        merged.claimOwner,
        merged.leaseExpiresAt,
        merged.runId,
        merged.errorCode,
        merged.errorMessage,
        merged.nextRetryAt,
        merged.claimedAt,
        merged.startedAt,
        merged.finishedAt,
        expectedRevision,
      ],
    );
    const updated = result.rows[0];
    if (updated === undefined) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_CLAIMED',
        'This occurrence changed since it was claimed.',
      );
    }
    return occurrenceOf(updated);
  }

  async listOccurrences(
    ownerRef: string,
    scheduleId: string,
    limit: number,
  ): Promise<readonly ScheduleOccurrence[]> {
    const result = await this.database.query<OccurrenceRow>(
      `select ${OCCURRENCE_COLUMNS} from workflow_schedule_occurrences
        where owner_ref = $1 and schedule_id = $2
        order by occurrence_at desc
        limit $3`,
      [ownerRef, scheduleId, limit],
    );
    return result.rows.map(occurrenceOf);
  }

  async expiredLeases(nowIso: string, limit: number): Promise<readonly ScheduleOccurrence[]> {
    const result = await this.database.query<OccurrenceRow>(
      `select ${OCCURRENCE_COLUMNS} from workflow_schedule_occurrences
        where status in ('claimed', 'running')
          and lease_expires_at is not null
          and lease_expires_at <= $1
        order by lease_expires_at asc
        limit $2`,
      [nowIso, limit],
    );
    return result.rows.map(occurrenceOf);
  }

  async retryDue(nowIso: string, limit: number): Promise<readonly ScheduleOccurrence[]> {
    const result = await this.database.query<OccurrenceRow>(
      `select ${OCCURRENCE_COLUMNS} from workflow_schedule_occurrences
        where status = 'failed' and next_retry_at is not null and next_retry_at <= $1
        order by next_retry_at asc
        limit $2`,
      [nowIso, limit],
    );
    return result.rows.map(occurrenceOf);
  }

  async audit(record: ScheduleAuditRecord): Promise<void> {
    await this.database.query(
      `insert into workflow_schedule_events (id, schedule_id, workflow_id, owner_ref, kind, detail,
                                             occurred_at)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        record.id,
        record.scheduleId,
        record.workflowId,
        record.ownerRef,
        record.kind,
        JSON.stringify(record.detail),
        record.occurredAt,
      ],
    );
  }

  async listAudit(
    ownerRef: string,
    scheduleId: string,
    limit: number,
  ): Promise<readonly ScheduleAuditRecord[]> {
    const result = await this.database.query<{
      id: string;
      schedule_id: string;
      workflow_id: string;
      owner_ref: string;
      kind: string;
      detail: Record<string, unknown>;
      occurred_at: Date;
    }>(
      `select id, schedule_id, workflow_id, owner_ref, kind, detail, occurred_at
         from workflow_schedule_events
        where owner_ref = $1 and schedule_id = $2
        order by occurred_at desc
        limit $3`,
      [ownerRef, scheduleId, limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      scheduleId: row.schedule_id,
      workflowId: row.workflow_id,
      ownerRef: row.owner_ref,
      kind: row.kind as ScheduleAuditRecord['kind'],
      detail: row.detail,
      occurredAt: row.occurred_at.toISOString(),
    }));
  }
}
