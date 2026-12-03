/**
 * Application lifecycle routes (Step 63).
 *
 * Surface, all scoped to `:projectId` so the existing ownership guard
 * (`project-access.ts`) covers every one of them: a project that is not the
 * caller's answers exactly like one that does not exist.
 *
 *   GET    /api/apps                       list, search, filter, sort
 *   GET    /api/apps/:projectId            one application: state, settings, actions
 *   PATCH  /api/apps/:projectId/settings   validated settings write
 *   POST   /api/apps/:projectId/lifecycle  one state transition
 *   GET    /api/apps/:projectId/history    the audit trail
 *   GET    /api/apps/:projectId/deployments
 *   POST   /api/apps/:projectId/deployments
 *
 * Two rules the code below keeps visible:
 *  - The actor is the caller's owner ref resolved server-side. A body cannot
 *    name who is acting, and a role is never accepted from the client.
 *  - A deployment is refused with a named reason when no provider is connected.
 *    Nothing here reports a deployment it did not start.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  APP_LIFECYCLE_STATES,
  APP_ENVIRONMENTS,
  isAppLifecycleError,
  type AppLifecycleState,
  type AppSort,
} from '@veltravia/app-lifecycle-core';
import type { ProjectEngine } from '@veltravia/project-core';

import { resolveCallerOwnerRef } from '../project-access.js';
import type { AppLifecycleService } from '../app-lifecycle-service.js';

const STATUS: Record<string, number> = {
  LIFECYCLE_INVALID_REQUEST: 400,
  LIFECYCLE_SETTINGS_INVALID: 400,
  LIFECYCLE_SECRET_REJECTED: 422,
  LIFECYCLE_FORBIDDEN_ROLE: 403,
  LIFECYCLE_NOT_FOUND: 404,
  LIFECYCLE_INVALID_TRANSITION: 409,
  LIFECYCLE_REVISION_CONFLICT: 409,
  LIFECYCLE_DEPLOYMENT_STATE_INVALID: 409,
  LIFECYCLE_DEPLOYMENT_UNAVAILABLE: 409,
  LIFECYCLE_LIMIT_REACHED: 429,
};

function failure(error: unknown): { status: number; body: Record<string, unknown> } {
  if (isAppLifecycleError(error)) {
    return {
      status: STATUS[error.code] ?? 500,
      body: { error: error.toJSON() },
    };
  }
  // Internal failures are never echoed: a database message is not the caller's
  // business, and it can name a table or a constraint.
  return { status: 500, body: { error: { code: 'INTERNAL', message: 'unexpected failure' } } };
}

function idempotencyKey(request: FastifyRequest): string | undefined {
  const raw = request.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > 128 ? undefined : trimmed;
}

function sendError(reply: FastifyReply, error: unknown) {
  const { status, body } = failure(error);
  return reply.code(status).send(body);
}

const lifecycleStateSchema = { type: 'string', enum: [...APP_LIFECYCLE_STATES] };

const listQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    search: { type: 'string', maxLength: 128 },
    state: {
      anyOf: [
        lifecycleStateSchema,
        { type: 'array', items: lifecycleStateSchema, maxItems: APP_LIFECYCLE_STATES.length },
      ],
    },
    sort: { type: 'string', enum: ['created', 'activity', 'name'] },
    direction: { type: 'string', enum: ['asc', 'desc'] },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
  },
};

const transitionBodySchema = {
  type: 'object',
  required: ['to', 'expectedRevision'],
  additionalProperties: false,
  properties: {
    to: lifecycleStateSchema,
    expectedRevision: { type: 'integer', minimum: 1 },
    reason: { type: 'string', maxLength: 500 },
    confirmed: { type: 'boolean' },
  },
};

const settingsBodySchema = {
  type: 'object',
  required: ['settings', 'expectedRevision'],
  additionalProperties: false,
  properties: {
    settings: { type: 'object', additionalProperties: true },
    expectedRevision: { type: 'integer', minimum: 1 },
  },
};

const deploymentBodySchema = {
  type: 'object',
  required: ['environment'],
  additionalProperties: false,
  properties: {
    environment: { type: 'string', enum: [...APP_ENVIRONMENTS] },
    version: { type: 'string', maxLength: 128 },
  },
};

export interface AppLifecycleRouteOptions {
  readonly lifecycle: AppLifecycleService;
  readonly projectEngine: ProjectEngine;
}

export function registerAppLifecycleRoutes(
  app: FastifyInstance,
  options: AppLifecycleRouteOptions,
): void {
  const { lifecycle, projectEngine } = options;

  /** The caller, and the role it holds on this project - both server-side. */
  const actorFor = async (
    request: FastifyRequest,
    projectId: string,
  ): Promise<{ ownerRef: string; role: 'owner' | 'admin' | 'member' }> => {
    const ownerRef = resolveCallerOwnerRef(request);
    const project = await projectEngine.projects.getProject(projectId);
    // A caller is never `system`: that role belongs to the platform reporting a
    // deployment outcome, and it is never handed out here.
    const role = lifecycle.roleFor(ownerRef, project.ownerRef);
    return { ownerRef, role: role === 'system' ? 'member' : role };
  };

  app.get('/api/apps', { schema: { querystring: listQuerySchema } }, async (request, reply) => {
    try {
      const query = request.query as {
        search?: string;
        state?: AppLifecycleState | AppLifecycleState[];
        sort?: AppSort;
        direction?: 'asc' | 'desc';
        limit?: number;
      };
      const states =
        query.state === undefined
          ? undefined
          : Array.isArray(query.state)
            ? query.state
            : [query.state];
      const apps = await lifecycle.apps.list({
        ownerRef: resolveCallerOwnerRef(request),
        ...(query.search === undefined ? {} : { search: query.search }),
        ...(states === undefined ? {} : { states }),
        ...(query.sort === undefined ? {} : { sort: query.sort }),
        ...(query.direction === undefined ? {} : { direction: query.direction }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
      });
      return reply.send({
        apps,
        // Said plainly: this deployment enforces no application ceiling.
        limits:
          lifecycle.applicationCeiling === null ? null : { maxApps: lifecycle.applicationCeiling },
        deploymentProvider: lifecycle.deploymentProvider,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/apps/:projectId', async (request, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      const { ownerRef } = await actorFor(request, projectId);
      const detail = await lifecycle.apps.get(projectId, ownerRef);
      return reply.send({
        app: detail,
        deploymentProvider: lifecycle.deploymentProvider,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.patch(
    '/api/apps/:projectId/settings',
    { schema: { body: settingsBodySchema } },
    async (request, reply) => {
      try {
        const { projectId } = request.params as { projectId: string };
        const { ownerRef, role } = await actorFor(request, projectId);
        const body = request.body as {
          settings: Record<string, unknown>;
          expectedRevision: number;
        };
        const detail = await lifecycle.apps.updateSettings({
          projectId,
          actor: ownerRef,
          role,
          patch: body.settings,
          expectedRevision: body.expectedRevision,
          ...(idempotencyKey(request) === undefined
            ? {}
            : { idempotencyKey: idempotencyKey(request) as string }),
        });
        return reply.send({ app: detail });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post(
    '/api/apps/:projectId/lifecycle',
    { schema: { body: transitionBodySchema } },
    async (request, reply) => {
      try {
        const { projectId } = request.params as { projectId: string };
        const { ownerRef, role } = await actorFor(request, projectId);
        const body = request.body as {
          to: AppLifecycleState;
          expectedRevision: number;
          reason?: string;
          confirmed?: boolean;
        };
        const key = idempotencyKey(request);
        const detail = await lifecycle.apps.transition({
          projectId,
          actor: ownerRef,
          role,
          to: body.to,
          expectedRevision: body.expectedRevision,
          ...(body.reason === undefined ? {} : { reason: body.reason }),
          ...(body.confirmed === undefined ? {} : { confirmed: body.confirmed }),
          ...(key === undefined ? {} : { idempotencyKey: key }),
        });
        return reply.send({ app: detail });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.get('/api/apps/:projectId/history', async (request, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { limit?: number };
      const { ownerRef } = await actorFor(request, projectId);
      // The read goes through the manager so the ownership check is the same one
      // every write uses.
      await lifecycle.apps.get(projectId, ownerRef);
      const events = await lifecycle.apps.history(projectId, query.limit ?? 25);
      return reply.send({ events });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/apps/:projectId/deployments', async (request, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      const query = request.query as { limit?: number };
      const { ownerRef } = await actorFor(request, projectId);
      await lifecycle.apps.get(projectId, ownerRef);
      return reply.send({
        deployments: await lifecycle.apps.deployments(projectId, query.limit ?? 10),
        provider: lifecycle.deploymentProvider,
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post(
    '/api/apps/:projectId/deployments',
    { schema: { body: deploymentBodySchema } },
    async (request, reply) => {
      try {
        const { projectId } = request.params as { projectId: string };
        const { ownerRef, role } = await actorFor(request, projectId);
        const body = request.body as {
          environment: 'development' | 'preview' | 'production';
          version?: string;
        };
        const key = idempotencyKey(request);
        const deployment = await lifecycle.apps.requestDeployment({
          projectId,
          actor: ownerRef,
          role,
          environment: body.environment,
          ...(body.version === undefined ? {} : { version: body.version }),
          ...(key === undefined ? {} : { idempotencyKey: key }),
        });
        return reply.code(202).send({ deployment });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );
}
