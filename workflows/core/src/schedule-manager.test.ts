/**
 * Schedules through the manager (Step 76).
 *
 * These are the claims that matter: a schedule runs the revision it was armed
 * against, one occurrence becomes at most one run even with two workers, a dead
 * worker's lease is recovered, a failure is retried a bounded number of times, and
 * one owner can never see or run another owner's schedule.
 */
import { describe, expect, it } from 'vitest';

import { createWorkflowManager } from './manager.js';
import {
  MemoryWorkflowScheduleStore,
  MemoryWorkflowStore,
  trustedWorkflowIdentity,
} from './testing.js';
import type { WorkflowProject, WorkflowProjectPort } from './types.js';
import { occurrenceKey } from './schedules.js';

const OWNER = 'owner:schedules';
const OTHER = 'owner:schedules-other';
const DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }],
};

function projects(): WorkflowProjectPort {
  const project: WorkflowProject = {
    id: 'prj_1',
    ownerRef: OWNER,
    name: 'App',
    status: 'active',
    revision: 1,
  };
  const other: WorkflowProject = { ...project, id: 'prj_2', ownerRef: OTHER };
  return {
    async getProject(id) {
      return [project, other].find((entry) => entry.id === id) ?? null;
    },
  };
}

function build(options: { clock?: { now: Date } } = {}) {
  const clock = options.clock ?? { now: new Date() };
  const schedules = new MemoryWorkflowScheduleStore();
  const dispatched: string[] = [];
  const manager = createWorkflowManager({
    projects: projects(),
    store: new MemoryWorkflowStore(),
    identity: trustedWorkflowIdentity([OWNER, OTHER]),
    schedules,
    tasks: {
      async dispatch(input) {
        dispatched.push(input.runId);
        return { taskId: `task_${input.runId}` };
      },
      async cancel() {},
      async status() {
        return null;
      },
    },
    now: () => clock.now,
    newId: (() => {
      let counter = 0;
      return (prefix: string) => `${prefix}_${++counter}`;
    })(),
  });
  return { manager, schedules, dispatched, clock };
}

async function activeWorkflow(manager: ReturnType<typeof build>['manager']) {
  const created = await manager.createWorkflow({
    callerProof: OWNER,
    projectId: 'prj_1',
    name: 'Nightly',
    definition: DEFINITION,
  });
  return manager.setStatus({
    callerProof: OWNER,
    workflowId: created.id,
    expectedRevision: created.revision,
    transition: 'activate',
  });
}

describe('schedule lifecycle', () => {
  it('creates a cron schedule pinned to the workflow revision', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Every night',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'Europe/London',
      },
    });
    expect(schedule.workflowRevision).toBe(workflow.revision);
    expect(schedule.status).toBe('active');
    expect(schedule.nextRunAt).not.toBeNull();
    expect(schedule.nextRunAt).toMatch(/T0[12]:00:00\.000Z$/);
    expect(schedule.revision).toBe(1);
  });

  it('refuses a bad timezone, a bad cron and a one-time run in the past', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const base = { name: 'x', timeZone: 'Europe/London' };
    await expect(
      manager.createSchedule({
        callerProof: OWNER,
        workflowId: workflow.id,
        schedule: {
          ...base,
          timeZone: 'Mars/Olympus',
          rule: { kind: 'cron', expression: '0 2 * * *' },
        },
      }),
    ).rejects.toThrow(/not a timezone/);
    await expect(
      manager.createSchedule({
        callerProof: OWNER,
        workflowId: workflow.id,
        schedule: { ...base, rule: { kind: 'cron', expression: '0 2 * *' } },
      }),
    ).rejects.toThrow(/five fields/);
    await expect(
      manager.createSchedule({
        callerProof: OWNER,
        workflowId: workflow.id,
        schedule: {
          ...base,
          rule: { kind: 'once', at: '2020-01-01T00:00:00.000Z' },
        },
      }),
    ).rejects.toThrow(/in the future/);
  });

  it('refuses to schedule an inactive workflow, and does not bypass validation', async () => {
    const { manager } = build();
    const created = await manager.createWorkflow({
      callerProof: OWNER,
      projectId: 'prj_1',
      name: 'Draft',
      definition: DEFINITION,
    });
    await expect(
      manager.createSchedule({
        callerProof: OWNER,
        workflowId: created.id,
        schedule: {
          name: 'x',
          rule: { kind: 'cron', expression: '0 2 * * *' },
          timeZone: 'UTC',
        },
      }),
    ).rejects.toThrow(/cannot be scheduled/);
  });

  it('edits with compare-and-set, then pauses, resumes and cancels', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const created = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Hourly',
        rule: { kind: 'cron', expression: '0 * * * *' },
        timeZone: 'UTC',
      },
    });
    const edited = await manager.updateSchedule({
      callerProof: OWNER,
      scheduleId: created.id,
      expectedRevision: created.revision,
      schedule: {
        name: 'Every two hours',
        rule: { kind: 'cron', expression: '0 */2 * * *' },
        timeZone: 'UTC',
      },
    });
    expect(edited.name).toBe('Every two hours');
    await expect(
      manager.updateSchedule({
        callerProof: OWNER,
        scheduleId: created.id,
        expectedRevision: created.revision,
        schedule: {
          name: 'Stale',
          rule: { kind: 'cron', expression: '0 * * * *' },
          timeZone: 'UTC',
        },
      }),
    ).rejects.toThrow(/changed since you loaded/);

    const paused = await manager.setScheduleStatus({
      callerProof: OWNER,
      scheduleId: created.id,
      expectedRevision: edited.revision,
      transition: 'pause',
    });
    expect(paused.status).toBe('paused');
    const resumed = await manager.setScheduleStatus({
      callerProof: OWNER,
      scheduleId: created.id,
      expectedRevision: paused.revision,
      transition: 'resume',
    });
    expect(resumed.status).toBe('active');
    const cancelled = await manager.setScheduleStatus({
      callerProof: OWNER,
      scheduleId: created.id,
      expectedRevision: resumed.revision,
      transition: 'cancel',
    });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.nextRunAt).toBeNull();
  });
});

describe('occurrences', () => {
  it('runs a due occurrence once, through the existing run path', async () => {
    const clock = { now: new Date('2026-12-24T01:59:00.000Z') };
    const { manager, dispatched } = build({ clock });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Nightly',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
      },
    });
    expect(schedule.nextRunAt).toBe('2026-12-24T02:00:00.000Z');

    // Nothing is due yet.
    expect((await manager.tickSchedules({ workerId: 'w1' })).started).toBe(0);

    clock.now = new Date('2026-12-24T02:00:05.000Z');
    const pass = await manager.tickSchedules({ workerId: 'w1' });
    expect(pass.started).toBe(1);
    expect(dispatched.length).toBe(1);

    // The schedule moved on, so the same pass cannot fire it again.
    const after = await manager.getSchedule({ callerProof: OWNER, scheduleId: schedule.id });
    expect(after.lastRunAt).toBe('2026-12-24T02:00:00.000Z');
    expect(after.nextRunAt).toBe('2026-12-25T02:00:00.000Z');

    const occurrences = await manager.listScheduleOccurrences({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(occurrences.length).toBe(1);
    expect(occurrences[0]?.status).toBe('succeeded');
    expect(occurrences[0]?.runId).not.toBeNull();
    expect(occurrences[0]?.idempotencyKey).toBe(
      occurrenceKey(schedule.id, '2026-12-24T02:00:00.000Z'),
    );
  });

  it('never starts one occurrence twice, even with two workers racing', async () => {
    const clock = { now: new Date('2026-12-24T01:59:00.000Z') };
    const { manager, dispatched } = build({ clock });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Nightly',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
      },
    });
    clock.now = new Date('2026-12-24T02:00:05.000Z');
    const results = await Promise.all([
      manager.tickSchedules({ workerId: 'w1' }),
      manager.tickSchedules({ workerId: 'w2' }),
      manager.tickSchedules({ workerId: 'w3' }),
    ]);
    expect(results.reduce((sum, pass) => sum + pass.started, 0)).toBe(1);
    expect(dispatched.length).toBe(1);
    const occurrences = await manager.listScheduleOccurrences({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(occurrences.filter((occurrence) => occurrence.status === 'succeeded').length).toBe(1);
  });

  it('settles a one-time schedule and stops', async () => {
    const clock = { now: new Date('2026-12-24T02:00:00.000Z') };
    const { manager } = build({ clock });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Once',
        rule: { kind: 'once', at: '2026-12-24T03:00:00.000Z' },
        timeZone: 'UTC',
      },
    });
    clock.now = new Date('2026-12-24T03:00:01.000Z');
    expect((await manager.tickSchedules({ workerId: 'w1' })).started).toBe(1);
    const after = await manager.getSchedule({ callerProof: OWNER, scheduleId: schedule.id });
    expect(after.status).toBe('completed');
    expect(after.nextRunAt).toBeNull();
    clock.now = new Date('2026-12-24T04:00:00.000Z');
    expect((await manager.tickSchedules({ workerId: 'w1' })).started).toBe(0);
  });

  it('skips an occurrence when the workflow changed under the schedule', async () => {
    const clock = { now: new Date('2026-12-24T01:59:00.000Z') };
    const { manager, dispatched } = build({ clock });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Nightly',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
      },
    });
    clock.now = new Date('2026-12-24T02:00:05.000Z');
    await manager.updateWorkflow({
      callerProof: OWNER,
      workflowId: workflow.id,
      expectedRevision: workflow.revision,
      name: 'Nightly v2',
      definition: DEFINITION,
    });
    const pass = await manager.tickSchedules({ workerId: 'w1' });
    expect(pass.started).toBe(0);
    expect(pass.skipped).toBe(1);
    expect(dispatched.length).toBe(0);
    const occurrences = await manager.listScheduleOccurrences({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(occurrences[0]?.status).toBe('skipped');
    expect(occurrences[0]?.errorCode).toBe('WORKFLOW_REVISION_CHANGED');
    expect(occurrences[0]?.errorMessage).toMatch(/re-confirm/);
  });

  it('recovers an abandoned lease and does not exceed the attempt limit', async () => {
    const clock = { now: new Date('2026-12-24T01:59:00.000Z') };
    const { manager, schedules } = build({ clock });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Nightly',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
        retry: { maxAttempts: 2, backoffMs: 1_000 },
      },
    });
    clock.now = new Date('2026-12-24T02:00:05.000Z');
    // A worker claims the occurrence and then dies: the lease is held, the run
    // never happened.
    const first = await schedules.claim({
      scheduleId: schedule.id,
      ownerRef: OWNER,
      occurrenceAt: schedule.nextRunAt!,
      idempotencyKey: `${schedule.id}:${schedule.nextRunAt}`,
      workerId: 'dead-worker',
      nowIso: clock.now.toISOString(),
      leaseMs: 1_000,
      maxAttempts: 2,
    });
    expect(first.claimed).toBe(true);
    clock.now = new Date('2026-12-24T02:00:05.500Z');
    // Still inside the lease: nobody may take it.
    const stillHeld = await schedules.claim({
      scheduleId: schedule.id,
      ownerRef: OWNER,
      occurrenceAt: schedule.nextRunAt!,
      idempotencyKey: `${schedule.id}:${schedule.nextRunAt}`,
      workerId: 'w2',
      nowIso: clock.now.toISOString(),
      leaseMs: 1_000,
      maxAttempts: 2,
    });
    expect(stillHeld.claimed).toBe(false);
    expect(stillHeld.reason).toBe('held-by-another-worker');

    // The lease expires, and the next pass picks the work up.
    clock.now = new Date('2026-12-24T02:00:30.000Z');
    const pass = await manager.tickSchedules({ workerId: 'w2' });
    expect(pass.recovered).toBe(1);
    expect(pass.started).toBe(1);
    const occurrences = await manager.listScheduleOccurrences({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(occurrences[0]?.attempt).toBe(2);
    expect(occurrences[0]?.status).toBe('succeeded');
  });
});

describe('isolation and failures', () => {
  it('hides another owner’s schedule from every read and write', async () => {
    const { manager } = build();
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Mine',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
      },
    });
    expect(await manager.listSchedules({ callerProof: OTHER })).toEqual([]);
    await expect(
      manager.getSchedule({ callerProof: OTHER, scheduleId: schedule.id }),
    ).rejects.toThrow(/does not exist/);
    await expect(
      manager.setScheduleStatus({
        callerProof: OTHER,
        scheduleId: schedule.id,
        expectedRevision: schedule.revision,
        transition: 'pause',
      }),
    ).rejects.toThrow(/does not exist/);
    await expect(
      manager.listScheduleOccurrences({ callerProof: OTHER, scheduleId: schedule.id }),
    ).rejects.toThrow(/does not exist/);
    expect((await manager.listSchedules({ callerProof: OWNER })).length).toBe(1);
  });

  it('refuses every schedule operation when identity is untrusted', async () => {
    const schedules = new MemoryWorkflowScheduleStore();
    const manager = createWorkflowManager({
      projects: projects(),
      store: new MemoryWorkflowStore(),
      identity: {
        async verify() {
          return null;
        },
      },
      schedules,
    });
    for (const call of [
      () => manager.listSchedules({ callerProof: undefined }),
      () => manager.getSchedule({ callerProof: undefined, scheduleId: 'sch_1' }),
      () =>
        manager.createSchedule({
          callerProof: undefined,
          workflowId: 'wf_1',
          schedule: {
            name: 'x',
            rule: { kind: 'cron', expression: '0 2 * * *' },
            timeZone: 'UTC',
          },
        }),
    ]) {
      await expect(call()).rejects.toThrow(/identity|Identity/);
    }
  });

  it('retries a failed start a bounded number of times, then gives up', async () => {
    const clock = { now: new Date('2026-12-24T01:59:00.000Z') };
    const schedules = new MemoryWorkflowScheduleStore();
    let attempts = 0;
    const manager = createWorkflowManager({
      projects: projects(),
      store: new MemoryWorkflowStore(),
      identity: trustedWorkflowIdentity([OWNER]),
      schedules,
      // A task graph that always refuses: the run cannot start.
      tasks: {
        async dispatch() {
          attempts += 1;
          throw new Error('task graph is down');
        },
        async cancel() {},
        async status() {
          return null;
        },
      },
      now: () => clock.now,
      newId: (() => {
        let counter = 0;
        return (prefix: string) => `${prefix}_${++counter}`;
      })(),
    });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Nightly',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
        retry: { maxAttempts: 2, backoffMs: 1_000 },
      },
    });
    clock.now = new Date('2026-12-24T02:00:05.000Z');
    expect((await manager.tickSchedules({ workerId: 'w1' })).failed).toBe(1);
    let occurrences = await manager.listScheduleOccurrences({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(occurrences[0]?.status).toBe('failed');
    expect(occurrences[0]?.nextRetryAt).toBe('2026-12-24T02:00:06.000Z');

    // Before the retry is due, nothing happens.
    expect((await manager.tickSchedules({ workerId: 'w1' })).retried).toBe(0);
    clock.now = new Date('2026-12-24T02:00:07.000Z');
    const second = await manager.tickSchedules({ workerId: 'w1' });
    expect(second.retried).toBe(1);
    occurrences = await manager.listScheduleOccurrences({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(occurrences[0]?.status).toBe('exhausted');
    expect(occurrences[0]?.attempt).toBe(2);
    expect(attempts).toBe(2);
    const after = await manager.getSchedule({ callerProof: OWNER, scheduleId: schedule.id });
    expect(after.status).toBe('paused');
    expect(after.lastError).toMatch(/task graph is down|could not be started/);
  });

  it('keeps an append-only audit of what happened', async () => {
    const clock = { now: new Date('2026-12-24T01:59:00.000Z') };
    const { manager } = build({ clock });
    const workflow = await activeWorkflow(manager);
    const schedule = await manager.createSchedule({
      callerProof: OWNER,
      workflowId: workflow.id,
      schedule: {
        name: 'Audited',
        rule: { kind: 'cron', expression: '0 2 * * *' },
        timeZone: 'UTC',
      },
    });
    await manager.setScheduleStatus({
      callerProof: OWNER,
      scheduleId: schedule.id,
      expectedRevision: schedule.revision,
      transition: 'pause',
    });
    clock.now = new Date('2026-12-24T02:00:05.000Z');
    const audit = await manager.listScheduleAudit({
      callerProof: OWNER,
      scheduleId: schedule.id,
    });
    expect(audit.map((record) => record.kind)).toEqual(['paused', 'created']);
    expect(audit[0]?.detail).toHaveProperty('nextRunAt');
  });
});
