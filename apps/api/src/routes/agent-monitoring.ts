/**
 * Monitoring routes (Step 80).
 *
 * Same posture as every owner route since Step 67: identity is resolved by the platform, and when
 * it cannot be resolved these routes refuse rather than guess. `GET /api/agent-monitoring/capabilities`
 * is open because it describes what this deployment can do, not what anyone has done.
 *
 * Query parameters are validated before the service sees them: an unknown event type is a 400, not
 * an empty feed that looks like silence.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  ACTIVITY_EVENT_TYPES,
  isActivityEventType,
  type ActivityEventType,
} from '@veltravia/multi-agent-core';

import { createRateLimiter } from '../rate-limit.js';
import type { AgentMonitoringService } from '../agent-monitoring-service.js';

const IDENTITY_MESSAGE =
  'Monitoring needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.';

function fail(reply: FastifyReply, code: string, message: string, status = 400): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

function stringParam(request: FastifyRequest, key: string): string | null {
  const query = request.query as Record<string, unknown> | undefined;
  const raw = query?.[key];
  if (typeof raw !== 'string' || raw.trim() === '') return null;
  return raw.trim();
}

function limitParam(request: FastifyRequest, fallback = 50, max = 200): number {
  const raw = stringParam(request, 'limit');
  if (raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1 || value > max) return fallback;
  return value;
}

function cursorParam(request: FastifyRequest): { occurredAt: string; id: string } | null {
  const raw = stringParam(request, 'cursor');
  if (raw === null) return null;
  const decoded = Buffer.from(raw, 'base64url').toString('utf8');
  const [occurredAt, id] = decoded.split('|');
  if (!occurredAt || !id || !Number.isFinite(Date.parse(occurredAt))) return null;
  return { occurredAt, id };
}

function typesParam(
  request: FastifyRequest,
): { readonly types: readonly ActivityEventType[] } | { readonly invalid: string } | null {
  const raw = stringParam(request, 'types');
  if (raw === null) return null;
  const parts = raw
    .split(',')
    .map((part) => part.trim())
    .filter((part) => part !== '');
  const unknown = parts.filter((part) => !isActivityEventType(part));
  if (unknown.length > 0) return { invalid: unknown.join(', ') };
  return { types: parts as ActivityEventType[] };
}

function isoParam(request: FastifyRequest, key: string): string | null | 'invalid' {
  const raw = stringParam(request, key);
  if (raw === null) return null;
  const at = Date.parse(raw);
  if (!Number.isFinite(at)) return 'invalid';
  return new Date(at).toISOString();
}

export function registerAgentMonitoringRoutes(
  app: FastifyInstance,
  options: { readonly monitoring: AgentMonitoringService },
): void {
  const { monitoring } = options;
  const readLimiter = createRateLimiter({ max: 120, windowMs: 60_000 });

  /** Owner routes fail closed until trusted identity exists. */
  const ownerOf = (_request: FastifyRequest): string | null => null;

  const refuse = (reply: FastifyReply) =>
    fail(reply, 'MONITORING_IDENTITY_UNAVAILABLE', IDENTITY_MESSAGE, 409);

  const throttled = (reply: FastifyReply, key: string): FastifyReply | null => {
    const wait = readLimiter.take(`monitoring:${key}`);
    if (wait <= 0) return null;
    return reply
      .status(429)
      .header('retry-after', String(wait))
      .send({
        error: { code: 'MONITORING_RATE_LIMITED', message: `Try again in ${wait} seconds.` },
      });
  };

  app.get('/api/agent-monitoring/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: monitoring.capabilities() });
  });

  app.get('/api/agent-monitoring/overview', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const limited = throttled(reply, 'overview');
    if (limited !== null) return limited;
    const projectId = stringParam(request, 'projectId');
    const overview = await monitoring.overview(owner, { projectId });
    return reply.send({ overview, capabilities: monitoring.capabilities() });
  });

  app.get('/api/agent-monitoring/activity', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const limited = throttled(reply, 'activity');
    if (limited !== null) return limited;
    const types = typesParam(request);
    if (types !== null && 'invalid' in types) {
      return fail(reply, 'MONITORING_FILTER_INVALID', `Unknown event type: ${types.invalid}.`);
    }
    const since = isoParam(request, 'since');
    const until = isoParam(request, 'until');
    if (since === 'invalid' || until === 'invalid') {
      return fail(reply, 'MONITORING_FILTER_INVALID', 'since and until must be ISO timestamps.');
    }
    const page = await monitoring.activity(owner, {
      orchestrationId: stringParam(request, 'orchestrationId'),
      agentId: stringParam(request, 'agentId'),
      types: types?.types ?? null,
      since,
      until,
      errorsOnly: stringParam(request, 'errorsOnly') === 'true',
      limit: limitParam(request),
      cursor: cursorParam(request),
    });
    return reply.send({
      events: page.events,
      nextCursor:
        page.nextCursor === null
          ? null
          : Buffer.from(`${page.nextCursor.occurredAt}|${page.nextCursor.id}`).toString(
              'base64url',
            ),
      eventTypes: ACTIVITY_EVENT_TYPES,
    });
  });

  app.get<{ Params: { id: string } }>(
    '/api/agent-monitoring/orchestrations/:id/timeline',
    async (request, reply) => {
      const owner = ownerOf(request);
      if (owner === null) return refuse(reply);
      const limited = throttled(reply, 'timeline');
      if (limited !== null) return limited;
      const timeline = await monitoring.timeline(owner, request.params.id);
      if (timeline === null) {
        return fail(
          reply,
          'MONITORING_ORCHESTRATION_NOT_FOUND',
          'No recorded activity for that orchestration.',
          404,
        );
      }
      return reply.send({ timeline });
    },
  );

  app.get('/api/agent-monitoring/agents', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const agents = await monitoring.agents(owner);
    return reply.send({ agents });
  });

  app.get<{ Params: { id: string } }>(
    '/api/agent-monitoring/agents/:id/metrics',
    async (request, reply) => {
      const owner = ownerOf(request);
      if (owner === null) return refuse(reply);
      const metrics = await monitoring.agentMetrics(owner, request.params.id);
      if (metrics === null) {
        return reply.send({
          metrics: null,
          availability: 'no_activity',
          note: 'This agent has no recorded executions for this owner.',
        });
      }
      return reply.send({ metrics, availability: metrics.availability });
    },
  );

  app.get('/api/agent-monitoring/errors', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const limited = throttled(reply, 'errors');
    if (limited !== null) return limited;
    const result = await monitoring.errors(owner, { limit: limitParam(request) });
    return reply.send(result);
  });

  app.get('/api/agent-monitoring/usage', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    return reply.send(await monitoring.usage(owner));
  });

  app.get('/api/agent-monitoring/health', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    return reply.send(await monitoring.health(owner));
  });

  app.get('/api/agent-monitoring/alerts', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    return reply.send(await monitoring.alerts(owner));
  });

  app.post('/api/agent-monitoring/alerts/refresh', async (request, reply) => {
    const owner = ownerOf(request);
    if (owner === null) return refuse(reply);
    const raised = await monitoring.refreshAlerts(owner);
    return reply.send({ raised });
  });

  app.post<{ Params: { id: string } }>(
    '/api/agent-monitoring/alerts/:id/acknowledge',
    async (request, reply) => {
      const owner = ownerOf(request);
      if (owner === null) return refuse(reply);
      const alert = await monitoring.acknowledge(owner, request.params.id, owner);
      if (alert === null) {
        return fail(reply, 'MONITORING_ALERT_NOT_FOUND', 'No such alert for this owner.', 404);
      }
      return reply.send({ alert });
    },
  );
}
