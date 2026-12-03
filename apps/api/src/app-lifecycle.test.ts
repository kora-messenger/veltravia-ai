/**
 * Application lifecycle over HTTP (Step 63).
 *
 * What this suite proves, in the order a person would hit it:
 *
 *  - an application is listed for its owner and nobody else, and a project that
 *    belongs to another account answers exactly like one that does not exist;
 *  - a state move is checked on the server, in the table, for this actor - a
 *    client cannot name a role, and a move that does not exist is refused;
 *  - a destructive move needs an explicit confirmation;
 *  - a settings write is validated, refuses a credential, and renames the
 *    project itself;
 *  - a deployment is refused with a named reason when no provider is connected,
 *    and the application does not move;
 *  - a retried request with the same idempotency key does not apply twice.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'lifecycle-owner';
const OTHER = 'lifecycle-other';

async function seedApp(app: FastifyInstance, owner = OWNER): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: { 'x-veltravia-owner-ref': owner },
    payload: { name: 'Invoicing', description: 'Invoices for studios', projectType: 'web' },
  });
  expect(created.statusCode).toBe(201);
  return (created.json() as { id: string }).id;
}

function headers(owner = OWNER): Record<string, string> {
  return { 'x-veltravia-owner-ref': owner };
}

describe('application lifecycle over HTTP', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = buildApp({ env: {} as NodeJS.ProcessEnv });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('lists the caller’s applications with their state and no health claim', async () => {
    const projectId = await seedApp(app);
    await seedApp(app, OTHER);

    const response = await app.inject({ method: 'GET', url: '/api/apps', headers: headers() });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      apps: { projectId: string; state: string; health: unknown; actions: unknown[] }[];
      limits: unknown;
      deploymentProvider: unknown;
    };
    expect(body.apps.map((entry) => entry.projectId)).toEqual([projectId]);
    expect(body.apps[0]?.state).toBe('active');
    expect(body.apps[0]?.health).toBeNull();
    expect(body.apps[0]?.actions).not.toHaveLength(0);
    // Nothing is enforced and nothing is connected: both are said, not implied.
    expect(body.limits).toBeNull();
    expect(body.deploymentProvider).toBeNull();
  });

  it('searches, filters and sorts server-side', async () => {
    const first = await seedApp(app);
    const second = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${second}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;
    await app.inject({
      method: 'PATCH',
      url: `/api/apps/${second}/settings`,
      headers: headers(),
      payload: { settings: { name: 'Billing portal' }, expectedRevision: revision },
    });

    const search = await app.inject({
      method: 'GET',
      url: '/api/apps?search=billing',
      headers: headers(),
    });
    expect(
      (search.json() as { apps: { projectId: string }[] }).apps.map((a) => a.projectId),
    ).toEqual([second]);

    const byName = await app.inject({
      method: 'GET',
      url: '/api/apps?sort=name&direction=asc',
      headers: headers(),
    });
    expect(
      (byName.json() as { apps: { projectId: string }[] }).apps.map((a) => a.projectId),
    ).toEqual([second, first]);

    const archived = await app.inject({
      method: 'GET',
      url: '/api/apps?state=archived',
      headers: headers(),
    });
    expect((archived.json() as { apps: unknown[] }).apps).toHaveLength(0);
  });

  it('moves an application and records the move in its history', async () => {
    const projectId = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;

    const moved = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'development', expectedRevision: revision },
    });
    expect(moved.statusCode).toBe(200);
    expect((moved.json() as { app: { state: string } }).app.state).toBe('development');

    const history = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}/history`,
      headers: headers(),
    });
    const events = (history.json() as { events: { fromState: string; toState: string }[] }).events;
    expect(events[0]?.fromState).toBe('active');
    expect(events[0]?.toState).toBe('development');
  });

  it('refuses a move that does not exist, and one that is not this actor’s', async () => {
    const projectId = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;

    const impossible = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'published', expectedRevision: revision },
    });
    expect(impossible.statusCode).toBe(409);
    expect((impossible.json() as { error: { code: string } }).error.code).toBe(
      'LIFECYCLE_INVALID_TRANSITION',
    );

    // A role is never accepted from the client; the server decides it.
    const forged = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'archived', expectedRevision: revision, role: 'admin' },
    });
    expect(forged.statusCode).toBe(400);
  });

  it('needs a confirmation for a destructive move', async () => {
    const projectId = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;

    const unconfirmed = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'deletion_pending', expectedRevision: revision },
    });
    expect(unconfirmed.statusCode).toBe(400);
    expect(
      (unconfirmed.json() as { error: { fields?: Record<string, string> } }).error.fields,
    ).toEqual({ confirmed: 'must be true' });

    const confirmed = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'deletion_pending', expectedRevision: revision, confirmed: true },
    });
    expect(confirmed.statusCode).toBe(200);
    expect((confirmed.json() as { app: { state: string } }).app.state).toBe('deletion_pending');
  });

  it('rejects a stale revision instead of overwriting a newer change', async () => {
    const projectId = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;
    await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'development', expectedRevision: revision },
    });

    const stale = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'preview', expectedRevision: revision },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe(
      'LIFECYCLE_REVISION_CONFLICT',
    );
  });

  it('answers another account’s project exactly like a missing one', async () => {
    const projectId = await seedApp(app);
    const asOther = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(OTHER),
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/api/apps/prj_does_not_exist',
      headers: headers(OTHER),
    });
    expect(asOther.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(asOther.json()).toEqual(missing.json());

    // And a write is refused the same way, so an id cannot be probed by writing.
    const write = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: headers(OTHER),
      payload: { to: 'archived', expectedRevision: 1 },
    });
    expect(write.statusCode).toBe(404);
  });

  it('validates a settings write and renames the project with it', async () => {
    const projectId = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;

    const invalid = await app.inject({
      method: 'PATCH',
      url: `/api/apps/${projectId}/settings`,
      headers: headers(),
      payload: { settings: { visibility: 'everyone' }, expectedRevision: revision },
    });
    expect(invalid.statusCode).toBe(400);

    const secret = await app.inject({
      method: 'PATCH',
      url: `/api/apps/${projectId}/settings`,
      headers: headers(),
      payload: {
        settings: { metadata: { apiKey: 'sk-live-1234567890' } },
        expectedRevision: revision,
      },
    });
    expect(secret.statusCode).toBe(422);
    // The response names the field, never the value.
    expect(secret.body).not.toContain('sk-live-1234567890');

    const renamed = await app.inject({
      method: 'PATCH',
      url: `/api/apps/${projectId}/settings`,
      headers: headers(),
      payload: {
        settings: {
          name: 'Invoicing Pro',
          description: 'Now with quotes',
          visibility: 'unlisted',
          customDomain: 'app.example.com',
        },
        expectedRevision: revision,
      },
    });
    expect(renamed.statusCode).toBe(200);
    const body = renamed.json() as {
      app: { name: string; settings: { visibility: string; customDomain: string } };
    };
    expect(body.app.name).toBe('Invoicing Pro');
    expect(body.app.settings.visibility).toBe('unlisted');
    expect(body.app.settings.customDomain).toBe('app.example.com');

    // The project itself carries the new name, because that is what the rest of
    // the product reads.
    const project = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}`,
      headers: headers(),
    });
    expect((project.json() as { name: string }).name).toBe('Invoicing Pro');
  });

  it('refuses a deployment honestly when no provider is connected', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/deployments`,
      headers: headers(),
      payload: { environment: 'production' },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'LIFECYCLE_DEPLOYMENT_UNAVAILABLE',
    );

    // The refusal is on the record and the application did not move.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    expect((detail.json() as { app: { state: string } }).app.state).toBe('active');
    const history = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}/history`,
      headers: headers(),
    });
    expect((history.json() as { events: { result: string }[] }).events[0]?.result).toBe('refused');
  });

  it('does not apply a retried transition twice', async () => {
    const projectId = await seedApp(app);
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    const revision = (detail.json() as { app: { revision: number } }).app.revision;
    const payload = { to: 'development', expectedRevision: revision };

    const first = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: { ...headers(), 'idempotency-key': 'retry-1' },
      payload,
    });
    const second = await app.inject({
      method: 'POST',
      url: `/api/apps/${projectId}/lifecycle`,
      headers: { ...headers(), 'idempotency-key': 'retry-1' },
      payload,
    });
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect((second.json() as { app: { revision: number } }).app.revision).toBe(
      (first.json() as { app: { revision: number } }).app.revision,
    );

    const history = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}/history`,
      headers: headers(),
    });
    const transitions = (history.json() as { events: { operation: string }[] }).events.filter(
      (event) => event.operation === 'lifecycle.transition',
    );
    expect(transitions).toHaveLength(1);
  });

  it('leaves the rest of the project routes behaving as they did', async () => {
    const projectId = await seedApp(app);
    const list = await app.inject({ method: 'GET', url: '/api/projects', headers: headers() });
    expect(list.statusCode).toBe(200);
    const archived = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/archive`,
      headers: headers(),
    });
    expect(archived.statusCode).toBe(200);
    // The lifecycle derives `archived` from the project the first time it is read.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    expect((detail.json() as { app: { state: string } }).app.state).toBe('archived');
  });
});
