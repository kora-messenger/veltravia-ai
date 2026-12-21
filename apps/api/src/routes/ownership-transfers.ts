/**
 * Ownership transfer routes (Step 67).
 *
 * Every one of them is server-authorised: the caller comes from the request as
 * this deployment resolves callers, and the manager re-resolves it through the
 * identity port before doing anything. The browser never says who owns what, and
 * a body naming an owner is ignored.
 *
 * In this deployment the identity port reports that it cannot verify accounts, so
 * the mutating routes answer 409 `TRANSFER_IDENTITY_UNAVAILABLE`. That is the
 * designed answer, not an oversight: see `ownership-transfer-service.ts`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { OwnershipTransferError } from '@veltravia/ownership-transfer-core';

import type { OwnershipTransferService } from '../ownership-transfer-service.js';
import { resolveCallerOwnerRef } from '../project-access.js';

const STATUS: Record<string, number> = {
  TRANSFER_INVALID_REQUEST: 400,
  TRANSFER_ACTOR_UNVERIFIED: 403,
  TRANSFER_IDENTITY_UNAVAILABLE: 409,
  TRANSFER_RECIPIENT_INVALID: 422,
  TRANSFER_RECIPIENT_NOT_VERIFIED: 422,
  TRANSFER_RECIPIENT_IS_OWNER: 422,
  TRANSFER_APPLICATION_NOT_ELIGIBLE: 409,
  TRANSFER_NOT_FOUND: 404,
  TRANSFER_NOT_PENDING: 409,
  TRANSFER_EXPIRED: 410,
  TRANSFER_REVISION_CONFLICT: 409,
  TRANSFER_ALREADY_PENDING: 409,
  TRANSFER_NOT_RECIPIENT: 403,
  TRANSFER_NOT_INITIATOR: 403,
  TRANSFER_OWNERSHIP_CHANGE_FAILED: 500,
};

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof OwnershipTransferError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return reply.code(500).send({ error: { code: 'TRANSFER_FAILED', message } });
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function stringField(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

export function registerOwnershipTransferRoutes(
  app: FastifyInstance,
  options: { readonly transfers: OwnershipTransferService },
): void {
  const { manager, proofFor } = options.transfers;

  app.get('/api/ownership/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await manager.capabilities() });
  });

  // What the application's settings page needs, in one call.
  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/transfers',
    async (request, reply) => {
      try {
        const view = await manager.describe(
          request.params.projectId,
          resolveCallerOwnerRef(request),
        );
        return reply.send(view);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/transfers',
    async (request, reply) => {
      const payload = body(request);
      try {
        const view = await manager.create({
          projectId: request.params.projectId,
          callerOwnerRef: resolveCallerOwnerRef(request),
          callerProof: proofFor(request),
          recipientAccountRef: stringField(payload, 'recipient') ?? '',
          reason: stringField(payload, 'reason'),
        });
        return reply.code(201).send(view);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Querystring: { direction?: string } }>('/api/transfers', async (request, reply) => {
    const ownerRef = resolveCallerOwnerRef(request);
    const direction = request.query.direction === 'incoming' ? 'incoming' : 'outgoing';
    try {
      const transfers =
        direction === 'incoming'
          ? await manager.listIncoming(ownerRef)
          : await manager.listOutgoing(ownerRef);
      return reply.send({ direction, transfers });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { transferId: string } }>(
    '/api/transfers/:transferId',
    async (request, reply) => {
      try {
        const view = await manager.get(request.params.transferId, resolveCallerOwnerRef(request));
        return reply.send(view);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  for (const action of ['accept', 'decline', 'cancel'] as const) {
    app.post<{ Params: { transferId: string } }>(
      `/api/transfers/:transferId/${action}`,
      async (request, reply) => {
        const payload = body(request);
        const input = {
          transferId: request.params.transferId,
          callerOwnerRef: resolveCallerOwnerRef(request),
          callerProof: proofFor(request),
          reason: stringField(payload, 'reason'),
        };
        try {
          const view = await manager[action](input);
          return reply.send(view);
        } catch (error) {
          return failure(reply, error);
        }
      },
    );
  }
}
