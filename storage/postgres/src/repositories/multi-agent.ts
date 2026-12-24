/**
 * Orchestration persistence in PostgreSQL (Step 79).
 *
 * Owner isolation is a predicate on every statement, not a filter applied afterwards, so
 * another owner's run is not readable by id. Writes are compare-and-set on revision, so two
 * workers finishing the same run cannot both win. The task rows are replaced wholesale for one
 * orchestration inside a transaction: a partial task list is worse than none, because it reads
 * as if some agents were never dispatched.
 */

import type {
  OrchestrationEventRecord,
  OrchestrationListFilter,
  OrchestrationRecord,
  OrchestrationStore,
  OrchestrationTaskRecord,
} from '@veltravia/multi-agent-core';

import type { Database } from '../index.js';

interface RunRow {
  id: string;
  owner_ref: string;
  project_id: string | null;
  workspace_id: string | null;
  instruction: string;
  status: string;
  limits: OrchestrationRecord['limits'];
  plan: OrchestrationRecord['plan'];
  usage: OrchestrationRecord['usage'];
  engine_version: string | null;
  contract_version: string | null;
  incomplete_reason: string | null;
  error: OrchestrationRecord['error'];
  idempotency_key: string | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
  started_at: Date | null;
  finished_at: Date | null;
}

interface TaskRow {
  id: string;
  orchestration_id: string;
  owner_ref: string;
  task_id: string;
  agent_id: string;
  task_type: string;
  title: string;
  depends_on: string[];
  status: string;
  attempt: number;
  summary: string;
  error: string | null;
  usage: OrchestrationTaskRecord['usage'];
  verification: OrchestrationTaskRecord['verification'];
  updated_at: Date;
}

interface EventRow {
  id: string;
  owner_ref: string;
  orchestration_id: string;
  kind: string;
  detail: Readonly<Record<string, unknown>>;
  occurred_at: Date;
}

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

function runOf(row: RunRow): OrchestrationRecord {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    instruction: row.instruction,
    status: row.status as OrchestrationRecord['status'],
    limits: row.limits,
    plan: row.plan,
    usage: row.usage,
    engineVersion: row.engine_version,
    contractVersion: row.contract_version,
    incompleteReason: row.incomplete_reason,
    error: row.error,
    idempotencyKey: row.idempotency_key,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    startedAt: iso(row.started_at),
    finishedAt: iso(row.finished_at),
  };
}

function taskOf(row: TaskRow): OrchestrationTaskRecord {
  return {
    id: row.id,
    orchestrationId: row.orchestration_id,
    ownerRef: row.owner_ref,
    taskId: row.task_id,
    agentId: row.agent_id,
    taskType: row.task_type as OrchestrationTaskRecord['taskType'],
    title: row.title,
    dependsOn: row.depends_on,
    status: row.status as OrchestrationTaskRecord['status'],
    attempt: row.attempt,
    summary: row.summary,
    error: row.error,
    usage: row.usage,
    verification: row.verification,
    updatedAt: row.updated_at.toISOString(),
  };
}

const PATCH_COLUMNS: Readonly<Record<string, string>> = {
  status: 'status',
  plan: 'plan',
  usage: 'usage',
  engineVersion: 'engine_version',
  contractVersion: 'contract_version',
  incompleteReason: 'incomplete_reason',
  error: 'error',
  startedAt: 'started_at',
  finishedAt: 'finished_at',
};

const JSON_COLUMNS = new Set(['plan', 'usage', 'error']);

export class PostgresOrchestrationStore implements OrchestrationStore {
  constructor(private readonly database: Database) {}

  async create(record: OrchestrationRecord): Promise<OrchestrationRecord> {
    const result = await this.database.query<RunRow>(
      `insert into agent_orchestrations (
         id, owner_ref, project_id, workspace_id, instruction, status, limits, plan, usage,
         engine_version, contract_version, incomplete_reason, error, idempotency_key,
         revision, created_at, updated_at, started_at, finished_at
       ) values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, $10, $11, $12,
                 $13::jsonb, $14, $15, $16, $17, $18, $19)
       on conflict (owner_ref, idempotency_key) where idempotency_key is not null do nothing
       returning *`,
      [
        record.id,
        record.ownerRef,
        record.projectId,
        record.workspaceId,
        record.instruction,
        record.status,
        JSON.stringify(record.limits),
        record.plan === null ? null : JSON.stringify(record.plan),
        JSON.stringify(record.usage),
        record.engineVersion,
        record.contractVersion,
        record.incompleteReason,
        record.error === null ? null : JSON.stringify(record.error),
        record.idempotencyKey,
        record.revision,
        record.createdAt,
        record.updatedAt,
        record.startedAt,
        record.finishedAt,
      ],
    );
    const row = result.rows[0];
    if (row !== undefined) return runOf(row);
    // The idempotency key already existed: return the run that won, never a second one.
    const existing =
      record.idempotencyKey === null
        ? null
        : await this.findByIdempotencyKey(record.ownerRef, record.idempotencyKey);
    if (existing === null) {
      throw new Error('the orchestration could not be recorded and no existing run was found');
    }
    return existing;
  }

  async get(ownerRef: string, id: string): Promise<OrchestrationRecord | null> {
    const result = await this.database.query<RunRow>(
      'select * from agent_orchestrations where id = $1 and owner_ref = $2',
      [id, ownerRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : runOf(row);
  }

  async findByIdempotencyKey(ownerRef: string, key: string): Promise<OrchestrationRecord | null> {
    const result = await this.database.query<RunRow>(
      'select * from agent_orchestrations where owner_ref = $1 and idempotency_key = $2',
      [ownerRef, key],
    );
    const row = result.rows[0];
    return row === undefined ? null : runOf(row);
  }

  async list(filter: OrchestrationListFilter): Promise<readonly OrchestrationRecord[]> {
    const params: unknown[] = [filter.ownerRef];
    const where = ['owner_ref = $1'];
    if (filter.projectId !== undefined && filter.projectId !== null) {
      params.push(filter.projectId);
      where.push(`project_id = $${params.length}`);
    }
    if (filter.status !== undefined && filter.status.length > 0) {
      params.push([...filter.status]);
      where.push(`status = any($${params.length}::text[])`);
    }
    params.push(Math.min(filter.limit ?? 50, 200));
    const result = await this.database.query<RunRow>(
      `select * from agent_orchestrations where ${where.join(' and ')}
       order by created_at desc limit $${params.length}`,
      params,
    );
    return result.rows.map(runOf);
  }

  async patch(
    ownerRef: string,
    id: string,
    expectedRevision: number,
    patch: Partial<OrchestrationRecord> & { readonly updatedAt: string },
  ): Promise<OrchestrationRecord | null> {
    const assignments: string[] = [];
    const params: unknown[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value === undefined) continue;
      params.push(JSON_COLUMNS.has(key) && value !== null ? JSON.stringify(value) : value);
      assignments.push(`${column} = $${params.length}${JSON_COLUMNS.has(key) ? '::jsonb' : ''}`);
    }
    assignments.push(`updated_at = $${params.length + 1}`);
    params.push(patch.updatedAt);
    assignments.push('revision = revision + 1');
    params.push(id, ownerRef, expectedRevision);
    const idAt = params.length - 2;
    const result = await this.database.query<RunRow>(
      `update agent_orchestrations set ${assignments.join(', ')}
       where id = $${idAt} and owner_ref = $${idAt + 1} and revision = $${idAt + 2}
       returning *`,
      params,
    );
    const row = result.rows[0];
    return row === undefined ? null : runOf(row);
  }

  async replaceTasks(
    ownerRef: string,
    orchestrationId: string,
    tasks: readonly OrchestrationTaskRecord[],
  ): Promise<void> {
    await this.database.withTransaction(async (tx) => {
      await tx.query(
        'delete from agent_orchestration_tasks where owner_ref = $1 and orchestration_id = $2',
        [ownerRef, orchestrationId],
      );
      for (const task of tasks) {
        await tx.query(
          `insert into agent_orchestration_tasks (
             id, orchestration_id, owner_ref, task_id, agent_id, task_type, title, depends_on,
             status, attempt, summary, error, usage, verification, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8::text[], $9, $10, $11, $12, $13::jsonb,
                     $14::jsonb, $15)`,
          [
            task.id,
            orchestrationId,
            ownerRef,
            task.taskId,
            task.agentId,
            task.taskType,
            task.title,
            [...task.dependsOn],
            task.status,
            task.attempt,
            task.summary,
            task.error,
            JSON.stringify(task.usage),
            JSON.stringify(task.verification),
            task.updatedAt,
          ],
        );
      }
    });
  }

  async listTasks(
    ownerRef: string,
    orchestrationId: string,
  ): Promise<readonly OrchestrationTaskRecord[]> {
    const result = await this.database.query<TaskRow>(
      `select * from agent_orchestration_tasks
       where owner_ref = $1 and orchestration_id = $2 order by task_id`,
      [ownerRef, orchestrationId],
    );
    return result.rows.map(taskOf);
  }

  async appendEvent(event: OrchestrationEventRecord): Promise<void> {
    await this.database.query(
      `insert into agent_orchestration_events
         (id, owner_ref, orchestration_id, kind, detail, occurred_at)
       values ($1, $2, $3, $4, $5::jsonb, $6)`,
      [
        event.id,
        event.ownerRef,
        event.orchestrationId,
        event.kind,
        JSON.stringify(event.detail),
        event.occurredAt,
      ],
    );
  }

  async listEvents(
    ownerRef: string,
    orchestrationId: string,
    limit: number,
  ): Promise<readonly OrchestrationEventRecord[]> {
    const result = await this.database.query<EventRow>(
      `select * from agent_orchestration_events
       where owner_ref = $1 and orchestration_id = $2
       order by occurred_at, id limit $3`,
      [ownerRef, orchestrationId, Math.min(limit, 200)],
    );
    return result.rows.map((row) => ({
      id: row.id,
      ownerRef: row.owner_ref,
      orchestrationId: row.orchestration_id,
      kind: row.kind,
      detail: row.detail,
      occurredAt: row.occurred_at.toISOString(),
    }));
  }
}
