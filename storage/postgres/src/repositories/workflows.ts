/**
 * Postgres storage for workflows (Step 72).
 *
 * Two properties this file owns, both enforced by the database rather than by the
 * caller remembering: at most one non-terminal run per workflow, and at most one
 * run per idempotency key. Both are partial unique indexes, so a duplicate request
 * that slips past the engine's own check still cannot create a second run.
 *
 * Every update is a compare-and-set on `revision`, so two owners editing at once
 * cannot overwrite each other's definition.
 */
import type {
  Workflow,
  WorkflowEvent,
  WorkflowRun,
  WorkflowRunError,
  WorkflowRunStatus,
  WorkflowStatus,
  WorkflowStepResult,
  WorkflowStore,
  WorkflowUsageReference,
} from '@veltravia/workflow-core';

import { WorkflowError } from '@veltravia/workflow-core';

import type { Database, Queryable } from '../index.js';

interface WorkflowRow {
  id: string;
  owner_ref: string;
  project_id: string;
  workspace_id: string | null;
  name: string;
  description: string;
  definition: Workflow['definition'];
  status: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
  last_run_at: Date | null;
  run_count: number;
  activated_at: Date | null;
  archived_at: Date | null;
}

interface RunRow {
  id: string;
  workflow_id: string;
  owner_ref: string;
  project_id: string;
  workspace_id: string | null;
  status: string;
  stage: string;
  attempt: number;
  retry_of: string | null;
  idempotency_key: string | null;
  task_id: string | null;
  input: WorkflowRun['input'];
  output: Record<string, WorkflowStepResult>;
  error: WorkflowRunError | null;
  usage: WorkflowUsageReference;
  started_at: Date | null;
  completed_at: Date | null;
  deadline_at: Date;
  revision: number;
  created_at: Date;
  updated_at: Date;
}

const WORKFLOW_COLUMNS = `id, owner_ref, project_id, workspace_id, name, description, definition,
  status, revision, created_at, updated_at, last_run_at, run_count, activated_at, archived_at`;

const RUN_COLUMNS = `id, workflow_id, owner_ref, project_id, workspace_id, status, stage, attempt,
  retry_of, idempotency_key, task_id, input, output, error, usage, started_at, completed_at,
  deadline_at, revision, created_at, updated_at`;

function workflowOf(row: WorkflowRow): Workflow {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    name: row.name,
    description: row.description,
    definition: row.definition,
    status: row.status as WorkflowStatus,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    lastRunAt: row.last_run_at === null ? null : row.last_run_at.toISOString(),
    runCount: row.run_count,
    activatedAt: row.activated_at === null ? null : row.activated_at.toISOString(),
    archivedAt: row.archived_at === null ? null : row.archived_at.toISOString(),
  };
}

function runOf(row: RunRow): WorkflowRun {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    status: row.status as WorkflowRunStatus,
    stage: row.stage,
    attempt: row.attempt,
    retryOf: row.retry_of,
    idempotencyKey: row.idempotency_key,
    taskId: row.task_id,
    input: row.input,
    output: row.output,
    error: row.error,
    usage: row.usage,
    startedAt: row.started_at === null ? null : row.started_at.toISOString(),
    completedAt: row.completed_at === null ? null : row.completed_at.toISOString(),
    deadlineAt: row.deadline_at.toISOString(),
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * A unique violation on the two partial indexes means the same thing to a caller.
 *
 * The pool wraps driver errors in a `DatabaseError`, which carries the SQLSTATE as
 * `sqlState`; a raw `pg` error carries it as `code`. Both are read, so the mapping
 * does not depend on which layer produced the error.
 */
function conflictOf(error: unknown): WorkflowError | null {
  if (typeof error !== 'object' || error === null) return null;
  const source = error as { code?: unknown; sqlState?: unknown; constraint?: unknown };
  const code = source.sqlState ?? source.code;
  const constraint = source.constraint;
  if (code !== '23505') return null;
  if (constraint === 'workflow_runs_idempotency_idx') {
    return new WorkflowError(
      'WORKFLOW_IDEMPOTENCY_CONFLICT',
      'This idempotency key was already used for another run.',
    );
  }
  return new WorkflowError('WORKFLOW_RUN_CONFLICT', 'This workflow already has a run in flight.');
}

export class PostgresWorkflowStore implements WorkflowStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async #appendEvent(tx: Queryable, event: WorkflowEvent): Promise<void> {
    await tx.query(
      `insert into workflow_events (id, workflow_id, run_id, kind, actor, occurred_at, detail)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        event.id,
        event.workflowId,
        event.runId,
        event.kind,
        event.actor,
        event.occurredAt,
        JSON.stringify(event.detail),
      ],
    );
  }

  async create(workflow: Workflow, event: WorkflowEvent): Promise<Workflow> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<WorkflowRow>(
        `insert into workflows (${WORKFLOW_COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, $10, $11, $12, $13, $14, $15)
         returning ${WORKFLOW_COLUMNS}`,
        [
          workflow.id,
          workflow.ownerRef,
          workflow.projectId,
          workflow.workspaceId,
          workflow.name,
          workflow.description,
          JSON.stringify(workflow.definition),
          workflow.status,
          workflow.revision,
          workflow.createdAt,
          workflow.updatedAt,
          workflow.lastRunAt,
          workflow.runCount,
          workflow.activatedAt,
          workflow.archivedAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'The workflow was not saved.');
      }
      await this.#appendEvent(tx, event);
      return workflowOf(row);
    });
  }

  async get(workflowId: string): Promise<Workflow | null> {
    const result = await this.#db.query<WorkflowRow>(
      `select ${WORKFLOW_COLUMNS} from workflows where id = $1`,
      [workflowId],
    );
    const row = result.rows[0];
    return row === undefined ? null : workflowOf(row);
  }

  async listForOwner(ownerRef: string): Promise<readonly Workflow[]> {
    const result = await this.#db.query<WorkflowRow>(
      `select ${WORKFLOW_COLUMNS} from workflows where owner_ref = $1 order by updated_at desc`,
      [ownerRef],
    );
    return result.rows.map(workflowOf);
  }

  async update(
    workflow: Workflow,
    expectedRevision: number,
    event: WorkflowEvent,
  ): Promise<Workflow> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<WorkflowRow>(
        `update workflows
         set name = $3, description = $4, definition = $5::jsonb, status = $6,
             revision = revision + 1, updated_at = $7, activated_at = $8, archived_at = $9
         where id = $1 and revision = $2
         returning ${WORKFLOW_COLUMNS}`,
        [
          workflow.id,
          expectedRevision,
          workflow.name,
          workflow.description,
          JSON.stringify(workflow.definition),
          workflow.status,
          workflow.updatedAt,
          workflow.activatedAt,
          workflow.archivedAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new WorkflowError(
          'WORKFLOW_REVISION_CONFLICT',
          'This workflow changed since it was loaded.',
        );
      }
      await this.#appendEvent(tx, event);
      return workflowOf(row);
    });
  }

  async recordRun(workflowId: string, at: string): Promise<void> {
    // One statement, so two runs finishing at once cannot lose a count.
    await this.#db.query(
      `update workflows set run_count = run_count + 1, last_run_at = $2 where id = $1`,
      [workflowId, at],
    );
  }

  async createRun(run: WorkflowRun, event: WorkflowEvent): Promise<WorkflowRun> {
    try {
      return await this.#db.withTransaction(async (tx) => {
        const result = await tx.query<RunRow>(
          `insert into workflow_runs (${RUN_COLUMNS})
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14::jsonb,
                   $15::jsonb, $16, $17, $18, $19, $20, $21)
           returning ${RUN_COLUMNS}`,
          [
            run.id,
            run.workflowId,
            run.ownerRef,
            run.projectId,
            run.workspaceId,
            run.status,
            run.stage,
            run.attempt,
            run.retryOf,
            run.idempotencyKey,
            run.taskId,
            JSON.stringify(run.input),
            JSON.stringify(run.output),
            run.error === null ? null : JSON.stringify(run.error),
            JSON.stringify(run.usage),
            run.startedAt,
            run.completedAt,
            run.deadlineAt,
            run.revision,
            run.createdAt,
            run.updatedAt,
          ],
        );
        const row = result.rows[0];
        if (row === undefined) {
          throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'The run was not saved.');
        }
        await this.#appendEvent(tx, event);
        return runOf(row);
      });
    } catch (error) {
      const conflict = conflictOf(error);
      if (conflict !== null) throw conflict;
      throw error;
    }
  }

  async getRun(runId: string): Promise<WorkflowRun | null> {
    const result = await this.#db.query<RunRow>(
      `select ${RUN_COLUMNS} from workflow_runs where id = $1`,
      [runId],
    );
    const row = result.rows[0];
    return row === undefined ? null : runOf(row);
  }

  async findRunByIdempotencyKey(workflowId: string, key: string): Promise<WorkflowRun | null> {
    const result = await this.#db.query<RunRow>(
      `select ${RUN_COLUMNS} from workflow_runs where workflow_id = $1 and idempotency_key = $2`,
      [workflowId, key],
    );
    const row = result.rows[0];
    return row === undefined ? null : runOf(row);
  }

  async findActiveRun(workflowId: string): Promise<WorkflowRun | null> {
    const result = await this.#db.query<RunRow>(
      `select ${RUN_COLUMNS} from workflow_runs
       where workflow_id = $1 and status in ('queued', 'running')
       order by created_at desc limit 1`,
      [workflowId],
    );
    const row = result.rows[0];
    return row === undefined ? null : runOf(row);
  }

  async updateRun(
    run: WorkflowRun,
    expectedRevision: number,
    event: WorkflowEvent | null,
  ): Promise<WorkflowRun> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<RunRow>(
        `update workflow_runs
         set status = $3, stage = $4, task_id = $5, output = $6::jsonb, error = $7::jsonb,
             usage = $8::jsonb, started_at = $9, completed_at = $10, revision = revision + 1,
             updated_at = $11
         where id = $1 and revision = $2
         returning ${RUN_COLUMNS}`,
        [
          run.id,
          expectedRevision,
          run.status,
          run.stage,
          run.taskId,
          JSON.stringify(run.output),
          run.error === null ? null : JSON.stringify(run.error),
          JSON.stringify(run.usage),
          run.startedAt,
          run.completedAt,
          run.updatedAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new WorkflowError(
          'WORKFLOW_REVISION_CONFLICT',
          'This run changed since it was loaded.',
        );
      }
      if (event !== null) await this.#appendEvent(tx, event);
      return runOf(row);
    });
  }

  async listRuns(workflowId: string, limit: number): Promise<readonly WorkflowRun[]> {
    const result = await this.#db.query<RunRow>(
      `select ${RUN_COLUMNS} from workflow_runs
       where workflow_id = $1 order by created_at desc limit $2`,
      [workflowId, limit],
    );
    return result.rows.map(runOf);
  }

  async appendEvent(event: WorkflowEvent): Promise<void> {
    await this.#appendEvent(this.#db, event);
  }

  async history(workflowId: string): Promise<readonly WorkflowEvent[]> {
    const result = await this.#db.query<{
      id: string;
      workflow_id: string;
      run_id: string | null;
      kind: string;
      actor: string;
      occurred_at: Date;
      detail: Record<string, unknown>;
    }>(
      `select id, workflow_id, run_id, kind, actor, occurred_at, detail
       from workflow_events where workflow_id = $1 order by occurred_at, id`,
      [workflowId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      workflowId: row.workflow_id,
      runId: row.run_id,
      kind: row.kind as WorkflowEvent['kind'],
      actor: row.actor,
      occurredAt: row.occurred_at.toISOString(),
      detail: row.detail,
    }));
  }
}
