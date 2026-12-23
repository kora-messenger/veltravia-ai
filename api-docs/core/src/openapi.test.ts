/**
 * The generator's own rules, proved without a server.
 *
 * What these tests are for: the document may not contain an endpoint that was
 * not registered, may not claim a schema a route did not declare, and may not
 * present a closed feature as usable.
 */

import { describe, expect, it } from 'vitest';

import { buildOpenApi } from './openapi.js';
import { renderReferenceHtml } from './reference.js';
import type { RouteRecord } from './types.js';

const ROUTES: RouteRecord[] = [
  { method: 'GET', url: '/health', schema: null },
  { method: 'HEAD', url: '/health', schema: null },
  { method: 'GET', url: '/api/projects/:projectId', schema: null },
  {
    method: 'POST',
    url: '/api/projects',
    schema: {
      summary: 'Create a project',
      body: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      response: { 201: { type: 'object', properties: { id: { type: 'string' } } } },
    },
  },
  { method: 'POST', url: '/api/transfers', schema: null },
  { method: 'GET', url: '/api/transfers/:transferId', schema: null },
  { method: 'POST', url: '/api/coding/runs', schema: null },
];

function built(records: RouteRecord[] = ROUTES) {
  return buildOpenApi(records, { now: new Date('2026-12-23T00:00:00.000Z') });
}

describe('the generated document', () => {
  it('is OpenAPI 3.1 with the product metadata and a relative server', () => {
    const { document } = built();
    expect(document.openapi).toBe('3.1.0');
    const info = document.info as Record<string, unknown>;
    expect(info.title).toBe('Veltravia AI API');
    expect(String(info.description)).toMatch(/not proof of identity/i);
    const servers = document.servers as { url: string }[];
    expect(servers[0]?.url).toBe('/');
    expect(JSON.stringify(servers)).not.toMatch(/https?:\/\//);
  });

  it('documents exactly the registered routes, converting path parameters', () => {
    const { document, operations } = built();
    const paths = document.paths as Record<string, Record<string, unknown>>;
    expect(Object.keys(paths).sort()).toEqual(
      [
        '/api/coding/runs',
        '/api/projects',
        '/api/projects/{projectId}',
        '/api/transfers',
        '/api/transfers/{transferId}',
        '/health',
      ].sort(),
    );
    expect(paths['/api/projects']?.post).toBeDefined();
    expect(paths['/api/projects']?.get).toBeUndefined();
    const parameters = (
      paths['/api/projects/{projectId}']?.get as {
        parameters: { name: string; in: string; required: boolean }[];
      }
    ).parameters;
    expect(parameters).toEqual([
      { name: 'projectId', in: 'path', required: true, schema: { type: 'string' } },
    ]);
    expect(operations).toHaveLength(6);
  });

  it('leaves HEAD and OPTIONS out, and never invents a method', () => {
    const { operations } = built();
    expect(operations.some((operation) => operation.method === 'HEAD')).toBe(false);
    expect(
      operations.every((operation) =>
        ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(operation.method),
      ),
    ).toBe(true);
  });

  it('keeps a declared body and response, and says so when there is none', () => {
    const { document } = built();
    const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
    const create = paths['/api/projects']?.post as Record<string, unknown>;
    expect(create['x-veltravia-schema']).toBe('declared');
    expect((create.requestBody as { required: boolean }).required).toBe(true);
    const responses = create.responses as Record<string, unknown>;
    expect(responses['201']).toBeDefined();
    expect(responses['2XX']).toBeUndefined();

    const health = paths['/health']?.get as Record<string, unknown>;
    expect(health['x-veltravia-schema']).toBe('undeclared');
    expect(health.requestBody).toBeUndefined();
    const healthResponses = health.responses as Record<string, { description: string }>;
    expect(healthResponses['2XX']?.description).toMatch(/declares no response schema/);
    expect(String(health.description as string)).toMatch(/declares no schema/);
  });

  it('marks a closed feature unavailable with the code it really returns', () => {
    const { document, operations } = built();
    const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
    const transfer = paths['/api/transfers']?.post as Record<string, unknown>;
    expect(transfer['x-veltravia-availability']).toBe('unavailable');
    const conflict = (transfer.responses as Record<string, { description: string }>)['409'];
    expect(conflict?.description).toMatch(/TRANSFER_IDENTITY_UNAVAILABLE/);
    // A read of the same feature is not closed, because it answers.
    expect(
      (paths['/api/transfers/{transferId}']?.get as Record<string, unknown>)[
        'x-veltravia-availability'
      ],
    ).toBe('operational');
    expect(operations.filter((operation) => operation.availability === 'unavailable')).toHaveLength(
      1,
    );
  });

  it('marks a simulated area and keeps the counts it publishes honest', () => {
    const { document } = built();
    const summary = document['x-veltravia-availability-summary'] as Record<string, number>;
    expect(summary.operational).toBe(4);
    expect(summary.unavailable).toBe(1);
    expect(summary.simulated).toBe(1);
    const paths = document.paths as Record<string, Record<string, Record<string, unknown>>>;
    expect(
      (paths['/api/coding/runs']?.post as Record<string, unknown>)['x-veltravia-availability'],
    ).toBe('simulated');
  });

  it('reports a route no category claims instead of hiding it', () => {
    const { uncategorisedRoutes } = built([
      { method: 'GET', url: '/api/nowhere/at/all', schema: null },
    ]);
    expect(uncategorisedRoutes).toEqual(['GET /api/nowhere/at/all']);
  });

  it('carries no credential, no auth header requirement and no host', () => {
    const text = JSON.stringify(built().document);
    expect(text).not.toMatch(/Bearer\s/);
    expect(text).not.toMatch(/sk-[A-Za-z0-9]/);
    expect(text).not.toMatch(/"authorization"/i);
    expect(text).not.toMatch(/localhost|127\.0\.0\.1/);
    expect(text).toMatch(/x-veltravia-owner-ref/);
  });

  it('publishes the limitations rather than implying the API is production-ready', () => {
    const limitations = built().document['x-veltravia-limitations'] as string[];
    expect(limitations.join(' ')).toMatch(/No authentication is enforced/);
    expect(limitations.join(' ')).toMatch(/closed in this deployment/);
    expect(limitations.join(' ')).toMatch(/scripted stand-ins/);
  });
});

describe('the reference page', () => {
  it('is a self-contained document with no external dependency', () => {
    const html = renderReferenceHtml();
    expect(html.startsWith('<!doctype html>')).toBe(true);
    expect(html).toMatch(/<meta name="viewport"/);
    expect(html).not.toMatch(/https?:\/\/[^"'\s]*\.(js|css)/);
    expect(html).not.toMatch(/cdn\./i);
    expect(html).toMatch(/x-veltravia-owner-ref/);
  });

  it('offers search, a method filter and a category filter', () => {
    const html = renderReferenceHtml();
    expect(html).toMatch(/id="q"/);
    expect(html).toMatch(/id="method"/);
    expect(html).toMatch(/id="tag"/);
    expect(html).toMatch(/id="copy"/);
    expect(html).toMatch(/new URL\('openapi\.json',document\.baseURI\)/);
  });

  it('says when the specification could not be loaded instead of showing an empty page', () => {
    expect(renderReferenceHtml()).toMatch(/could not be loaded/);
  });
});
