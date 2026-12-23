/**
 * The API reference, against the real server (Step 70).
 *
 * The test that matters most is parity: the document and the routes the server
 * actually registered must name the same endpoints. That is what makes this
 * documentation different from a hand-written list - it cannot drift, and it
 * cannot promise an endpoint that was never wired.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';
import SwaggerParser from '@apidevtools/swagger-parser';

import { buildApp } from './server.js';
import { routesOf } from './route-inventory.js';

interface Operation {
  tags?: string[];
  summary?: string;
  description?: string;
  responses?: Record<string, { description?: string }>;
  parameters?: { name: string; in: string }[];
  'x-veltravia-availability'?: string;
  'x-veltravia-schema'?: string;
}

interface Document {
  openapi: string;
  info: { title: string; version: string; description: string };
  servers: { url: string }[];
  paths: Record<string, Record<string, Operation>>;
  tags: { name: string; description: string }[];
  components: { schemas: Record<string, unknown> };
  'x-veltravia-availability-summary': Record<string, number>;
  'x-veltravia-limitations': string[];
}

function documented(document: Document): Set<string> {
  const keys = new Set<string>();
  for (const [path, methods] of Object.entries(document.paths)) {
    for (const method of Object.keys(methods)) keys.add(`${method.toUpperCase()} ${path}`);
  }
  return keys;
}

describe('API documentation routes', () => {
  let app: FastifyInstance;
  let document: Document;
  let page: string;

  beforeAll(async () => {
    app = buildApp();
    await app.ready();
    const spec = await app.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    expect(spec.statusCode).toBe(200);
    document = JSON.parse(spec.body) as Document;
    const html = await app.inject({ method: 'GET', url: '/api/docs' });
    expect(html.statusCode).toBe(200);
    page = html.body;
  }, 30_000);

  afterAll(async () => {
    await app.close();
  });

  it('serves a document that validates as OpenAPI 3.1', async () => {
    expect(document.openapi).toBe('3.1.0');
    expect(document.info.title).toBe('Veltravia AI API');
    await SwaggerParser.validate(document as never);
  });

  it('documents exactly the routes the server registered', () => {
    const registered = new Set<string>();
    for (const route of routesOf(app)) {
      if (route.method === 'HEAD' || route.method === 'OPTIONS') continue;
      const path = route.url
        .split('/')
        .map((segment) => {
          if (segment.startsWith(':')) return `{${segment.slice(1)}}`;
          if (segment === '*') return '{wildcard}';
          return segment;
        })
        .join('/');
      registered.add(`${route.method} ${path}`);
    }
    const written = documented(document);
    const missing = [...registered].filter((key) => !written.has(key));
    const invented = [...written].filter((key) => !registered.has(key));
    expect(missing).toEqual([]);
    expect(invented).toEqual([]);
    expect(written.size).toBeGreaterThan(400);
  });

  it('gives every operation a category, a summary and a response', () => {
    const tags = new Set(document.tags.map((tag) => tag.name));
    for (const [path, methods] of Object.entries(document.paths)) {
      for (const [method, operation] of Object.entries(methods)) {
        const where = `${method} ${path}`;
        expect(operation.tags?.length, where).toBe(1);
        expect(tags.has(operation.tags?.[0] ?? ''), where).toBe(true);
        expect((operation.summary ?? '').length, where).toBeGreaterThan(0);
        expect(Object.keys(operation.responses ?? {}).length, where).toBeGreaterThan(0);
        expect(['declared', 'undeclared']).toContain(operation['x-veltravia-schema']);
      }
    }
    expect(document.paths['/api/projects/{projectId}']?.get).toBeDefined();
  });

  it('marks the closed features unavailable, with the code they really return', async () => {
    // Starting a transfer is scoped to the application; listing them is not.
    const transfer = document.paths['/api/projects/{projectId}/transfers']?.post;
    expect(transfer?.['x-veltravia-availability']).toBe('unavailable');
    expect(transfer?.responses?.['409']?.description).toMatch(/TRANSFER_IDENTITY_UNAVAILABLE/);
    expect(document.paths['/api/transfers']?.get?.['x-veltravia-availability']).toBe('operational');

    const sharing = document.paths['/api/groups']?.post;
    expect(sharing?.['x-veltravia-availability']).toBe('unavailable');
    expect(sharing?.responses?.['409']?.description).toMatch(/SHARING_IDENTITY_UNAVAILABLE/);

    const access = document.paths['/api/access-requests']?.post;
    expect(access?.['x-veltravia-availability']).toBe('unavailable');
    expect(access?.responses?.['409']?.description).toMatch(/ACCESS_IDENTITY_UNAVAILABLE/);

    // The refusal the documentation names is the refusal the server returns. This
    // route names no application, so the answer is the identity refusal itself and
    // not the project guard's 404.
    const refused = await app.inject({
      method: 'POST',
      url: '/api/access-requests',
      headers: { 'x-veltravia-owner-ref': 'docs-owner' },
      payload: { code: 'abcd1234', role: 'viewer' },
    });
    expect(refused.statusCode).toBe(409);
    const body = refused.json() as { error?: { code?: string; message?: string } };
    expect(body.error?.code).toBe('ACCESS_IDENTITY_UNAVAILABLE');
    expect(typeof body.error?.message).toBe('string');
    expect(Object.keys(body)).toEqual(['error']);
    expect(Object.keys(body.error ?? {}).sort()).toEqual(['code', 'message']);
  });

  it('documents the error envelope the server actually sends', () => {
    const schema = document.components.schemas.ApiError as {
      required: string[];
      properties: { error: { required: string[] } };
    };
    expect(schema.required).toEqual(['error']);
    expect(schema.properties.error.required.sort()).toEqual(['code', 'message']);
    const responses = document.paths['/api/projects/{projectId}']?.get?.responses ?? {};
    expect(responses['404']?.description).toMatch(/belongs to another account/);
  });

  it('is public, read-only and exposes no credential or host', async () => {
    // No owner header at all: a developer reading the API has no account yet.
    const spec = await app.inject({ method: 'GET', url: '/api/docs/openapi.json' });
    expect(spec.statusCode).toBe(200);
    const text = spec.body;
    expect(text).not.toMatch(/Bearer\s/);
    expect(text).not.toMatch(/sk-[A-Za-z0-9]{8}/);
    expect(text).not.toMatch(/password["']?\s*[:=]\s*["'][^"']+/i);
    expect(text).not.toMatch(/postgres(ql)?:\/\//);
    expect(document.servers.every((server) => server.url.startsWith('/'))).toBe(true);
    // The documentation routes cannot be written to.
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE'] as const) {
      const attempt = await app.inject({ method, url: '/api/docs', payload: {} });
      expect(attempt.statusCode).toBe(404);
    }
  });

  it('serves a standalone reference page that needs no application build', () => {
    expect(page).toMatch(/<meta name="viewport"/);
    expect(page).toMatch(/id="q"/);
    expect(page).toMatch(/id="method"/);
    expect(page).toMatch(/id="tag"/);
    expect(page).toMatch(/openapi\.json/);
    expect(page).not.toMatch(/<script src=/);
    expect(page).not.toMatch(/cdn\./i);
    expect(page).toMatch(/x-veltravia-owner-ref/);
    expect(page).toMatch(/No authentication is enforced/);
  });

  it('publishes counts that match the document and the limitations it cannot hide', () => {
    const counts = document['x-veltravia-availability-summary'];
    const operations = Object.values(document.paths).flatMap((methods) => Object.values(methods));
    expect(counts.operational).toBe(
      operations.filter((operation) => operation['x-veltravia-availability'] === 'operational')
        .length,
    );
    expect(counts.unavailable).toBe(
      operations.filter((operation) => operation['x-veltravia-availability'] === 'unavailable')
        .length,
    );
    expect(counts.simulated).toBeGreaterThan(0);
    expect(document['x-veltravia-limitations'].join(' ')).toMatch(
      /No payment provider credential is configured/,
    );
  });
});
