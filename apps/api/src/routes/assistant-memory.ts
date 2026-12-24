/**
 * Assistant memory over HTTP (Step 78).
 *
 * Every route here is validated against the published contract before the service sees
 * it, so a caller that sends a field the contract does not define learns that instead of
 * having it silently ignored. Owner routes need trusted identity and refuse with
 * `MEMORY_IDENTITY_UNAVAILABLE` in this deployment.
 *
 * `GET /api/memory/contract` is open: it is the document a future Python engine is
 * generated from, it contains no owner data, and publishing it is how the boundary stays
 * honest rather than folkloric. The expiry sweep needs the operator token, because it
 * touches every owner's rows.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  MemoryError,
  contractValue,
  describeMemoryContract,
  parseContractBody,
  type MemoryCategory,
  type MemoryErrorCode,
  type MemoryOperation,
  type MemoryStatus,
} from '@veltravia/memory-assistant';

import { createRateLimiter } from '../rate-limit.js';
import type { AssistantMemoryApiService } from '../assistant-memory-service.js';

const STATUS: Record<MemoryErrorCode, number> = {
  MEMORY_INVALID_REQUEST: 400,
  MEMORY_IDENTITY_UNAVAILABLE: 409,
  MEMORY_FORBIDDEN: 403,
  MEMORY_NOT_FOUND: 404,
  MEMORY_REVISION_CONFLICT: 409,
  MEMORY_TRANSITION_REFUSED: 409,
  MEMORY_LIMIT_REACHED: 429,
  MEMORY_SENSITIVE_CONSENT_REQUIRED: 403,
  MEMORY_SECRET_REJECTED: 400,
  MEMORY_RETENTION_INVALID: 400,
  MEMORY_SCOPE_REQUIRED: 400,
  MEMORY_STORAGE_FAILED: 503,
};

function failure(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof MemoryError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return reply.code(500).send({ error: { code: 'MEMORY_FAILED', message } });
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function query(request: FastifyRequest): Record<string, unknown> {
  const raw = request.query;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function tooMany(reply: FastifyReply, wait: number): FastifyReply {
  return reply
    .status(429)
    .header('retry-after', String(wait))
    .send({
      error: {
        code: 'MEMORY_RATE_LIMITED',
        message: `Too many requests. Try again in ${wait} seconds.`,
      },
    });
}

function operatorAllowed(
  request: FastifyRequest,
  reply: FastifyReply,
  expected: string | undefined,
): boolean {
  if (expected === undefined || expected.length === 0) {
    reply.status(409).send({
      error: {
        code: 'MEMORY_OPERATOR_UNAVAILABLE',
        message: 'This deployment has no operator token, so the sweep cannot be driven here.',
      },
    });
    return false;
  }
  const authorization = request.headers.authorization ?? '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const header = request.headers['x-veltravia-admin'];
  const presented = bearer.length > 0 ? bearer : typeof header === 'string' ? header.trim() : '';
  if (presented !== expected) {
    reply.status(403).send({
      error: { code: 'MEMORY_FORBIDDEN', message: 'That token is not the operator token.' },
    });
    return false;
  }
  return true;
}

/** Query-string filters for the read routes, validated the same way bodies are. */
function readFilters(request: FastifyRequest): {
  text?: string;
  categories?: readonly MemoryCategory[];
  status?: readonly MemoryStatus[];
  projectId?: string;
  workspaceId?: string;
  limit?: number;
} {
  const source = query(request);
  const text = source['text'];
  const projectId = source['projectId'];
  const workspaceId = source['workspaceId'];
  const limit = source['limit'];
  const categories = source['categories'];
  const status = source['status'];
  const toList = (value: unknown): string[] | undefined => {
    if (typeof value === 'string')
      return value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean);
    if (Array.isArray(value)) return value.map((entry) => String(entry));
    return undefined;
  };
  const categoryList = toList(categories);
  const statusList = toList(status);
  return {
    ...(typeof text === 'string' && text !== '' ? { text } : {}),
    ...(categoryList === undefined ? {} : { categories: categoryList as MemoryCategory[] }),
    ...(statusList === undefined ? {} : { status: statusList as MemoryStatus[] }),
    ...(typeof projectId === 'string' && projectId !== '' ? { projectId } : {}),
    ...(typeof workspaceId === 'string' && workspaceId !== '' ? { workspaceId } : {}),
    ...(typeof limit === 'string' && Number.isFinite(Number(limit))
      ? { limit: Number(limit) }
      : {}),
  };
}

export function registerAssistantMemoryRoutes(
  app: FastifyInstance,
  options: { readonly memory: AssistantMemoryApiService; readonly operatorToken?: string },
): void {
  const { service, proofFor } = options.memory;
  const proof = (request: FastifyRequest) => proofFor(request);

  const createLimiter = createRateLimiter({ max: 30, windowMs: 60_000 });
  const writeLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });
  const readLimiter = createRateLimiter({ max: 120, windowMs: 60_000 });

  /** Validate a body against the contract, then hand it on. */
  const parse = (operation: MemoryOperation, request: FastifyRequest) =>
    parseContractBody(operation, body(request));

  app.get('/api/memory/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await service.capabilities() });
  });

  /**
   * The contract, for the future Python engine. Open because it describes shapes, not
   * data, and because a boundary nobody can read is a boundary nobody can honour.
   */
  app.get('/api/memory/contract', async (_request, reply) => {
    return reply.send({ contract: describeMemoryContract() });
  });

  app.get('/api/memory/settings', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({ settings: await service.settings(proof(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.patch('/api/memory/settings', async (request, reply) => {
    const wait = writeLimiter.take('memory:write');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const payload = parse('settings.update', request);
      return reply.send({
        settings: await service.updateSettings(proof(request), {
          ...(payload['automaticMemoryEnabled'] === undefined
            ? {}
            : { automaticMemoryEnabled: payload['automaticMemoryEnabled'] as boolean }),
          ...(payload['autoAcceptCandidates'] === undefined
            ? {}
            : { autoAcceptCandidates: payload['autoAcceptCandidates'] as boolean }),
          ...(payload['conversationRetentionDays'] === undefined
            ? {}
            : { conversationRetentionDays: payload['conversationRetentionDays'] as number }),
          ...(payload['disabledCategories'] === undefined
            ? {}
            : { disabledCategories: payload['disabledCategories'] as MemoryCategory[] }),
          ...(payload['sensitiveConsent'] === undefined
            ? {}
            : { sensitiveConsent: payload['sensitiveConsent'] as boolean }),
        }),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/memory', async (request, reply) => {
    const wait = createLimiter.take('memory:create');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const payload = parse('memory.remember', request);
      const memory = await service.remember(proof(request), {
        category: contractValue.category(payload, 'category')!,
        title: contractValue.string(payload, 'title')!,
        content: contractValue.string(payload, 'content')!,
        ...(payload['key'] === undefined ? {} : { key: payload['key'] as string | null }),
        ...(payload['projectId'] === undefined
          ? {}
          : { projectId: payload['projectId'] as string }),
        ...(payload['workspaceId'] === undefined
          ? {}
          : { workspaceId: payload['workspaceId'] as string }),
        ...(payload['conversationId'] === undefined
          ? {}
          : { conversationId: payload['conversationId'] as string }),
        ...(payload['sensitivity'] === undefined
          ? {}
          : { sensitivity: payload['sensitivity'] as never }),
        ...(payload['consentToSensitive'] === undefined
          ? {}
          : { consentToSensitive: payload['consentToSensitive'] as boolean }),
        ...(payload['retentionDays'] === undefined
          ? {}
          : { retentionDays: payload['retentionDays'] as number }),
      });
      return reply.code(201).send({ memory });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/memory/proposals', async (request, reply) => {
    const wait = createLimiter.take('memory:create');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const payload = parse('memory.propose', request);
      const memory = await service.propose(proof(request), {
        category: contractValue.category(payload, 'category')!,
        title: contractValue.string(payload, 'title')!,
        content: contractValue.string(payload, 'content')!,
        source: payload['source'] as never,
        ...(payload['key'] === undefined ? {} : { key: payload['key'] as string }),
        ...(payload['confidence'] === undefined
          ? {}
          : { confidence: payload['confidence'] as never }),
        ...(payload['projectId'] === undefined
          ? {}
          : { projectId: payload['projectId'] as string }),
        ...(payload['workspaceId'] === undefined
          ? {}
          : { workspaceId: payload['workspaceId'] as string }),
        ...(payload['conversationId'] === undefined
          ? {}
          : { conversationId: payload['conversationId'] as string }),
      });
      return reply.code(201).send({ memory });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/memory', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({ memories: await service.search(proof(request), readFilters(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/memory/search', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({ memories: await service.search(proof(request), readFilters(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/memory/stats', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({ stats: await service.stats(proof(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/memory/history', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const memoryId = query(request)['memoryId'];
      return reply.send({
        events: await service.history(
          proof(request),
          typeof memoryId === 'string' && memoryId !== '' ? memoryId : null,
        ),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/memory/export', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const exported = await service.export(proof(request));
      return reply
        .header('content-disposition', 'attachment; filename="veltravia-memory.json"')
        .send(exported);
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/memory/retrieve', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const payload = parse('memory.retrieve', request);
      const retrieval = await service.retrieve(proof(request), {
        ...(payload['text'] === undefined ? {} : { text: payload['text'] as string }),
        ...(payload['projectId'] === undefined
          ? {}
          : { projectId: payload['projectId'] as string }),
        ...(payload['workspaceId'] === undefined
          ? {}
          : { workspaceId: payload['workspaceId'] as string }),
        ...(payload['categories'] === undefined
          ? {}
          : { categories: payload['categories'] as MemoryCategory[] }),
        ...(payload['limit'] === undefined ? {} : { limit: payload['limit'] as number }),
      });
      return reply.send({ retrieval });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/memory/forget-scope', async (request, reply) => {
    const wait = writeLimiter.take('memory:write');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const payload = parse('memory.forgetScope', request);
      const projectId = payload['projectId'];
      const category = contractValue.category(payload, 'category');
      if (projectId === undefined && category === undefined) {
        return reply.code(400).send({
          error: {
            code: 'MEMORY_SCOPE_REQUIRED',
            message: 'Name a projectId or a category to clear, so nothing is deleted by accident.',
          },
        });
      }
      return reply.send({
        result: await service.forgetScope(proof(request), {
          ...(typeof projectId === 'string' ? { projectId } : {}),
          ...(category === undefined ? {} : { category }),
        }),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { memoryId: string } }>('/api/memory/:memoryId', async (request, reply) => {
    const wait = readLimiter.take('memory:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({ memory: await service.get(proof(request), request.params.memoryId) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.patch<{ Params: { memoryId: string } }>('/api/memory/:memoryId', async (request, reply) => {
    const wait = writeLimiter.take('memory:write');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const payload = parse('memory.update', request);
      const memory = await service.update(proof(request), {
        memoryId: request.params.memoryId,
        expectedRevision: payload['expectedRevision'] as number,
        ...(payload['title'] === undefined ? {} : { title: payload['title'] as string }),
        ...(payload['content'] === undefined ? {} : { content: payload['content'] as string }),
        ...(payload['key'] === undefined ? {} : { key: payload['key'] as string | null }),
        ...(payload['confidence'] === undefined
          ? {}
          : { confidence: payload['confidence'] as never }),
        ...(payload['verification'] === undefined
          ? {}
          : { verification: payload['verification'] as never }),
        ...(payload['pinned'] === undefined ? {} : { pinned: payload['pinned'] as boolean }),
        ...(payload['retentionDays'] === undefined
          ? {}
          : { retentionDays: payload['retentionDays'] as number }),
      });
      return reply.send({ memory });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.delete<{ Params: { memoryId: string } }>('/api/memory/:memoryId', async (request, reply) => {
    const wait = writeLimiter.take('memory:write');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({ memory: await service.forget(proof(request), request.params.memoryId) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Params: { memoryId: string } }>(
    '/api/memory/:memoryId/correct',
    async (request, reply) => {
      const wait = writeLimiter.take('memory:write');
      if (wait > 0) return tooMany(reply, wait);
      try {
        const payload = parse('memory.correct', request);
        const memory = await service.correct(proof(request), {
          memoryId: request.params.memoryId,
          expectedRevision: payload['expectedRevision'] as number,
          ...(payload['title'] === undefined ? {} : { title: payload['title'] as string }),
          ...(payload['content'] === undefined ? {} : { content: payload['content'] as string }),
        });
        return reply.send({ memory });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  for (const action of ['accept', 'reject', 'archive'] as const) {
    app.post<{ Params: { memoryId: string } }>(
      `/api/memory/:memoryId/${action}`,
      async (request, reply) => {
        const wait = writeLimiter.take('memory:write');
        if (wait > 0) return tooMany(reply, wait);
        try {
          const payload = parse(`memory.${action}` as MemoryOperation, request);
          const expectedRevision = payload['expectedRevision'] as number;
          const memory =
            action === 'accept'
              ? await service.accept(proof(request), request.params.memoryId, expectedRevision)
              : action === 'reject'
                ? await service.reject(proof(request), request.params.memoryId, expectedRevision)
                : await service.archive(proof(request), request.params.memoryId, expectedRevision);
          return reply.send({ memory });
        } catch (error) {
          return failure(reply, error);
        }
      },
    );
  }

  app.get<{ Params: { memoryId: string } }>(
    '/api/memory/:memoryId/sources',
    async (request, reply) => {
      const wait = readLimiter.take('memory:read');
      if (wait > 0) return tooMany(reply, wait);
      try {
        return reply.send(await service.sources(proof(request), request.params.memoryId));
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /** The retention sweep. It touches every owner, so it needs the operator token. */
  app.post('/api/memory/expire', async (request, reply) => {
    if (!operatorAllowed(request, reply, options.operatorToken)) return reply;
    try {
      return reply.send({ result: await service.expire() });
    } catch (error) {
      return failure(reply, error);
    }
  });
}
