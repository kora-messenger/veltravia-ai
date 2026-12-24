/**
 * Event triggers over HTTP (Step 75).
 *
 * Two things matter here: the catalogue is readable because it is a closed list
 * that belongs to nobody, and every owner route fails closed with the same code the
 * rest of the engine uses. Internal ingestion is operator-gated and refuses without
 * a token, so a browser cannot fire an event.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { registerWorkflowRoutes } from './routes/workflows.js';
import { createWorkflowService } from './workflow-service.js';
import { MemoryWorkflowStore, MemoryWorkflowTriggerStore } from '@veltravia/workflow-core';
import type { ProjectEngine } from '@veltravia/project-core';

function projects(): ProjectEngine {
  return {
    projects: {
      async getProject() {
        return {
          id: 'prj_1',
          ownerRef: 'owner:events',
          name: 'App',
          status: 'active',
          revision: 1,
        } as never;
      },
    },
  } as unknown as ProjectEngine;
}

let app: FastifyInstance | null = null;

async function build(options: { withOperatorToken?: boolean } = {}): Promise<FastifyInstance> {
  const service = createWorkflowService({
    projects: projects(),
    tasks: null,
    store: new MemoryWorkflowStore(),
    versions: null,
    triggers: new MemoryWorkflowTriggerStore(),
  });
  const instance = Fastify();
  registerWorkflowRoutes(instance, { workflows: service });
  await instance.ready();
  app = instance;
  if (options.withOperatorToken === true)
    process.env['VELTRAVIA_OPERATOR_TOKEN'] = 'operator-secret';
  else delete process.env['VELTRAVIA_OPERATOR_TOKEN'];
  return instance;
}

afterEach(async () => {
  await app?.close();
  app = null;
  delete process.env['VELTRAVIA_OPERATOR_TOKEN'];
});

describe('event catalogue', () => {
  it('lists the events this build emits, with their fields', async () => {
    const server = await build();
    const response = await server.inject({ method: 'GET', url: '/api/workflows/events' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { events: { type: string; emitted: boolean }[] };
    expect(body.events.map((entry) => entry.type)).toEqual([
      'workflow.run.completed',
      'workflow.run.failed',
    ]);
    expect(body.events.every((entry) => entry.emitted)).toBe(true);
  });
});

describe('trigger routes stay closed', () => {
  it('refuses every owner route with WORKFLOW_IDENTITY_UNAVAILABLE', async () => {
    const server = await build();
    const calls = [
      { method: 'GET' as const, url: '/api/workflows/wf_1/triggers' },
      { method: 'POST' as const, url: '/api/workflows/wf_1/triggers', payload: {} },
      {
        method: 'PATCH' as const,
        url: '/api/workflows/wf_1/triggers/wft_1',
        payload: { expectedRevision: 1 },
      },
      { method: 'DELETE' as const, url: '/api/workflows/wf_1/triggers/wft_1' },
      { method: 'GET' as const, url: '/api/workflows/wf_1/deliveries' },
      { method: 'POST' as const, url: '/api/workflows/wf_1/deliveries/wfd_1/retry' },
    ];
    for (const call of calls) {
      const response = await server.inject(call);
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
      );
    }
  });
});

describe('internal ingestion', () => {
  it('is closed when no operator token is configured', async () => {
    const server = await build();
    const response = await server.inject({
      method: 'POST',
      url: '/api/workflows/events/ingest',
      payload: {
        id: 'evt_1',
        type: 'workflow.run.completed',
        ownerRef: 'o',
        projectId: 'p',
        payload: {},
      },
    });
    expect(response.statusCode).toBe(503);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_EVENT_INGEST_CLOSED',
    );
  });

  it('refuses a wrong token and an unknown event type', async () => {
    const server = await build({ withOperatorToken: true });
    const denied = await server.inject({
      method: 'POST',
      url: '/api/workflows/events/ingest',
      headers: { 'x-veltravia-admin': 'nope' },
      payload: {
        id: 'evt_1',
        type: 'workflow.run.completed',
        ownerRef: 'o',
        projectId: 'p',
        payload: {},
      },
    });
    expect(denied.statusCode).toBe(403);

    const unknown = await server.inject({
      method: 'POST',
      url: '/api/workflows/events/ingest',
      headers: { 'x-veltravia-admin': 'operator-secret' },
      payload: { id: 'evt_2', type: 'project.created', ownerRef: 'o', projectId: 'p', payload: {} },
    });
    expect(unknown.statusCode).toBe(400);
    expect((unknown.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_EVENT_UNKNOWN',
    );
  });

  it('accepts a well-formed event and reports that nothing subscribed', async () => {
    const server = await build({ withOperatorToken: true });
    const response = await server.inject({
      method: 'POST',
      url: '/api/workflows/events/ingest',
      headers: { 'x-veltravia-admin': 'operator-secret' },
      payload: {
        id: 'evt_3',
        type: 'workflow.run.completed',
        ownerRef: 'owner:events',
        projectId: 'prj_1',
        payload: { workflowId: 'wf_1', runId: 'run_1' },
      },
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as { accepted: number; deliveries: unknown[] };
    expect(body.accepted).toBe(0);
    expect(body.deliveries).toEqual([]);
  });
});
