/**
 * The API reference (Step 70).
 *
 * Two read-only routes, and neither can drift from the implementation: both are
 * built from the route inventory the server recorded as it registered, so a
 * route added tomorrow appears without anybody editing a list, and a route
 * removed tomorrow disappears.
 *
 * They are public on purpose - a developer reading the API has no account yet -
 * and they expose nothing private: no secrets, no account data, no database
 * detail. Only paths, methods, declared schemas and the honest availability of
 * each endpoint.
 */

import type { FastifyInstance, FastifyReply } from 'fastify';

import { buildOpenApi, renderReferenceHtml } from '@veltravia/api-docs-core';

import { routesOf } from '../route-inventory.js';

function documentFor(app: FastifyInstance): Record<string, unknown> {
  return buildOpenApi(routesOf(app)).document;
}

export function registerApiDocsRoutes(app: FastifyInstance): void {
  app.get('/api/docs/openapi.json', async (_request, reply: FastifyReply) => {
    try {
      const document = documentFor(app);
      return reply
        .header('cache-control', 'no-store')
        .header('content-type', 'application/json; charset=utf-8')
        .send(JSON.stringify(document));
    } catch {
      return reply.code(500).send({
        error: {
          code: 'API_DOCS_UNAVAILABLE',
          message: 'The API specification could not be built.',
        },
      });
    }
  });

  app.get('/api/docs', async (_request, reply: FastifyReply) => {
    return reply
      .header('cache-control', 'no-store')
      .header('content-type', 'text/html; charset=utf-8')
      .send(renderReferenceHtml());
  });
}
