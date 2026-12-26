/**
 * Multi-agent orchestration types (Step 79).
 *
 * The domain types this platform reasons about. The wire shapes the Python engine sends are
 * declared separately in `contracts.ts` (snake_case, validated field by field) and mapped
 * here, so a change on one side of the boundary cannot silently change the other.
 */

export const ORCHESTRATION_CONTRACT_VERSION = '1.0';

export const AGENT_IDS = [
  'primary',
  'research',
  'browser',
  'coding',
  'testing',
  'data_analysis',
  'writing',
  'planning',
  'security',
  'review',
] as const;

export type AgentId = (typeof AGENT_IDS)[number];

export const TASK_TYPES = [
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
] as const;

export type TaskType = (typeof TASK_TYPES)[number];

export const TASK_STATUSES = [
  'pending',
  'running',
  'completed',
  'partial',
  'failed',
  'cancelled',
  'skipped',
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ORCHESTRATION_STATUSES = [
  'queued',
  'running',
  'completed',
  'partially_completed',
  'failed',
  'cancelled',
  'budget_exhausted',
  'engine_unavailable',
] as const;

export type OrchestrationStatus = (typeof ORCHESTRATION_STATUSES)[number];

export type VerificationState = 'verified' | 'unverified' | 'contradicted' | 'not_applicable';

/** The closed tool catalogue. An agent may declare a subset; a task may use a subset of that. */
export const AGENT_TOOL_CATALOGUE = [
  'project.read',
  'project.write',
  'tests.run',
  'documents.read',
  /*
   * Step 81, Slice 7: the browser specialist's tools. `read` covers navigation and inspection,
   * `act` covers clicking, typing and filling a form (never submitting it), `screenshot` captures,
   * and the two file tools move bytes in one direction each.
   */
  'browser.read',
  'browser.act',
  'browser.screenshot',
  'browser.download',
  'browser.upload',
] as const;

export type AgentTool = (typeof AGENT_TOOL_CATALOGUE)[number];

/** Tools whose use changes something outside the orchestration and needs the owner's consent. */
export const APPROVAL_REQUIRED_TOOLS: readonly AgentTool[] = [
  'project.write',
  'tests.run',
  // Acting on a page or sending a staged file to a site is the owner's decision.
  'browser.act',
  'browser.upload',
];

export interface OrchestrationLimits {
  readonly maxAgents: number;
  readonly maxDepth: number;
  readonly maxConcurrency: number;
  readonly maxTokens: number;
  readonly maxCredits: number;
  readonly timeoutSeconds: number;
  readonly maxRetries: number;
  readonly tokenBudgetPerTask: number;
}

export interface AgentDescriptor {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly taskTypes: readonly TaskType[];
  readonly tools: readonly AgentTool[];
  readonly contextAccess: 'task' | 'task_and_project' | 'task_project_and_memory';
  readonly maxTokens: number;
  readonly timeoutSeconds: number;
  readonly available: boolean;
}

export interface DelegatedTask {
  readonly id: string;
  readonly title: string;
  readonly taskType: TaskType;
  readonly agentId: string;
  readonly dependsOn: readonly string[];
  readonly requiredTools: readonly AgentTool[];
  readonly depth: number;
  readonly requiresApproval: boolean;
}

export interface UsageReport {
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly credits: number;
  readonly modelCalls: number;
  readonly provider: string | null;
  readonly model: string | null;
}

export interface AgentFinding {
  readonly statement: string;
  readonly kind: 'fact' | 'assumption' | 'recommendation';
  readonly source: string | null;
}

export interface TaskOutcome {
  readonly taskId: string;
  readonly agentId: string;
  readonly status: TaskStatus;
  readonly summary: string;
  readonly findings: readonly AgentFinding[];
  readonly usage: UsageReport;
  readonly verification: {
    readonly state: VerificationState;
    readonly confidence: 'high' | 'medium' | 'low';
    readonly notes: readonly string[];
  };
  readonly attempts: number;
  readonly error: string | null;
}

export interface ApprovalRequirement {
  readonly taskId: string;
  readonly agentId: string;
  readonly tool: AgentTool;
  readonly reason: string;
}

export interface Synthesis {
  readonly answer: string;
  readonly verifiedTaskIds: readonly string[];
  readonly unverifiedTaskIds: readonly string[];
  readonly failedTaskIds: readonly string[];
  readonly contradictions: readonly string[];
  readonly confidence: 'high' | 'medium' | 'low';
}

export interface OrchestrationPlan {
  readonly primaryHandles: boolean;
  readonly rationale: string;
  readonly tasks: readonly DelegatedTask[];
  readonly agentIds: readonly string[];
  readonly notes: readonly string[];
}

export interface EngineOutcome {
  readonly contractVersion: string;
  readonly engineVersion: string;
  readonly requestId: string;
  readonly status: Exclude<OrchestrationStatus, 'queued' | 'running' | 'engine_unavailable'>;
  readonly plan: OrchestrationPlan;
  readonly results: readonly TaskOutcome[];
  readonly synthesis: Synthesis;
  readonly usage: UsageReport;
  readonly approvals: readonly ApprovalRequirement[];
  readonly errors: readonly {
    readonly code: string;
    readonly message: string;
    readonly taskId: string | null;
  }[];
  readonly events: readonly {
    readonly at: string;
    readonly kind: string;
    readonly taskId: string | null;
    readonly detail: string;
  }[];
}

/** What the API sends the engine. Already narrowed: the engine cannot widen it. */
export interface EngineRequestInput {
  readonly requestId: string;
  readonly ownerRef: string;
  readonly projectId: string | null;
  readonly workspaceId: string | null;
  readonly instruction: string;
  readonly allowedTools: readonly AgentTool[];
  readonly context: {
    readonly taskContext: Readonly<Record<string, string>>;
    readonly projectContext: Readonly<Record<string, string>>;
    readonly shared: Readonly<Record<string, string>>;
    readonly private: Readonly<Record<string, string>>;
    readonly memoryBlock: string;
  };
  readonly limits: OrchestrationLimits;
  readonly requestedAgents: readonly string[];
  readonly now: string;
}
