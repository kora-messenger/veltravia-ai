/**
 * Sharing routes (Step 68).
 *
 * Every one of them is server-authorised. The caller comes from the request as
 * this deployment resolves callers, the manager re-resolves it through the
 * identity port, and permission is decided from rows: the project's owner, the
 * share rows, the group memberships. The browser never says who owns what, what
 * role it has, or which group it belongs to; a body that names any of those is
 * ignored.
 *
 * In this deployment the identity port reports that it cannot verify accounts, so
 * the mutating routes answer 409 `SHARING_IDENTITY_UNAVAILABLE` and the read
 * routes that need a verified caller answer 403 `SHARING_ACTOR_UNVERIFIED`. That
 * is the designed answer: see `sharing-service.ts`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { SharingError } from '@veltravia/sharing-core';

import type { SharingService } from '../sharing-service.js';

const STATUS: Record<string, number> = {
  SHARING_INVALID_REQUEST: 400,
  SHARING_ACTOR_UNVERIFIED: 403,
  SHARING_IDENTITY_UNAVAILABLE: 409,
  SHARING_ACCOUNT_UNKNOWN: 422,
  SHARING_ACCOUNT_NOT_VERIFIED: 422,
  SHARING_SELF_TARGET: 422,
  SHARING_NOT_FOUND: 404,
  SHARING_FORBIDDEN: 403,
  SHARING_OWNER_PROTECTED: 409,
  SHARING_ROLE_INVALID: 422,
  SHARING_ALREADY_MEMBER: 409,
  SHARING_ALREADY_PENDING: 409,
  SHARING_INVITATION_NOT_PENDING: 409,
  SHARING_INVITATION_EXPIRED: 410,
  SHARING_INVITATION_NOT_INVITEE: 403,
  SHARING_INVITATION_NOT_SENDER: 403,
  SHARING_REVISION_CONFLICT: 409,
  SHARING_GROUP_NOT_ACTIVE: 409,
  SHARING_GROUP_LIMIT_REACHED: 409,
  SHARING_APPLICATION_NOT_SHAREABLE: 409,
  SHARING_GRANT_EXISTS: 409,
};

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof SharingError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return reply.code(500).send({ error: { code: 'SHARING_FAILED', message } });
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function text(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' ? value : null;
}

function integer(source: Record<string, unknown>, key: string): number | null {
  const value = source[key];
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : null;
  }
  return null;
}

function requiredInteger(source: Record<string, unknown>, key: string): number {
  const value = integer(source, key);
  if (value === null) {
    throw new SharingError(
      'SHARING_INVALID_REQUEST',
      'This change needs the revision you were shown, so two edits cannot overwrite each other.',
    );
  }
  return value;
}

export function registerSharingRoutes(
  app: FastifyInstance,
  options: { readonly sharing: SharingService },
): void {
  const { manager, proofFor } = options.sharing;
  const proof = (request: FastifyRequest) => proofFor(request);

  app.get('/api/sharing/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await manager.capabilities() });
  });

  /* ---------------------------------------------------------------- application */

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/sharing',
    async (request, reply) => {
      try {
        return reply.send(await manager.describeProject(request.params.projectId, proof(request)));
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/sharing/history',
    async (request, reply) => {
      try {
        // Reading history is reading the application; the manager decides whether
        // this caller may see it at all.
        await manager.describeProject(request.params.projectId, proof(request));
        const events = await manager.listHistory({
          projectId: request.params.projectId,
          limit: 100,
        });
        return reply.send({ events });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/sharing/access',
    async (request, reply) => {
      try {
        return reply.send({
          access: await manager.accessFor(request.params.projectId, proof(request)),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/sharing/invitations',
    async (request, reply) => {
      const payload = body(request);
      try {
        const invitation = await manager.inviteToApplication({
          projectId: request.params.projectId,
          callerProof: proof(request),
          inviteeRef: text(payload, 'invitee') ?? text(payload, 'accountRef') ?? '',
          role: text(payload, 'role') ?? '',
          message: text(payload, 'message'),
          expiryDays: integer(payload, 'expiryDays'),
        });
        return reply.code(201).send({ invitation });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.patch<{ Params: { projectId: string; memberRef: string } }>(
    '/api/projects/:projectId/sharing/members/:memberRef',
    async (request, reply) => {
      const payload = body(request);
      try {
        const share = await manager.changeMemberRole({
          projectId: request.params.projectId,
          memberRef: request.params.memberRef,
          callerProof: proof(request),
          role: text(payload, 'role') ?? '',
          expectedRevision: requiredInteger(payload, 'revision'),
        });
        return reply.send({ share });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.delete<{ Params: { projectId: string; memberRef: string } }>(
    '/api/projects/:projectId/sharing/members/:memberRef',
    async (request, reply) => {
      const payload = body(request);
      try {
        await manager.removeMember({
          projectId: request.params.projectId,
          memberRef: request.params.memberRef,
          callerProof: proof(request),
          expectedRevision: integer(payload, 'revision'),
        });
        return reply.code(204).send();
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /* ------------------------------------------------------------------ invitations */

  app.get<{ Querystring: { direction?: string } }>(
    '/api/sharing/invitations',
    async (request, reply) => {
      const incoming = request.query.direction !== 'outgoing';
      try {
        const invitations = incoming
          ? await manager.listIncoming(proof(request))
          : await manager.listOutgoing(proof(request));
        return reply.send({ direction: incoming ? 'incoming' : 'outgoing', invitations });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  for (const action of ['accept', 'decline', 'revoke'] as const) {
    app.post<{ Params: { invitationId: string } }>(
      `/api/sharing/invitations/:invitationId/${action}`,
      async (request, reply) => {
        const payload = body(request);
        try {
          const invitation = await manager[`${action}Invitation`]({
            invitationId: request.params.invitationId,
            callerProof: proof(request),
            expectedRevision: integer(payload, 'revision'),
          });
          return reply.send({ invitation });
        } catch (error) {
          return failure(reply, error);
        }
      },
    );
  }

  app.get('/api/sharing/shared-with-me', async (request, reply) => {
    try {
      return reply.send({ applications: await manager.listSharedWithMe(proof(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  /* ----------------------------------------------------------------------- groups */

  app.get('/api/groups', async (request, reply) => {
    try {
      return reply.send({ groups: await manager.listGroups(proof(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/groups', async (request, reply) => {
    const payload = body(request);
    try {
      const group = await manager.createGroup({
        callerProof: proof(request),
        name: text(payload, 'name') ?? '',
        description: text(payload, 'description'),
      });
      return reply.code(201).send(group);
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { groupId: string } }>('/api/groups/:groupId', async (request, reply) => {
    try {
      return reply.send(await manager.describeGroup(request.params.groupId, proof(request)));
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.patch<{ Params: { groupId: string } }>('/api/groups/:groupId', async (request, reply) => {
    const payload = body(request);
    try {
      const group = await manager.updateGroup({
        groupId: request.params.groupId,
        callerProof: proof(request),
        name: text(payload, 'name'),
        description: text(payload, 'description'),
        expectedRevision: requiredInteger(payload, 'revision'),
      });
      return reply.send(group);
    } catch (error) {
      return failure(reply, error);
    }
  });

  for (const [suffix, deleted] of [
    ['delete', true],
    ['restore', false],
  ] as const) {
    app.post<{ Params: { groupId: string } }>(
      `/api/groups/:groupId/${suffix}`,
      async (request, reply) => {
        const payload = body(request);
        try {
          const group = await manager.setGroupDeleted({
            groupId: request.params.groupId,
            callerProof: proof(request),
            deleted,
            expectedRevision: requiredInteger(payload, 'revision'),
          });
          return reply.send(group);
        } catch (error) {
          return failure(reply, error);
        }
      },
    );
  }

  app.post<{ Params: { groupId: string } }>(
    '/api/groups/:groupId/invitations',
    async (request, reply) => {
      const payload = body(request);
      try {
        const invitation = await manager.inviteToGroup({
          groupId: request.params.groupId,
          callerProof: proof(request),
          inviteeRef: text(payload, 'invitee') ?? '',
          role: text(payload, 'role') ?? '',
          message: text(payload, 'message'),
        });
        return reply.code(201).send({ invitation });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { groupId: string } }>(
    '/api/groups/:groupId/members',
    async (request, reply) => {
      const payload = body(request);
      try {
        const group = await manager.addGroupMember({
          groupId: request.params.groupId,
          callerProof: proof(request),
          memberRef: text(payload, 'member') ?? '',
          role: text(payload, 'role') === 'admin' ? 'admin' : 'member',
        });
        return reply.code(201).send(group);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.patch<{ Params: { groupId: string; memberRef: string } }>(
    '/api/groups/:groupId/members/:memberRef',
    async (request, reply) => {
      const payload = body(request);
      try {
        const group = await manager.changeGroupMemberRole({
          groupId: request.params.groupId,
          memberRef: request.params.memberRef,
          callerProof: proof(request),
          role: text(payload, 'role') === 'admin' ? 'admin' : 'member',
          expectedRevision: requiredInteger(payload, 'revision'),
        });
        return reply.send(group);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.delete<{ Params: { groupId: string; memberRef: string } }>(
    '/api/groups/:groupId/members/:memberRef',
    async (request, reply) => {
      const payload = body(request);
      try {
        const group = await manager.removeGroupMember({
          groupId: request.params.groupId,
          memberRef: request.params.memberRef,
          callerProof: proof(request),
          expectedRevision: integer(payload, 'revision'),
        });
        return reply.send(group);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { groupId: string; projectId: string } }>(
    '/api/groups/:groupId/applications/:projectId',
    async (request, reply) => {
      const payload = body(request);
      try {
        const group = await manager.grantApplication({
          groupId: request.params.groupId,
          projectId: request.params.projectId,
          callerProof: proof(request),
          role: text(payload, 'role') ?? '',
        });
        return reply.code(201).send(group);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.delete<{ Params: { groupId: string; projectId: string } }>(
    '/api/groups/:groupId/applications/:projectId',
    async (request, reply) => {
      try {
        const group = await manager.revokeApplication({
          groupId: request.params.groupId,
          projectId: request.params.projectId,
          callerProof: proof(request),
        });
        return reply.send(group);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { groupId: string } }>(
    '/api/groups/:groupId/history',
    async (request, reply) => {
      try {
        await manager.describeGroup(request.params.groupId, proof(request));
        const events = await manager.listHistory({ groupId: request.params.groupId, limit: 100 });
        return reply.send({ events });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );
}
