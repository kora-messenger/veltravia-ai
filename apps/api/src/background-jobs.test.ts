/**
 * Background jobs over HTTP (Step 77).
 *
 * Two families. The owner routes exist, are written in full, and fail closed: with no
 * trusted identity every one answers 409 WORKFLOW_IDENTITY_UNAVAILABLE, so a deployed
 * site cannot pretend a job was created or is running. The worker door takes no caller
 * identity and needs the operator token, because it drains a queue rather than acting
 * for a person.
 *
 * The behaviour behind the routes is covered in depth by
 * `background-jobs/core/src/manager.test.ts` and the real-database store test.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryTaskStore, TaskManager, allowAllScope } from '@veltravia/orchestration-core';
import {
  MemoryBackgroundJobStore,
  memoryCredits,
  trustedBackgroundJobIdentity,
  unavailableBackgroundJobIdentity,
} from '@veltravia/background-jobs-core';

import { registerBackgroundJobRoutes } from './routes/background-jobs.js';
import { createBackgroundJobService } from './background-job-service.js';

const OWNER = 'acct_owner';
const OPERATOR = 'operator-token-for-tests';
const PROJECT = 'prj_1';

async function mount(
  identity: 'trusted' | 'unavailable',
  operatorToken?: string,
): Promise<FastifyInstance> {
  const app = Fastify();
  const service = createBackgroundJobService({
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
    store: new MemoryBackgroundJobStore(),
    credits: memoryCredits(10_000).port,
    identity:
      identity === 'trusted'
        ? trustedBackgroundJobIdentity([OWNER])
        : unavailableBackgroundJobIdentity(
            'Background jobs need proof of who is asking. This deployment identifies a caller by a request header, which is not proof.',
          ),
  });
  registerBackgroundJobRoutes(app, {
    jobs: { ...service, proofFor: () => OWNER },
    ...(operatorToken === undefined ? {} : { operatorToken }),
  });
  return app;
}

const DRAFT = {
  projectId: PROJECT,
  title: 'Audit the settings screen',
  instruction: 'Check every control and report the ones that do nothing.',
};

describe('background job routes with a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('trusted');
  });

  it('creates, lists, reads and reports history for a job', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/background-jobs',
      payload: DRAFT,
    });
    expect(created.statusCode).toBe(201);
    const job = (created.json() as { job: { id: string; status: string } }).job;
    expect(job.status).toBe('queued');

    const listed = await app.inject({ method: 'GET', url: '/api/background-jobs' });
    expect((listed.json() as { jobs: unknown[] }).jobs).toHaveLength(1);

    const read = await app.inject({ method: 'GET', url: `/api/background-jobs/${job.id}` });
    expect(read.statusCode).toBe(200);

    const history = await app.inject({
      method: 'GET',
      url: `/api/background-jobs/${job.id}/history`,
    });
    const events = (history.json() as { events: { kind: string }[] }).events;
    expect(events.map((event) => event.kind)).toContain('submitted');
  });

  it('refuses a body without a project, title or instruction', async () => {
    for (const payload of [
      { title: 'x', instruction: 'y' },
      { projectId: PROJECT, instruction: 'y' },
      { projectId: PROJECT, title: 'x' },
    ]) {
      const response = await app.inject({ method: 'POST', url: '/api/background-jobs', payload });
      expect(response.statusCode).toBe(400);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'BACKGROUND_JOB_INVALID_REQUEST',
      );
    }
  });

  it('refuses an unknown status filter instead of silently ignoring it', async () => {
    const response = await app.inject({
      method: 'GET',
      url: '/api/background-jobs?status=nonsense',
    });
    expect(response.statusCode).toBe(400);
  });

  it('cancels a job and refuses to cancel it twice', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/background-jobs',
      payload: DRAFT,
    });
    const job = (created.json() as { job: { id: string } }).job;
    const cancelled = await app.inject({
      method: 'POST',
      url: `/api/background-jobs/${job.id}/cancel`,
      payload: { reason: 'Not needed.' },
    });
    expect(cancelled.statusCode).toBe(200);
    expect((cancelled.json() as { job: { status: string } }).job.status).toBe('cancelled');
    const again = await app.inject({
      method: 'POST',
      url: `/api/background-jobs/${job.id}/cancel`,
      payload: {},
    });
    expect(again.statusCode).toBe(409);
    expect((again.json() as { error: { code: string } }).error.code).toBe(
      'BACKGROUND_JOB_NOT_CANCELLABLE',
    );
  });

  it('refuses a review decision that is neither accept nor reject', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/background-jobs',
      payload: DRAFT,
    });
    const job = (created.json() as { job: { id: string } }).job;
    const response = await app.inject({
      method: 'POST',
      url: `/api/background-jobs/${job.id}/review`,
      payload: { decision: 'maybe' },
    });
    expect(response.statusCode).toBe(400);
    const missing = await app.inject({
      method: 'POST',
      url: `/api/background-jobs/${job.id}/resume`,
      payload: {},
    });
    expect(missing.statusCode).toBe(400);
  });

  it('answers 404 for a job that does not exist', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/background-jobs/bgjob_missing' });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'BACKGROUND_JOB_NOT_FOUND',
    );
  });

  it('describes its limits so a client need not guess them', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/background-jobs/capabilities' });
    const capabilities = (response.json() as { capabilities: Record<string, unknown> })
      .capabilities;
    expect(capabilities['enabled']).toBe(true);
    expect(capabilities['persistent']).toBe(true);
    expect((capabilities['limits'] as Record<string, number>)['maxAttempts']).toBe(3);
  });
});

describe('background job routes without a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('unavailable');
  });

  it('fails every owner route closed, and creates nothing', async () => {
    const calls: { method: 'GET' | 'POST'; url: string; payload?: unknown }[] = [
      { method: 'POST', url: '/api/background-jobs', payload: DRAFT },
      { method: 'GET', url: '/api/background-jobs' },
      { method: 'GET', url: '/api/background-jobs/bgjob_1' },
      { method: 'GET', url: '/api/background-jobs/bgjob_1/history' },
      { method: 'POST', url: '/api/background-jobs/bgjob_1/cancel', payload: {} },
      {
        method: 'POST',
        url: '/api/background-jobs/bgjob_1/review',
        payload: { decision: 'accept' },
      },
      { method: 'POST', url: '/api/background-jobs/bgjob_1/resume', payload: { approvalId: 'a' } },
    ];
    for (const call of calls) {
      const response = await app.inject(call);
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
      );
    }
  });

  it('still answers capabilities, and says plainly that it is closed', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/background-jobs/capabilities' });
    const capabilities = (response.json() as { capabilities: Record<string, unknown> })
      .capabilities;
    expect(capabilities['enabled']).toBe(false);
    expect(String(capabilities['reason'])).toMatch(/not proof/);
  });
});

describe('the worker door', () => {
  it('is shut with no operator token configured', async () => {
    const app = await mount('trusted');
    const response = await app.inject({ method: 'POST', url: '/api/background-jobs/tick' });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'BACKGROUND_JOB_WORKER_UNAVAILABLE',
    );
    await app.close();
  });

  it('refuses a wrong token and accepts the right one', async () => {
    const app = await mount('trusted', OPERATOR);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/background-jobs/tick',
      headers: { 'x-veltravia-admin': 'not-the-token' },
    });
    expect(denied.statusCode).toBe(403);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/background-jobs/tick',
      headers: { authorization: `Bearer ${OPERATOR}` },
      payload: { workerId: 'test-worker' },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ claimed: 0, recovered: 0, exhausted: 0 });
    await app.close();
  });
});
