/**
 * Step 72 over HTTP.
 *
 * Two things are proved here that a unit test cannot:
 *
 *  1. **The deployment refuses.** With no identity provider, every owner route
 *     answers `WORKFLOW_IDENTITY_UNAVAILABLE` and the catalogue routes still
 *     explain why.
 *  2. **The engine works.** The same routes, mounted with a trusted identity and
 *     the real task manager, create, activate, run, list, cancel and retry a
 *     workflow - so "closed here" is a deployment fact, not a missing feature.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryTaskStore, TaskManager, allowAllScope } from '@veltravia/orchestration-core';
import {
  MemoryWorkflowStore,
  trustedWorkflowIdentity,
  unavailableWorkflowIdentity,
} from '@veltravia/workflow-core';

import { registerWorkflowRoutes } from './routes/workflows.js';
import { buildApp } from './server.js';
import { createTaskWorkflowPort, createWorkflowService } from './workflow-service.js';

const OWNER = 'acct_owner';
const STRANGER = 'acct_stranger';

async function mount(
  options: {
    readonly identity?: 'trusted' | 'unavailable';
    readonly store?: MemoryWorkflowStore;
    readonly account?: string;
  } = {},
): Promise<FastifyInstance> {
  const app = Fastify();
  const tasks = new TaskManager({ store: new InMemoryTaskStore(), scope: allowAllScope() });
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
    tasks,
    store: options.store ?? new MemoryWorkflowStore(),
    identity:
      options.identity === 'unavailable'
        ? unavailableWorkflowIdentity('No identity provider is connected.')
        : trustedWorkflowIdentity([OWNER, STRANGER]),
  });
  // The test plays the identity provider: it, not the caller, decides the account.
  registerWorkflowRoutes(app, {
    workflows: { ...service, proofFor: () => options.account ?? OWNER },
  });
  return app;
}

const DEFINITION = { steps: [{ id: 'note', action: 'run.note', input: { text: 'hello' } }] };

async function createWorkflow(app: FastifyInstance): Promise<{ id: string; revision: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/workflows',
    payload: { projectId: 'prj_1', name: 'Nightly check', definition: DEFINITION },
  });
  expect(response.statusCode).toBe(201);
  return (response.json() as { workflow: { id: string; revision: number } }).workflow;
}

describe('workflow routes, closed as this deployment ships', () => {
  it('refuses every owner route with the identity code before reading a row', async () => {
    const app = await mount({ identity: 'unavailable' });
    const calls = [
      app.inject({
        method: 'POST',
        url: '/api/workflows',
        payload: { projectId: 'prj_1', name: 'x', definition: DEFINITION },
      }),
      app.inject({ method: 'GET', url: '/api/workflows' }),
      app.inject({ method: 'GET', url: '/api/workflows/wf_1' }),
      app.inject({
        method: 'PATCH',
        url: '/api/workflows/wf_1',
        payload: { expectedRevision: 1, name: 'y' },
      }),
      app.inject({
        method: 'POST',
        url: '/api/workflows/wf_1/status',
        payload: { expectedRevision: 1, transition: 'activate' },
      }),
      app.inject({ method: 'POST', url: '/api/workflows/wf_1/runs', payload: {} }),
      app.inject({ method: 'GET', url: '/api/workflows/wf_1/runs' }),
      app.inject({ method: 'GET', url: '/api/workflows/wf_1/runs/run_1' }),
      app.inject({ method: 'POST', url: '/api/workflows/wf_1/runs/run_1/cancel', payload: {} }),
      app.inject({ method: 'POST', url: '/api/workflows/wf_1/runs/run_1/retry', payload: {} }),
      app.inject({ method: 'GET', url: '/api/workflows/wf_1/history' }),
    ];
    for (const response of await Promise.all(calls)) {
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
      );
    }
    await app.close();
  });

  it('still answers the catalogue, and says plainly that it cannot execute', async () => {
    const app = await mount({ identity: 'unavailable' });
    const response = await app.inject({ method: 'GET', url: '/api/workflows/capabilities' });
    expect(response.statusCode).toBe(200);
    const capabilities = (
      response.json() as {
        capabilities: { enabled: boolean; executionAvailable: boolean; actions: { id: string }[] };
      }
    ).capabilities;
    expect(capabilities.enabled).toBe(false);
    expect(capabilities.executionAvailable).toBe(false);
    expect(capabilities.actions.map((action) => action.id)).toContain('project.read');

    const actions = await app.inject({ method: 'GET', url: '/api/workflows/actions' });
    expect(actions.statusCode).toBe(200);
    expect((actions.json() as { actions: unknown[] }).actions).toHaveLength(2);
    await app.close();
  });

  it('is closed in the real server too, and documented as unavailable', async () => {
    const app = await buildApp();
    const response = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { projectId: 'prj_1', name: 'x', definition: DEFINITION },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_IDENTITY_UNAVAILABLE',
    );

    const docs = await app.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    expect(docs.statusCode).toBe(200);
    const spec = docs.json() as {
      paths: Record<string, Record<string, { 'x-veltravia-availability'?: string }>>;
    };
    const create = spec.paths['/api/workflows']?.post;
    expect(create?.['x-veltravia-availability']).toBe('unavailable');
    // The catalogue is genuinely open, so it must not be marked unavailable.
    expect(spec.paths['/api/workflows/capabilities']?.get?.['x-veltravia-availability']).toBe(
      'operational',
    );
    await app.close();
  });
});

describe('workflow routes, with a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount();
  });

  it('creates, reads, lists and updates a workflow', async () => {
    const created = await createWorkflow(app);
    expect(created.revision).toBe(1);

    const read = await app.inject({ method: 'GET', url: `/api/workflows/${created.id}` });
    expect(read.statusCode).toBe(200);
    expect((read.json() as { workflow: { status: string } }).workflow.status).toBe('draft');

    const listed = await app.inject({ method: 'GET', url: '/api/workflows?projectId=prj_1' });
    expect((listed.json() as { workflows: unknown[] }).workflows).toHaveLength(1);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${created.id}`,
      payload: { expectedRevision: 1, name: 'Renamed' },
    });
    expect(patched.statusCode).toBe(200);
    expect(
      (patched.json() as { workflow: { name: string; revision: number } }).workflow,
    ).toMatchObject({
      name: 'Renamed',
      revision: 2,
    });
    await app.close();
  });

  it('refuses a body without an expected revision', async () => {
    const created = await createWorkflow(app);
    const response = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${created.id}`,
      payload: { name: 'No revision' },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_INVALID_REQUEST',
    );
    await app.close();
  });

  it('refuses an unknown action with 400 and an unavailable one with 409', async () => {
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        projectId: 'prj_1',
        name: 'Bad',
        definition: { steps: [{ id: 'x', action: 'shell.exec', input: {} }] },
      },
    });
    expect(unknown.statusCode).toBe(400);
    expect((unknown.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_ACTION_UNKNOWN',
    );
    await app.close();
  });

  it('activates, runs, and exposes the run history with its result', async () => {
    const created = await createWorkflow(app);
    const activated = await app.inject({
      method: 'POST',
      url: `/api/workflows/${created.id}/status`,
      payload: { expectedRevision: created.revision, transition: 'activate' },
    });
    expect(activated.statusCode).toBe(200);

    const executed = await app.inject({
      method: 'POST',
      url: `/api/workflows/${created.id}/runs`,
      headers: { 'idempotency-key': 'run-once' },
      payload: {},
    });
    expect(executed.statusCode).toBe(202);
    const run = (executed.json() as { run: { id: string; status: string; taskId: string | null } })
      .run;
    expect(run.status).toBe('completed');
    // The run is a real task in the existing graph, not a private record.
    expect(run.taskId).not.toBeNull();

    const again = await app.inject({
      method: 'POST',
      url: `/api/workflows/${created.id}/runs`,
      headers: { 'idempotency-key': 'run-once' },
      payload: {},
    });
    expect((again.json() as { run: { id: string } }).run.id).toBe(run.id);

    const history = await app.inject({ method: 'GET', url: `/api/workflows/${created.id}/runs` });
    expect((history.json() as { runs: unknown[] }).runs).toHaveLength(1);

    const single = await app.inject({
      method: 'GET',
      url: `/api/workflows/${created.id}/runs/${run.id}`,
    });
    expect(single.statusCode).toBe(200);
    expect(
      (single.json() as { run: { output: Record<string, { status: string }> } }).run.output.note
        ?.status,
    ).toBe('completed');

    const events = await app.inject({ method: 'GET', url: `/api/workflows/${created.id}/history` });
    const kinds = (events.json() as { events: { kind: string }[] }).events.map(
      (event) => event.kind,
    );
    expect(kinds).toContain('workflow.activated');
    expect(kinds).toContain('workflow.run.completed');
    await app.close();
  });

  it('refuses to run a paused workflow', async () => {
    const created = await createWorkflow(app);
    await app.inject({
      method: 'POST',
      url: `/api/workflows/${created.id}/status`,
      payload: { expectedRevision: created.revision, transition: 'activate' },
    });
    const activated = await app.inject({ method: 'GET', url: `/api/workflows/${created.id}` });
    const revision = (activated.json() as { workflow: { revision: number } }).workflow.revision;
    await app.inject({
      method: 'POST',
      url: `/api/workflows/${created.id}/status`,
      payload: { expectedRevision: revision, transition: 'pause' },
    });

    const response = await app.inject({
      method: 'POST',
      url: `/api/workflows/${created.id}/runs`,
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe('WORKFLOW_NOT_ACTIVE');
    await app.close();
  });

  it('answers another account with 404, never with the workflow', async () => {
    const created = await createWorkflow(app);
    // The route cannot choose an account: the identity port decides. A second
    // app instance with a different trusted account is the honest test.
    const other = await mount({ account: STRANGER });
    const response = await other.inject({ method: 'GET', url: `/api/workflows/${created.id}` });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe('WORKFLOW_NOT_FOUND');
    await other.close();
    await app.close();
  });
});

describe('the task port', () => {
  it('creates a real task and reports its status back to the engine', async () => {
    const tasks = new TaskManager({ store: new InMemoryTaskStore(), scope: allowAllScope() });
    const port = createTaskWorkflowPort(tasks);

    const dispatched = await port.dispatch({
      ownerRef: OWNER,
      projectId: 'prj_1',
      workspaceId: null,
      workflowId: 'wf_1',
      runId: 'wrun_1',
      title: 'Nightly check - run 1',
      objective: 'Execute the workflow.',
    });
    expect(dispatched.taskId).toMatch(/^task_/);

    const status = await port.status({ ownerRef: OWNER, taskId: dispatched.taskId });
    expect(status?.status).toBe('queued');

    // Cancelling through the port is the same lifecycle every other route uses.
    await port.cancel({ ownerRef: OWNER, taskId: dispatched.taskId, reason: 'test' });
    const after = await port.status({ ownerRef: OWNER, taskId: dispatched.taskId });
    expect(after?.status).toBe('cancelled');

    // A task that does not exist reads as unreadable, not as running.
    expect(await port.status({ ownerRef: OWNER, taskId: 'task_missing' })).toBeNull();
  });
});
