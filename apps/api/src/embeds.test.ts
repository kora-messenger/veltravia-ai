/**
 * Embed routes over HTTP (Step 71).
 *
 * What matters most in this deployment is that **nothing is exposed**: every
 * owner-facing call refuses with `EMBED_IDENTITY_UNAVAILABLE` before it reads a
 * row, so a development header cannot mint an embed. The public document is
 * tested for the two things a browser relies on: an ancestor list it can enforce,
 * and no X-Frame-Options contradicting it. Ordinary pages keep DENY.
 */
import { afterEach, describe, expect, it } from 'vitest';

import Fastify from 'fastify';

import { EmbedError } from '@veltravia/embed-core';

import { registerEmbedRoutes } from './routes/embeds.js';
import { buildApp } from './server.js';

const apps: ReturnType<typeof buildApp>[] = [];

function make() {
  const app = buildApp();
  apps.push(app);
  return app;
}

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

const OWNER_HEADER = { 'x-veltravia-owner-ref': 'owner:test' };

describe('embed routes', () => {
  it('publishes that embedding is closed, with the reason', async () => {
    const response = await make().inject({ method: 'GET', url: '/api/embed/capabilities' });
    expect(response.statusCode).toBe(200);
    const capabilities = response.json().capabilities as {
      enabled: boolean;
      reason: string;
      verification: string;
    };
    expect(capabilities.enabled).toBe(false);
    expect(capabilities.verification).toBe('unavailable');
    expect(capabilities.reason).toContain('trusted account identity');
  });

  it('refuses every owner call, even with the development header', async () => {
    const app = make();
    // Project-scoped routes answer through the existing project guard first, which
    // refuses an application this caller does not own with the same 404 as a
    // missing one - so an id cannot be probed for existence.
    for (const call of [
      { method: 'GET' as const, url: '/api/projects/prj_1/embeds' },
      {
        method: 'POST' as const,
        url: '/api/projects/prj_1/embeds',
        payload: { name: 'x', origins: ['https://a.com'] },
      },
    ]) {
      const guarded = await app.inject({ ...call, headers: OWNER_HEADER });
      expect(guarded.statusCode).toBe(404);
    }

    const calls = [
      { method: 'GET' as const, url: '/api/embeds/emb_1' },
      {
        method: 'PATCH' as const,
        url: '/api/embeds/emb_1',
        payload: { revision: 1, origins: ['https://a.com'] },
      },
      { method: 'POST' as const, url: '/api/embeds/emb_1/revoke', payload: { revision: 1 } },
      { method: 'POST' as const, url: '/api/embeds/emb_1/activate', payload: { revision: 1 } },
      { method: 'GET' as const, url: '/api/embeds/emb_1/history' },
    ];
    for (const call of calls) {
      const response = await app.inject({ ...call, headers: OWNER_HEADER });
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'EMBED_IDENTITY_UNAVAILABLE',
      );
    }
  });

  it('answers an unknown transition as a missing action, not a failure', async () => {
    const response = await make().inject({
      method: 'POST',
      url: '/api/embeds/emb_1/promote',
      headers: OWNER_HEADER,
      payload: { revision: 1 },
    });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe('EMBED_NOT_FOUND');
  });

  it('serves an unknown token as not found with a frame policy that allows nobody', async () => {
    const response = await make().inject({ method: 'GET', url: '/embed/not-a-real-token' });
    expect(response.statusCode).toBe(404);
    expect(response.headers['content-type']).toContain('text/html');
    expect(String(response.headers['content-security-policy'])).toContain("frame-ancestors 'none'");
    expect(response.headers['x-frame-options']).toBeUndefined();
    expect(response.headers['x-robots-tag']).toContain('noindex');
    expect(response.body).toContain('This embed is not available');
  });

  it('never puts an owner reference, account or source into the embed document', async () => {
    const response = await make().inject({ method: 'GET', url: '/embed/not-a-real-token' });
    expect(response.body).not.toContain('owner');
    expect(response.body).not.toContain('x-veltravia');
    expect(response.body.toLowerCase()).not.toContain('token');
  });

  it('keeps the blanket frame refusal on ordinary pages and on the API', async () => {
    const app = make();
    for (const url of ['/health', '/api/docs', '/api/embed/capabilities']) {
      const response = await app.inject({ method: 'GET', url });
      expect(response.headers['x-frame-options']).toBe('DENY');
    }
  });

  it('reports a missing public embed host as 503 instead of inventing a URL', async () => {
    // The identity gate is not what is being tested here, so the route is mounted
    // with a manager that reaches the public-URL refusal.
    const app = Fastify();
    registerEmbedRoutes(app, {
      embeds: {
        manager: {
          async createEmbed() {
            throw new EmbedError(
              'EMBED_PUBLIC_URL_UNAVAILABLE',
              'No public embed host is configured for this deployment.',
            );
          },
        },
        proofFor: () => ({}),
      } as never,
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/projects/prj_1/embeds',
      payload: { name: 'Website', origins: ['https://example.com'] },
    });
    expect(response.statusCode).toBe(503);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'EMBED_PUBLIC_URL_UNAVAILABLE',
    );
    await app.close();
  });

  it('tells the caller the embed host is unconfigured, without naming a domain', async () => {
    const response = await make().inject({ method: 'GET', url: '/api/embed/capabilities' });
    const capabilities = response.json().capabilities as { publicUrlConfigured: boolean };
    expect(capabilities.publicUrlConfigured).toBe(false);
    expect(response.body).not.toContain('veltraviaai.com');
  });

  it('is discovered by the Step 70 documentation generator', async () => {
    const app = make();
    const spec = await app.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    const document = JSON.parse(spec.body) as { paths: Record<string, Record<string, unknown>> };
    expect(document.paths['/embed/{token}']?.get).toBeDefined();
    expect(document.paths['/api/embeds/{embedId}']?.get).toBeDefined();
    expect(document.paths['/api/projects/{projectId}/embeds']?.post).toBeDefined();
  });
});
