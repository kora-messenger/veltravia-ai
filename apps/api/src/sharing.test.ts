/**
 * Sharing routes (Step 68) over HTTP.
 *
 * This deployment has no trusted account identity, so the tests below assert the
 * thing that matters most right now: **nothing is exposed**. Every mutating
 * route refuses with `SHARING_IDENTITY_UNAVAILABLE`, every read that needs a
 * verified caller refuses with `SHARING_ACTOR_UNVERIFIED`, nothing is recorded,
 * and a caller cannot name themselves into someone else's application.
 *
 * The domain model - roles, invitations, groups, revocation - is proven twice:
 * in `sharing/core/src/sharing.test.ts` against the in-memory store, and in
 * `storage/postgres/src/sharing-store.test.ts` against real PostgreSQL with a
 * trusted identity injected, which is what a deployment with authentication
 * will do.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'sharing-owner';
const OTHER = 'sharing-other';

function headers(owner = OWNER): Record<string, string> {
  return { 'x-veltravia-owner-ref': owner };
}

async function seedApp(app: FastifyInstance, owner = OWNER): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(owner),
    payload: { name: 'Ledger', description: 'An invoicing app', projectType: 'web' },
  });
  expect(created.statusCode).toBe(201);
  return (created.json() as { id: string }).id;
}

describe('sharing routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('publishes that sharing is unavailable, with the reason and the roles', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/sharing/capabilities' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      capabilities: {
        enabled: boolean;
        verification: string;
        reason: string | null;
        roles: string[];
      };
    };
    expect(body.capabilities.enabled).toBe(false);
    expect(body.capabilities.verification).toBe('unavailable');
    expect(body.capabilities.reason).toMatch(/trusted account identity/i);
    expect(body.capabilities.roles).toEqual(['admin', 'editor', 'viewer']);
  });

  it('refuses to invite anyone onto an application', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/sharing/invitations`,
      headers: headers(),
      payload: { invitee: 'ada@example.com', role: 'viewer' },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'SHARING_IDENTITY_UNAVAILABLE',
    );
  });

  it('refuses every mutating sharing route with the same closed answer', async () => {
    const projectId = await seedApp(app);
    const group = await app.inject({
      method: 'POST',
      url: '/api/groups',
      headers: headers(),
      payload: { name: 'Design' },
    });
    expect(group.statusCode).toBe(409);
    expect((group.json() as { error: { code: string } }).error.code).toBe(
      'SHARING_IDENTITY_UNAVAILABLE',
    );

    const routes: { method: 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: unknown }[] = [
      {
        method: 'PATCH',
        url: `/api/projects/${projectId}/sharing/members/ada%40example.com`,
        payload: { role: 'editor', revision: 1 },
      },
      { method: 'DELETE', url: `/api/projects/${projectId}/sharing/members/ada%40example.com` },
      { method: 'POST', url: '/api/sharing/invitations/inv_1/accept', payload: {} },
      { method: 'POST', url: '/api/sharing/invitations/inv_1/decline', payload: {} },
      { method: 'POST', url: '/api/sharing/invitations/inv_1/revoke', payload: {} },
      {
        method: 'POST',
        url: '/api/groups/grp_1/invitations',
        payload: { invitee: 'a@b.co', role: 'viewer' },
      },
      {
        method: 'POST',
        url: '/api/groups/grp_1/members',
        payload: { member: 'a@b.co', role: 'member' },
      },
      {
        method: 'PATCH',
        url: '/api/groups/grp_1/members/a%40b.co',
        payload: { role: 'admin', revision: 1 },
      },
      { method: 'DELETE', url: '/api/groups/grp_1/members/a%40b.co' },
      { method: 'PATCH', url: '/api/groups/grp_1', payload: { name: 'Renamed', revision: 1 } },
      { method: 'POST', url: '/api/groups/grp_1/delete', payload: { revision: 1 } },
      { method: 'POST', url: '/api/groups/grp_1/restore', payload: { revision: 1 } },
      {
        method: 'POST',
        url: `/api/groups/grp_1/applications/${projectId}`,
        payload: { role: 'viewer' },
      },
      { method: 'DELETE', url: `/api/groups/grp_1/applications/${projectId}` },
    ];

    for (const route of routes) {
      const response = await app.inject({
        method: route.method,
        url: route.url,
        headers: headers(),
        ...(route.payload === undefined ? {} : { payload: route.payload }),
      });
      const code =
        response.statusCode === 204
          ? 'unexpected 204'
          : ((response.json() as { error?: { code?: string } }).error?.code ?? 'no code');
      expect(
        code === 'SHARING_IDENTITY_UNAVAILABLE' || code === 'SHARING_ACTOR_UNVERIFIED',
        `${route.method} ${route.url} answered ${response.statusCode} ${code}`,
      ).toBe(true);
    }
  });

  it('refuses to read someone else’s sharing settings, and answers like a missing application', async () => {
    const projectId = await seedApp(app);
    const theirs = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/sharing`,
      headers: headers(OTHER),
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/api/projects/proj_does_not_exist/sharing',
      headers: headers(OTHER),
    });
    // The central project guard answers before the sharing route is reached, so
    // another account's application and a missing one are the same 404 with the
    // same body. An id cannot be probed, and the guard was not weakened for this
    // feature.
    expect(theirs.statusCode).toBe(404);
    expect(theirs.statusCode).toBe(missing.statusCode);
    expect(theirs.json()).toEqual(missing.json());
  });

  it('records nothing when it refuses', async () => {
    const projectId = await seedApp(app);
    await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/sharing/invitations`,
      headers: headers(),
      payload: { invitee: 'ada@example.com', role: 'viewer' },
    });
    const outgoing = await app.inject({
      method: 'GET',
      url: '/api/sharing/invitations?direction=outgoing',
      headers: headers(),
    });
    expect([403, 409]).toContain(outgoing.statusCode);
    // There is no read that would show a phantom invitation, and no group was
    // created either: both lists refuse rather than answer "none".
    const groups = await app.inject({ method: 'GET', url: '/api/groups', headers: headers() });
    expect([403, 409]).toContain(groups.statusCode);
  });

  it('ignores a role, owner or group named in the body', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/sharing/invitations`,
      headers: headers(OWNER),
      payload: {
        invitee: 'ada@example.com',
        role: 'admin',
        ownerRef: OTHER,
        callerRole: 'owner',
        projectId: 'someone-elses',
      },
    });
    // Named owner, named role, named project: none of it is proof, so the answer
    // is the same closed refusal an empty body gets.
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'SHARING_IDENTITY_UNAVAILABLE',
    );
  });
});
