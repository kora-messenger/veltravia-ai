/**
 * The route inventory (Step 70).
 *
 * Documentation that is maintained by hand drifts from the routes it describes.
 * This records every route as Fastify registers it - method, path and schema -
 * so the OpenAPI document is derived from the real registration rather than from
 * a list somebody remembered to update. It changes nothing about a request: the
 * hook only observes.
 */

import type { FastifyInstance } from 'fastify';

export interface RouteRecord {
  readonly method: string;
  readonly url: string;
  readonly schema: unknown;
}

const inventories = new WeakMap<object, RouteRecord[]>();

/** Starts recording. Call once, before any route is registered. */
export function recordRoutes(app: FastifyInstance): void {
  const routes: RouteRecord[] = [];
  inventories.set(app, routes);
  app.addHook('onRoute', (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    for (const method of methods) {
      routes.push({
        method: method.toUpperCase(),
        url: route.url,
        schema: route.schema ?? null,
      });
    }
  });
}

/** Every route registered on this instance so far. */
export function routesOf(app: FastifyInstance): readonly RouteRecord[] {
  return inventories.get(app) ?? [];
}
