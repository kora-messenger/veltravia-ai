/**
 * Workflow storage against a real PostgreSQL server (Step 72).
 *
 * What only a database can prove:
 *
 *  - the composite foreign key refuses a workflow attached to another owner's
 *    application, without the engine having to check it;
 *  - a second non-terminal run for one workflow is refused by a unique index, so
 *    the concurrency guarantee survives a bug in the engine;
 *  - one idempotency key yields one run, so a duplicate request cannot double
 *    charge;
 *  - a terminal run cannot be stored without its completion time;
 *  - the run count is incremented atomically, and the audit survives the workflow
 *    it describes.
 *
 * Skipped without VELTRAVIA_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createWorkflowManager,
  MemoryWorkflowStore,
  projectReadAction,
  createActionRegistry,
  runNoteAction,
  trustedWorkflowIdentity,
  type WorkflowManager,
  type WorkflowRun,
} from '@veltravia/workflow-core';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  runWithOwner,
  type Database,
  type PostgresStores,
} from './index.js';
import { PostgresWorkflowStore } from './repositories/workflows.js';

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = 'owner:workflow-db';
/** Run-scoped, because a real database keeps rows between test runs. */
const SUFFIX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const OTHER = 'owner:workflow-db-other';

describeDb('workflow store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let store: PostgresWorkflowStore;
  let projectId = '';
  let otherProjectId = '';
  let manager: WorkflowManager;

  const definition = { steps: [{ id: 'note', action: 'run.note', input: { text: 'hello' } }] };

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 4 }));
    await migrate(database);
    stores = createPostgresStores(database);
    store = new PostgresWorkflowStore(database);
    projectId = (
      await runWithOwner(OWNER, () =>
        stores.projects.create({
          ownerRef: OWNER,
          name: 'Automated app',
          description: '',
          projectType: 'web',
          version: '1.0.0',
          metadata: {},
        }),
      )
    ).id;
    otherProjectId = (
      await runWithOwner(OTHER, () =>
        stores.projects.create({
          ownerRef: OTHER,
          name: 'Someone else',
          description: '',
          projectType: 'web',
          version: '1.0.0',
          metadata: {},
        }),
      )
    ).id;

    manager = createWorkflowManager({
      projects: {
        async getProject(id: string) {
          const row = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where id = $1', [id]);
          const found = row.rows[0];
          if (found === undefined) return null;
          return {
            id: found.id,
            ownerRef: found.owner_ref,
            name: found.name,
            status: found.status,
            revision: found.revision,
          };
        },
      },
      store,
      identity: trustedWorkflowIdentity([OWNER, OTHER]),
      actions: createActionRegistry([
        projectReadAction({
          async getProject() {
            return null;
          },
        }),
        runNoteAction(),
      ]),
      tasks: {
        async dispatch(input) {
          return { taskId: `task_${input.runId}` };
        },
        async cancel() {},
        async status() {
          return { status: 'running' };
        },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  async function make(name: string) {
    return manager.createWorkflow({
      callerProof: OWNER,
      projectId,
      name,
      definition,
    });
  }

  /** A workflow that may run: draft alone cannot execute, by design. */
  async function active(name: string) {
    const workflow = await make(name);
    return manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });
  }

  it('applies migration 029 and keeps the definition as jsonb', async () => {
    const workflow = await make('Stored');
    const row = await database.query<{ definition: unknown; status: string }>(
      'select definition, status from workflows where id = $1',
      [workflow.id],
    );
    expect(row.rows[0]?.status).toBe('draft');
    expect(row.rows[0]?.definition).toMatchObject(definition);
  });

  it('refuses a workflow attached to another owner application, at the schema', async () => {
    await expect(
      database.query(
        `insert into workflows (id, owner_ref, project_id, name, description, definition, status,
                                created_at, updated_at)
         values ('wf_bad', $1, $2, 'x', '', '{"steps":[]}'::jsonb, 'draft', now(), now())`,
        [OWNER, otherProjectId],
      ),
    ).rejects.toThrow(/foreign key|violates|referenced record/i);
  });

  it('refuses an archived row without its archive time', async () => {
    await expect(
      database.query(
        `insert into workflows (id, owner_ref, project_id, name, description, definition, status,
                                created_at, updated_at)
         values ('wf_bad2', $1, $2, 'x', '', '{"steps":[]}'::jsonb, 'archived', now(), now())`,
        [OWNER, projectId],
      ),
    ).rejects.toThrow(/satisfy the schema|archived_shape/i);
  });

  it('persists a workflow, its lifecycle and its audit across instances', async () => {
    const workflow = await make('Survives');
    const activated = await manager.setStatus({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      transition: 'activate',
    });
    expect(activated.status).toBe('active');

    // A second manager over the same database sees the same record.
    const second = new PostgresWorkflowStore(database);
    const read = await second.get(workflow.id);
    expect(read?.status).toBe('active');
    const events = await second.history(workflow.id);
    expect(events.map((event) => event.kind)).toEqual(['workflow.created', 'workflow.activated']);
  });

  it('lets exactly one of two concurrent edits win', async () => {
    const workflow = await make('Contended');
    const results = await Promise.allSettled([
      manager.updateWorkflow({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: workflow.revision,
        name: 'First',
      }),
      manager.updateWorkflow({
        callerProof: OWNER,
        workflowId: workflow.id,
        expectedRevision: workflow.revision,
        name: 'Second',
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const rejected = results.find((result) => result.status === 'rejected');
    expect(rejected?.status === 'rejected' ? rejected.reason.code : '').toBe(
      'WORKFLOW_REVISION_CONFLICT',
    );
  });

  it('refuses a second live run for one workflow, in the database', async () => {
    const workflow = await active('Busy');
    const first = await manager.execute({ callerProof: OWNER, workflowId: workflow.id });
    expect(first.status).toBe('completed');

    // Seed a live run directly, as a crash or another process would leave it, then
    // attempt a second insert that bypasses the engine entirely.
    const live: WorkflowRun = {
      id: `wrun_live_${SUFFIX}`,
      workflowId: workflow.id,
      ownerRef: OWNER,
      projectId,
      workspaceId: null,
      status: 'running',
      stage: 'running',
      attempt: 1,
      retryOf: null,
      idempotencyKey: null,
      taskId: `task_live_${SUFFIX}`,
      input: {},
      output: {},
      error: null,
      usage: {
        chargeable: false,
        units: 0,
        operationKey: `workflow.run:wrun_live_${SUFFIX}`,
        reservationId: null,
        settled: false,
        released: false,
        releaseReason: null,
      },
      startedAt: new Date().toISOString(),
      completedAt: null,
      deadlineAt: new Date(Date.now() + 60_000).toISOString(),
      revision: 1,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    await store.createRun(live, {
      id: `wev_live_${SUFFIX}`,
      workflowId: workflow.id,
      runId: live.id,
      kind: 'workflow.run.started',
      actor: OWNER,
      occurredAt: new Date().toISOString(),
      detail: {},
    });

    await expect(
      store.createRun(
        { ...live, id: `wrun_second_${SUFFIX}`, taskId: `task_second_${SUFFIX}` },
        {
          id: 'wev_second',
          workflowId: workflow.id,
          runId: `wrun_second_${SUFFIX}`,
          kind: 'workflow.run.started',
          actor: OWNER,
          occurredAt: new Date().toISOString(),
          detail: {},
        },
      ),
    ).rejects.toMatchObject({ code: 'WORKFLOW_RUN_CONFLICT' });
  });

  it('refuses a terminal run without a completion time', async () => {
    const workflow = await make('Shape');
    await expect(
      database.query(
        `insert into workflow_runs (id, workflow_id, owner_ref, project_id, status, stage, attempt,
                                    input, output, usage, deadline_at, created_at, updated_at)
         values ('wrun_bad', $1, $2, $3, 'completed', 'completed', 1, '{}'::jsonb, '{}'::jsonb,
                 '{"chargeable":false,"units":0,"operationKey":"x","reservationId":null,"settled":false,"released":false,"releaseReason":null}'::jsonb,
                 now(), now(), now())`,
        [workflow.id, OWNER, projectId],
      ),
    ).rejects.toThrow(/satisfy the schema|terminal_shape/i);
  });

  it('counts runs atomically and keeps the audit after the workflow is gone', async () => {
    const workflow = await make('Counted');
    await Promise.all([
      store.recordRun(workflow.id, new Date().toISOString()),
      store.recordRun(workflow.id, new Date().toISOString()),
    ]);
    const counted = await store.get(workflow.id);
    expect(counted?.runCount).toBe(2);

    await database.query('delete from workflows where id = $1', [workflow.id]);
    // The audit outlives the row it describes: it has no foreign key on purpose.
    const events = await store.history(workflow.id);
    expect(events.length).toBeGreaterThan(0);
    expect(await store.get(workflow.id)).toBeNull();
  });

  it('gives one idempotency key exactly one run', async () => {
    const workflow = await active('Idempotent');
    const first = await manager.execute({
      callerProof: OWNER,
      workflowId: workflow.id,
      idempotencyKey: 'nightly',
    });
    const second = await manager.execute({
      callerProof: OWNER,
      workflowId: workflow.id,
      idempotencyKey: 'nightly',
    });
    expect(second.id).toBe(first.id);
    const rows = await database.query<{ count: string }>(
      'select count(*)::text as count from workflow_runs where workflow_id = $1',
      [workflow.id],
    );
    expect(rows.rows[0]?.count).toBe('1');
  });

  it('refuses a workflow for another owner before it reads a row', async () => {
    const workflow = await make('Mine');
    await expect(manager.getWorkflow(OTHER, workflow.id)).rejects.toMatchObject({
      code: 'WORKFLOW_NOT_FOUND',
    });
  });

  it('keeps the memory store honest about the same rules', async () => {
    // The double used by unit tests must refuse what the database refuses, or a
    // green unit test would mean nothing.
    const memory = new MemoryWorkflowStore();
    const workflow = await make('Memory');
    const stored = await memory.create(workflow, {
      id: 'wev_mem',
      workflowId: workflow.id,
      runId: null,
      kind: 'workflow.created',
      actor: OWNER,
      occurredAt: new Date().toISOString(),
      detail: {},
    });
    expect(stored.id).toBe(workflow.id);
    await expect(
      memory.create(workflow, {
        id: 'wev_mem2',
        workflowId: workflow.id,
        runId: null,
        kind: 'workflow.created',
        actor: OWNER,
        occurredAt: new Date().toISOString(),
        detail: {},
      }),
    ).rejects.toMatchObject({ code: 'WORKFLOW_INVALID_REQUEST' });
  });
});
