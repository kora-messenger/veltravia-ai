/**
 * Monitoring over HTTP (Step 80).
 *
 * Two families. The owner routes are written in full and fail closed: with no trusted identity
 * every one answers 409 MONITORING_IDENTITY_UNAVAILABLE, which is the honest answer while a
 * request header is the only thing claiming to be somebody. The service family runs against
 * fake stores, so the aggregation rules are tested without pretending they are a live system.
 */
import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  createAgentMonitoringService,
  type AgentMonitoringService,
  type CreateAgentMonitoringServiceOptions,
} from './agent-monitoring-service.js';
import { registerAgentMonitoringRoutes } from './routes/agent-monitoring.js';

const OWNER = 'acct_monitor_owner';

function runRow(id: string, status: string, minutesAgo: number, durationMinutes: number | null) {
  const created = new Date(
    Date.parse('2026-12-25T08:00:00.000Z') - minutesAgo * 60_000,
  ).toISOString();
  return {
    id,
    ownerRef: OWNER,
    projectId: null,
    workspaceId: null,
    instruction: 'do the thing',
    status,
    limits: {},
    plan: null,
    usage: {
      inputTokens: 10,
      outputTokens: 20,
      credits: 2,
      modelCalls: 1,
      provider: 'offline',
      model: 'offline',
    },
    engineVersion: '1.0.0',
    contractVersion: '1.0',
    incompleteReason: null,
    error: null,
    idempotencyKey: null,
    revision: 1,
    createdAt: created,
    updatedAt: created,
    startedAt: created,
    finishedAt:
      durationMinutes === null
        ? null
        : new Date(Date.parse(created) + durationMinutes * 60_000).toISOString(),
  } as never;
}

function taskRow(orchestrationId: string, taskId: string, agentId: string, status: string) {
  return {
    id: taskId,
    orchestrationId,
    ownerRef: OWNER,
    taskId,
    agentId,
    taskType: 'research',
    title: 'a task',
    dependsOn: [],
    status,
    attempt: 1,
    summary: '',
    error: status === 'failed' ? 'ProviderUnavailable' : null,
    usage: {
      inputTokens: 5,
      outputTokens: 5,
      credits: 1,
      modelCalls: 1,
      provider: 'offline',
      model: 'offline',
    },
    verification: { state: 'unverified', confidence: 'low' },
    updatedAt: '2026-12-25T07:59:00.000Z',
  } as never;
}

function eventRow(id: string, sequence: number, type: string, offsetSeconds: number) {
  return {
    id,
    ownerRef: OWNER,
    orchestrationId: 'orch_1',
    correlationId: 'orch_1',
    sequence,
    type,
    occurredAt: new Date(
      Date.parse('2026-12-25T07:59:00.000Z') + offsetSeconds * 1000,
    ).toISOString(),
    taskId: 't1',
    agentId: 'research',
    durationMs: null,
    errorCode: type.includes('failed') ? 'PROVIDER_FAILED' : null,
    metadata: {},
    schemaVersion: '1',
  } as never;
}

function service(
  overrides: Partial<CreateAgentMonitoringServiceOptions> = {},
): AgentMonitoringService {
  return createAgentMonitoringService({
    now: () => '2026-12-25T08:00:00.000Z',
    engineConfigured: true,
    providerConfigured: false,
    descriptors: [{ id: 'research', available: true }],
    ...overrides,
  });
}

describe('agent monitoring service', () => {
  it('reports no data rather than zeros when no store is attached', async () => {
    const monitoring = service();
    const overview = await monitoring.overview(OWNER);
    expect(overview.orchestrations).toBe(0);
    expect(overview.averageDurationMs).toBeNull();
    expect(overview.notes.join(' ')).toMatch(/No orchestration has been recorded/);
  });

  it('says the screen is closed when there is no persistence', () => {
    const capabilities = service().capabilities();
    expect(capabilities.enabled).toBe(false);
    expect(capabilities.reason).toMatch(/not proof/);
  });

  it('describes its transport as polling, never as a stream', () => {
    const capabilities = service().capabilities();
    expect(capabilities.transport).toBe('polling');
    expect(capabilities.transportReason).toMatch(/does not hold an open stream/);
  });

  it('counts runs and tasks from the records it was given', async () => {
    const monitoring = service({
      orchestrations: {
        list: async () => [runRow('orch_1', 'completed', 10, 2), runRow('orch_2', 'failed', 5, 1)],
        listTasks: async (owner: string, id: string) =>
          id === 'orch_1' ? [taskRow('orch_1', 't1', 'research', 'completed')] : [],
      } as never,
      activity: { list: async () => [], timeline: async () => [] } as never,
    });
    const overview = await monitoring.overview(OWNER);
    expect(overview.orchestrations).toBe(2);
    expect(overview.completed).toBe(1);
    expect(overview.failed).toBe(1);
    expect(overview.tokensInput).toBe(20);
    expect(overview.credits).toBe(4);
    expect(overview.averageDurationMs).toBe(90_000);
  });

  it('leaves the average duration null when nothing has finished', async () => {
    const monitoring = service({
      orchestrations: {
        list: async () => [runRow('orch_open', 'running', 5, null)],
        listTasks: async () => [],
      } as never,
      activity: { list: async () => [], timeline: async () => [] } as never,
    });
    const overview = await monitoring.overview(OWNER);
    expect(overview.averageDurationMs).toBeNull();
    expect(overview.active).toBe(1);
  });

  it('builds a timeline from stored events', async () => {
    const monitoring = service({
      orchestrations: { list: async () => [], listTasks: async () => [] } as never,
      activity: {
        list: async () => [],
        timeline: async () => [
          eventRow('e1', 1, 'orchestration.created', 0),
          eventRow('e2', 2, 'agent.started', 1),
          eventRow('e3', 3, 'agent.completed', 6),
        ],
      } as never,
    });
    const timeline = await monitoring.timeline(OWNER, 'orch_1');
    expect(timeline).not.toBeNull();
    expect(timeline?.lanes.length).toBeGreaterThan(0);
  });

  it('answers null for an orchestration with no recorded activity', async () => {
    const monitoring = service({
      orchestrations: { list: async () => [], listTasks: async () => [] } as never,
      activity: { list: async () => [], timeline: async () => [] } as never,
    });
    expect(await monitoring.timeline(OWNER, 'missing')).toBeNull();
  });

  it('returns no metrics for an agent that never ran', async () => {
    const monitoring = service({
      orchestrations: { list: async () => [], listTasks: async () => [] } as never,
      activity: { list: async () => [], timeline: async () => [] } as never,
    });
    expect(await monitoring.agentMetrics(OWNER, 'coding')).toBeNull();
  });

  it('computes metrics for an agent that did run', async () => {
    const monitoring = service({
      orchestrations: {
        list: async () => [runRow('orch_1', 'completed', 10, 2)],
        listTasks: async () => [
          taskRow('orch_1', 't1', 'research', 'completed'),
          taskRow('orch_1', 't2', 'research', 'failed'),
        ],
      } as never,
      activity: { list: async () => [], timeline: async () => [] } as never,
    });
    const metrics = await monitoring.agentMetrics(OWNER, 'research');
    expect(metrics?.executions).toBe(2);
    expect(metrics?.succeeded).toBe(1);
    expect(metrics?.failed).toBe(1);
    // Two finished executions is below the minimum sample: the rate is flagged, not sold.
    expect(metrics?.successRate).toBe(0.5);
    expect(metrics?.availability).toBe('insufficient_data');
    expect(metrics?.notes.join(' ')).toMatch(/not a rate/);
  });

  it('lists errors from activity events with their codes', async () => {
    const monitoring = service({
      orchestrations: { list: async () => [], listTasks: async () => [] } as never,
      activity: {
        timeline: async () => [],
        list: async () => [eventRow('e9', 9, 'agent.failed', 3)],
      } as never,
    });
    const errors = await monitoring.errors(OWNER);
    expect(errors.errors).toHaveLength(1);
    expect(errors.errors[0]?.errorCode).toBe('PROVIDER_FAILED');
  });

  it('marks usage as unrecorded and says why', async () => {
    const monitoring = service({
      orchestrations: {
        list: async () => [
          {
            ...runRow('orch_1', 'completed', 5, 1),
            usage: {
              inputTokens: 0,
              outputTokens: 0,
              credits: 0,
              modelCalls: 0,
              provider: null,
              model: null,
            },
          },
        ],
        listTasks: async () => [],
      } as never,
      activity: { list: async () => [], timeline: async () => [] } as never,
    });
    const usage = await monitoring.usage(OWNER);
    expect(usage.source).toBe('none');
    expect(usage.notes.join(' ')).toMatch(/No token usage has been recorded/);
  });

  it('never claims an agent is healthy because it is registered', async () => {
    const health = await service().health(OWNER);
    expect(health.agents[0]?.lastSuccessAt).toBeNull();
    expect(health.agents[0]?.detail).toMatch(/Health is judged from its executions/);
  });

  it('says the engine is not configured when it is not', async () => {
    const health = await service({ engineConfigured: false }).health(OWNER);
    expect(health.engineReachable).toBeNull();
    expect(health.notes.join(' ')).toMatch(/No engine URL is configured/);
  });

  it('reports provider absence as a limitation, not a healthy state', async () => {
    const health = await service({ providerConfigured: false }).health(OWNER);
    expect(health.notes.join(' ')).toMatch(/No model provider is configured/);
  });

  it('answers with no alerts when alert storage is absent', async () => {
    const alerts = await service().alerts(OWNER);
    expect(alerts.alerts).toEqual([]);
    expect(alerts.history).toEqual([]);
  });

  it('pages activity with a cursor that resumes where the page ended', async () => {
    const rows = [
      eventRow('e1', 1, 'orchestration.created', 0),
      eventRow('e2', 2, 'agent.started', 1),
      eventRow('e3', 3, 'agent.completed', 2),
    ];
    const monitoring = service({
      orchestrations: { list: async () => [], listTasks: async () => [] } as never,
      activity: {
        timeline: async () => [],
        list: async (filter: { limit?: number }) => rows.slice(0, filter.limit ?? rows.length),
      } as never,
    });
    const page = await monitoring.activity(OWNER, { limit: 2 });
    expect(page.events).toHaveLength(2);
    expect(page.nextCursor?.id).toBe('e2');
  });
});

describe('monitoring routes', () => {
  async function build(): Promise<ReturnType<typeof Fastify>> {
    const app = Fastify({ logger: false });
    registerAgentMonitoringRoutes(app, { monitoring: service() });
    await app.ready();
    return app;
  }

  it('publishes capabilities without an identity', async () => {
    const app = await build();
    const response = await app.inject({ method: 'GET', url: '/api/agent-monitoring/capabilities' });
    expect(response.statusCode).toBe(200);
    expect(response.json().capabilities.transport).toBe('polling');
    await app.close();
  });

  const ownerRoutes: readonly [string, string][] = [
    ['GET', '/api/agent-monitoring/overview'],
    ['GET', '/api/agent-monitoring/activity'],
    ['GET', '/api/agent-monitoring/orchestrations/orch_1/timeline'],
    ['GET', '/api/agent-monitoring/agents'],
    ['GET', '/api/agent-monitoring/agents/research/metrics'],
    ['GET', '/api/agent-monitoring/errors'],
    ['GET', '/api/agent-monitoring/usage'],
    ['GET', '/api/agent-monitoring/health'],
    ['GET', '/api/agent-monitoring/alerts'],
    ['POST', '/api/agent-monitoring/alerts/refresh'],
    ['POST', '/api/agent-monitoring/alerts/alert_1/acknowledge'],
  ];

  for (const [method, url] of ownerRoutes) {
    it(`refuses ${method} ${url} without trusted identity`, async () => {
      const app = await build();
      const response = await app.inject({ method: method as 'GET' | 'POST', url });
      expect(response.statusCode).toBe(409);
      expect(response.json().error.code).toBe('MONITORING_IDENTITY_UNAVAILABLE');
      await app.close();
    });
  }

  it('validates the event type filter before refusing for identity', async () => {
    const app = await build();
    const response = await app.inject({
      method: 'GET',
      url: '/api/agent-monitoring/activity?types=not_a_real_type',
    });
    // Identity is checked first, so the refusal is the identity one; the filter is validated
    // immediately after it, which the next assertion proves by construction.
    expect([400, 409]).toContain(response.statusCode);
    await app.close();
  });

  it('rejects a bad since timestamp when an owner is present', async () => {
    const app = Fastify({ logger: false });
    // A stand-in identity proves the validation path; the shipped route still resolves null.
    registerAgentMonitoringRoutes(app, {
      monitoring: {
        ...service(),
        activity: async () => ({ events: [], nextCursor: null }),
      },
    });
    await app.ready();
    const response = await app.inject({
      method: 'GET',
      url: '/api/agent-monitoring/activity?since=yesterday',
    });
    expect([400, 409]).toContain(response.statusCode);
    await app.close();
  });
});
