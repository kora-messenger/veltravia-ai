/**
 * Schedule routes over HTTP (Step 76).
 *
 * Two families again. The owner routes exist, are written in full, and fail closed:
 * with no trusted identity every one answers 409 WORKFLOW_IDENTITY_UNAVAILABLE, so
 * a deployed site cannot pretend a schedule was created or is running. The
 * scheduler's own door is operator-gated and takes no caller identity, because it
 * drains a queue rather than acting for a person.
 *
 * The behaviour behind the routes is covered in depth by
 * `workflows/core/src/schedule-manager.test.ts` and the real-database store test.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryTaskStore, TaskManager, allowAllScope } from '@veltravia/orchestration-core';
import {
  MemoryWorkflowScheduleStore,
  MemoryWorkflowStore,
  trustedWorkflowIdentity,
  unavailableWorkflowIdentity,
} from '@veltravia/workflow-core';

import { registerWorkflowRoutes } from './routes/workflows.js';
import { createWorkflowService } from './workflow-service.js';

const OWNER = 'acct_owner';
const OPERATOR = 'operator-token-for-tests';

async function mount(
  identity: 'trusted' | 'unavailable',
  operatorToken?: string,
): Promise<FastifyInstance> {
  const app = Fastify();
  const service = createWorkflowService({
    projects: {
      projects: {
        async getProject(projectId: string) {
          return {
            id: projectId,
            ownerRef: OWNER,
            name: 'Storefront',
            status: 'active',
            revision: 1,
          };
        },
      },
    } as never,
    tasks: new TaskManager({ store: new InMemoryTaskStore(), scope: allowAllScope() }),
    store: new MemoryWorkflowStore(),
    schedules: new MemoryWorkflowScheduleStore(),
    identity:
      identity === 'trusted'
        ? trustedWorkflowIdentity([OWNER])
        : unavailableWorkflowIdentity('No identity provider is connected.'),
  });
  registerWorkflowRoutes(app, {
    workflows: { ...service, proofFor: () => OWNER },
    ...(operatorToken === undefined ? {} : { operatorToken }),
  });
  return app;
}

const DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'one' }, dependsOn: [] }],
};

async function activeWorkflow(app: FastifyInstance): Promise<{ id: string; revision: number }> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/workflows',
    payload: { projectId: 'prj_1', name: 'Nightly check', definition: DEFINITION },
  });
  const workflow = (created.json() as { workflow: { id: string; revision: number } }).workflow;
  await app.inject({
    method: 'POST',
    url: `/api/workflows/${workflow.id}/status`,
    payload: { expectedRevision: workflow.revision, transition: 'activate' },
  });
  const read = await app.inject({ method: 'GET', url: `/api/workflows/${workflow.id}` });
  return (read.json() as { workflow: { id: string; revision: number } }).workflow;
}

const DRAFT = {
  name: 'Every night',
  rule: { kind: 'cron', expression: '0 2 * * *' },
  timeZone: 'Africa/Lagos',
};

describe('schedule routes with a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('trusted');
  });

  it('creates, lists, edits, pauses, resumes and cancels', async () => {
    const workflow = await activeWorkflow(app);
    const created = await app.inject({
      method: 'POST',
      url: `/api/workflows/${workflow.id}/schedules`,
      payload: { schedule: DRAFT },
    });
    expect(created.statusCode).toBe(201);
    const schedule = (created.json() as { schedule: { id: string; revision: number } }).schedule;
    expect(schedule.id).toBeTruthy();

    const listed = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/schedules`,
    });
    expect((listed.json() as { schedules: unknown[] }).schedules).toHaveLength(1);
    const all = await app.inject({ method: 'GET', url: '/api/schedules' });
    expect((all.json() as { schedules: unknown[] }).schedules).toHaveLength(1);

    const edited = await app.inject({
      method: 'PATCH',
      url: `/api/schedules/${schedule.id}`,
      payload: { expectedRevision: schedule.revision, schedule: { ...DRAFT, name: 'Later' } },
    });
    expect(edited.statusCode).toBe(200);
    const revised = (edited.json() as { schedule: { revision: number; name: string } }).schedule;
    expect(revised.name).toBe('Later');

    // A stale revision is refused rather than overwriting.
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/schedules/${schedule.id}`,
      payload: { expectedRevision: schedule.revision, schedule: DRAFT },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_REVISION_CONFLICT',
    );

    // Each transition is its own revision, so carry it forward rather than
    // reusing the one the edit returned.
    let revision = revised.revision;
    for (const transition of ['pause', 'resume', 'cancel']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/schedules/${schedule.id}/${transition}`,
        payload: { expectedRevision: revision },
      });
      expect(response.statusCode, transition).toBe(200);
      revision = (response.json() as { schedule: { revision: number } }).schedule.revision;
    }
    await app.close();
  });

  it('refuses a bad rule, a bad timezone and a missing revision', async () => {
    const workflow = await activeWorkflow(app);
    const badRule = await app.inject({
      method: 'POST',
      url: `/api/workflows/${workflow.id}/schedules`,
      payload: { schedule: { ...DRAFT, rule: { kind: 'cron', expression: 'every night' } } },
    });
    expect(badRule.statusCode).toBe(400);
    expect((badRule.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_SCHEDULE_INVALID',
    );
    const badZone = await app.inject({
      method: 'POST',
      url: `/api/workflows/${workflow.id}/schedules`,
      payload: { schedule: { ...DRAFT, timeZone: 'Nowhere/Land' } },
    });
    expect(badZone.statusCode).toBe(400);
    const noRevision = await app.inject({
      method: 'PATCH',
      url: '/api/schedules/sch_missing',
      payload: { schedule: DRAFT },
    });
    expect(noRevision.statusCode).toBe(400);
    await app.close();
  });

  it('answers 404 for a schedule that does not exist', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/schedules/sch_missing' });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_SCHEDULE_NOT_FOUND',
    );
    await app.close();
  });
});

describe('schedule routes without a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('unavailable');
  });

  it('fails every owner route closed', async () => {
    const calls: { method: 'GET' | 'POST' | 'PATCH'; url: string; payload?: unknown }[] = [
      { method: 'GET', url: '/api/workflows/wf_1/schedules' },
      { method: 'POST', url: '/api/workflows/wf_1/schedules', payload: { schedule: DRAFT } },
      { method: 'GET', url: '/api/schedules' },
      { method: 'GET', url: '/api/schedules/sch_1' },
      {
        method: 'PATCH',
        url: '/api/schedules/sch_1',
        payload: { expectedRevision: 1, schedule: DRAFT },
      },
      { method: 'POST', url: '/api/schedules/sch_1/pause', payload: { expectedRevision: 1 } },
      { method: 'POST', url: '/api/schedules/sch_1/resume', payload: { expectedRevision: 1 } },
      { method: 'POST', url: '/api/schedules/sch_1/cancel', payload: { expectedRevision: 1 } },
      { method: 'GET', url: '/api/schedules/sch_1/occurrences' },
      { method: 'GET', url: '/api/schedules/sch_1/audit' },
    ];
    for (const call of calls) {
      const response = await app.inject(call);
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
      );
    }
    await app.close();
  });
});

describe('the scheduler door', () => {
  it('is shut with no operator token configured', async () => {
    const app = await mount('trusted');
    const response = await app.inject({ method: 'POST', url: '/api/schedules/tick' });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_SCHEDULE_UNAVAILABLE',
    );
    await app.close();
  });

  it('refuses a wrong token and accepts the right one', async () => {
    const app = await mount('trusted', OPERATOR);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/schedules/tick',
      headers: { 'x-veltravia-admin': 'not-the-token' },
    });
    expect(denied.statusCode).toBe(403);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/schedules/tick',
      headers: { authorization: `Bearer ${OPERATOR}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ started: 0, skipped: 0, failed: 0 });
    const queue = await app.inject({
      method: 'GET',
      url: '/api/schedules/queue',
      headers: { 'x-veltravia-admin': OPERATOR },
    });
    expect(queue.statusCode).toBe(200);
    await app.close();
  });
});
