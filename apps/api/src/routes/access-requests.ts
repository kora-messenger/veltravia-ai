/**
 * Access-request routes (Step 69).
 *
 * Two families, and they are guarded differently on purpose.
 *
 * **Applicant routes** (`/api/access-requests`, and the request decision routes)
 * cannot sit behind the project guard: the caller is precisely somebody who does
 * NOT own the application. They are guarded by the manager instead - identity
 * first, then the request's own ownership by the applicant - and the reference
 * that lets an account ask is an owner-issued code, never a bare application id.
 * That is what stops a private application being discovered by guessing ids.
 *
 * **Reviewer routes** that name `:projectId` sit behind the same central guard as
 * every other project route, so a caller who does not own the application is
 * answered exactly like one who named a missing application. The manager then
 * re-checks the reviewer's role against the Step 68 permission table.
 *
 * In this deployment the identity port reports that it cannot verify accounts, so
 * every route answers 409 `ACCESS_IDENTITY_UNAVAILABLE` and writes nothing.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AccessRequestError } from '@veltravia/access-request-core';

import type { AccessRequestService } from '../access-request-service.js';
import { createRateLimiter } from '../rate-limit.js';

const STATUS: Record<string, number> = {
  ACCESS_INVALID_REQUEST: 400,
  ACCESS_ACTOR_UNVERIFIED: 403,
  ACCESS_IDENTITY_UNAVAILABLE: 409,
  ACCESS_ACCOUNT_UNKNOWN: 422,
  ACCESS_ACCOUNT_NOT_VERIFIED: 422,
  ACCESS_ROLE_INVALID: 422,
  ACCESS_DECISION_ROLE_INVALID: 422,
  ACCESS_SELF_REQUEST: 422,
  ACCESS_ALREADY_MEMBER: 409,
  ACCESS_ALREADY_PENDING: 409,
  ACCESS_NOT_FOUND: 404,
  ACCESS_FORBIDDEN: 403,
  ACCESS_NOT_PENDING: 409,
  ACCESS_EXPIRED: 410,
  ACCESS_REVISION_CONFLICT: 409,
  ACCESS_LINK_NOT_FOUND: 404,
  ACCESS_LINK_EXPIRED: 410,
  ACCESS_LINK_EXISTS: 409,
  ACCESS_APPLICATION_NOT_ELIGIBLE: 409,
  ACCESS_OWNER_PROTECTED: 422,
  ACCESS_NOT_APPLICANT: 403,
  ACCESS_DECISION_FAILED: 500,
};

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof AccessRequestError) {
    return reply.status(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  throw error;
}

function body(request: FastifyRequest): Record<string, unknown> {
  const payload = request.body;
  return typeof payload === 'object' && payload !== null
    ? (payload as Record<string, unknown>)
    : {};
}

function query(request: FastifyRequest): Record<string, unknown> {
  const value = request.query;
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

export function registerAccessRequestRoutes(
  app: FastifyInstance,
  options: { readonly access: AccessRequestService },
): void {
  const { manager, proofFor } = options.access;
  const proof = (request: FastifyRequest) => proofFor(request);

  // Asking is the one operation an unauthenticated stranger could flood. The
  // window is per caller-of-record: with no trusted identity that is one bucket,
  // which is honest rather than useful - see the note in `rate-limit.ts`.
  const askLimiter = createRateLimiter({ max: 10, windowMs: 60_000 });

  app.get('/api/access/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await manager.capabilities() });
  });

  /* --------------------------------------------------------------- applicant */

  app.post('/api/access-requests', async (request, reply) => {
    const payload = body(request);
    const caller = typeof payload['code'] === 'string' ? payload['code'] : 'anonymous';
    const wait = askLimiter.take(`access-request:${caller.slice(0, 64)}`);
    if (wait > 0) {
      return reply
        .status(429)
        .header('retry-after', String(wait))
        .send({
          error: {
            code: 'ACCESS_RATE_LIMITED',
            message: `Too many requests. Try again in ${wait} seconds.`,
          },
        });
    }
    try {
      const created = await manager.requestAccess({
        code: payload['code'] as string,
        callerProof: proof(request),
        role: payload['role'],
        explanation: payload['explanation'],
      });
      return reply.status(201).send({ request: created });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/access-requests', async (request, reply) => {
    const direction = query(request)['direction'];
    const projectId = query(request)['projectId'];
    try {
      if (direction === 'incoming') {
        const requests = await manager.listIncoming(
          proof(request),
          typeof projectId === 'string' && projectId !== '' ? projectId : undefined,
        );
        return reply.send({ requests });
      }
      if (direction === 'outgoing') {
        return reply.send({ requests: await manager.listOutgoing(proof(request)) });
      }
      return reply.status(400).send({
        error: {
          code: 'ACCESS_INVALID_REQUEST',
          message: 'Ask for direction=incoming or direction=outgoing.',
        },
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { requestId: string } }>(
    '/api/access-requests/:requestId',
    async (request, reply) => {
      try {
        return reply.send({
          request: await manager.getRequest(request.params.requestId, proof(request)),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  for (const decision of ['approve', 'decline', 'withdraw', 'cancel'] as const) {
    app.post<{ Params: { requestId: string } }>(
      `/api/access-requests/:requestId/${decision}`,
      async (request, reply) => {
        const payload = body(request);
        const common = {
          requestId: request.params.requestId,
          callerProof: proof(request),
          expectedRevision: payload['revision'],
        };
        try {
          if (decision === 'approve') {
            return reply.send({
              request: await manager.approve({
                ...common,
                role: payload['role'],
                note: payload['note'],
              }),
            });
          }
          if (decision === 'decline') {
            return reply.send({
              request: await manager.decline({ ...common, note: payload['note'] }),
            });
          }
          if (decision === 'withdraw') {
            return reply.send({ request: await manager.withdraw(common) });
          }
          return reply.send({
            request: await manager.cancel({ ...common, note: payload['note'] }),
          });
        } catch (error) {
          return failure(reply, error);
        }
      },
    );
  }

  /* ---------------------------------------------------------------- reviewer */

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/collaborators',
    async (request, reply) => {
      try {
        return reply.send(await manager.describeProject(request.params.projectId, proof(request)));
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/access-requests',
    async (request, reply) => {
      try {
        return reply.send({
          requests: await manager.listForProject(request.params.projectId, proof(request)),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/access-requests/link',
    async (request, reply) => {
      const payload = body(request);
      try {
        const created = await manager.createLink({
          projectId: request.params.projectId,
          callerProof: proof(request),
          expiryDays: typeof payload['expiryDays'] === 'number' ? payload['expiryDays'] : undefined,
        });
        return reply.status(201).send(created);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.delete<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/access-requests/link',
    async (request, reply) => {
      const payload = body(request);
      try {
        await manager.revokeLink({
          projectId: request.params.projectId,
          callerProof: proof(request),
          code: payload['code'] as string,
        });
        return reply.status(204).send();
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.patch<{ Params: { projectId: string; memberRef: string } }>(
    '/api/projects/:projectId/collaborators/:memberRef',
    async (request, reply) => {
      const payload = body(request);
      try {
        const share = await manager.changeCollaboratorRole({
          projectId: request.params.projectId,
          memberRef: request.params.memberRef,
          callerProof: proof(request),
          role: payload['role'],
          expectedRevision: payload['revision'],
        });
        return reply.send({ share });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.delete<{ Params: { projectId: string; memberRef: string } }>(
    '/api/projects/:projectId/collaborators/:memberRef',
    async (request, reply) => {
      const payload = body(request);
      try {
        await manager.removeCollaborator({
          projectId: request.params.projectId,
          memberRef: request.params.memberRef,
          callerProof: proof(request),
          expectedRevision: payload['revision'],
        });
        return reply.status(204).send();
      } catch (error) {
        return failure(reply, error);
      }
    },
  );
}
