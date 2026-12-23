/**
 * The builder's server side (Step 73).
 *
 * The canvas checks its own connections, and so does the server: `POST
 * /api/workflows/validate` runs the same analysis the screen runs, so a hand-made
 * request cannot get a definition past a rule the screen would have caught. And
 * the saved definition carries its layout, which the engine stores without ever
 * reading it.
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
import { createWorkflowService } from './workflow-service.js';

const OWNER = 'acct_owner';

async function mount(identity: 'trusted' | 'unavailable' = 'trusted'): Promise<FastifyInstance> {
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
    identity:
      identity === 'trusted'
        ? trustedWorkflowIdentity([OWNER])
        : unavailableWorkflowIdentity('No identity provider is connected.'),
  });
  registerWorkflowRoutes(app, { workflows: { ...service, proofFor: () => OWNER } });
  return app;
}

const GRAPH = {
  nodes: [
    {
      id: 'note',
      action: 'run.note',
      label: 'Write a line',
      input: { text: 'hello' },
      position: { x: 40, y: 40 },
    },
  ],
  edges: [],
};

async function validate(app: FastifyInstance, payload: unknown) {
  const response = await app.inject({ method: 'POST', url: '/api/workflows/validate', payload });
  return {
    status: response.statusCode,
    body: response.json() as {
      analysis?: {
        executable: boolean;
        issues: { code: string; severity: string; nodeId: string | null; fix: string }[];
        order: string[];
        definition: { steps: unknown[]; layout?: { nodes: unknown[] } } | null;
      };
      error?: { code: string };
    },
  };
}

describe('POST /api/workflows/validate', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount();
  });

  it('accepts a valid graph and returns the definition that would be saved', async () => {
    const result = await validate(app, { graph: GRAPH });
    expect(result.status).toBe(200);
    expect(result.body.analysis?.executable).toBe(true);
    expect(result.body.analysis?.order).toEqual(['note']);
    expect(result.body.analysis?.definition?.steps).toHaveLength(1);
    expect(result.body.analysis?.definition?.layout?.nodes).toHaveLength(1);
    await app.close();
  });

  it('refuses a loop, and names the nodes in it', async () => {
    const result = await validate(app, {
      graph: {
        nodes: [
          { id: 'a', action: 'run.note', input: { text: 'a' }, position: { x: 0, y: 0 } },
          { id: 'b', action: 'run.note', input: { text: 'b' }, position: { x: 0, y: 0 } },
        ],
        edges: [
          { from: 'a', to: 'b' },
          { from: 'b', to: 'a' },
        ],
      },
    });
    expect(result.status).toBe(200);
    expect(result.body.analysis?.executable).toBe(false);
    const cycle = result.body.analysis?.issues.find((issue) => issue.code === 'cycle');
    expect(cycle?.severity).toBe('error');
    expect(cycle?.fix).toMatch(/Remove one of the lines/);
    expect(result.body.analysis?.definition).toBeNull();
    await app.close();
  });

  it('reports a missing input against its node and field', async () => {
    const result = await validate(app, {
      graph: { nodes: [{ ...GRAPH.nodes[0], input: {} }], edges: [] },
    });
    const issue = result.body.analysis?.issues.find(
      (candidate) => candidate.code === 'missing_input',
    );
    expect(issue?.nodeId).toBe('note');
    await app.close();
  });

  it('refuses credential-shaped input on the server too', async () => {
    const result = await validate(app, {
      graph: {
        nodes: [{ ...GRAPH.nodes[0], input: { text: 'sk-live-abcdef1234567890' } }],
        edges: [],
      },
    });
    expect(result.body.analysis?.issues.map((issue) => issue.code)).toContain(
      'secret_shaped_input',
    );
    expect(result.body.analysis?.executable).toBe(false);
    await app.close();
  });

  it('refuses an action the registry does not have', async () => {
    const result = await validate(app, {
      graph: { nodes: [{ ...GRAPH.nodes[0], action: 'shell.exec' }], edges: [] },
    });
    expect(result.body.analysis?.issues.map((issue) => issue.code)).toContain('unknown_action');
    await app.close();
  });

  it('validates a stored definition as well as a graph', async () => {
    const result = await validate(app, {
      definition: {
        steps: [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }],
        layout: { nodes: [{ id: 'note', x: 10, y: 10 }] },
      },
    });
    expect(result.status).toBe(200);
    expect(result.body.analysis?.executable).toBe(true);
    await app.close();
  });

  it('refuses a request that carries neither shape', async () => {
    const result = await validate(app, {});
    expect(result.status).toBe(400);
    expect(result.body.error?.code).toBe('WORKFLOW_INVALID_REQUEST');
    await app.close();
  });

  it('answers without an identity, because it reads nothing of the owner', async () => {
    const closed = await mount('unavailable');
    const result = await validate(closed, { graph: GRAPH });
    expect(result.status).toBe(200);
    expect(result.body.analysis?.executable).toBe(true);
    await closed.close();
    await app.close();
  });
});

describe('saving a builder definition', () => {
  it('stores the layout and returns it, so the canvas survives a reload', async () => {
    const app = await mount();
    const created = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        projectId: 'prj_1',
        name: 'Built by the canvas',
        definition: {
          steps: [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }],
          layout: { nodes: [{ id: 'note', x: 120, y: 80, label: 'Write a line' }] },
        },
      },
    });
    expect(created.statusCode).toBe(201);
    const workflow = (
      created.json() as {
        workflow: { id: string; revision: number; definition: { layout?: { nodes: unknown[] } } };
      }
    ).workflow;
    expect(workflow.definition.layout?.nodes).toEqual([
      { id: 'note', x: 120, y: 80, label: 'Write a line' },
    ]);

    // The same revision protection Step 72 has, now with a canvas in the payload.
    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${workflow.id}`,
      payload: {
        expectedRevision: 99,
        definition: {
          steps: [{ id: 'note', action: 'run.note', input: { text: 'changed' }, dependsOn: [] }],
          layout: { nodes: [{ id: 'note', x: 0, y: 0 }] },
        },
      },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_REVISION_CONFLICT',
    );

    const fresh = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${workflow.id}`,
      payload: {
        expectedRevision: workflow.revision,
        definition: {
          steps: [{ id: 'note', action: 'run.note', input: { text: 'changed' }, dependsOn: [] }],
          layout: { nodes: [{ id: 'note', x: 0, y: 0 }] },
        },
      },
    });
    expect(fresh.statusCode).toBe(200);
    expect((fresh.json() as { workflow: { revision: number } }).workflow.revision).toBe(2);
    await app.close();
  });

  it('refuses a saved definition whose layout does not fit it', async () => {
    const app = await mount();
    const response = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: {
        projectId: 'prj_1',
        name: 'Bad layout',
        definition: {
          steps: [{ id: 'note', action: 'run.note', input: { text: 'hi' }, dependsOn: [] }],
          layout: { nodes: [{ id: 'note', x: 'left', y: 0 }] },
        },
      },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_DEFINITION_INVALID',
    );
    await app.close();
  });

  it('still refuses to save without an identity, even from the builder', async () => {
    const app = await mount('unavailable');
    const response = await app.inject({
      method: 'POST',
      url: '/api/workflows',
      payload: { projectId: 'prj_1', name: 'Nope', definition: { steps: [] } },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_IDENTITY_UNAVAILABLE',
    );
    await app.close();
  });
});
