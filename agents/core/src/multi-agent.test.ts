/**
 * The multi-agent core (Step 79).
 *
 * What must hold before any agent runs: limits are bounded, a plan is acyclic and within
 * depth and agent limits, a task can only use tools its agent declares and the caller
 * allowed, a response that does not match the contract is refused, and the published status
 * never calls a failed task finished.
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_ORCHESTRATION_LIMITS,
  LimitError,
  ORCHESTRATION_CONTRACT_VERSION,
  addUsage,
  aggregateUsage,
  authorizeDelegation,
  blockedTasks,
  buildDelegationGraph,
  clampLimits,
  createEngineClient,
  engineSettingsFromEnv,
  headline,
  parseEngineResponse,
  readyTasks,
  reportOutcome,
  revalidateTaskExecution,
  toWireRequest,
  withinBudget,
  type AgentDescriptor,
  type DelegatedTask,
  type EngineOutcome,
  type EngineRequestInput,
  type TaskOutcome,
} from './index.js';

const DESCRIPTORS: readonly AgentDescriptor[] = [
  {
    id: 'coding',
    name: 'Coding Agent',
    version: '1.0.0',
    taskTypes: ['coding'],
    tools: ['project.read', 'project.write', 'tests.run'],
    contextAccess: 'task_and_project',
    maxTokens: 8_000,
    timeoutSeconds: 240,
    available: true,
  },
  {
    id: 'review',
    name: 'Review Agent',
    version: '1.0.0',
    taskTypes: ['review'],
    tools: ['project.read'],
    contextAccess: 'task',
    maxTokens: 5_000,
    timeoutSeconds: 120,
    available: true,
  },
  {
    id: 'retired',
    name: 'Retired Agent',
    version: '0.9.0',
    taskTypes: ['review'],
    tools: ['project.read'],
    contextAccess: 'task',
    maxTokens: 1_000,
    timeoutSeconds: 30,
    available: false,
  },
];

function task(overrides: Partial<DelegatedTask> & { id: string }): DelegatedTask {
  return {
    title: `Task ${overrides.id}`,
    taskType: 'coding',
    agentId: 'coding',
    dependsOn: [],
    requiredTools: ['project.read'],
    depth: 1,
    requiresApproval: false,
    ...overrides,
  };
}

function input(overrides: Partial<EngineRequestInput> = {}): EngineRequestInput {
  return {
    requestId: 'req_1',
    ownerRef: 'acct_owner',
    projectId: 'prj_1',
    workspaceId: null,
    instruction: 'implement the endpoint and test it',
    allowedTools: ['project.read', 'tests.run'],
    context: { taskContext: {}, projectContext: {}, shared: {}, private: {}, memoryBlock: '' },
    limits: DEFAULT_ORCHESTRATION_LIMITS,
    requestedAgents: [],
    now: '2026-12-24T12:00:00.000Z',
    ...overrides,
  };
}

function outcome(overrides: Partial<TaskOutcome> & { taskId: string }): TaskOutcome {
  return {
    agentId: 'coding',
    status: 'completed',
    summary: 'did it',
    findings: [],
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      credits: 1,
      modelCalls: 1,
      provider: 'offline',
      model: 'x',
    },
    verification: { state: 'verified', confidence: 'high', notes: [] },
    attempts: 1,
    error: null,
    ...overrides,
  };
}

function engineOutcome(overrides: Partial<EngineOutcome> = {}): EngineOutcome {
  return {
    contractVersion: ORCHESTRATION_CONTRACT_VERSION,
    engineVersion: '1.0.0',
    requestId: 'req_1',
    status: 'completed',
    plan: {
      primaryHandles: false,
      rationale: 'delegating',
      tasks: [task({ id: 'task_1' })],
      agentIds: ['coding'],
      notes: [],
    },
    results: [outcome({ taskId: 'task_1' })],
    synthesis: {
      answer: 'done',
      verifiedTaskIds: ['task_1'],
      unverifiedTaskIds: [],
      failedTaskIds: [],
      contradictions: [],
      confidence: 'high',
    },
    usage: {
      inputTokens: 10,
      outputTokens: 5,
      credits: 1,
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

describe('limits', () => {
  it('fills in the platform defaults', () => {
    expect(clampLimits()).toEqual(DEFAULT_ORCHESTRATION_LIMITS);
  });

  it('refuses a limit outside its bounds instead of clamping silently', () => {
    expect(() => clampLimits({ maxAgents: 99 })).toThrow(LimitError);
    expect(() => clampLimits({ maxAgents: 99 })).toThrow(/between 1 and 12/);
  });

  it('refuses a non-numeric limit', () => {
    expect(() => clampLimits({ maxTokens: Number.NaN })).toThrow(/must be a number/);
  });

  it('refuses a per-task budget larger than the whole orchestration', () => {
    expect(() => clampLimits({ maxTokens: 2_000, tokenBudgetPerTask: 4_000 })).toThrow(
      /whole orchestration/,
    );
  });

  it('refuses more concurrency than agents', () => {
    expect(() => clampLimits({ maxAgents: 2, maxConcurrency: 4 })).toThrow(/Concurrency/);
  });

  it('knows when a spend would exceed the budget', () => {
    const limits = { ...DEFAULT_ORCHESTRATION_LIMITS, maxTokens: 1_000, maxCredits: 2 };
    expect(withinBudget(limits, { tokens: 900, credits: 1 }, { tokens: 100, credits: 1 })).toBe(
      true,
    );
    expect(withinBudget(limits, { tokens: 900, credits: 1 }, { tokens: 200, credits: 1 })).toBe(
      false,
    );
    expect(withinBudget(limits, { tokens: 0, credits: 2 }, { tokens: 10, credits: 1 })).toBe(false);
  });
});

describe('the delegation graph', () => {
  it('orders dependencies before dependents', () => {
    const graph = buildDelegationGraph(
      [
        task({ id: 'task_2', dependsOn: ['task_1'], agentId: 'review', taskType: 'review' }),
        task({ id: 'task_1' }),
      ],
      DEFAULT_ORCHESTRATION_LIMITS,
    );
    expect(graph.order).toEqual(['task_1', 'task_2']);
    expect(graph.problems).toEqual([]);
  });

  it('refuses a cycle', () => {
    const graph = buildDelegationGraph(
      [
        task({ id: 'task_1', dependsOn: ['task_2'] }),
        task({ id: 'task_2', dependsOn: ['task_1'] }),
      ],
      DEFAULT_ORCHESTRATION_LIMITS,
    );
    expect(graph.problems.map((problem) => problem.code)).toContain('CYCLE');
    expect(graph.order).toEqual([]);
  });

  it('refuses a self dependency', () => {
    const graph = buildDelegationGraph(
      [task({ id: 'task_1', dependsOn: ['task_1'] })],
      DEFAULT_ORCHESTRATION_LIMITS,
    );
    expect(graph.problems.map((problem) => problem.code)).toContain('SELF_DEPENDENCY');
  });

  it('refuses an unknown dependency', () => {
    const graph = buildDelegationGraph(
      [task({ id: 'task_1', dependsOn: ['task_9'] })],
      DEFAULT_ORCHESTRATION_LIMITS,
    );
    expect(graph.problems.map((problem) => problem.code)).toContain('UNKNOWN_DEPENDENCY');
  });

  it('refuses a duplicate task id', () => {
    const graph = buildDelegationGraph(
      [task({ id: 'task_1' }), task({ id: 'task_1' })],
      DEFAULT_ORCHESTRATION_LIMITS,
    );
    expect(graph.problems.map((problem) => problem.code)).toContain('DUPLICATE_TASK');
  });

  it('refuses a plan deeper than the limit', () => {
    const graph = buildDelegationGraph([task({ id: 'task_1', depth: 3 })], {
      ...DEFAULT_ORCHESTRATION_LIMITS,
      maxDepth: 2,
    });
    expect(graph.problems.map((problem) => problem.code)).toContain('DEPTH_LIMIT_REACHED');
  });

  it('refuses more agents than the limit allows', () => {
    const graph = buildDelegationGraph(
      [
        task({ id: 'task_1', agentId: 'coding' }),
        task({ id: 'task_2', agentId: 'review', taskType: 'review' }),
      ],
      { ...DEFAULT_ORCHESTRATION_LIMITS, maxAgents: 1 },
    );
    expect(graph.problems.map((problem) => problem.code)).toContain('AGENT_LIMIT_REACHED');
  });

  it('knows which tasks are ready and which are blocked', () => {
    const tasks = [task({ id: 'task_1' }), task({ id: 'task_2', dependsOn: ['task_1'] })];
    expect(readyTasks(tasks, {}).map((entry) => entry.id)).toEqual(['task_1']);
    expect(readyTasks(tasks, { task_1: 'completed' }).map((entry) => entry.id)).toEqual(['task_2']);
    expect(blockedTasks(tasks, { task_1: 'failed' }).map((entry) => entry.id)).toEqual(['task_2']);
  });
});

describe('tool authorization', () => {
  it('grants only tools the agent declares and the caller allowed', () => {
    const decision = authorizeDelegation({
      tasks: [
        task({ id: 'task_1', requiredTools: ['project.read', 'project.write', 'tests.run'] }),
      ],
      descriptors: DESCRIPTORS,
      allowedTools: ['project.read', 'tests.run'],
    });
    expect(decision.tasks[0]?.requiredTools).toEqual(['project.read', 'tests.run']);
    expect(decision.withheld.map((entry) => entry.tool)).toContain('project.write');
    expect(decision.refused).toEqual([]);
  });

  it('marks a project-changing tool as needing approval', () => {
    const decision = authorizeDelegation({
      tasks: [task({ id: 'task_1', requiredTools: ['project.write'] })],
      descriptors: DESCRIPTORS,
      allowedTools: ['project.read', 'project.write'],
    });
    expect(decision.tasks[0]?.requiresApproval).toBe(true);
    expect(decision.approvals.map((entry) => entry.tool)).toEqual(['project.write']);
  });

  it('refuses a tool the agent does not declare, so an agent cannot widen itself', () => {
    const decision = authorizeDelegation({
      tasks: [
        task({
          id: 'task_1',
          agentId: 'review',
          taskType: 'review',
          requiredTools: ['project.write'],
        }),
      ],
      descriptors: DESCRIPTORS,
      allowedTools: ['project.read', 'project.write'],
    });
    expect(decision.tasks[0]?.requiredTools).toEqual([]);
    expect(decision.withheld[0]?.reason).toMatch(/does not declare it/);
  });

  it('refuses a tool outside the platform catalogue', () => {
    const decision = authorizeDelegation({
      tasks: [task({ id: 'task_1', requiredTools: ['shell.exec'] as never })],
      descriptors: DESCRIPTORS,
      allowedTools: ['shell.exec'] as never,
    });
    expect(decision.withheld[0]?.reason).toMatch(/catalogue/);
  });

  it('refuses an unknown agent rather than substituting one', () => {
    const decision = authorizeDelegation({
      tasks: [task({ id: 'task_1', agentId: 'ghost' })],
      descriptors: DESCRIPTORS,
      allowedTools: ['project.read'],
    });
    expect(decision.refused[0]?.code).toBe('AGENT_UNKNOWN');
    expect(decision.tasks).toEqual([]);
  });

  it('refuses an unavailable agent', () => {
    const decision = authorizeDelegation({
      tasks: [task({ id: 'task_1', agentId: 'retired', taskType: 'review' })],
      descriptors: DESCRIPTORS,
      allowedTools: ['project.read'],
    });
    expect(decision.refused[0]?.code).toBe('AGENT_UNAVAILABLE');
  });

  it('re-checks at execution time and refuses an unapproved side effect', () => {
    const codingTask = task({ id: 'task_1', requiredTools: ['project.write'] });
    const descriptor = DESCRIPTORS[0]!;
    expect(
      revalidateTaskExecution({
        task: codingTask,
        descriptor,
        allowedTools: ['project.write'],
        approvedTools: [],
      }).ok,
    ).toBe(false);
    expect(
      revalidateTaskExecution({
        task: codingTask,
        descriptor,
        allowedTools: ['project.write'],
        approvedTools: ['project.write'],
      }).ok,
    ).toBe(true);
  });

  it('re-checks that a tool is still allowed and still declared', () => {
    const descriptor = DESCRIPTORS[0]!;
    const codingTask = task({ id: 'task_1', requiredTools: ['project.read'] });
    expect(
      revalidateTaskExecution({
        task: codingTask,
        descriptor,
        allowedTools: [],
        approvedTools: [],
      }).reason,
    ).toMatch(/no longer allowed/);
    expect(
      revalidateTaskExecution({
        task: task({ id: 'task_2', requiredTools: ['project.write'] }),
        descriptor: DESCRIPTORS[1]!,
        allowedTools: ['project.write'],
        approvedTools: ['project.write'],
      }).reason,
    ).toMatch(/no longer declares/);
  });
});

describe('the contract', () => {
  it('builds a wire request with the version and a narrowed tool list', () => {
    const wire = toWireRequest(input({ allowedTools: ['project.read'] }));
    expect(wire['contract_version']).toBe(ORCHESTRATION_CONTRACT_VERSION);
    expect(wire['allowed_tools']).toEqual(['project.read']);
    expect(wire['owner_ref']).toBe('acct_owner');
  });

  it('refuses an empty instruction', () => {
    expect(() => toWireRequest(input({ instruction: '   ' }))).toThrow(/needs an instruction/);
  });

  it('refuses an instruction longer than the engine accepts', () => {
    expect(() => toWireRequest(input({ instruction: 'x'.repeat(8_001) }))).toThrow(/8000/);
  });

  it('refuses a request with no owner, because usage could not be attributed', () => {
    expect(() => toWireRequest(input({ ownerRef: ' ' }))).toThrow(/needs an owner/);
  });

  it('parses a well-formed engine response', () => {
    const parsed = parseEngineResponse({
      contract_version: '1.0',
      engine_version: '1.0.0',
      request_id: 'req_1',
      status: 'completed',
      plan: { primary_handles: false, rationale: 'r', tasks: [], agent_ids: ['coding'], notes: [] },
      results: [
        {
          task_id: 'task_1',
          agent_id: 'coding',
          status: 'completed',
          summary: 'ok',
          findings: [],
          evidence: [],
          usage: {
            input_tokens: 1,
            output_tokens: 2,
            credits: 0,
            model_calls: 1,
            provider: 'offline',
            model: 'x',
          },
          verification: { state: 'verified', confidence: 'high', notes: [] },
          attempts: 1,
          error: null,
        },
      ],
      synthesis: {
        answer: 'ok',
        verified_task_ids: ['task_1'],
        unverified_task_ids: [],
        failed_task_ids: [],
        contradictions: [],
        confidence: 'high',
      },
      usage: {
        input_tokens: 1,
        output_tokens: 2,
        credits: 0,
        model_calls: 1,
        provider: 'offline',
        model: 'x',
      },
      approvals: [],
      events: [],
      errors: [],
    });
    expect(parsed.results[0]?.status).toBe('completed');
    expect(parsed.results[0]?.usage.inputTokens).toBe(1);
  });

  it('refuses a response from a different contract version', () => {
    expect(() => parseEngineResponse({ contract_version: '2.0' })).toThrow(/contract 2\.0/);
  });

  it('refuses a response with a missing or wrongly typed field', () => {
    expect(() =>
      parseEngineResponse({
        contract_version: '1.0',
        engine_version: '1.0.0',
        request_id: 'req_1',
        status: 'completed',
        plan: { primary_handles: 'yes', rationale: 'r', tasks: [], agent_ids: [], notes: [] },
        results: [],
        synthesis: {
          answer: '',
          verified_task_ids: [],
          unverified_task_ids: [],
          failed_task_ids: [],
          contradictions: [],
          confidence: 'high',
        },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          credits: 0,
          model_calls: 0,
          provider: null,
          model: null,
        },
        approvals: [],
        events: [],
        errors: [],
      }),
    ).toThrow(/primary_handles must be a boolean/);
  });

  it('refuses an unknown status rather than mapping it to something plausible', () => {
    expect(() =>
      parseEngineResponse({
        contract_version: '1.0',
        engine_version: '1.0.0',
        request_id: 'req_1',
        status: 'finished',
        plan: { primary_handles: false, rationale: '', tasks: [], agent_ids: [], notes: [] },
        results: [],
        synthesis: {
          answer: '',
          verified_task_ids: [],
          unverified_task_ids: [],
          failed_task_ids: [],
          contradictions: [],
          confidence: 'low',
        },
        usage: {
          input_tokens: 0,
          output_tokens: 0,
          credits: 0,
          model_calls: 0,
          provider: null,
          model: null,
        },
        approvals: [],
        events: [],
        errors: [],
      }),
    ).toThrow(/status must be one of/);
  });
});

describe('the engine bridge', () => {
  it('reports itself unconfigured when no URL or token is set', async () => {
    const client = createEngineClient(engineSettingsFromEnv({} as NodeJS.ProcessEnv));
    expect(client.configured).toBe(false);
    await expect(client.orchestrate(input())).rejects.toMatchObject({
      code: 'AGENT_ENGINE_NOT_CONFIGURED',
    });
  });

  it('sends the token and returns a parsed outcome', async () => {
    let seenAuth: string | null = null;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      seenAuth = (init.headers as Record<string, string>)['authorization'] ?? null;
      return new Response(
        JSON.stringify({
          contract_version: '1.0',
          engine_version: '1.0.0',
          request_id: 'req_1',
          status: 'completed',
          plan: {
            primary_handles: true,
            rationale: 'r',
            tasks: [],
            agent_ids: ['primary'],
            notes: [],
          },
          results: [],
          synthesis: {
            answer: '',
            verified_task_ids: [],
            unverified_task_ids: [],
            failed_task_ids: [],
            contradictions: [],
            confidence: 'low',
          },
          usage: {
            input_tokens: 0,
            output_tokens: 0,
            credits: 0,
            model_calls: 0,
            provider: null,
            model: null,
          },
          approvals: [],
          events: [],
          errors: [],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as unknown as typeof fetch;
    const client = createEngineClient(
      { url: 'http://engine', token: 'secret', timeoutMs: 1_000, attempts: 1 },
      fetchImpl,
    );
    const result = await client.orchestrate(input());
    expect(seenAuth).toBe('Bearer secret');
    expect(result.plan.primaryHandles).toBe(true);
  });

  it('retries a server error, then reports failure', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('boom', { status: 503 });
    }) as unknown as typeof fetch;
    const client = createEngineClient(
      { url: 'http://engine', token: 't', timeoutMs: 1_000, attempts: 2 },
      fetchImpl,
    );
    await expect(client.orchestrate(input())).rejects.toMatchObject({
      code: 'AGENT_ENGINE_FAILED',
    });
    expect(calls).toBe(2);
  });

  it('does not retry a refusal the engine will repeat', async () => {
    let calls = 0;
    const fetchImpl = (async () => {
      calls += 1;
      return new Response('{"detail":"bad"}', { status: 400 });
    }) as unknown as typeof fetch;
    const client = createEngineClient(
      { url: 'http://engine', token: 't', timeoutMs: 1_000, attempts: 3 },
      fetchImpl,
    );
    await expect(client.orchestrate(input())).rejects.toMatchObject({
      code: 'AGENT_ENGINE_FAILED',
    });
    expect(calls).toBe(1);
  });

  it('reports a timeout as a timeout, not as an empty result', async () => {
    const fetchImpl = (async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }) as unknown as typeof fetch;
    const client = createEngineClient(
      { url: 'http://engine', token: 't', timeoutMs: 50, attempts: 1 },
      fetchImpl,
    );
    await expect(client.orchestrate(input())).rejects.toMatchObject({
      code: 'AGENT_ENGINE_TIMEOUT',
    });
  });

  it('reports a contract mismatch as a contract failure', async () => {
    const fetchImpl = (async () =>
      new Response(JSON.stringify({ contract_version: '9.0' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;
    const client = createEngineClient(
      { url: 'http://engine', token: 't', timeoutMs: 1_000, attempts: 1 },
      fetchImpl,
    );
    await expect(client.orchestrate(input())).rejects.toMatchObject({
      code: 'AGENT_ENGINE_CONTRACT',
    });
  });
});

describe('truthful reporting', () => {
  it('reports a completed run with verified results as completed', () => {
    const report = reportOutcome(engineOutcome());
    expect(report.status).toBe('completed');
    expect(report.confidence).toBe('high');
    expect(report.incompleteReason).toBeNull();
  });

  it('never calls a run completed when a task failed', () => {
    const report = reportOutcome(
      engineOutcome({
        results: [
          outcome({ taskId: 'task_1' }),
          outcome({ taskId: 'task_2', status: 'failed', summary: '', error: 'provider down' }),
        ],
      }),
    );
    expect(report.status).toBe('partially_completed');
    expect(report.failedTaskIds).toEqual(['task_2']);
    expect(report.incompleteReason).toMatch(/did not complete/);
  });

  it('reports a run with no results as failed, whatever the engine said', () => {
    const report = reportOutcome(engineOutcome({ results: [], status: 'completed' }));
    expect(report.status).toBe('failed');
    expect(report.confidence).toBe('low');
  });

  it('keeps unverified results visible as unverified', () => {
    const report = reportOutcome(
      engineOutcome({
        results: [
          outcome({
            taskId: 'task_1',
            verification: { state: 'unverified', confidence: 'low', notes: ['offline'] },
          }),
        ],
      }),
    );
    expect(report.unverifiedTaskIds).toEqual(['task_1']);
    expect(report.confidence).toBe('medium');
    expect(report.incompleteReason).toMatch(/unverified/);
  });

  it('surfaces contradictions in the reason', () => {
    const report = reportOutcome(
      engineOutcome({
        synthesis: {
          answer: 'x',
          verifiedTaskIds: ['task_1'],
          unverifiedTaskIds: [],
          failedTaskIds: [],
          contradictions: ['data_analysis says 42, review says 41'],
          confidence: 'medium',
        },
      }),
    );
    expect(report.contradictions).toHaveLength(1);
    expect(report.incompleteReason).toMatch(/contradiction/);
  });

  it('aggregates usage across agents', () => {
    const total = aggregateUsage([outcome({ taskId: 'a' }), outcome({ taskId: 'b' })]);
    expect(total.credits).toBe(2);
    expect(total.modelCalls).toBe(2);
    expect(addUsage(total, total).inputTokens).toBe(40);
  });

  it('flags that approvals are required', () => {
    const report = reportOutcome(
      engineOutcome({
        approvals: [
          { taskId: 'task_1', agentId: 'coding', tool: 'project.write', reason: 'changes files' },
        ],
      }),
    );
    expect(report.approvalsRequired).toBe(true);
  });

  it('writes a headline that matches the real status', () => {
    const direct = engineOutcome({
      plan: {
        primaryHandles: true,
        rationale: 'simple',
        tasks: [],
        agentIds: ['primary'],
        notes: [],
      },
    });
    expect(headline(reportOutcome(direct), direct)).toMatch(/answered this directly/);
    const partial = engineOutcome({
      results: [
        outcome({ taskId: 'task_1' }),
        outcome({ taskId: 'task_2', status: 'failed', summary: '', error: 'down' }),
      ],
    });
    expect(headline(reportOutcome(partial), partial)).toMatch(/1 of 2 task\(s\) completed/);
    const failed = engineOutcome({ results: [] });
    expect(headline(reportOutcome(failed), failed)).toMatch(/failed and produced no result/);
  });
});
