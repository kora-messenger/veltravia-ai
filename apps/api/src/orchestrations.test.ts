/**
 * Orchestration routes and service (Step 79).
 *
 * Two families. With a working engine and store the service is exercised end to end: a run is
 * recorded, delegated, settled and reported truthfully. With identity unavailable, every owner
 * route refuses and nothing is recorded, which is what a deployed site does today.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  EngineUnavailable,
  InMemoryOrchestrationStore,
  ORCHESTRATION_CONTRACT_VERSION,
  type EngineClient,
  type EngineOutcome,
} from '@veltravia/multi-agent-core';

import { createMultiAgentService, type OrchestrationBillingPort } from './multi-agent-service.js';
import { registerOrchestrationRoutes } from './routes/orchestrations.js';

function engineOutcome(overrides: Partial<EngineOutcome> = {}): EngineOutcome {
  return {
    contractVersion: ORCHESTRATION_CONTRACT_VERSION,
    engineVersion: '1.0.0',
    requestId: 'req',
    status: 'completed',
    plan: {
      primaryHandles: false,
      rationale: 'delegating',
      tasks: [
        {
          id: 'task_1',
          title: 'Implement the change',
          taskType: 'coding',
          agentId: 'coding',
          dependsOn: [],
          requiredTools: ['project.read'],
          depth: 1,
          requiresApproval: false,
        },
      ],
      agentIds: ['coding'],
      notes: [],
    },
    results: [
      {
        taskId: 'task_1',
        agentId: 'coding',
        status: 'completed',
        summary: 'implemented the endpoint',
        findings: [],
        usage: {
          inputTokens: 100,
          outputTokens: 40,
          credits: 2,
          modelCalls: 1,
          provider: 'offline',
          model: 'x',
        },
        verification: { state: 'verified', confidence: 'high', notes: [] },
        attempts: 1,
        error: null,
      },
    ],
    synthesis: {
      answer: '[coding] implemented the endpoint (verified)',
      verifiedTaskIds: ['task_1'],
      unverifiedTaskIds: [],
      failedTaskIds: [],
      contradictions: [],
      confidence: 'high',
    },
    usage: {
      inputTokens: 100,
      outputTokens: 40,
      credits: 2,
      modelCalls: 1,
      provider: 'offline',
      model: 'x',
    },
    approvals: [],
    errors: [],
    events: [],
    ...overrides,
  };
}

const engine = (outcome: () => Promise<EngineOutcome>): EngineClient => ({
  configured: true,
  orchestrate: () => outcome(),
});

function mount(service: ReturnType<typeof createMultiAgentService>): FastifyInstance {
  const app = Fastify();
  registerOrchestrationRoutes(app, { agents: service });
  return app;
}

describe('orchestration service', () => {
  it('records a run, delegates it and stores the tasks', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({ store, engine: engine(async () => engineOutcome()) });
    const result = await service.submit('acct_owner', {
      instruction: 'implement and test the endpoint',
    });
    expect(result.delegated).toBe(true);
    expect(result.orchestration.status).toBe('completed');
    expect(result.tasks.map((task) => task.agentId)).toEqual(['coding']);
    expect(result.tasks[0]?.verification.state).toBe('verified');
    expect(result.headline).toMatch(/1 agent\(s\) completed/);
    expect(result.orchestration.usage.credits).toBe(2);
  });

  it('reports a failed engine as failed, and never as a completed run', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({
      store,
      engine: engine(async () => {
        throw new Error('connection refused');
      }),
    });
    const result = await service.submit('acct_owner', { instruction: 'do the thing' });
    expect(result.orchestration.status).toBe('failed');
    expect(result.orchestration.error?.code).toBe('AGENT_ENGINE_FAILED');
    expect(result.tasks).toEqual([]);
    expect(result.headline).toMatch(/engine is unavailable/);
  });

  it('marks the run engine_unavailable when no engine is configured', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({
      store,
      engine: {
        configured: false,
        orchestrate: async () => {
          throw new EngineUnavailable('AGENT_ENGINE_NOT_CONFIGURED', 'no engine is configured');
        },
      },
    });
    const result = await service.submit('acct_owner', { instruction: 'do the thing' });
    expect(result.orchestration.status).toBe('engine_unavailable');
    expect(result.orchestration.incompleteReason).toMatch(/nothing was delegated/);
  });

  it('takes a credit hold before dispatch and settles the measured amount', async () => {
    const store = new InMemoryOrchestrationStore();
    const calls: string[] = [];
    const billing: OrchestrationBillingPort = {
      async reserve() {
        calls.push('reserve');
        return 'hold_1';
      },
      async settle(input) {
        calls.push(`settle:${input.credits}`);
      },
      async release() {
        calls.push('release');
      },
    };
    const service = createMultiAgentService({
      store,
      billing,
      engine: engine(async () => engineOutcome()),
    });
    await service.submit('acct_owner', { instruction: 'implement and test the endpoint' });
    expect(calls).toEqual(['reserve', 'settle:2']);
  });

  it('releases the hold when the engine fails, so nothing is charged for nothing', async () => {
    const store = new InMemoryOrchestrationStore();
    const calls: string[] = [];
    const billing: OrchestrationBillingPort = {
      async reserve() {
        calls.push('reserve');
        return 'hold_1';
      },
      async settle() {
        calls.push('settle');
      },
      async release() {
        calls.push('release');
      },
    };
    const service = createMultiAgentService({
      store,
      billing,
      engine: engine(async () => {
        throw new Error('down');
      }),
    });
    await service.submit('acct_owner', { instruction: 'do the thing' });
    expect(calls).toEqual(['reserve', 'release']);
  });

  it('refuses to start when the hold is refused, and says why', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({
      store,
      engine: engine(async () => engineOutcome()),
      billing: {
        async reserve() {
          throw new Error('no credits left');
        },
        async settle() {},
        async release() {},
      },
    });
    const result = await service.submit('acct_owner', { instruction: 'do the thing' });
    expect(result.orchestration.status).toBe('failed');
    expect(result.orchestration.error?.code).toBe('AGENT_CREDITS_UNAVAILABLE');
    expect(result.delegated).toBe(false);
  });

  it('returns the existing run for a repeated idempotency key instead of a second one', async () => {
    const store = new InMemoryOrchestrationStore();
    let calls = 0;
    const service = createMultiAgentService({
      store,
      engine: engine(async () => {
        calls += 1;
        return engineOutcome();
      }),
    });
    const first = await service.submit('acct_owner', { instruction: 'go', idempotencyKey: 'k1' });
    const second = await service.submit('acct_owner', { instruction: 'go', idempotencyKey: 'k1' });
    expect(second.orchestration.id).toBe(first.orchestration.id);
    expect(calls).toBe(1);
  });

  it('keeps one owner out of another owner’s run', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({ store, engine: engine(async () => engineOutcome()) });
    const created = await service.submit('acct_owner', { instruction: 'go' });
    expect(await service.get('acct_other', created.orchestration.id)).toBeNull();
    expect(await service.list('acct_other')).toEqual([]);
    expect(await service.cancel('acct_other', created.orchestration.id)).toBeNull();
  });

  it('records an audit trail for the run', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({ store, engine: engine(async () => engineOutcome()) });
    const created = await service.submit('acct_owner', { instruction: 'go' });
    const events = await service.events('acct_owner', created.orchestration.id);
    expect(events.map((event) => event.kind)).toEqual(['submitted', 'finished']);
  });

  it('cancels a queued run, and leaves a finished one alone', async () => {
    const store = new InMemoryOrchestrationStore();
    const service = createMultiAgentService({ store, engine: engine(async () => engineOutcome()) });
    // A queued run is what the job worker would pick up; cancellation is a state change on
    // the record, and the worker honours it before dispatching anything.
    const queued = await store.create({
      id: 'orch_queued',
      ownerRef: 'acct_owner',
      projectId: null,
      workspaceId: null,
      instruction: 'go',
      status: 'queued',
      limits: (await service.capabilities()).limits,
      plan: null,
      usage: {
        inputTokens: 0,
        outputTokens: 0,
        credits: 0,
        modelCalls: 0,
        provider: null,
        model: null,
      },
      engineVersion: null,
      contractVersion: null,
      incompleteReason: null,
      error: null,
      idempotencyKey: null,
      revision: 1,
      createdAt: '2026-12-24T12:00:00.000Z',
      updatedAt: '2026-12-24T12:00:00.000Z',
      startedAt: null,
      finishedAt: null,
    });
    const cancelled = await service.cancel('acct_owner', queued.id);
    expect(cancelled?.status).toBe('cancelled');
    expect(cancelled?.incompleteReason).toMatch(/Cancelled/);

    const finished = await service.submit('acct_owner', { instruction: 'go' });
    const untouched = await service.cancel('acct_owner', finished.orchestration.id);
    expect(untouched?.status).toBe('completed');
  });
});

describe('orchestration routes', () => {
  it('publishes capabilities and agents without needing identity', async () => {
    const app = mount(createMultiAgentService({ store: new InMemoryOrchestrationStore() }));
    const capabilities = await app.inject({
      method: 'GET',
      url: '/api/orchestrations/capabilities',
    });
    expect(capabilities.statusCode).toBe(200);
    const body = capabilities.json() as { capabilities: { enabled: boolean; agents: unknown[] } };
    expect(body.capabilities.enabled).toBe(false);
    expect(body.capabilities.agents).toHaveLength(10);
    const agents = await app.inject({ method: 'GET', url: '/api/orchestrations/agents' });
    expect((agents.json() as { agents: unknown[] }).agents).toHaveLength(10);
  });

  it('fails every owner route closed', async () => {
    const app = mount(createMultiAgentService({ store: new InMemoryOrchestrationStore() }));
    const calls = [
      { method: 'POST' as const, url: '/api/orchestrations', payload: { instruction: 'go' } },
      { method: 'GET' as const, url: '/api/orchestrations' },
      { method: 'GET' as const, url: '/api/orchestrations/orch_1' },
      { method: 'GET' as const, url: '/api/orchestrations/orch_1/events' },
      { method: 'POST' as const, url: '/api/orchestrations/orch_1/cancel' },
    ];
    for (const call of calls) {
      const response = await app.inject(call);
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'AGENT_IDENTITY_UNAVAILABLE',
      );
    }
  });
});
