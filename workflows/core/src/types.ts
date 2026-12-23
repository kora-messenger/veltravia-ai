/**
 * Workflow automation: the shapes.
 *
 * Four ideas, kept apart on purpose:
 *
 *  - A **workflow** is an owner's saved definition: named steps, each one a
 *    registered action with validated input. It holds no credential and no code.
 *  - A **definition** is the ordered step graph inside a workflow. It is
 *    validated against the action registry before a workflow may be activated, so
 *    an active workflow cannot contain a step nothing can run.
 *  - A **run** is one attempt to execute a definition. It is a record of what
 *    happened, never a second task system: the work itself is dispatched into the
 *    existing task graph, and the run holds the reference.
 *  - An **event** is the append-only audit trail. It never carries an input value,
 *    an output, a credential or another owner's data.
 *
 * Nothing here executes arbitrary code. A step names an action that this process
 * registered, with input that matches that action's declared fields.
 */

export const WORKFLOW_STATUSES = ['draft', 'active', 'paused', 'disabled', 'archived'] as const;

export type WorkflowStatus = (typeof WORKFLOW_STATUSES)[number];

/** The only moves an owner can ask for. `archived` is terminal. */
export const WORKFLOW_TRANSITIONS = ['activate', 'pause', 'disable', 'archive'] as const;
export type WorkflowTransition = (typeof WORKFLOW_TRANSITIONS)[number];

export const WORKFLOW_RUN_STATUSES = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'partially_completed',
] as const;

export type WorkflowRunStatus = (typeof WORKFLOW_RUN_STATUSES)[number];

/** Statuses that mean the run is still occupying its workflow. */
export const ACTIVE_RUN_STATUSES = ['queued', 'running'] as const;

export function isActiveRunStatus(status: WorkflowRunStatus): boolean {
  return (ACTIVE_RUN_STATUSES as readonly string[]).includes(status);
}

export function isTerminalRunStatus(status: WorkflowRunStatus): boolean {
  return !isActiveRunStatus(status);
}

/** A step's literal input. Values are validated, never evaluated. */
export type WorkflowInputValue = string | number | boolean;

export interface WorkflowStep {
  readonly id: string;
  /** A registered action id. Never a command, a URL or source code. */
  readonly action: string;
  readonly input: Readonly<Record<string, WorkflowInputValue>>;
  /** Step ids that must finish first. Empty means "runs with the first batch". */
  readonly dependsOn: readonly string[];
}

/**
 * Where a node sits on the builder canvas (Step 73).
 *
 * Layout is presentation only: the engine never reads it, and a definition without
 * it is still valid - a hand-written or API-created workflow simply has no saved
 * canvas, and the builder lays it out for display. Keeping it beside `steps`
 * rather than inside a step means the execution contract is unchanged.
 */
export interface WorkflowLayoutNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly label?: string;
}

export interface WorkflowLayout {
  readonly nodes: readonly WorkflowLayoutNode[];
}

export interface WorkflowDefinition {
  readonly steps: readonly WorkflowStep[];
  readonly layout?: WorkflowLayout;
}

export interface Workflow {
  readonly id: string;
  readonly ownerRef: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly description: string;
  readonly definition: WorkflowDefinition;
  readonly status: WorkflowStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** The last time a run was requested, successful or not. */
  readonly lastRunAt: string | null;
  /** How many runs have been requested. Counts refused and failed attempts. */
  readonly runCount: number;
  readonly activatedAt: string | null;
  readonly archivedAt: string | null;
}

/** One step's recorded outcome. Output is redacted before it is stored. */
export interface WorkflowStepResult {
  readonly stepId: string;
  readonly action: string;
  readonly status: 'completed' | 'failed' | 'skipped';
  readonly output: unknown;
  readonly error: WorkflowRunError | null;
  readonly startedAt: string;
  readonly completedAt: string;
}

export interface WorkflowRunError {
  readonly code: string;
  /** Redacted and length-bounded: never a stack trace, never a credential. */
  readonly message: string;
}

/** What a run cost, and where the charge landed. */
export interface WorkflowUsageReference {
  readonly chargeable: boolean;
  readonly units: number;
  readonly operationKey: string;
  readonly reservationId: string | null;
  readonly settled: boolean;
  readonly released: boolean;
  readonly releaseReason: string | null;
}

export interface WorkflowRun {
  readonly id: string;
  readonly workflowId: string;
  readonly ownerRef: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly status: WorkflowRunStatus;
  /** The step currently executing, or the terminal stage once finished. */
  readonly stage: string;
  /** 1 for the first attempt; each retry increments it. */
  readonly attempt: number;
  /** The run this one retries, when it is a retry. */
  readonly retryOf: string | null;
  /** The caller's key, or a derived one for a retry. Unique per workflow. */
  readonly idempotencyKey: string | null;
  /** The task this run was dispatched as, in the existing task graph. */
  readonly taskId: string | null;
  readonly input: Readonly<Record<string, WorkflowInputValue>>;
  readonly output: Readonly<Record<string, WorkflowStepResult>>;
  readonly error: WorkflowRunError | null;
  readonly usage: WorkflowUsageReference;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  /** When this run stops being allowed to continue. */
  readonly deadlineAt: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export const WORKFLOW_EVENT_KINDS = [
  'workflow.created',
  'workflow.updated',
  'workflow.activated',
  'workflow.paused',
  'workflow.disabled',
  'workflow.archived',
  'workflow.run.queued',
  'workflow.run.started',
  'workflow.run.completed',
  'workflow.run.failed',
  'workflow.run.cancelled',
  'workflow.run.retried',
  'workflow.refused',
] as const;

export type WorkflowEventKind = (typeof WORKFLOW_EVENT_KINDS)[number];

export interface WorkflowEvent {
  readonly id: string;
  readonly workflowId: string;
  readonly runId: string | null;
  readonly kind: WorkflowEventKind;
  readonly actor: string;
  readonly occurredAt: string;
  /** Bounded, redacted, and never a step input or output. */
  readonly detail: Readonly<Record<string, unknown>>;
}

/** What the engine may know about an application. Nothing more. */
export interface WorkflowProject {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly status: string;
  readonly revision: number;
}

export interface WorkflowProjectPort {
  getProject(projectId: string): Promise<WorkflowProject | null>;
}

export interface WorkflowIdentityPort {
  /** Whether this deployment can prove who a caller is. */
  capabilities(): Promise<{
    readonly enabled: boolean;
    readonly reason: string | null;
    readonly verification: 'unavailable' | 'trusted';
  }>;
  resolveCaller(proof: unknown): Promise<{ readonly accountRef: string } | null>;
}

/**
 * The existing task graph, as the engine needs it.
 *
 * A workflow run is dispatched as a real task so it appears where all other work
 * appears. There is no second execution queue in this package.
 */
export interface WorkflowTaskPort {
  dispatch(input: {
    readonly ownerRef: string;
    readonly projectId: string;
    readonly workspaceId: string | null;
    readonly workflowId: string;
    readonly runId: string;
    readonly title: string;
    readonly objective: string;
  }): Promise<{ readonly taskId: string }>;
  cancel(input: {
    readonly ownerRef: string;
    readonly taskId: string;
    readonly reason: string;
  }): Promise<void>;
  /** `null` when the task cannot be read, which a reconcile treats as interrupted. */
  status(input: {
    readonly ownerRef: string;
    readonly taskId: string;
  }): Promise<{ readonly status: string } | null>;
}

/**
 * The existing credit machinery, as the engine needs it.
 *
 * Reservation happens before a chargeable run starts, so a run that cannot be
 * funded never begins. Settlement and release are keyed on the same operation key,
 * which is derived from the run id, so a duplicate request cannot charge twice.
 */
export interface WorkflowMeteringPort {
  reserve(input: {
    readonly ownerRef: string;
    readonly projectId: string;
    readonly workflowId: string;
    readonly runId: string;
    readonly operationKey: string;
    readonly units: number;
  }): Promise<{ readonly reservationId: string }>;
  settle(input: {
    readonly ownerRef: string;
    readonly projectId: string;
    readonly operationKey: string;
    readonly reservationId: string;
    readonly units: number;
    readonly outcome: 'completed';
  }): Promise<void>;
  release(input: {
    readonly ownerRef: string;
    readonly projectId: string;
    readonly operationKey: string;
    readonly reservationId: string;
    readonly reason: string;
  }): Promise<void>;
}

export interface WorkflowStore {
  create(workflow: Workflow, event: WorkflowEvent): Promise<Workflow>;
  get(workflowId: string): Promise<Workflow | null>;
  listForOwner(ownerRef: string): Promise<readonly Workflow[]>;
  update(workflow: Workflow, expectedRevision: number, event: WorkflowEvent): Promise<Workflow>;
  /** Atomic: increments the run count and stamps the time, without a CAS loop. */
  recordRun(workflowId: string, at: string): Promise<void>;
  /** Refuses a second non-terminal run for the same workflow. */
  createRun(run: WorkflowRun, event: WorkflowEvent): Promise<WorkflowRun>;
  getRun(runId: string): Promise<WorkflowRun | null>;
  findRunByIdempotencyKey(workflowId: string, key: string): Promise<WorkflowRun | null>;
  findActiveRun(workflowId: string): Promise<WorkflowRun | null>;
  updateRun(
    run: WorkflowRun,
    expectedRevision: number,
    event: WorkflowEvent | null,
  ): Promise<WorkflowRun>;
  listRuns(workflowId: string, limit: number): Promise<readonly WorkflowRun[]>;
  appendEvent(event: WorkflowEvent): Promise<void>;
  history(workflowId: string): Promise<readonly WorkflowEvent[]>;
}
