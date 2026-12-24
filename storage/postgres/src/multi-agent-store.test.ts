/**
 * Orchestration persistence against a real PostgreSQL server (Step 79).
 *
 * What only a database can prove: the run survives, the task rows come back in order, one
 * owner cannot read another's run by id, the compare-and-set lets exactly one writer win, an
 * idempotency key produces one run rather than two, and the audit table refuses to be rewritten.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  DEFAULT_ORCHESTRATION_LIMITS,
  type OrchestrationRecord,
  type OrchestrationTaskRecord,
} from '@veltravia/multi-agent-core';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  type Database,
  type PostgresStores,
} from './index.js';

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = `acct_agents_${Date.now()}`;
const OTHER = `${OWNER}_other`;

const ZERO = {
  inputTokens: 0,
  outputTokens: 0,
  credits: 0,
  modelCalls: 0,
  provider: null,
  model: null,
};

function run(id: string, overrides: Partial<OrchestrationRecord> = {}): OrchestrationRecord {
  return {
    id,
    ownerRef: OWNER,
    projectId: 'prj_1',
    workspaceId: null,
    instruction: 'implement the endpoint and test it',
    status: 'queued',
    limits: DEFAULT_ORCHESTRATION_LIMITS,
    plan: null,
    usage: ZERO,
    engineVersion: null,
    contractVersion: null,
    incompleteReason: null,
    error: null,
    idempotencyKey: null,
    revision: 1,
    createdAt: '2026-12-24T12:00:00.000Z',
    updatedAt: '2026-12-24T12:00:00.000Z',
    startedAt: null,
    finishedAt: null,
    ...overrides,
  };
}

function task(
  orchestrationId: string,
  taskId: string,
  overrides: Partial<OrchestrationTaskRecord> = {},
): OrchestrationTaskRecord {
  return {
    id: `t_${orchestrationId}_${taskId}`,
    orchestrationId,
    ownerRef: OWNER,
    taskId,
    agentId: 'coding',
    taskType: 'coding',
    title: `Task ${taskId}`,
    dependsOn: [],
    status: 'pending',
    attempt: 0,
    summary: '',
    error: null,
    usage: ZERO,
    verification: { state: 'not_applicable', confidence: 'low' },
    updatedAt: '2026-12-24T12:00:00.000Z',
    ...overrides,
  };
}

describeDb('orchestration store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 4 }));
    await migrate(database);
    stores = createPostgresStores(database);
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  it('stores a run and reads it back', async () => {
    const created = await stores.orchestrations.create(run(`${OWNER}_r1`));
    expect(created.status).toBe('queued');
    const read = await stores.orchestrations.get(OWNER, `${OWNER}_r1`);
    expect(read?.instruction).toContain('implement the endpoint');
    expect(read?.limits.maxAgents).toBe(DEFAULT_ORCHESTRATION_LIMITS.maxAgents);
  });

  it('keeps one owner’s run out of another owner’s reads', async () => {
    await stores.orchestrations.create(run(`${OWNER}_r2`));
    expect(await stores.orchestrations.get(OTHER, `${OWNER}_r2`)).toBeNull();
    expect(await stores.orchestrations.list({ ownerRef: OTHER })).toEqual([]);
    expect((await stores.orchestrations.list({ ownerRef: OWNER })).length).toBeGreaterThan(0);
  });

  it('advances by compare-and-set, so one writer wins', async () => {
    const created = await stores.orchestrations.create(run(`${OWNER}_r3`));
    const first = await stores.orchestrations.patch(OWNER, created.id, created.revision, {
      status: 'running',
      updatedAt: '2026-12-24T12:01:00.000Z',
    });
    expect(first?.revision).toBe(2);
    const second = await stores.orchestrations.patch(OWNER, created.id, created.revision, {
      status: 'completed',
      updatedAt: '2026-12-24T12:02:00.000Z',
    });
    expect(second).toBeNull();
    expect((await stores.orchestrations.get(OWNER, created.id))?.status).toBe('running');
  });

  it('stores a plan and the terminal outcome', async () => {
    const created = await stores.orchestrations.create(run(`${OWNER}_r4`));
    const patched = await stores.orchestrations.patch(OWNER, created.id, created.revision, {
      status: 'completed',
      updatedAt: '2026-12-24T12:05:00.000Z',
      plan: {
        primaryHandles: false,
        rationale: 'delegating',
        tasks: [],
        agentIds: ['coding', 'testing'],
        notes: ['task_1: coding (coding)'],
      },
      usage: {
        inputTokens: 120,
        outputTokens: 40,
        credits: 3,
        modelCalls: 2,
        provider: 'offline',
        model: 'deterministic-v1',
      },
      engineVersion: '1.0.0',
      contractVersion: '1.0',
      finishedAt: '2026-12-24T12:05:00.000Z',
    });
    expect(patched?.plan?.agentIds).toEqual(['coding', 'testing']);
    expect(patched?.usage.credits).toBe(3);
  });

  it('returns one run per idempotency key, not two', async () => {
    const key = `${OWNER}_idem`;
    const first = await stores.orchestrations.create(run(`${OWNER}_r5`, { idempotencyKey: key }));
    const second = await stores.orchestrations.create(run(`${OWNER}_r6`, { idempotencyKey: key }));
    expect(second.id).toBe(first.id);
    expect(await stores.orchestrations.get(OWNER, `${OWNER}_r6`)).toBeNull();
    expect((await stores.orchestrations.findByIdempotencyKey(OWNER, key))?.id).toBe(first.id);
  });

  it('replaces the task list atomically and reads it in order', async () => {
    const created = await stores.orchestrations.create(run(`${OWNER}_r7`));
    await stores.orchestrations.replaceTasks(OWNER, created.id, [
      task(created.id, 'task_2', {
        dependsOn: ['task_1'],
        agentId: 'testing',
        taskType: 'testing',
      }),
      task(created.id, 'task_1'),
    ]);
    const tasks = await stores.orchestrations.listTasks(OWNER, created.id);
    expect(tasks.map((entry) => entry.taskId)).toEqual(['task_1', 'task_2']);
    expect(tasks[1]?.dependsOn).toEqual(['task_1']);

    await stores.orchestrations.replaceTasks(OWNER, created.id, [
      task(created.id, 'task_1', { status: 'completed' }),
    ]);
    const replaced = await stores.orchestrations.listTasks(OWNER, created.id);
    expect(replaced).toHaveLength(1);
    expect(replaced[0]?.status).toBe('completed');
  });

  it('keeps task rows owner-scoped', async () => {
    const created = await stores.orchestrations.create(run(`${OWNER}_r8`));
    await stores.orchestrations.replaceTasks(OWNER, created.id, [task(created.id, 'task_1')]);
    expect(await stores.orchestrations.listTasks(OTHER, created.id)).toEqual([]);
  });

  it('appends events and refuses to rewrite them', async () => {
    const created = await stores.orchestrations.create(run(`${OWNER}_r9`));
    await stores.orchestrations.appendEvent({
      id: `${created.id}_e1`,
      ownerRef: OWNER,
      orchestrationId: created.id,
      kind: 'planned',
      detail: { agents: 2 },
      occurredAt: '2026-12-24T12:00:01.000Z',
    });
    await stores.orchestrations.appendEvent({
      id: `${created.id}_e2`,
      ownerRef: OWNER,
      orchestrationId: created.id,
      kind: 'completed',
      detail: {},
      occurredAt: '2026-12-24T12:00:02.000Z',
    });
    const events = await stores.orchestrations.listEvents(OWNER, created.id, 10);
    expect(events.map((event) => event.kind)).toEqual(['planned', 'completed']);
    await expect(
      database.query(
        'update agent_orchestration_events set kind = $1 where orchestration_id = $2',
        ['erased', created.id],
      ),
    ).rejects.toThrow();
  });

  it('lists by project and status', async () => {
    const created = await stores.orchestrations.create(
      run(`${OWNER}_r10`, { projectId: 'prj_scope', status: 'failed' }),
    );
    const byProject = await stores.orchestrations.list({ ownerRef: OWNER, projectId: 'prj_scope' });
    expect(byProject.map((entry) => entry.id)).toEqual([created.id]);
    const byStatus = await stores.orchestrations.list({ ownerRef: OWNER, status: ['failed'] });
    expect(byStatus.map((entry) => entry.id)).toContain(created.id);
  });
});
