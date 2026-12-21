/**
 * Ownership transfer routes (Step 67) over HTTP.
 *
 * This deployment has no trusted account identity, so the tests below assert the
 * thing that matters most about the feature right now: **it is closed**. Every
 * mutating route refuses with `TRANSFER_IDENTITY_UNAVAILABLE`, nothing is
 * recorded, and a caller cannot name themselves the owner of someone else's
 * application to start one.
 *
 * The transfer engine itself, including the atomic move, is proven in
 * `storage/postgres/src/ownership-transfer-store.test.ts` with a trusted identity
 * injected - which is what a deployment with authentication will do.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'transfer-owner';
const OTHER = 'transfer-other';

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

describe('ownership transfer routes', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp();
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('publishes that transfers are unavailable, with the reason', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/ownership/capabilities' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      capabilities: { enabled: boolean; verification: string; reason: string | null };
    };
    expect(body.capabilities.enabled).toBe(false);
    expect(body.capabilities.verification).toBe('unavailable');
    expect(body.capabilities.reason).toMatch(/trusted account identity/i);
  });

  it('refuses to start a transfer while identity cannot be verified', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/transfers`,
      headers: headers(),
      payload: { recipient: 'acct_ada' },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'TRANSFER_IDENTITY_UNAVAILABLE',
    );
    // Nothing was recorded, so there is nothing to accept later.
    const listed = await app.inject({
      method: 'GET',
      url: '/api/transfers',
      headers: headers(),
    });
    expect((listed.json() as { transfers: unknown[] }).transfers).toHaveLength(0);
  });

  it('refuses to answer a transfer it never created', async () => {
    for (const action of ['accept', 'decline', 'cancel']) {
      const response = await app.inject({
        method: 'POST',
        url: `/api/transfers/made-up/${action}`,
        headers: headers(),
        payload: {},
      });
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'TRANSFER_IDENTITY_UNAVAILABLE',
      );
    }
  });

  it('shows the owner their application, eligibility and the closed capability', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/transfers`,
      headers: headers(),
    });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      currentOwnerRef: string;
      eligible: boolean;
      pending: unknown;
      capabilities: { enabled: boolean };
    };
    expect(body.currentOwnerRef).toBe(OWNER);
    expect(body.eligible).toBe(true);
    expect(body.pending).toBeNull();
    expect(body.capabilities.enabled).toBe(false);
  });

  it("answers another account's application exactly like a missing one", async () => {
    const projectId = await seedApp(app, OTHER);
    const read = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/transfers`,
      headers: headers(OWNER),
    });
    const missing = await app.inject({
      method: 'GET',
      url: '/api/projects/project-that-never-existed/transfers',
      headers: headers(OWNER),
    });
    expect(read.statusCode).toBe(404);
    expect(missing.statusCode).toBe(404);
    expect(read.json()).toEqual(missing.json());

    const start = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/transfers`,
      headers: headers(OWNER),
      payload: { recipient: 'acct_ada' },
    });
    expect(start.statusCode).toBe(404);
  });

  it('lists nothing for a caller who has neither sent nor received a transfer', async () => {
    const outgoing = await app.inject({
      method: 'GET',
      url: '/api/transfers',
      headers: headers(),
    });
    const incoming = await app.inject({
      method: 'GET',
      url: '/api/transfers?direction=incoming',
      headers: headers(),
    });
    expect((outgoing.json() as { transfers: unknown[] }).transfers).toHaveLength(0);
    expect((incoming.json() as { transfers: unknown[] }).transfers).toHaveLength(0);
  });

  it('ignores an owner named in the body', async () => {
    const projectId = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/transfers`,
      headers: headers(),
      payload: { recipient: 'acct_ada', fromOwnerRef: OTHER, ownerRef: OTHER },
    });
    // The body cannot reassign who is asking; the refusal is about identity, not
    // about the fields, and no transfer exists afterwards.
    expect(response.statusCode).toBe(409);
    const listed = await app.inject({
      method: 'GET',
      url: '/api/transfers',
      headers: headers(OTHER),
    });
    expect((listed.json() as { transfers: unknown[] }).transfers).toHaveLength(0);
  });
});
