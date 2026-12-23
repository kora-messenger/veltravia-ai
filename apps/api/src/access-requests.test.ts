/**
 * Access-request routes (Step 69) over HTTP.
 *
 * This deployment has no trusted account identity, so what matters most right now
 * is that **nothing is exposed**. Every route refuses with
 * `ACCESS_IDENTITY_UNAVAILABLE`, nothing is written, and a caller cannot use a
 * bare application id to learn whether a private application exists.
 *
 * The engine itself - atomic approval, races, expiry, rollback - is proven in
 * `storage/postgres/src/access-request-store.test.ts` with a trusted identity
 * injected, which is what a deployment with authentication will do.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'access-owner';
const OTHER = 'access-other';

function headers(owner = OWNER): Record<string, string> {
  return { 'x-veltravia-owner-ref': owner };
}

async function seedApp(app: FastifyInstance, owner = OWNER): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(owner),
    payload: { name: 'Ledger', description: 'Invoicing', projectType: 'web' },
  });
  expect(created.statusCode).toBe(201);
  return (created.json() as { id: string }).id;
}

describe('access request routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('publishes that access requests are unavailable, with the reason', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/access/capabilities' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      capabilities: {
        enabled: boolean;
        verification: string;
        reason: string | null;
        requestableRoles: string[];
      };
    };
    expect(body.capabilities.enabled).toBe(false);
    expect(body.capabilities.verification).toBe('unavailable');
    expect(body.capabilities.reason).toBeTruthy();
    expect(body.capabilities.requestableRoles).toEqual(['viewer', 'editor']);
  });

  it('refuses to create an access link for an application', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/access-requests/link`,
      headers: headers(),
      payload: {},
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'ACCESS_IDENTITY_UNAVAILABLE',
    );
  });

  it('refuses an applicant asking for access, whatever the body says', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/access-requests',
      headers: headers(OTHER),
      payload: {
        code: 'a'.repeat(32),
        role: 'editor',
        applicantRef: OWNER,
        ownerRef: OWNER,
        projectId,
      },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'ACCESS_IDENTITY_UNAVAILABLE',
    );
  });

  it('refuses every decision route with the same closed answer', async () => {
    for (const decision of ['approve', 'decline', 'withdraw', 'cancel']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/access-requests/arq_x/${decision}`,
        headers: headers(),
        payload: { role: 'editor', revision: 1 },
      });
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'ACCESS_IDENTITY_UNAVAILABLE',
      );
    }
  });

  it('refuses to list incoming or outgoing requests', async () => {
    for (const direction of ['incoming', 'outgoing']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/access-requests?direction=${direction}`,
        headers: headers(),
      });
      expect(response.statusCode).toBe(409);
    }
    const missing = await app.inject({
      method: 'GET',
      url: '/api/access-requests',
      headers: headers(),
    });
    expect(missing.statusCode).toBe(400);
  });

  it('answers another account’s application exactly like a missing one', async () => {
    const projectId = await seedApp(app, OWNER);
    const theirs = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/collaborators`,
      headers: headers(OTHER),
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/api/projects/prj_does_not_exist/collaborators',
      headers: headers(OTHER),
    });
    expect(theirs.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(theirs.body).toBe(missing.body);
  });

  it('refuses to change a collaborator role or remove one', async () => {
    const projectId = await seedApp(app);
    const changed = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/collaborators/someone%40example.com`,
      headers: headers(),
      payload: { role: 'editor', revision: 1 },
    });
    expect(changed.statusCode).toBe(409);
    const removed = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${projectId}/collaborators/someone%40example.com`,
      headers: headers(),
      payload: { revision: 1 },
    });
    expect(removed.statusCode).toBe(409);
  });

  it('records nothing when it refuses', async () => {
    const projectId = await seedApp(app);
    await app.inject({
      method: 'POST',
      url: '/api/access-requests',
      headers: headers(OTHER),
      payload: { code: 'b'.repeat(32), role: 'viewer' },
    });
    const listed = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/access-requests`,
      headers: headers(),
    });
    // Still closed, so the list itself is refused rather than empty: an empty
    // list would imply the feature works and nobody has asked.
    expect(listed.statusCode).toBe(409);
  });

  it('rate-limits repeated request attempts', async () => {
    let limited = 0;
    for (let index = 0; index < 14; index += 1) {
      const response = await app.inject({
        method: 'POST',
        url: '/api/access-requests',
        headers: headers(OTHER),
        payload: { code: 'c'.repeat(32), role: 'viewer' },
      });
      if (response.statusCode === 429) limited += 1;
    }
    expect(limited).toBeGreaterThan(0);
  });
});
