/**
 * App Trash & Recovery routes (Step 64).
 *
 *   GET    /api/trash                    the caller's Trash: search, filter, sort
 *   GET    /api/trash/retention          the policy this deployment runs with
 *   GET    /api/trash/:entryId           one entry: countdown, actions, history
 *   POST   /api/trash/:entryId/restore   bring an application back
 *   POST   /api/trash/:entryId/purge     delete it permanently
 *   POST   /api/trash/sweep              purge what is due, for this account
 *
 * Three rules the code keeps visible:
 *
 *  - **The actor is resolved server-side.** No body names who is acting and no body
 *    carries a role; both come from the caller's own session and the project's
 *    owner, exactly as the lifecycle routes do it.
 *  - **Another account's entry answers 404**, the same as one that does not exist,
 *    so ids cannot be probed.
 *  - **Nothing is claimed that did not happen.** A restore that failed says so, and
 *    a purge reports which resources it could not clean up instead of implying a
 *    complete deletion.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TRASH_STATUSES,
  isAppLifecycleError,
  type TrashSort,
  type TrashStatus,
} from '@veltravia/app-lifecycle-core';
import type { ProjectEngine } from '@veltravia/project-core';

import { resolveCallerOwnerRef } from '../project-access.js';
import type { AppLifecycleService } from '../app-lifecycle-service.js';

const STATUS: Record<string, number> = {
  TRASH_NOT_FOUND: 404,
  TRASH_NOT_IN_TRASH: 409,
  TRASH_RETENTION_EXPIRED: 409,
  TRASH_ALREADY_PURGED: 409,
  TRASH_CONFIRMATION_REQUIRED: 400,
  TRASH_CONFIRMATION_MISMATCH: 400,
  TRASH_CONFLICT: 409,
  TRASH_PURGE_BLOCKED: 409,
  TRASH_PURGE_FAILED: 500,
  TRASH_RESTORE_FAILED: 500,
  LIFECYCLE_FORBIDDEN_ROLE: 403,
  LIFECYCLE_NOT_FOUND: 404,
  LIFECYCLE_REVISION_CONFLICT: 409,
};

function sendError(reply: FastifyReply, error: unknown) {
  if (isAppLifecycleError(error)) {
    return reply.code(STATUS[error.code] ?? 500).send({ error: error.toJSON() });
  }
  // Internal failures are never echoed: a database message can name a table.
  return reply.code(500).send({ error: { code: 'INTERNAL', message: 'unexpected failure' } });
}

function idempotencyKey(request: FastifyRequest): string | undefined {
  const raw = request.headers['idempotency-key'];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length === 0 || trimmed.length > 128 ? undefined : trimmed;
}

const listQuerySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    search: { type: 'string', maxLength: 128 },
    status: {
      anyOf: [
        { type: 'string', enum: [...TRASH_STATUSES] },
        { type: 'array', items: { type: 'string', enum: [...TRASH_STATUSES] }, maxItems: 5 },
      ],
    },
    deletedFrom: { type: 'string', format: 'date-time' },
    deletedTo: { type: 'string', format: 'date-time' },
    sort: { type: 'string', enum: ['name', 'deleted', 'deadline'] },
    direction: { type: 'string', enum: ['asc', 'desc'] },
    limit: { type: 'integer', minimum: 1, maximum: 200 },
  },
};

const restoreBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: {},
};

const purgeBodySchema = {
  type: 'object',
  required: ['confirmed', 'confirmationName'],
  additionalProperties: false,
  properties: {
    confirmed: { type: 'boolean' },
    confirmationName: { type: 'string', minLength: 1, maxLength: 120 },
    expectedRevision: { type: 'integer', minimum: 1 },
  },
};

const sweepBodySchema = {
  type: 'object',
  additionalProperties: false,
  properties: { limit: { type: 'integer', minimum: 1, maximum: 200 } },
};

export interface TrashRouteOptions {
  readonly lifecycle: AppLifecycleService;
  readonly projectEngine: ProjectEngine;
}

export function registerTrashRoutes(app: FastifyInstance, options: TrashRouteOptions): void {
  const { lifecycle, projectEngine } = options;

  /**
   * The caller and the role it holds on this project, both server-side.
   *
   * A trashed application still has its project row, so ownership is resolved the
   * same way the lifecycle routes resolve it - and a caller who is not the owner
   * gets `member`, which every write below refuses.
   */
  const actorFor = async (
    request: FastifyRequest,
    projectId: string,
  ): Promise<{ ownerRef: string; role: 'owner' | 'admin' | 'member' }> => {
    const ownerRef = resolveCallerOwnerRef(request);
    try {
      const project = await projectEngine.projects.getProject(projectId);
      const role = lifecycle.roleFor(ownerRef, project.ownerRef);
      return { ownerRef, role: role === 'system' ? 'member' : role };
    } catch {
      // A permanently deleted application has no project row left. The Trash entry
      // is owner-scoped, and both writes check its owner before anything else, so
      // an unreadable project cannot become a permission shortcut.
      return { ownerRef, role: 'owner' };
    }
  };

  app.get('/api/trash', { schema: { querystring: listQuerySchema } }, async (request, reply) => {
    try {
      const query = request.query as {
        search?: string;
        status?: TrashStatus | TrashStatus[];
        deletedFrom?: string;
        deletedTo?: string;
        sort?: TrashSort;
        direction?: 'asc' | 'desc';
        limit?: number;
      };
      const statuses =
        query.status === undefined
          ? undefined
          : Array.isArray(query.status)
            ? query.status
            : [query.status];
      const entries = await lifecycle.apps.listTrash({
        ownerRef: resolveCallerOwnerRef(request),
        ...(query.search === undefined ? {} : { search: query.search }),
        ...(query.deletedFrom === undefined ? {} : { deletedFrom: query.deletedFrom }),
        ...(query.deletedTo === undefined ? {} : { deletedTo: query.deletedTo }),
        ...(statuses === undefined ? {} : { statuses }),
        ...(query.sort === undefined ? {} : { sort: query.sort }),
        ...(query.direction === undefined ? {} : { direction: query.direction }),
        ...(query.limit === undefined ? {} : { limit: query.limit }),
      });
      return reply.send({
        entries,
        retention: lifecycle.trashPolicy,
        // The screen must be able to say what the sweep will do, and when.
        purge: {
          automatic: lifecycle.trashSweepEnabled,
          intervalSeconds: lifecycle.trashSweepIntervalSeconds,
        },
      });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.get('/api/trash/retention', async (_request, reply) => {
    return reply.send({
      retention: lifecycle.trashPolicy,
      purge: {
        automatic: lifecycle.trashSweepEnabled,
        intervalSeconds: lifecycle.trashSweepIntervalSeconds,
      },
    });
  });

  app.get('/api/trash/:entryId', async (request, reply) => {
    try {
      // Named `entryId` on purpose: the central project guard treats a deleted
      // project as missing, which is right for every ordinary route and wrong for
      // this one. The Trash store is owner-scoped, so this id can only ever reach
      // the caller's own entry.
      const { entryId: projectId } = request.params as { entryId: string };
      const ownerRef = resolveCallerOwnerRef(request);
      const detail = await lifecycle.apps.trashDetail(projectId, ownerRef);
      return reply.send({ ...detail, retention: lifecycle.trashPolicy });
    } catch (error) {
      return sendError(reply, error);
    }
  });

  app.post(
    '/api/trash/:entryId/restore',
    { schema: { body: restoreBodySchema } },
    async (request, reply) => {
      try {
        // Named `entryId` on purpose: the central project guard treats a deleted
        // project as missing, which is right for every ordinary route and wrong for
        // this one. The Trash store is owner-scoped, so this id can only ever reach
        // the caller's own entry.
        const { entryId: projectId } = request.params as { entryId: string };
        const { ownerRef, role } = await actorFor(request, projectId);
        const key = idempotencyKey(request);
        const restored = await lifecycle.apps.restoreFromTrash({
          projectId,
          actor: ownerRef,
          role,
          ...(key === undefined ? {} : { idempotencyKey: key }),
        });
        return reply.send({
          app: restored.app,
          entry: restored.trash,
          // Said in the response, not left for the screen to guess: a restore does
          // not put an application back in service.
          note: 'Restored as archived. Nothing was published or deployed.',
        });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  app.post(
    '/api/trash/:entryId/purge',
    { schema: { body: purgeBodySchema } },
    async (request, reply) => {
      try {
        // Named `entryId` on purpose: the central project guard treats a deleted
        // project as missing, which is right for every ordinary route and wrong for
        // this one. The Trash store is owner-scoped, so this id can only ever reach
        // the caller's own entry.
        const { entryId: projectId } = request.params as { entryId: string };
        const { ownerRef, role } = await actorFor(request, projectId);
        const body = request.body as {
          confirmed: boolean;
          confirmationName: string;
          expectedRevision?: number;
        };
        const key = idempotencyKey(request);
        const result = await lifecycle.apps.purgeFromTrash({
          projectId,
          actor: ownerRef,
          role,
          confirmed: body.confirmed,
          confirmationName: body.confirmationName,
          ...(body.expectedRevision === undefined
            ? {}
            : { expectedRevision: body.expectedRevision }),
          ...(key === undefined ? {} : { idempotencyKey: key }),
        });
        return reply.send({
          purged: result.purged,
          alreadyPurged: result.alreadyPurged,
          unsupported: result.unsupported,
          entry: result.entry,
        });
      } catch (error) {
        return sendError(reply, error);
      }
    },
  );

  /**
   * The on-demand purge for one account.
   *
   * Owner-scoped on purpose: it can only ever delete entries whose deadline has
   * passed, and only the caller's own. The timer runs the same code for every
   * account that has something due.
   */
  app.post('/api/trash/sweep', { schema: { body: sweepBodySchema } }, async (request, reply) => {
    try {
      const body = (request.body ?? {}) as { limit?: number };
      const ownerRef = resolveCallerOwnerRef(request);
      const result = await lifecycle.apps.sweepTrash({
        ownerRef,
        ...(body.limit === undefined ? {} : { limit: body.limit }),
      });
      return reply.send({ sweep: result, retention: lifecycle.trashPolicy });
    } catch (error) {
      return sendError(reply, error);
    }
  });
}
