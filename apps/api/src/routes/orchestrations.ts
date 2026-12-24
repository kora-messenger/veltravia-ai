/**
 * Orchestration routes (Step 79).
 *
 * The contract with the browser is the same one used everywhere else in this product: an
 * owner route refuses before it reads, a body is validated before the service sees it, and a
 * refused run is reported as refused. `GET /api/orchestrations/capabilities` is open because
 * it describes what this deployment can do rather than what any owner has done.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { LimitError, type AgentTool } from '@veltravia/multi-agent-core';

import { createRateLimiter } from '../rate-limit.js';
import type { MultiAgentService } from '../multi-agent-service.js';

const IDENTITY_MESSAGE =
  'Delegating work needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.';

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function fail(reply: FastifyReply, code: string, message: string, status = 400): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

export function registerOrchestrationRoutes(
  app: FastifyInstance,
  options: { readonly agents: MultiAgentService },
): void {
  const { agents } = options;
  const readLimiter = createRateLimiter({ max: 120, windowMs: 60_000 });
  const submitLimiter = createRateLimiter({ max: 20, windowMs: 60_000 });

  /** Owner routes fail closed until trusted identity exists. */
  const ownerOf = (_request: FastifyRequest): string | null => null;

  const refuse = (reply: FastifyReply) =>
    fail(reply, 'AGENT_IDENTITY_UNAVAILABLE', IDENTITY_MESSAGE, 409);

  app.get('/api/orchestrations/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await agents.capabilities() });
  });

  app.get('/api/orchestrations/agents', async (_request, reply) => {
    return reply.send({ agents: agents.descriptors() });
  });

  app.post('/api/orchestrations', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = submitLimiter.take('orchestrations:submit');
    if (wait > 0) {
      return reply
        .status(429)
        .header('retry-after', String(wait))
        .send({
          error: { code: 'AGENT_RATE_LIMITED', message: `Try again in ${wait} seconds.` },
        });
    }
    const payload = body(request);
    const instruction = payload['instruction'];
    if (typeof instruction !== 'string' || instruction.trim() === '') {
      return fail(reply, 'AGENT_INSTRUCTION_REQUIRED', 'An orchestration needs an instruction.');
    }
    const allowedTools = Array.isArray(payload['allowedTools'])
      ? (payload['allowedTools'].map(String) as AgentTool[])
      : undefined;
    try {
      const result = await agents.submit(owner, {
        instruction,
        projectId: typeof payload['projectId'] === 'string' ? payload['projectId'] : null,
        workspaceId: typeof payload['workspaceId'] === 'string' ? payload['workspaceId'] : null,
        ...(allowedTools === undefined ? {} : { allowedTools }),
        ...(Array.isArray(payload['requestedAgents'])
          ? { requestedAgents: payload['requestedAgents'].map(String) }
          : {}),
        ...(typeof payload['limits'] === 'object' && payload['limits'] !== null
          ? { limits: payload['limits'] as Record<string, number> }
          : {}),
        ...(typeof payload['idempotencyKey'] === 'string'
          ? { idempotencyKey: payload['idempotencyKey'] }
          : {}),
      });
      return reply.status(201).send(result);
    } catch (error) {
      if (error instanceof LimitError) {
        return fail(reply, error.code, error.message);
      }
      return fail(
        reply,
        'AGENT_ORCHESTRATION_FAILED',
        'The orchestration could not be started.',
        503,
      );
    }
  });

  app.get('/api/orchestrations', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = readLimiter.take('orchestrations:read');
    if (wait > 0)
      return reply
        .status(429)
        .send({ error: { code: 'AGENT_RATE_LIMITED', message: 'Slow down.' } });
    const query = request.query as Record<string, unknown>;
    const runs = await agents.list(owner, {
      ...(typeof query['projectId'] === 'string' ? { projectId: query['projectId'] } : {}),
      ...(typeof query['limit'] === 'string' && Number.isFinite(Number(query['limit']))
        ? { limit: Number(query['limit']) }
        : {}),
    });
    return reply.send({ orchestrations: runs });
  });

  app.get<{ Params: { orchestrationId: string } }>(
    '/api/orchestrations/:orchestrationId',
    async (request, reply) => {
      const owner = ownerOf(request);
      if (owner === null) return refuse(reply);
      const found = await agents.get(owner, request.params.orchestrationId);
      if (found === null) {
        return fail(reply, 'AGENT_ORCHESTRATION_NOT_FOUND', 'No such orchestration.', 404);
      }
      return reply.send(found);
    },
  );

  app.get<{ Params: { orchestrationId: string } }>(
    '/api/orchestrations/:orchestrationId/events',
    async (request, reply) => {
      const owner = ownerOf(request);
      if (owner === null) return refuse(reply);
      return reply.send({ events: await agents.events(owner, request.params.orchestrationId) });
    },
  );

  app.post<{ Params: { orchestrationId: string } }>(
    '/api/orchestrations/:orchestrationId/cancel',
    async (request, reply) => {
      const owner = ownerOf(request);
      if (owner === null) return refuse(reply);
      const cancelled = await agents.cancel(owner, request.params.orchestrationId);
      if (cancelled === null) {
        return fail(reply, 'AGENT_ORCHESTRATION_NOT_FOUND', 'No such orchestration.', 404);
      }
      return reply.send({ orchestration: cancelled });
    },
  );
}
