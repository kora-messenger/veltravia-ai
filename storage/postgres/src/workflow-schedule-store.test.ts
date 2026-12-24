/**
 * Schedule storage against a real PostgreSQL server (Step 76).
 *
 * What only a database can prove: two workers racing for one occurrence produce
 * exactly one claim, an expired lease can be taken over while a live one cannot,
 * one occurrence can never become two rows, the audit table refuses to be edited,
 * and another owner cannot read a schedule at all.
 *
 * Skipped without VELTRAVIA_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createWorkflowManager,
  occurrenceKey,
  trustedWorkflowIdentity,
  type WorkflowManager,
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

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = 'owner:schedule-db';
const OTHER = 'owner:schedule-db-other';
const SUFFIX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

const DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'scheduled' }, dependsOn: [] }],
};

describeDb('workflow schedule store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let manager: WorkflowManager;
  let projectId = '';

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    projectId = (
      await runWithOwner(OWNER, () =>
        stores.projects.create({
          ownerRef: OWNER,
          name: `Schedule ${SUFFIX}`,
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
      store: stores.workflows,
      schedules: stores.workflowSchedules,
      identity: trustedWorkflowIdentity([OWNER, OTHER]),
      tasks: {
        async dispatch(input) {
          return { taskId: `task_${input.runId}` };
        },
        async cancel() {},
        async status() {
          return { status: 'completed' as const };
        },
      },
    });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  async function activeWorkflow(name: string) {
    const created = await manager.createWorkflow({
      callerProof: OWNER,
      projectId,
      name,
      definition: DEFINITION,
    });
    return manager.setStatus({
      callerProof: OWNER,
      workflowId: created.id,
      expectedRevision: created.revision,
      transition: 'activate',
    });
  }

  it('applies migration 032 and stores a schedule with its pin', async () => {
    const workflow = await activeWorkflow(`Pinned ${SUFFIX}`);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: `Pinned ${SUFFIX}`,
        rule: { kind: 'cron', expression: '0 3 * * *' },
        timeZone: 'Africa/Lagos',
      },
    });
    const row = await database.query<{ workflow_revision: number; time_zone: string }>(
      'select workflow_revision, time_zone from workflow_schedules where id = $1',
      [schedule.id],
    );
    expect(row.rows[0]?.workflow_revision).toBe(workflow.revision);
    expect(row.rows[0]?.time_zone).toBe('Africa/Lagos');
    expect(schedule.nextRunAt).toMatch(/T0[12]:00:00\.000Z$/);
  });

  it('lets exactly one of several workers win the same occurrence', async () => {
    const workflow = await activeWorkflow(`Race ${SUFFIX}`);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: `Race ${SUFFIX}`,
        rule: { kind: 'cron', expression: '0 3 * * *' },
        timeZone: 'UTC',
      },
    });
    const occurrenceAt = schedule.nextRunAt!;
    const claims = await Promise.all(
      ['w1', 'w2', 'w3', 'w4'].map((workerId) =>
        stores.workflowSchedules.claim({
          scheduleId: schedule.id,
          ownerRef: OWNER,
          occurrenceAt,
          idempotencyKey: occurrenceKey(schedule.id, occurrenceAt),
          workerId,
          nowIso: new Date().toISOString(),
          leaseMs: 60_000,
          maxAttempts: 3,
        }),
      ),
    );
    expect(claims.filter((claim) => claim.claimed)).toHaveLength(1);
    expect(claims.filter((claim) => claim.reason === 'held-by-another-worker')).toHaveLength(3);
    const rows = await database.query<{ count: string }>(
      'select count(*)::text as count from workflow_schedule_occurrences where schedule_id = $1',
      [schedule.id],
    );
    expect(rows.rows[0]?.count).toBe('1');
  });

  it('takes over an expired lease, but not a live one', async () => {
    const workflow = await activeWorkflow(`Lease ${SUFFIX}`);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: `Lease ${SUFFIX}`,
        rule: { kind: 'cron', expression: '0 3 * * *' },
        timeZone: 'UTC',
      },
    });
    const occurrenceAt = schedule.nextRunAt!;
    const base = {
      scheduleId: schedule.id,
      ownerRef: OWNER,
      occurrenceAt,
      idempotencyKey: occurrenceKey(schedule.id, occurrenceAt),
      leaseMs: 1_000,
      maxAttempts: 3,
    };
    const first = await stores.workflowSchedules.claim({
      ...base,
      workerId: 'dead',
      nowIso: new Date().toISOString(),
    });
    expect(first.claimed).toBe(true);
    const held = await stores.workflowSchedules.claim({
      ...base,
      workerId: 'live',
      nowIso: new Date().toISOString(),
    });
    expect(held.claimed).toBe(false);
    const later = await stores.workflowSchedules.claim({
      ...base,
      workerId: 'live',
      nowIso: new Date(Date.now() + 5_000).toISOString(),
    });
    expect(later.claimed).toBe(true);
    expect(later.occurrence?.attempt).toBe(2);
    expect(later.occurrence?.claimOwner).toBe('live');
  });

  it('refuses to rewrite the audit trail, and keeps it after the schedule is gone', async () => {
    const workflow = await activeWorkflow(`Audit ${SUFFIX}`);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: `Audit ${SUFFIX}`,
        rule: { kind: 'cron', expression: '0 3 * * *' },
        timeZone: 'UTC',
      },
    });
    const audit = await manager.listScheduleAudit({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(audit[0]?.kind).toBe('created');
    await expect(
      database.query('update workflow_schedule_events set kind = $1 where schedule_id = $2', [
        'cancelled',
        schedule.id,
      ]),
    ).rejects.toThrow();
    // The wrapper's message is generic, so assert the fact: the row is unchanged.
    const untouched = await database.query<{ kind: string }>(
      'select kind from workflow_schedule_events where schedule_id = $1',
      [schedule.id],
    );
    expect(untouched.rows[0]?.kind).toBe('created');
    await database.query('delete from workflow_schedules where id = $1', [schedule.id]);
    const left = await database.query<{ count: string }>(
      'select count(*)::text as count from workflow_schedule_events where schedule_id = $1',
      [schedule.id],
    );
    expect(left.rows[0]?.count).toBe('1');
  });

  it('hides one owner’s schedule from another owner', async () => {
    const workflow = await activeWorkflow(`Private ${SUFFIX}`);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: `Private ${SUFFIX}`,
        rule: { kind: 'cron', expression: '0 3 * * *' },
        timeZone: 'UTC',
      },
    });
    expect(await stores.workflowSchedules.get(OTHER, schedule.id)).toBeNull();
    expect(await stores.workflowSchedules.list(OTHER)).toEqual([]);
    expect((await stores.workflowSchedules.get(OWNER, schedule.id))?.id).toBe(schedule.id);
  });

  it('runs a due occurrence through the real run path exactly once', async () => {
    const workflow = await activeWorkflow(`Run ${SUFFIX}`);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: `Run ${SUFFIX}`,
        rule: { kind: 'cron', expression: '0 3 * * *' },
        timeZone: 'UTC',
      },
    });
    // Make it due now, the way a passing clock would.
    await database.query(
      `update workflow_schedules set next_run_at = $2, revision = revision + 1 where id = $1`,
      [schedule.id, new Date(Date.now() - 1_000).toISOString()],
    );
    const pass = await manager.tickSchedules({ workerId: 'db-worker' });
    expect(pass.started).toBe(1);
    const runs = await database.query<{ count: string }>(
      'select count(*)::text as count from workflow_runs where workflow_id = $1',
      [workflow.id],
    );
    expect(runs.rows[0]?.count).toBe('1');
    // A second pass cannot start it again.
    const again = await manager.tickSchedules({ workerId: 'db-worker' });
    expect(again.started).toBe(0);
    const stillOne = await database.query<{ count: string }>(
      'select count(*)::text as count from workflow_runs where workflow_id = $1',
      [workflow.id],
    );
    expect(stillOne.rows[0]?.count).toBe('1');
  });
});
