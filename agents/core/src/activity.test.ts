/**
 * Activity, timeline and metrics (Step 80).
 *
 * Redaction drops what it does not recognise, ordering comes from the sequence rather than
 * the clock, overlap is measured rather than assumed, and every figure that cannot be
 * computed says so instead of returning a zero that looks like a fact.
 */

import { describe, expect, it } from 'vitest';

import {
  ACTIVITY_EVENT_TYPES,
  buildOverview,
  buildTimeline,
  classifyAgentHealth,
  computeAgentMetrics,
  isActivityEventType,
  MIN_SAMPLE_FOR_RATE,
  redactActivityMetadata,
  redactActivityValue,
  REDACTED,
  toActivityRecords,
  type ActivityEventRecord,
} from './activity.js';
import type { OrchestrationRecord, OrchestrationTaskRecord } from './persistence.js';

const OWNER = 'acct_monitor';

function engineEvent(overrides: Record<string, unknown> = {}) {
  return {
    schema_version: '1',
    event_id: 'evt_1',
    orchestration_id: 'orch_1',
    correlation_id: 'req_1',
    sequence: 1,
    type: 'agent.started',
    at: '2026-12-25T10:00:00.000Z',
    task_id: 'task_1',
    agent_id: 'research',
    duration_ms: null as number | null,
    error_code: null as string | null,
    metadata: {},
    ...overrides,
  };
}

function task(overrides: Record<string, unknown> = {}): OrchestrationTaskRecord {
  return {
    id: 'row_1',
    orchestrationId: 'orch_1',
    ownerRef: OWNER,
    taskId: 'task_1',
    agentId: 'research',
    taskType: 'research',
    title: 'Research',
    dependsOn: [],
    status: 'completed',
    attempt: 1,
    summary: 'done',
    error: null,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      credits: 2,
      modelCalls: 1,
      provider: 'offline',
      model: 'x',
    },
    verification: { state: 'verified', confidence: 'medium' },
    updatedAt: '2026-12-25T10:00:05.000Z',
    ...overrides,
  } as unknown as OrchestrationTaskRecord;
}

function run(overrides: Record<string, unknown> = {}): OrchestrationRecord {
  return {
    id: 'orch_1',
    ownerRef: OWNER,
    projectId: null,
    workspaceId: null,
    instruction: 'do the thing',
    status: 'completed',
    limits: {},
    plan: null,
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      credits: 2,
      modelCalls: 1,
      provider: 'offline',
      model: 'x',
    },
    engineVersion: '1.0.0',
    contractVersion: '1.0',
    incompleteReason: null,
    error: null,
    idempotencyKey: null,
    revision: 1,
    createdAt: '2026-12-25T10:00:00.000Z',
    updatedAt: '2026-12-25T10:00:10.000Z',
    startedAt: '2026-12-25T10:00:00.000Z',
    finishedAt: '2026-12-25T10:00:10.000Z',
    ...overrides,
  } as unknown as OrchestrationRecord;
}

describe('the activity vocabulary', () => {
  it('is closed and free of duplicates', () => {
    expect(new Set(ACTIVITY_EVENT_TYPES).size).toBe(ACTIVITY_EVENT_TYPES.length);
    expect(isActivityEventType('agent.started')).toBe(true);
    expect(isActivityEventType('agent.did_something')).toBe(false);
  });

  it('drops metadata keys it does not recognise', () => {
    expect(
      redactActivityMetadata({ prompt: 'the whole instruction', agent_id: 'research' }),
    ).toEqual({
      agent_id: 'research',
    });
  });

  it('redacts a credential whatever key it sits under', () => {
    expect(
      redactActivityMetadata({ model: 'sk-abcdefghijklmnop', provider: 'Bearer abcdefghijkl' }),
    ).toEqual({ model: REDACTED, provider: REDACTED });
  });

  it('truncates a long value rather than storing it', () => {
    expect(String(redactActivityValue('x'.repeat(500)))).toHaveLength(200);
  });

  it('keeps scalars intact', () => {
    expect(redactActivityValue(7)).toBe(7);
    expect(redactActivityValue(false)).toBe(false);
    expect(redactActivityValue(null)).toBeNull();
  });
});

describe('normalising engine activity', () => {
  it('orders by sequence and derives a stable id', () => {
    const records = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: 'orch_1',
      events: [
        engineEvent({ sequence: 2, type: 'agent.completed' }),
        engineEvent({ sequence: 1, type: 'agent.started' }),
      ],
    });
    expect(records.map((entry) => entry.sequence)).toEqual([1, 2]);
    expect(records[0]?.id).toBe('orch_1:1');
  });

  it('refuses an event type outside the vocabulary', () => {
    expect(
      toActivityRecords({
        ownerRef: OWNER,
        orchestrationId: 'orch_1',
        events: [engineEvent({ type: 'agent.invented' })],
      }),
    ).toEqual([]);
  });

  it('gives the same id to the same event on a second ingest', () => {
    const first = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: 'orch_1',
      events: [engineEvent()],
    });
    const second = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: 'orch_1',
      events: [engineEvent()],
    });
    expect(first[0]?.id).toBe(second[0]?.id);
  });
});

describe('timeline reconstruction', () => {
  const events: ActivityEventRecord[] = toActivityRecords({
    ownerRef: OWNER,
    orchestrationId: 'orch_1',
    events: [
      engineEvent({
        sequence: 1,
        type: 'orchestration.created',
        task_id: null,
        agent_id: null,
        at: '2026-12-25T10:00:00.000Z',
      }),
      engineEvent({
        sequence: 2,
        type: 'agent.started',
        task_id: 'task_a',
        agent_id: 'research',
        at: '2026-12-25T10:00:01.000Z',
      }),
      engineEvent({
        sequence: 3,
        type: 'agent.started',
        task_id: 'task_b',
        agent_id: 'writing',
        at: '2026-12-25T10:00:01.500Z',
      }),
      engineEvent({
        sequence: 4,
        type: 'agent.completed',
        task_id: 'task_a',
        agent_id: 'research',
        at: '2026-12-25T10:00:04.000Z',
        duration_ms: 3000,
      }),
      engineEvent({
        sequence: 5,
        type: 'agent.completed',
        task_id: 'task_b',
        agent_id: 'writing',
        at: '2026-12-25T10:00:06.000Z',
        duration_ms: 4500,
      }),
      engineEvent({
        sequence: 6,
        type: 'orchestration.completed',
        task_id: null,
        agent_id: null,
        at: '2026-12-25T10:00:07.000Z',
      }),
    ],
  });

  it('builds one lane per task with its own measured span', () => {
    const timeline = buildTimeline(events);
    expect(timeline.lanes).toHaveLength(2);
    expect(timeline.lanes[0]?.durationMs).toBe(3000);
    expect(timeline.durationMs).toBe(7000);
  });

  it('reports overlap instead of implying sequential work', () => {
    expect(buildTimeline(events).concurrent).toBe(true);
  });

  it('says a single task was not concurrent', () => {
    expect(buildTimeline(events.filter((event) => event.taskId !== 'task_b')).concurrent).toBe(
      false,
    );
  });

  it('carries the failure code onto the lane', () => {
    const failed = toActivityRecords({
      ownerRef: OWNER,
      orchestrationId: 'orch_1',
      events: [
        engineEvent({ sequence: 1, type: 'agent.started' }),
        engineEvent({
          sequence: 2,
          type: 'agent.failed',
          error_code: 'PROVIDER_TIMEOUT',
          at: '2026-12-25T10:00:02.000Z',
        }),
      ],
    });
    expect(buildTimeline(failed).lanes[0]?.errorCode).toBe('PROVIDER_TIMEOUT');
  });
});

describe('agent metrics', () => {
  const events = toActivityRecords({
    ownerRef: OWNER,
    orchestrationId: 'orch_1',
    events: [
      engineEvent({ sequence: 1, type: 'agent.started' }),
      engineEvent({ sequence: 2, type: 'agent.retried', at: '2026-12-25T10:00:01.000Z' }),
      engineEvent({
        sequence: 3,
        type: 'agent.completed',
        at: '2026-12-25T10:00:02.000Z',
        duration_ms: 2000,
        metadata: { tokens_input: 10, tokens_output: 4, credits: 2 },
      }),
    ],
  });

  it('reports insufficient data rather than a confident rate', () => {
    const metrics = computeAgentMetrics({ agentIds: ['research'], tasks: [task()], events });
    expect(metrics[0]?.availability).toBe('insufficient_data');
    expect(metrics[0]?.notes.join(' ')).toMatch(/not a rate/);
  });

  it('distinguishes zero activity from insufficient data', () => {
    const metrics = computeAgentMetrics({ agentIds: ['review'], tasks: [], events: [] });
    expect(metrics[0]?.availability).toBe('no_activity');
    expect(metrics[0]?.averageDurationMs).toBeNull();
  });

  it('computes a real rate and median once the sample is large enough', () => {
    const tasks = Array.from({ length: MIN_SAMPLE_FOR_RATE }, (_, index) =>
      task({
        id: `row_${index}`,
        taskId: `task_${index}`,
        updatedAt: `2026-12-25T10:00:0${index}.000Z`,
      }),
    );
    const metrics = computeAgentMetrics({ agentIds: ['research'], tasks, events });
    expect(metrics[0]?.availability).toBe('reported');
    expect(metrics[0]?.successRate).toBe(1);
    expect(metrics[0]?.medianDurationMs).toBe(2000);
    expect(metrics[0]?.retries).toBe(1);
  });

  it('says when a duration was never measured', () => {
    const metrics = computeAgentMetrics({
      agentIds: ['research'],
      tasks: [task()],
      events: toActivityRecords({
        ownerRef: OWNER,
        orchestrationId: 'orch_1',
        events: [engineEvent({ sequence: 1, type: 'agent.started' })],
      }),
    });
    expect(metrics[0]?.notes.join(' ')).toMatch(/no measured duration/);
  });
});

describe('overview', () => {
  it('counts real states and averages measured durations', () => {
    const overview = buildOverview({
      orchestrations: [
        run(),
        run({ id: 'orch_2', status: 'failed', finishedAt: '2026-12-25T10:00:20.000Z' }),
      ],
      tasks: [task(), task({ id: 'row_2', status: 'pending' })],
    });
    expect(overview.orchestrations).toBe(2);
    expect(overview.completed).toBe(1);
    expect(overview.failed).toBe(1);
    expect(overview.tasksPending).toBe(1);
    expect(overview.averageDurationMs).toBe(15000);
    expect(overview.usageSource).toBe('recorded');
  });

  it('admits when nothing is measured', () => {
    const overview = buildOverview({
      orchestrations: [
        run({
          finishedAt: null,
          usage: {
            inputTokens: 0,
            outputTokens: 0,
            credits: 0,
            modelCalls: 0,
            provider: null,
            model: null,
          },
        }),
      ],
      tasks: [],
    });
    expect(overview.averageDurationMs).toBeNull();
    expect(overview.notes.join(' ')).toMatch(/no average duration/i);
    expect(overview.usageSource).toBe('none');
  });
});

describe('agent health', () => {
  it('does not call an agent healthy because it is registered', () => {
    expect(
      classifyAgentHealth({
        agentId: 'research',
        registered: true,
        engineReachable: true,
        tasks: [],
      }).state,
    ).toBe('unknown');
  });

  it('marks an agent unavailable when the engine cannot be reached', () => {
    const health = classifyAgentHealth({
      agentId: 'research',
      registered: true,
      engineReachable: false,
      tasks: [task()],
    });
    expect(health.state).toBe('unavailable');
    expect(health.reason).toMatch(/engine/i);
  });

  it('marks an agent degraded after repeated recent failures', () => {
    const health = classifyAgentHealth({
      agentId: 'coding',
      registered: true,
      engineReachable: true,
      tasks: [
        task({ status: 'failed' }),
        task({ id: 'row_2', status: 'failed' }),
        task({ id: 'row_3' }),
      ],
    });
    expect(health.state).toBe('degraded');
    expect(health.recentFailures).toBe(2);
  });

  it('marks an agent unavailable when it is not registered at all', () => {
    expect(
      classifyAgentHealth({ agentId: 'ghost', registered: false, engineReachable: true, tasks: [] })
        .state,
    ).toBe('unavailable');
  });
});
