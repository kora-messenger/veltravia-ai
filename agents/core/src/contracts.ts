/**
 * The TypeScript half of the Python contract (Step 79).
 *
 * Validated in both directions, by hand, because this repository does not take a schema
 * dependency for a boundary with one peer: the request is built here, and the response is
 * parsed here field by field. A response that does not match is an error, never a partly
 * filled object, because this data decides what the product tells the user an agent did.
 */

import { ORCHESTRATION_CONTRACT_VERSION } from './types.js';
import type {
  AgentFinding,
  AgentTool,
  ApprovalRequirement,
  DelegatedTask,
  EngineOutcome,
  EngineRequestInput,
  OrchestrationPlan,
  Synthesis,
  TaskOutcome,
  TaskStatus,
  TaskType,
  UsageReport,
  VerificationState,
} from './types.js';

export class ContractError extends Error {
  readonly code = 'AGENT_CONTRACT_INVALID';

  constructor(message: string) {
    super(message);
    this.name = 'ContractError';
  }
}

function record(value: unknown, field: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ContractError(`${field} must be an object.`);
  }
  return value as Record<string, unknown>;
}

function string(value: unknown, field: string): string {
  if (typeof value !== 'string') throw new ContractError(`${field} must be a string.`);
  return value;
}

function nullableString(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return string(value, field);
}

function number(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new ContractError(`${field} must be a finite number.`);
  }
  return value;
}

function boolean(value: unknown, field: string): boolean {
  if (typeof value !== 'boolean') throw new ContractError(`${field} must be a boolean.`);
  return value;
}

function array(value: unknown, field: string): readonly unknown[] {
  if (!Array.isArray(value)) throw new ContractError(`${field} must be an array.`);
  return value;
}

function oneOf<T extends string>(value: unknown, field: string, allowed: readonly T[]): T {
  const text = string(value, field);
  if (!(allowed as readonly string[]).includes(text)) {
    throw new ContractError(`${field} must be one of ${allowed.join(', ')}.`);
  }
  return text as T;
}

const TASK_STATUS: readonly TaskStatus[] = [
  'pending',
  'running',
  'completed',
  'partial',
  'failed',
  'cancelled',
  'skipped',
];

const VERIFICATION: readonly VerificationState[] = [
  'verified',
  'unverified',
  'contradicted',
  'not_applicable',
];

const TASK_TYPE: readonly TaskType[] = [
  'research',
  'browser',
  'coding',
  'testing',
  'data_analysis',
  'writing',
  'planning',
  'security',
  'review',
  'general',
];

const CONFIDENCE: readonly ('high' | 'medium' | 'low')[] = ['high', 'medium', 'low'];

/** The request, in the wire shape the engine reads (snake_case, as pydantic emits). */
export function toWireRequest(input: EngineRequestInput): Record<string, unknown> {
  if (input.instruction.trim() === '') {
    throw new ContractError('An orchestration needs an instruction.');
  }
  if (input.instruction.length > 8_000) {
    throw new ContractError('The instruction is longer than 8000 characters.');
  }
  if (input.ownerRef.trim() === '') {
    throw new ContractError('An orchestration needs an owner: the engine attributes usage to one.');
  }
  return {
    contract_version: ORCHESTRATION_CONTRACT_VERSION,
    request_id: input.requestId,
    owner_ref: input.ownerRef,
    project_id: input.projectId,
    workspace_id: input.workspaceId,
    instruction: input.instruction,
    allowed_tools: [...input.allowedTools],
    requested_agents: [...input.requestedAgents],
    now: input.now,
    context: {
      task_context: { ...input.context.taskContext },
      project_context: { ...input.context.projectContext },
      shared: { ...input.context.shared },
      private: { ...input.context.private },
      memory_block: input.context.memoryBlock,
    },
    limits: {
      max_agents: input.limits.maxAgents,
      max_depth: input.limits.maxDepth,
      max_concurrency: input.limits.maxConcurrency,
      max_tokens: input.limits.maxTokens,
      max_credits: input.limits.maxCredits,
      timeout_seconds: input.limits.timeoutSeconds,
      max_retries: input.limits.maxRetries,
      token_budget_per_task: input.limits.tokenBudgetPerTask,
    },
  };
}

function usageOf(raw: unknown, field: string): UsageReport {
  const value = record(raw, field);
  return {
    inputTokens: number(value['input_tokens'], `${field}.input_tokens`),
    outputTokens: number(value['output_tokens'], `${field}.output_tokens`),
    credits: number(value['credits'], `${field}.credits`),
    modelCalls: number(value['model_calls'], `${field}.model_calls`),
    provider: nullableString(value['provider'], `${field}.provider`),
    model: nullableString(value['model'], `${field}.model`),
  };
}

function findingsOf(raw: unknown, field: string): readonly AgentFinding[] {
  return array(raw, field).map((entry, index) => {
    const value = record(entry, `${field}[${index}]`);
    return {
      statement: string(value['statement'], `${field}[${index}].statement`),
      kind: oneOf(value['kind'], `${field}[${index}].kind`, [
        'fact',
        'assumption',
        'recommendation',
      ]),
      source: nullableString(value['source'], `${field}[${index}].source`),
    };
  });
}

function taskOf(raw: unknown, field: string): DelegatedTask {
  const value = record(raw, field);
  return {
    id: string(value['id'], `${field}.id`),
    title: string(value['title'], `${field}.title`),
    taskType: oneOf(value['task_type'], `${field}.task_type`, TASK_TYPE),
    agentId: string(value['agent_id'], `${field}.agent_id`),
    dependsOn: array(value['depends_on'], `${field}.depends_on`).map((entry, index) =>
      string(entry, `${field}.depends_on[${index}]`),
    ),
    requiredTools: array(value['required_tools'], `${field}.required_tools`).map(
      (entry, index) => string(entry, `${field}.required_tools[${index}]`) as AgentTool,
    ),
    depth: number(value['depth'], `${field}.depth`),
    requiresApproval: boolean(value['requires_approval'], `${field}.requires_approval`),
  };
}

function planOf(raw: unknown): OrchestrationPlan {
  const value = record(raw, 'plan');
  return {
    primaryHandles: boolean(value['primary_handles'], 'plan.primary_handles'),
    rationale: string(value['rationale'], 'plan.rationale'),
    tasks: array(value['tasks'], 'plan.tasks').map((entry, index) =>
      taskOf(entry, `plan.tasks[${index}]`),
    ),
    agentIds: array(value['agent_ids'], 'plan.agent_ids').map((entry, index) =>
      string(entry, `plan.agent_ids[${index}]`),
    ),
    notes: array(value['notes'], 'plan.notes').map((entry, index) =>
      string(entry, `plan.notes[${index}]`),
    ),
  };
}

function resultOf(raw: unknown, field: string): TaskOutcome {
  const value = record(raw, field);
  const verification = record(value['verification'], `${field}.verification`);
  return {
    taskId: string(value['task_id'], `${field}.task_id`),
    agentId: string(value['agent_id'], `${field}.agent_id`),
    status: oneOf(value['status'], `${field}.status`, TASK_STATUS),
    summary: string(value['summary'], `${field}.summary`),
    findings: findingsOf(value['findings'], `${field}.findings`),
    usage: usageOf(value['usage'], `${field}.usage`),
    verification: {
      state: oneOf(verification['state'], `${field}.verification.state`, VERIFICATION),
      confidence: oneOf(verification['confidence'], `${field}.verification.confidence`, CONFIDENCE),
      notes: array(verification['notes'], `${field}.verification.notes`).map((entry, index) =>
        string(entry, `${field}.verification.notes[${index}]`),
      ),
    },
    attempts: number(value['attempts'], `${field}.attempts`),
    error: nullableString(value['error'], `${field}.error`),
  };
}

function synthesisOf(raw: unknown): Synthesis {
  const value = record(raw, 'synthesis');
  const ids = (key: string): readonly string[] =>
    array(value[key], `synthesis.${key}`).map((entry, index) =>
      string(entry, `synthesis.${key}[${index}]`),
    );
  return {
    answer: string(value['answer'], 'synthesis.answer'),
    verifiedTaskIds: ids('verified_task_ids'),
    unverifiedTaskIds: ids('unverified_task_ids'),
    failedTaskIds: ids('failed_task_ids'),
    contradictions: ids('contradictions'),
    confidence: oneOf(value['confidence'], 'synthesis.confidence', CONFIDENCE),
  };
}

/**
 * Parse an engine response. The contract version must match: an engine that speaks a
 * different contract is refused rather than half-understood.
 */
export function parseEngineResponse(raw: unknown): EngineOutcome {
  const value = record(raw, 'response');
  const version = string(value['contract_version'], 'contract_version');
  if (version !== ORCHESTRATION_CONTRACT_VERSION) {
    throw new ContractError(
      `The engine speaks contract ${version}; this platform speaks ${ORCHESTRATION_CONTRACT_VERSION}.`,
    );
  }
  const status = oneOf(value['status'], 'status', [
    'completed',
    'partially_completed',
    'failed',
    'cancelled',
    'budget_exhausted',
  ]);
  return {
    contractVersion: version,
    engineVersion: string(value['engine_version'], 'engine_version'),
    requestId: string(value['request_id'], 'request_id'),
    status,
    plan: planOf(value['plan']),
    results: array(value['results'], 'results').map((entry, index) =>
      resultOf(entry, `results[${index}]`),
    ),
    synthesis: synthesisOf(value['synthesis']),
    usage: usageOf(value['usage'], 'usage'),
    approvals: array(value['approvals'], 'approvals').map((entry, index) => {
      const approval = record(entry, `approvals[${index}]`);
      return {
        taskId: string(approval['task_id'], `approvals[${index}].task_id`),
        agentId: string(approval['agent_id'], `approvals[${index}].agent_id`),
        tool: string(approval['tool'], `approvals[${index}].tool`) as AgentTool,
        reason: string(approval['reason'], `approvals[${index}].reason`),
      } satisfies ApprovalRequirement;
    }),
    errors: array(value['errors'], 'errors').map((entry, index) => {
      const error = record(entry, `errors[${index}]`);
      return {
        code: string(error['code'], `errors[${index}].code`),
        message: string(error['message'], `errors[${index}].message`),
        taskId: nullableString(error['task_id'], `errors[${index}].task_id`),
      };
    }),
    events: array(value['events'], 'events').map((entry, index) => {
      const event = record(entry, `events[${index}]`);
      return {
        at: string(event['at'], `events[${index}].at`),
        kind: string(event['kind'], `events[${index}].kind`),
        taskId: nullableString(event['task_id'], `events[${index}].task_id`),
        detail: string(event['detail'], `events[${index}].detail`),
      };
    }),
  };
}
