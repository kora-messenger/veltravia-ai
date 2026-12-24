/**
 * Version history over HTTP (Step 74).
 *
 * The routes exist, are owner-gated, and fail closed: with no trusted identity
 * every one of them answers 409 WORKFLOW_IDENTITY_UNAVAILABLE, exactly like the
 * rest of the workflow surface, so a deployed site cannot pretend that version
 * history is available. With a trusted identity the behaviour is the manager's,
 * which `versions.test.ts` covers in depth; here the shape of the answers matters.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import { InMemoryTaskStore, TaskManager, allowAllScope } from '@veltravia/orchestration-core';
import {
  MemoryWorkflowStore,
  MemoryWorkflowVersionStore,
  trustedWorkflowIdentity,
  unavailableWorkflowIdentity,
} from '@veltravia/workflow-core';

import { registerWorkflowRoutes } from './routes/workflows.js';
import { createWorkflowService } from './workflow-service.js';

const OWNER = 'acct_owner';

async function mount(identity: 'trusted' | 'unavailable'): Promise<FastifyInstance> {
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
    versions: new MemoryWorkflowVersionStore(),
    identity:
      identity === 'trusted'
        ? trustedWorkflowIdentity([OWNER])
        : unavailableWorkflowIdentity('No identity provider is connected.'),
  });
  registerWorkflowRoutes(app, { workflows: { ...service, proofFor: () => OWNER } });
  return app;
}

const DEFINITION = {
  steps: [{ id: 'note', action: 'run.note', input: { text: 'one' }, dependsOn: [] }],
};

async function create(app: FastifyInstance): Promise<{ id: string; revision: number }> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/workflows',
    payload: { projectId: 'prj_1', name: 'Nightly check', definition: DEFINITION },
  });
  return (response.json() as { workflow: { id: string; revision: number } }).workflow;
}

describe('version routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('trusted');
  });

  it('lists the history newest first and says whether it healed a gap', async () => {
    const workflow = await create(app);
    const response = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/versions`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      versions: { version: number; source: string; revision: number }[];
      recovered: boolean;
    };
    expect(body.versions).toHaveLength(1);
    expect(body.versions[0]?.version).toBe(1);
    expect(body.recovered).toBe(false);
    await app.close();
  });

  it('returns one version, and refuses an unknown number', async () => {
    const workflow = await create(app);
    const found = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/versions/1`,
    });
    expect(found.statusCode).toBe(200);
    expect((found.json() as { version: { definition: unknown } }).version.definition).toEqual(
      DEFINITION,
    );

    const missing = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/versions/9`,
    });
    expect(missing.statusCode).toBe(404);
    expect((missing.json() as { error: { code: string } }).error.code).toBe(
      'WORKFLOW_VERSION_UNKNOWN',
    );

    const nonsense = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/versions/latest`,
    });
    expect(nonsense.statusCode).toBe(400);
    await app.close();
  });

  it('compares a version with the current workflow', async () => {
    const workflow = await create(app);
    const updated = await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${workflow.id}`,
      payload: {
        expectedRevision: workflow.revision,
        definition: {
          steps: [{ id: 'note', action: 'run.note', input: { text: 'two' }, dependsOn: [] }],
        },
      },
    });
    expect(updated.statusCode).toBe(200);

    const response = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/versions/1/compare`,
    });
    expect(response.statusCode).toBe(200);
    const diff = (response.json() as { diff: { changed: { id: string; fields: string[] }[] } })
      .diff;
    expect(diff.changed).toEqual([{ id: 'note', fields: ['input'] }]);
    await app.close();
  });

  it('restores a version as a new revision, keeping the old ones', async () => {
    const workflow = await create(app);
    await app.inject({
      method: 'PATCH',
      url: `/api/workflows/${workflow.id}`,
      payload: {
        expectedRevision: workflow.revision,
        definition: {
          steps: [{ id: 'note', action: 'run.note', input: { text: 'two' }, dependsOn: [] }],
        },
      },
    });
    const restored = await app.inject({
      method: 'POST',
      url: `/api/workflows/${workflow.id}/versions/1/restore`,
      payload: { expectedRevision: 2 },
    });
    expect(restored.statusCode).toBe(200);
    const body = restored.json() as {
      workflow: { revision: number; definition: typeof DEFINITION };
      version: { version: number; source: string; restoredFrom: number | null };
    };
    expect(body.workflow.revision).toBe(3);
    expect(body.workflow.definition).toEqual(DEFINITION);
    expect(body.version).toMatchObject({ version: 3, source: 'restore', restoredFrom: 1 });

    const history = await app.inject({
      method: 'GET',
      url: `/api/workflows/${workflow.id}/versions`,
    });
    expect((history.json() as { versions: unknown[] }).versions).toHaveLength(3);
    await app.close();
  });

  it('refuses a restore without the revision it was based on', async () => {
    const workflow = await create(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/workflows/${workflow.id}/versions/1/restore`,
      payload: {},
    });
    expect(response.statusCode).toBe(400);
    await app.close();
  });
});

describe('version routes without an identity', () => {
  it('refuses every one of them, so a deployed site cannot claim they work', async () => {
    const app = await mount('unavailable');
    const workflowId = 'wf_1';
    const calls = [
      { method: 'GET' as const, url: `/api/workflows/${workflowId}/versions` },
      { method: 'GET' as const, url: `/api/workflows/${workflowId}/versions/1` },
      { method: 'GET' as const, url: `/api/workflows/${workflowId}/versions/1/compare` },
      {
        method: 'POST' as const,
        url: `/api/workflows/${workflowId}/versions/1/restore`,
        payload: { expectedRevision: 1 },
      },
    ];
    for (const call of calls) {
      const response = await app.inject(call);
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
      );
    }
    await app.close();
  });
});
