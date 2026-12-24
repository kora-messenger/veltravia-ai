/**
 * Background jobs in PostgreSQL (Step 77).
 *
 * `claim` is one statement: a `for update skip locked` sub-select chooses the job and
 * the outer update marks it claimed, so two workers asking at the same moment are
 * given different rows or nothing, never the same row. `recover` is two statements,
 * each atomic, and each idempotent because it is driven by the lease rather than by
 * who is asking.
 */

import type {
  BackgroundJob,
  BackgroundJobEvent,
  BackgroundJobListQuery,
  BackgroundJobPatch,
  BackgroundJobStore,
  ClaimInput,
  ClaimResult,
  RecoveryResult,
} from '@veltravia/background-jobs-core';

import type { Database } from '../index.js';

interface JobRow {
  id: string;
  owner_ref: string;
  workspace_id: string | null;
  project_id: string;
  title: string;
  instruction: string;
  status: string;
  stage: string;
  priority: number;
  task_id: string | null;
  attempts: number;
  max_attempts: number;
  claim_owner: string | null;
  claim_token: string | null;
  lease_expires_at: Date | null;
  heartbeat_at: Date | null;
  next_attempt_at: Date | null;
  cancel_requested_at: Date | null;
  cancel_requested_by: string | null;
  cancel_reason: string | null;
  approval_id: string | null;
  blocked_reason: string | null;
  blocked_detail: string | null;
  progress: BackgroundJob['progress'];
  usage: BackgroundJob['usage'];
  result: BackgroundJob['result'];
  error_code: string | null;
  error_message: string | null;
  revision: number;
  created_by: string | null;
  created_at: Date;
  updated_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

interface EventRow {
  id: string;
  job_id: string;
  owner_ref: string;
  kind: string;
  status: string;
  stage: string;
  detail: Readonly<Record<string, unknown>>;
  actor: string | null;
  occurred_at: Date;
}

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

function jobOf(row: JobRow): BackgroundJob {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    title: row.title,
    instruction: row.instruction,
    status: row.status as BackgroundJob['status'],
    stage: row.stage as BackgroundJob['stage'],
    priority: row.priority,
    taskId: row.task_id,
    attempts: row.attempts,
    maxAttempts: row.max_attempts,
    claimOwner: row.claim_owner,
    claimToken: row.claim_token,
    leaseExpiresAt: iso(row.lease_expires_at),
    heartbeatAt: iso(row.heartbeat_at),
    nextAttemptAt: iso(row.next_attempt_at),
    cancelRequestedAt: iso(row.cancel_requested_at),
    cancelRequestedBy: row.cancel_requested_by,
    cancelReason: row.cancel_reason,
    approvalId: row.approval_id,
    blockedReason: row.blocked_reason,
    blockedDetail: row.blocked_detail,
    progress: row.progress,
    usage: row.usage,
    result: row.result,
    errorCode: row.error_code,
    errorMessage: row.error_message,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
    createdBy: row.created_by,
  };
}

/** Only the columns a patch is allowed to touch, and only when it names them. */
const PATCH_COLUMNS: Readonly<Record<keyof BackgroundJobPatch, string>> = {
  status: 'status',
  stage: 'stage',
  taskId: 'task_id',
  attempts: 'attempts',
  claimOwner: 'claim_owner',
  claimToken: 'claim_token',
  leaseExpiresAt: 'lease_expires_at',
  heartbeatAt: 'heartbeat_at',
  nextAttemptAt: 'next_attempt_at',
  cancelRequestedAt: 'cancel_requested_at',
  cancelRequestedBy: 'cancel_requested_by',
  cancelReason: 'cancel_reason',
  approvalId: 'approval_id',
  blockedReason: 'blocked_reason',
  blockedDetail: 'blocked_detail',
  progress: 'progress',
  usage: 'usage',
  result: 'result',
  errorCode: 'error_code',
  errorMessage: 'error_message',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
  updatedAt: 'updated_at',
};

const JSON_COLUMNS = new Set(['progress', 'usage', 'result']);

const LEASED = `('planning', 'assigned', 'running', 'partially_completed')`;

export class PostgresBackgroundJobStore implements BackgroundJobStore {
  constructor(private readonly database: Database) {}

  async create(job: BackgroundJob): Promise<BackgroundJob> {
    const result = await this.database.query<JobRow>(
      `insert into background_jobs (
         id, owner_ref, workspace_id, project_id, title, instruction, status, stage, priority,
         task_id, attempts, max_attempts, claim_owner, claim_token, lease_expires_at,
         heartbeat_at, next_attempt_at, cancel_requested_at, cancel_requested_by,
         cancel_reason, approval_id, blocked_reason, blocked_detail, progress, usage, result,
         error_code, error_message, revision, created_by, created_at, updated_at,
         started_at, finished_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
                 $17, $18, $19, $20, $21, $22, $23, $24::jsonb, $25::jsonb, $26::jsonb, $27,
                 $28, $29, $30, $31, $32, $33, $34)
       returning *`,
      [
        job.id,
        job.ownerRef,
        job.workspaceId,
        job.projectId,
        job.title,
        job.instruction,
        job.status,
        job.stage,
        job.priority,
        job.taskId,
        job.attempts,
        job.maxAttempts,
        job.claimOwner,
        job.claimToken,
        job.leaseExpiresAt,
        job.heartbeatAt,
        job.nextAttemptAt,
        job.cancelRequestedAt,
        job.cancelRequestedBy,
        job.cancelReason,
        job.approvalId,
        job.blockedReason,
        job.blockedDetail,
        JSON.stringify(job.progress),
        JSON.stringify(job.usage),
        job.result === null ? null : JSON.stringify(job.result),
        job.errorCode,
        job.errorMessage,
        job.revision,
        job.createdBy,
        job.createdAt,
        job.updatedAt,
        job.startedAt,
        job.finishedAt,
      ],
    );
    return jobOf(result.rows[0]!);
  }

  async get(ownerRef: string, jobId: string): Promise<BackgroundJob | null> {
    const result = await this.database.query<JobRow>(
      'select * from background_jobs where id = $1 and owner_ref = $2',
      [jobId, ownerRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : jobOf(row);
  }

  async findOwner(jobId: string): Promise<string | null> {
    const result = await this.database.query<{ owner_ref: string }>(
      'select owner_ref from background_jobs where id = $1',
      [jobId],
    );
    return result.rows[0]?.owner_ref ?? null;
  }

  async list(
    ownerRef: string,
    query: BackgroundJobListQuery = {},
  ): Promise<readonly BackgroundJob[]> {
    const params: unknown[] = [ownerRef];
    let where = 'owner_ref = $1';
    if (query.status !== undefined && query.status.length > 0) {
      params.push([...query.status]);
      where += ` and status = any($${params.length}::text[])`;
    }
    if (query.projectId !== undefined && query.projectId !== null) {
      params.push(query.projectId);
      where += ` and project_id = $${params.length}`;
    }
    params.push(query.limit ?? 50);
    const result = await this.database.query<JobRow>(
      `select * from background_jobs where ${where}
       order by created_at desc limit $${params.length}`,
      params,
    );
    return result.rows.map(jobOf);
  }

  async countOpen(ownerRef: string): Promise<number> {
    const result = await this.database.query<{ count: string }>(
      `select count(*)::text as count from background_jobs
       where owner_ref = $1 and status not in ('completed', 'failed', 'cancelled')`,
      [ownerRef],
    );
    return Number(result.rows[0]?.count ?? '0');
  }

  async update(
    ownerRef: string,
    jobId: string,
    expectedRevision: number,
    patch: BackgroundJobPatch,
  ): Promise<BackgroundJob | null> {
    const assignments: string[] = [];
    const params: unknown[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value === undefined) continue;
      params.push(JSON_COLUMNS.has(key) && value !== null ? JSON.stringify(value) : value);
      assignments.push(`${column} = $${params.length}${JSON_COLUMNS.has(key) ? '::jsonb' : ''}`);
    }
    if (assignments.length === 0) return this.get(ownerRef, jobId);
    assignments.push('revision = revision + 1');
    params.push(jobId, ownerRef, expectedRevision);
    const result = await this.database.query<JobRow>(
      `update background_jobs set ${assignments.join(', ')}
       where id = $${params.length - 2} and owner_ref = $${params.length - 1}
         and revision = $${params.length}
       returning *`,
      params,
    );
    const row = result.rows[0];
    return row === undefined ? null : jobOf(row);
  }

  async claim(input: ClaimInput & { claimToken: string }): Promise<ClaimResult> {
    const result = await this.database.query<JobRow>(
      `update background_jobs set
         status = 'planning',
         stage = 'planning',
         attempts = attempts + 1,
         claim_owner = $1,
         claim_token = $2,
         lease_expires_at = $3,
         heartbeat_at = $4,
         next_attempt_at = null,
         revision = revision + 1,
         updated_at = $4,
         started_at = coalesce(started_at, $4)
       where id = (
         select id from background_jobs
         where status = 'queued'
           and (next_attempt_at is null or next_attempt_at <= $4)
         order by priority desc, created_at asc
         limit 1
         for update skip locked
       )
       returning *`,
      [
        input.workerId,
        input.claimToken,
        new Date(Date.parse(input.nowIso) + input.leaseMs).toISOString(),
        input.nowIso,
      ],
    );
    const row = result.rows[0];
    return { job: row === undefined ? null : jobOf(row) };
  }

  async recover(input: { nowIso: string; backoffMs: number }): Promise<RecoveryResult> {
    const exhausted = await this.database.query<JobRow>(
      `update background_jobs set
         status = 'failed',
         stage = 'finished',
         error_code = 'BACKGROUND_JOB_ATTEMPTS_EXHAUSTED',
         error_message = 'Every attempt ended without the work finishing.',
         claim_owner = null,
         claim_token = null,
         lease_expires_at = null,
         finished_at = $1,
         revision = revision + 1,
         updated_at = $1
       where status in ${LEASED}
         and lease_expires_at is not null
         and lease_expires_at <= $1
         and attempts >= max_attempts
       returning *`,
      [input.nowIso],
    );
    const recovered = await this.database.query<JobRow>(
      `update background_jobs set
         status = 'queued',
         stage = 'queued',
         claim_owner = null,
         claim_token = null,
         lease_expires_at = null,
         next_attempt_at = $1::timestamptz + ($2::text || ' milliseconds')::interval,
         revision = revision + 1,
         updated_at = $1
       where status in ${LEASED}
         and lease_expires_at is not null
         and lease_expires_at <= $1
         and attempts < max_attempts
       returning *`,
      [input.nowIso, String(input.backoffMs)],
    );
    return { recovered: recovered.rows.map(jobOf), exhausted: exhausted.rows.map(jobOf) };
  }

  async appendEvent(event: BackgroundJobEvent): Promise<void> {
    await this.database.query(
      `insert into background_job_events
         (id, job_id, owner_ref, kind, status, stage, detail, actor, occurred_at)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)`,
      [
        event.id,
        event.jobId,
        event.ownerRef,
        event.kind,
        event.status,
        event.stage,
        JSON.stringify(event.detail),
        event.actor,
        event.occurredAt,
      ],
    );
  }

  async listEvents(
    ownerRef: string,
    jobId: string,
    limit = 50,
  ): Promise<readonly BackgroundJobEvent[]> {
    const result = await this.database.query<EventRow>(
      `select * from background_job_events
       where job_id = $1 and owner_ref = $2
       order by occurred_at desc, id desc
       limit $3`,
      [jobId, ownerRef, limit],
    );
    return result.rows.map((row: EventRow) => ({
      id: row.id,
      jobId: row.job_id,
      ownerRef: row.owner_ref,
      kind: row.kind as BackgroundJobEvent['kind'],
      status: row.status as BackgroundJobEvent['status'],
      stage: row.stage as BackgroundJobEvent['stage'],
      detail: row.detail,
      actor: row.actor,
      occurredAt: row.occurred_at.toISOString(),
    }));
  }
}
