/**
 * The workflow engine.
 *
 * The shape of a run is the whole design:
 *
 *  1. **Authorise first.** Identity, then ownership, then status. A workflow that
 *     is not active never reaches an action, and a caller who cannot be proven
 *     never reaches a row.
 *  2. **Record, then work.** The run row exists before anything executes, so a
 *     crash leaves evidence instead of a silent gap, and a duplicate request
 *     finds the first attempt instead of starting a second.
 *  3. **Fund before starting.** A chargeable run reserves credits first. A run
 *     that cannot be funded is refused, not started and then regretted.
 *  4. **Dispatch into the existing task graph.** The work appears where all other
 *     work appears. This package has no queue of its own.
 *  5. **Fail at the first bad step, and say which.** Steps after a failure are
 *     skipped rather than run against a graph that is already broken, which is
 *     where `partially_completed` comes from.
 */
import type { WorkflowActionRegistry } from './actions.js';
import { createActionRegistry } from './actions.js';
import { projectReadAction, runNoteAction } from './builtin-actions.js';
import { definitionSummary, validateDefinition, validateWorkflowText } from './definition.js';
import { WorkflowError } from './errors.js';
import { redactedMessage, redactedRecord } from './redaction.js';
import {
  DEFAULT_RETRY_POLICY,
  isValidTimeZone,
  nextOccurrence,
  occurrenceKey,
  parseCron,
  parseInstant,
  SCHEDULE_LIMITS,
  type ScheduleDraftInput,
  type ScheduleRetryPolicy,
  type ScheduleRule,
  type ScheduleStatus,
  type WorkflowSchedule,
} from './schedules.js';
import type {
  ScheduleAuditRecord,
  ScheduleOccurrence,
  WorkflowScheduleStore,
} from './schedule-store.js';
import {
  BUILTIN_EVENT_TYPES,
  createEventRegistry,
  EVENT_LIMITS,
  mapEventInput,
  matchesConditions,
  redactedEventPayload,
  validateEventPayload,
  validateTriggerDraft,
  type DeliveryReason,
  type DeliveryStatus,
  type EventDelivery,
  type TriggerStatus,
  type WorkflowEventRegistry,
  type WorkflowTrigger,
  type WorkflowTriggerStore,
} from './events.js';
import {
  checksumOf,
  compareSnapshots,
  snapshotOf,
  VERSION_LIMITS,
  type VersionDiff,
  type VersionSnapshot,
  type WorkflowVersion,
  type WorkflowVersionPort,
  type WorkflowVersionSource,
} from './versions.js';
import type {
  Workflow,
  WorkflowDefinition,
  WorkflowEvent,
  WorkflowEventKind,
  WorkflowIdentityPort,
  WorkflowInputValue,
  WorkflowMeteringPort,
  WorkflowProject,
  WorkflowProjectPort,
  WorkflowRun,
  WorkflowRunError,
  WorkflowRunStatus,
  WorkflowStatus,
  WorkflowStepResult,
  WorkflowStore,
  WorkflowTaskPort,
  WorkflowTransition,
  WorkflowUsageReference,
} from './types.js';
import { isActiveRunStatus } from './types.js';

export const WORKFLOW_LIMITS = {
  maxNameLength: 80,
  maxDescriptionLength: 500,
  maxWorkflowsPerProject: 20,
  maxRunsListed: 50,
  maxRunSeconds: 300,
  stepTimeoutSeconds: 30,
  maxIdempotencyKeyLength: 100,
} as const;

/** What an owner may see about a workflow. No owner ref, no other owner's data. */
export interface WorkflowView {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly description: string;
  readonly definition: WorkflowDefinition;
  readonly status: WorkflowStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastRunAt: string | null;
  readonly runCount: number;
  readonly activatedAt: string | null;
  readonly archivedAt: string | null;
}

export interface WorkflowRunView {
  readonly id: string;
  readonly workflowId: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly status: WorkflowRunStatus;
  readonly stage: string;
  readonly attempt: number;
  readonly retryOf: string | null;
  readonly idempotencyKey: string | null;
  readonly taskId: string | null;
  readonly input: Readonly<Record<string, WorkflowInputValue>>;
  readonly output: Readonly<Record<string, WorkflowStepResult>>;
  readonly error: WorkflowRunError | null;
  readonly usage: WorkflowUsageReference;
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly deadlineAt: string;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkflowCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly statuses: readonly WorkflowStatus[];
  readonly transitions: readonly WorkflowTransition[];
  readonly runStatuses: readonly WorkflowRunStatus[];
  readonly actions: readonly {
    readonly id: string;
    readonly title: string;
    readonly description: string;
    readonly permissions: readonly string[];
    readonly chargeable: boolean;
    readonly available: boolean;
    readonly unavailableReason: string | null;
    readonly fields: readonly {
      readonly name: string;
      readonly type: string;
      readonly required: boolean;
      readonly description: string;
    }[];
  }[];
  readonly limits: {
    readonly maxSteps: number;
    readonly maxWorkflowsPerProject: number;
    readonly maxRunSeconds: number;
    readonly stepTimeoutSeconds: number;
  };
  /** Whether runs are dispatched into the existing task graph here. */
  readonly taskDispatchConfigured: boolean;
  /** Whether chargeable runs can reserve credits here. */
  readonly meteringConfigured: boolean;
  /** True only when the engine can execute: identity, dispatch, and actions. */
  readonly executionAvailable: boolean;
}

export interface CreateWorkflowInput {
  readonly callerProof: unknown;
  readonly projectId: string;
  readonly workspaceId?: string | null;
  readonly name: string;
  readonly description?: string;
  readonly definition: unknown;
}

export interface UpdateWorkflowInput {
  readonly callerProof: unknown;
  readonly workflowId: string;
  readonly expectedRevision: number;
  readonly name?: string;
  readonly description?: string;
  readonly definition?: unknown;
}

export interface SetStatusInput {
  readonly callerProof: unknown;
  readonly workflowId: string;
  readonly expectedRevision: number;
  readonly transition: WorkflowTransition;
}

export interface ExecuteWorkflowInput {
  readonly callerProof: unknown;
  readonly workflowId: string;
  readonly idempotencyKey?: string | null;
  readonly input?: Readonly<Record<string, WorkflowInputValue>>;
}

export interface RunRefInput {
  readonly callerProof: unknown;
  readonly workflowId: string;
  readonly runId: string;
}

export interface WorkflowManagerOptions {
  readonly projects: WorkflowProjectPort;
  readonly store: WorkflowStore;
  readonly identity: WorkflowIdentityPort;
  readonly actions?: WorkflowActionRegistry;
  readonly tasks?: WorkflowTaskPort | null;
  readonly metering?: WorkflowMeteringPort | null;
  readonly now?: () => Date;
  readonly newId?: (prefix: string) => string;
  /** Version history (Step 74). Without one, snapshots are simply not kept. */
  readonly versions?: WorkflowVersionPort | null;
  /** Schedules. Without one, no schedule can be created or run. */
  readonly schedules?: WorkflowScheduleStore | null;
  /** Event triggers and their deliveries. Without one, events are not delivered. */
  readonly triggers?: WorkflowTriggerStore | null;
  readonly events?: WorkflowEventRegistry;
}

export interface WorkflowManager {
  /** The actions this manager can run. The builder validates against the same set. */
  readonly registry: WorkflowActionRegistry;
  /** The events this manager can deliver, so the builder reads the same list. */
  readonly events: WorkflowEventRegistry;
  capabilities(): Promise<WorkflowCapabilities>;
  createWorkflow(input: CreateWorkflowInput): Promise<WorkflowView>;
  getWorkflow(callerProof: unknown, workflowId: string): Promise<WorkflowView>;
  listWorkflows(
    callerProof: unknown,
    filter?: { readonly projectId?: string | null },
  ): Promise<readonly WorkflowView[]>;
  updateWorkflow(input: UpdateWorkflowInput): Promise<WorkflowView>;
  setStatus(input: SetStatusInput): Promise<WorkflowView>;
  execute(input: ExecuteWorkflowInput): Promise<WorkflowRunView>;
  getRun(input: RunRefInput): Promise<WorkflowRunView>;
  listRuns(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<readonly WorkflowRunView[]>;
  cancelRun(input: RunRefInput & { readonly reason?: string }): Promise<WorkflowRunView>;
  retryRun(input: RunRefInput): Promise<WorkflowRunView>;
  /** Test seam: reconcile one run now, as the read paths do on their own. */
  reconcileForTest(runId: string): Promise<void>;
  createSchedule(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly schedule: ScheduleDraftInput;
  }): Promise<WorkflowSchedule>;
  listSchedules(input: {
    readonly callerProof: unknown;
    readonly workflowId?: string | null;
  }): Promise<readonly WorkflowSchedule[]>;
  getSchedule(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
  }): Promise<WorkflowSchedule>;
  updateSchedule(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly expectedRevision: number;
    readonly schedule: ScheduleDraftInput;
    readonly repinWorkflow?: boolean;
  }): Promise<WorkflowSchedule>;
  setScheduleStatus(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly expectedRevision: number;
    readonly transition: 'pause' | 'resume' | 'cancel';
  }): Promise<WorkflowSchedule>;
  listScheduleOccurrences(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly limit?: number;
  }): Promise<readonly ScheduleOccurrence[]>;
  listScheduleAudit(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly limit?: number;
  }): Promise<readonly ScheduleAuditRecord[]>;
  tickSchedules(input: { readonly workerId: string; readonly limit?: number }): Promise<{
    readonly recovered: number;
    readonly retried: number;
    readonly started: number;
    readonly skipped: number;
    readonly failed: number;
  }>;
  dueSchedules(input: { readonly limit?: number }): Promise<{
    readonly due: readonly WorkflowSchedule[];
    readonly retries: readonly ScheduleOccurrence[];
    readonly abandoned: readonly ScheduleOccurrence[];
  }>;
  listTriggers(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<readonly WorkflowTrigger[]>;
  createTrigger(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly trigger: unknown;
  }): Promise<WorkflowTrigger>;
  updateTrigger(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly triggerId: string;
    readonly expectedRevision: number;
    readonly trigger?: unknown;
    readonly status?: TriggerStatus;
  }): Promise<WorkflowTrigger>;
  removeTrigger(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly triggerId: string;
  }): Promise<{ readonly removed: boolean }>;
  listDeliveries(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<readonly EventDelivery[]>;
  retryDelivery(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly deliveryId: string;
  }): Promise<EventDelivery>;
  ingestEvent(input: {
    readonly id: string;
    readonly type: string;
    readonly ownerRef: string;
    readonly projectId: string;
    readonly payload: unknown;
    readonly occurredAt?: string;
  }): Promise<{ readonly accepted: number; readonly deliveries: readonly EventDelivery[] }>;
  listVersions(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<{ readonly versions: readonly WorkflowVersion[]; readonly recovered: boolean }>;
  getVersion(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly version: number;
  }): Promise<WorkflowVersion>;
  compareVersions(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly from: number;
    readonly to: number | 'current';
  }): Promise<VersionDiff>;
  restoreVersion(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly version: number;
    readonly expectedRevision: number;
  }): Promise<{ readonly workflow: WorkflowView; readonly version: WorkflowVersion }>;
  history(
    callerProof: unknown,
    workflowId: string,
  ): Promise<
    readonly { readonly kind: string; readonly occurredAt: string; readonly runId: string | null }[]
  >;
}

/** A step that runs longer than its budget is a failure, not a wait. */
class StepTimeout extends Error {
  constructor() {
    super('The step exceeded its time budget.');
    this.name = 'StepTimeout';
  }
}

async function withTimeout<T>(
  work: Promise<T>,
  milliseconds: number,
  onTimeout: () => void,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          onTimeout();
          reject(new StepTimeout());
        }, milliseconds);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function viewOf(workflow: Workflow): WorkflowView {
  return {
    id: workflow.id,
    projectId: workflow.projectId,
    workspaceId: workflow.workspaceId,
    name: workflow.name,
    description: workflow.description,
    definition: workflow.definition,
    status: workflow.status,
    revision: workflow.revision,
    createdAt: workflow.createdAt,
    updatedAt: workflow.updatedAt,
    lastRunAt: workflow.lastRunAt,
    runCount: workflow.runCount,
    activatedAt: workflow.activatedAt,
    archivedAt: workflow.archivedAt,
  };
}

function runViewOf(run: WorkflowRun): WorkflowRunView {
  return {
    id: run.id,
    workflowId: run.workflowId,
    projectId: run.projectId,
    workspaceId: run.workspaceId,
    status: run.status,
    stage: run.stage,
    attempt: run.attempt,
    retryOf: run.retryOf,
    idempotencyKey: run.idempotencyKey,
    taskId: run.taskId,
    input: run.input,
    output: run.output,
    error: run.error,
    usage: run.usage,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
    deadlineAt: run.deadlineAt,
    revision: run.revision,
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
  };
}

/**
 * The lifecycle table, in one place. Anything not listed here is refused, so a
 * workflow cannot be moved out of `archived` or "activated" from `active`.
 */
const TRANSITIONS: Record<
  WorkflowTransition,
  { readonly from: readonly WorkflowStatus[]; readonly to: WorkflowStatus }
> = {
  activate: { from: ['draft', 'paused', 'disabled'], to: 'active' },
  pause: { from: ['active'], to: 'paused' },
  disable: { from: ['active', 'paused'], to: 'disabled' },
  archive: { from: ['draft', 'active', 'paused', 'disabled'], to: 'archived' },
};

const TRANSITION_EVENT: Record<WorkflowTransition, WorkflowEventKind> = {
  activate: 'workflow.activated',
  pause: 'workflow.paused',
  disable: 'workflow.disabled',
  archive: 'workflow.archived',
};

function normaliseKey(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string') {
    throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'An idempotency key must be text.');
  }
  const key = value.trim();
  if (key === '') return null;
  if (key.length > WORKFLOW_LIMITS.maxIdempotencyKeyLength) {
    throw new WorkflowError(
      'WORKFLOW_INVALID_REQUEST',
      `An idempotency key must be at most ${WORKFLOW_LIMITS.maxIdempotencyKeyLength} characters.`,
    );
  }
  if (!/^[A-Za-z0-9._:-]+$/.test(key)) {
    throw new WorkflowError(
      'WORKFLOW_INVALID_REQUEST',
      'An idempotency key may hold letters, digits, dots, dashes, colons and underscores.',
    );
  }
  return key;
}

export function createWorkflowManager(options: WorkflowManagerOptions): WorkflowManager {
  const { store, identity } = options;
  const now = options.now ?? (() => new Date());
  const newId =
    options.newId ?? ((prefix: string) => `${prefix}_${globalThis.crypto.randomUUID()}`);
  const actions =
    options.actions ?? createActionRegistry([projectReadAction(options.projects), runNoteAction()]);
  const triggers = options.triggers ?? null;
  const schedules = options.schedules ?? null;
  const events = options.events ?? createEventRegistry(BUILTIN_EVENT_TYPES);
  const tasks = options.tasks ?? null;
  const metering = options.metering ?? null;
  const versions = options.versions ?? null;
  const nowIso = () => now().toISOString();

  function event(
    workflowId: string,
    runId: string | null,
    kind: WorkflowEventKind,
    actor: string,
    detail: Record<string, unknown> = {},
  ): WorkflowEvent {
    return {
      id: newId('wev'),
      workflowId,
      runId,
      kind,
      actor,
      occurredAt: nowIso(),
      detail,
    };
  }

  /**
   * Identity first, and closed by default. A caller is never taken from a header
   * or a body field: if the deployment cannot prove who is calling, every owner
   * operation stops here with a sentence rather than acting on a claim.
   */
  async function actor(proof: unknown): Promise<string> {
    const capabilities = await identity.capabilities();
    if (!capabilities.enabled) {
      throw new WorkflowError(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
        capabilities.reason ??
          'Workflows need a trusted account identity, and this deployment has none.',
      );
    }
    const caller = await identity.resolveCaller(proof);
    if (caller === null || caller.accountRef.trim() === '') {
      throw new WorkflowError(
        'WORKFLOW_ACTOR_UNVERIFIED',
        'The caller could not be verified as an account.',
      );
    }
    return caller.accountRef.trim();
  }

  async function eligibleProject(ownerRef: string, projectId: string): Promise<WorkflowProject> {
    const project = await options.projects.getProject(projectId);
    // One answer for "not yours" and "not there": a workflow never confirms that
    // another owner's application exists.
    if (project === null || project.ownerRef !== ownerRef) {
      throw new WorkflowError('WORKFLOW_FORBIDDEN', 'That application is not available to you.');
    }
    if (project.status === 'deleted' || project.status === 'archived') {
      throw new WorkflowError(
        'WORKFLOW_PROJECT_INELIGIBLE',
        `This application is ${project.status}, so it cannot run workflows.`,
        { status: project.status },
      );
    }
    return project;
  }

  async function ownedWorkflow(ownerRef: string, workflowId: string): Promise<Workflow> {
    const workflow = await store.get(workflowId);
    if (workflow === null || workflow.ownerRef !== ownerRef) {
      throw new WorkflowError('WORKFLOW_NOT_FOUND', 'That workflow does not exist.');
    }
    return workflow;
  }

  async function ownedRun(
    ownerRef: string,
    workflowId: string,
    runId: string,
  ): Promise<WorkflowRun> {
    const run = await store.getRun(runId);
    if (run === null || run.ownerRef !== ownerRef || run.workflowId !== workflowId) {
      throw new WorkflowError('WORKFLOW_RUN_NOT_FOUND', 'That run does not exist.');
    }
    return run;
  }

  async function capabilities(): Promise<WorkflowCapabilities> {
    const identityCapabilities = await identity.capabilities();
    const descriptors = actions.descriptors();
    return {
      enabled: identityCapabilities.enabled,
      reason: identityCapabilities.reason,
      verification: identityCapabilities.verification,
      statuses: ['draft', 'active', 'paused', 'disabled', 'archived'],
      transitions: ['activate', 'pause', 'disable', 'archive'],
      runStatuses: ['queued', 'running', 'completed', 'failed', 'cancelled', 'partially_completed'],
      actions: descriptors.map((descriptor) => ({
        id: descriptor.id,
        title: descriptor.title,
        description: descriptor.description,
        permissions: descriptor.permissions,
        chargeable: descriptor.chargeable,
        available: descriptor.available,
        unavailableReason: descriptor.unavailableReason,
        fields: descriptor.fields.map((field) => ({
          name: field.name,
          type: field.type,
          required: field.required,
          description: field.description,
        })),
      })),
      limits: {
        maxSteps: 25,
        maxWorkflowsPerProject: WORKFLOW_LIMITS.maxWorkflowsPerProject,
        maxRunSeconds: WORKFLOW_LIMITS.maxRunSeconds,
        stepTimeoutSeconds: WORKFLOW_LIMITS.stepTimeoutSeconds,
      },
      taskDispatchConfigured: tasks !== null,
      meteringConfigured: metering !== null,
      executionAvailable:
        identityCapabilities.enabled &&
        tasks !== null &&
        descriptors.some((descriptor) => descriptor.available),
    };
  }

  async function createWorkflow(input: CreateWorkflowInput): Promise<WorkflowView> {
    const owner = await actor(input.callerProof);
    const project = await eligibleProject(owner, input.projectId);
    const definition = validateDefinition(input.definition, actions);
    const name = validateWorkflowText(input.name, 'name', WORKFLOW_LIMITS.maxNameLength);
    const description =
      input.description === undefined || input.description === null
        ? ''
        : validateWorkflowText(
            input.description,
            'description',
            WORKFLOW_LIMITS.maxDescriptionLength,
          );

    const existing = await store.listForOwner(owner);
    const inProject = existing.filter((workflow) => workflow.projectId === project.id);
    if (inProject.length >= WORKFLOW_LIMITS.maxWorkflowsPerProject) {
      throw new WorkflowError(
        'WORKFLOW_LIMIT_REACHED',
        `An application can hold ${WORKFLOW_LIMITS.maxWorkflowsPerProject} workflows.`,
      );
    }

    const at = nowIso();
    const workflow: Workflow = {
      id: newId('wf'),
      ownerRef: owner,
      projectId: project.id,
      workspaceId: input.workspaceId ?? null,
      name,
      description,
      definition,
      // Never active on creation: activation is its own authorised decision, and
      // it re-runs the checks that matter.
      status: 'draft',
      revision: 1,
      createdAt: at,
      updatedAt: at,
      lastRunAt: null,
      runCount: 0,
      activatedAt: null,
      archivedAt: null,
    };
    const saved = await store.create(
      workflow,
      event(workflow.id, null, 'workflow.created', owner, definitionSummary(definition)),
    );
    await recordVersion(saved, 'save', null);
    return viewOf(saved);
  }

  async function getWorkflow(callerProof: unknown, workflowId: string): Promise<WorkflowView> {
    const owner = await actor(callerProof);
    return viewOf(await ownedWorkflow(owner, workflowId));
  }

  async function listWorkflows(
    callerProof: unknown,
    filter: { readonly projectId?: string | null } = {},
  ): Promise<readonly WorkflowView[]> {
    const owner = await actor(callerProof);
    const workflows = await store.listForOwner(owner);
    const projectId = filter.projectId ?? null;
    const scoped =
      projectId === null
        ? workflows
        : workflows.filter((workflow) => workflow.projectId === projectId);
    return scoped
      .slice()
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map(viewOf);
  }

  async function updateWorkflow(
    input: UpdateWorkflowInput,
    meta: { readonly source: WorkflowVersionSource; readonly restoredFrom: number | null } = {
      source: 'save',
      restoredFrom: null,
    },
  ): Promise<WorkflowView> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (workflow.status === 'archived') {
      throw new WorkflowError(
        'WORKFLOW_TRANSITION_REFUSED',
        'An archived workflow cannot be edited.',
      );
    }
    if (workflow.revision !== input.expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This workflow changed since you loaded it. Reload and try again.',
        { revision: workflow.revision },
      );
    }

    const definition =
      input.definition === undefined
        ? workflow.definition
        : validateDefinition(input.definition, actions);
    const name =
      input.name === undefined
        ? workflow.name
        : validateWorkflowText(input.name, 'name', WORKFLOW_LIMITS.maxNameLength);
    const description =
      input.description === undefined
        ? workflow.description
        : // An empty description is a real choice, and creation already accepts it;
          // refusing it here would make a restore of an undescribed version impossible.
          input.description === ''
          ? ''
          : validateWorkflowText(
              input.description,
              'description',
              WORKFLOW_LIMITS.maxDescriptionLength,
            );

    const updated: Workflow = {
      ...workflow,
      name,
      description,
      definition,
      updatedAt: nowIso(),
    };
    const saved = await store.update(
      updated,
      workflow.revision,
      event(workflow.id, null, 'workflow.updated', owner, definitionSummary(definition)),
    );
    await recordVersion(saved, meta.source, meta.restoredFrom, owner);
    return viewOf(saved);
  }

  async function setStatus(input: SetStatusInput): Promise<WorkflowView> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    const transition = TRANSITIONS[input.transition];
    if (transition === undefined) {
      throw new WorkflowError(
        'WORKFLOW_TRANSITION_REFUSED',
        `"${String(input.transition)}" is not a workflow transition.`,
      );
    }
    if (workflow.revision !== input.expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This workflow changed since you loaded it. Reload and try again.',
        { revision: workflow.revision },
      );
    }
    if (!transition.from.includes(workflow.status)) {
      throw new WorkflowError(
        'WORKFLOW_TRANSITION_REFUSED',
        `A ${workflow.status} workflow cannot be moved to ${transition.to}.`,
        { from: workflow.status, to: transition.to },
      );
    }

    if (input.transition === 'activate') {
      // Activation is the gate: the stored definition is re-validated against the
      // registry as it is now, not as it was when it was saved.
      const definition = validateDefinition(workflow.definition, actions);
      await eligibleProject(owner, workflow.projectId);
      const chargeable = definition.steps.some(
        (step) => actions.get(step.action)?.descriptor.chargeable === true,
      );
      if (chargeable && metering === null) {
        throw new WorkflowError(
          'WORKFLOW_METERING_UNAVAILABLE',
          'This workflow has a chargeable step and no credit seam is configured, so it cannot be activated.',
        );
      }
      if (tasks === null) {
        throw new WorkflowError(
          'WORKFLOW_TASK_DISPATCH_UNAVAILABLE',
          'This deployment cannot dispatch workflow runs into the task graph, so a workflow cannot be activated.',
        );
      }
    }

    const at = nowIso();
    const updated: Workflow = {
      ...workflow,
      status: transition.to,
      updatedAt: at,
      activatedAt: transition.to === 'active' ? at : workflow.activatedAt,
      archivedAt: transition.to === 'archived' ? at : workflow.archivedAt,
    };
    const saved = await store.update(
      updated,
      workflow.revision,
      event(workflow.id, null, TRANSITION_EVENT[input.transition], owner, {
        from: workflow.status,
        to: transition.to,
      }),
    );
    return viewOf(saved);
  }

  /** Shared by `execute` and `retryRun`, so both obey the same checks. */
  async function startRun(
    ownerRef: string,
    workflow: Workflow,
    request: {
      readonly key: string | null;
      readonly attempt: number;
      readonly retryOf: string | null;
      readonly input: Readonly<Record<string, WorkflowInputValue>>;
      readonly actor: string;
    },
  ): Promise<WorkflowRunView> {
    if (workflow.status !== 'active') {
      throw new WorkflowError(
        'WORKFLOW_NOT_ACTIVE',
        `This workflow is ${workflow.status}, so it cannot run. Activate it first.`,
        { status: workflow.status },
      );
    }
    await eligibleProject(ownerRef, workflow.projectId);

    if (request.key !== null) {
      const existing = await store.findRunByIdempotencyKey(workflow.id, request.key);
      if (existing !== null) {
        if (existing.ownerRef !== ownerRef) {
          throw new WorkflowError('WORKFLOW_FORBIDDEN', 'That run is not available to you.');
        }
        // The same request, answered with the run it already produced: no second
        // run, no second reservation.
        return runViewOf(existing);
      }
    }

    const active = await store.findActiveRun(workflow.id);
    if (active !== null) {
      throw new WorkflowError(
        'WORKFLOW_RUN_CONFLICT',
        'This workflow already has a run in flight. Wait for it to finish or cancel it.',
        { runId: active.id, status: active.status },
      );
    }

    if (tasks === null) {
      throw new WorkflowError(
        'WORKFLOW_TASK_DISPATCH_UNAVAILABLE',
        'This deployment cannot dispatch workflow runs into the task graph.',
      );
    }
    const definition = validateDefinition(workflow.definition, actions);
    const chargeable = definition.steps.some(
      (step) => actions.get(step.action)?.descriptor.chargeable === true,
    );
    if (chargeable && metering === null) {
      throw new WorkflowError(
        'WORKFLOW_METERING_UNAVAILABLE',
        'This workflow has a chargeable step and no credit seam is configured.',
      );
    }

    const at = nowIso();
    const runId = newId('wrun');
    const operationKey = `workflow.run:${runId}`;
    let reservationId: string | null = null;
    if (chargeable) {
      try {
        const reservation = await metering!.reserve({
          ownerRef,
          projectId: workflow.projectId,
          workflowId: workflow.id,
          runId,
          operationKey,
          units: 1,
        });
        reservationId = reservation.reservationId;
      } catch (error) {
        // Fail closed: no run row is written for work that could not be funded.
        throw new WorkflowError(
          'WORKFLOW_CREDITS_EXHAUSTED',
          `This run cannot be funded, so it was not started. ${redactedMessage(error)}`,
        );
      }
    }

    const deadlineAt = new Date(
      Date.parse(at) + WORKFLOW_LIMITS.maxRunSeconds * 1_000,
    ).toISOString();
    const run: WorkflowRun = {
      id: runId,
      workflowId: workflow.id,
      ownerRef,
      projectId: workflow.projectId,
      workspaceId: workflow.workspaceId,
      status: 'queued',
      stage: 'queued',
      attempt: request.attempt,
      retryOf: request.retryOf,
      idempotencyKey: request.key,
      taskId: null,
      input: request.input,
      output: {},
      error: null,
      usage: {
        chargeable,
        units: chargeable ? 1 : 0,
        operationKey,
        reservationId,
        settled: false,
        released: false,
        releaseReason: null,
      },
      startedAt: null,
      completedAt: null,
      deadlineAt,
      revision: 1,
      createdAt: at,
      updatedAt: at,
    };

    let created: WorkflowRun;
    try {
      created = await store.createRun(
        run,
        event(workflow.id, runId, 'workflow.run.queued', request.actor, {
          attempt: run.attempt,
          chargeable,
        }),
      );
    } catch (error) {
      if (reservationId !== null && metering !== null) {
        await metering
          .release({
            ownerRef,
            projectId: workflow.projectId,
            operationKey,
            reservationId,
            reason: 'run-not-recorded',
          })
          .catch(() => undefined);
      }
      if (error instanceof WorkflowError) throw error;
      throw new WorkflowError(
        'WORKFLOW_RUN_CONFLICT',
        'This workflow could not record the run. Another run may already be in flight.',
      );
    }
    await store.recordRun(workflow.id, at).catch(() => undefined);

    let taskId: string;
    try {
      const dispatched = await tasks.dispatch({
        ownerRef,
        projectId: workflow.projectId,
        workspaceId: workflow.workspaceId,
        workflowId: workflow.id,
        runId,
        title: `${workflow.name} - run ${run.attempt}`,
        objective: `Execute the workflow "${workflow.name}" (${definition.steps.length} steps).`,
      });
      taskId = dispatched.taskId;
    } catch (error) {
      return runViewOf(
        await finish(created, {
          status: 'failed',
          stage: 'dispatch',
          outputs: {},
          error: {
            code: 'WORKFLOW_TASK_DISPATCH_UNAVAILABLE',
            message: redactedMessage(error),
          },
          actor: request.actor,
        }),
      );
    }

    let current = await store.updateRun(
      {
        ...created,
        status: 'running',
        stage: 'running',
        taskId,
        startedAt: nowIso(),
        updatedAt: nowIso(),
      },
      created.revision,
      event(workflow.id, runId, 'workflow.run.started', request.actor, { taskId }),
    );

    const outputs: Record<string, WorkflowStepResult> = {};
    const failed = new Set<string>();
    let failure: WorkflowRunError | null = null;

    for (const step of definition.steps) {
      const blocked = step.dependsOn.some((dependency) => failed.has(dependency));
      const at2 = nowIso();
      if (blocked) {
        outputs[step.id] = {
          stepId: step.id,
          action: step.action,
          status: 'skipped',
          output: null,
          error: null,
          startedAt: at2,
          completedAt: at2,
        };
        // A skipped step cannot satisfy its own dependents either.
        failed.add(step.id);
        continue;
      }

      current = await store.updateRun(
        { ...current, stage: `step:${step.id}`, updatedAt: at2 },
        current.revision,
        null,
      );

      const handler = actions.get(step.action);
      if (handler === null) {
        // The registry changed under a saved definition. Refuse the step rather
        // than pretend it ran.
        failure = {
          code: 'WORKFLOW_ACTION_UNKNOWN',
          message: `The action ${step.action} is no longer registered.`,
        };
        outputs[step.id] = {
          stepId: step.id,
          action: step.action,
          status: 'failed',
          output: null,
          error: failure,
          startedAt: at2,
          completedAt: nowIso(),
        };
        failed.add(step.id);
        continue;
      }

      const controller = new AbortController();
      try {
        const output = await withTimeout(
          handler.run({
            ownerRef,
            projectId: workflow.projectId,
            workspaceId: workflow.workspaceId,
            workflowId: workflow.id,
            runId,
            stepId: step.id,
            input: step.input,
            signal: controller.signal,
          }),
          WORKFLOW_LIMITS.stepTimeoutSeconds * 1_000,
          () => controller.abort(),
        );
        outputs[step.id] = {
          stepId: step.id,
          action: step.action,
          status: 'completed',
          // Redacted before it is stored, never after.
          output: redactedRecord(output),
          error: null,
          startedAt: at2,
          completedAt: nowIso(),
        };
      } catch (error) {
        const code =
          error instanceof StepTimeout
            ? 'WORKFLOW_STEP_TIMEOUT'
            : error instanceof WorkflowError
              ? error.code
              : 'WORKFLOW_STEP_FAILED';
        failure = { code, message: redactedMessage(error) };
        outputs[step.id] = {
          stepId: step.id,
          action: step.action,
          status: 'failed',
          output: null,
          error: failure,
          startedAt: at2,
          completedAt: nowIso(),
        };
        failed.add(step.id);
        // Keep going: a step that depends on this one is skipped, and a step that
        // does not depend on it is still safe to run. Stopping everything would
        // turn a partial failure into no work at all.
        continue;
      }
    }

    const completedCount = Object.values(outputs).filter(
      (result) => result.status === 'completed',
    ).length;
    const status: WorkflowRunStatus =
      failure === null ? 'completed' : completedCount > 0 ? 'partially_completed' : 'failed';

    return runViewOf(
      await finish(current, {
        status,
        stage: status,
        outputs,
        error: failure,
        actor: request.actor,
      }),
    );
  }

  /** One place that settles credits and writes the terminal state. */
  async function finish(
    run: WorkflowRun,
    input: {
      readonly status: WorkflowRunStatus;
      readonly stage: string;
      readonly outputs: Readonly<Record<string, WorkflowStepResult>>;
      readonly error: WorkflowRunError | null;
      readonly actor: string;
    },
  ): Promise<WorkflowRun> {
    const at = nowIso();
    let usage: WorkflowUsageReference = run.usage;
    if (run.usage.chargeable && run.usage.reservationId !== null && metering !== null) {
      try {
        if (input.status === 'completed') {
          await metering.settle({
            ownerRef: run.ownerRef,
            projectId: run.projectId,
            operationKey: run.usage.operationKey,
            reservationId: run.usage.reservationId,
            units: run.usage.units,
            outcome: 'completed',
          });
          usage = { ...run.usage, settled: true };
        } else {
          await metering.release({
            ownerRef: run.ownerRef,
            projectId: run.projectId,
            operationKey: run.usage.operationKey,
            reservationId: run.usage.reservationId,
            reason: `run-${input.status}`,
          });
          usage = { ...run.usage, released: true, releaseReason: `run-${input.status}` };
        }
      } catch {
        // A credit seam that fails must not rewrite what actually happened. The
        // usage record keeps `settled: false`, which is the honest state.
        usage = { ...run.usage, settled: false, released: false };
      }
    }

    const kind: WorkflowEventKind =
      input.status === 'cancelled'
        ? 'workflow.run.cancelled'
        : input.status === 'failed'
          ? 'workflow.run.failed'
          : input.status === 'completed'
            ? 'workflow.run.completed'
            : 'workflow.run.failed';

    const settled = await store.updateRun(
      {
        ...run,
        status: input.status,
        stage: input.stage,
        output: input.outputs,
        error: input.error,
        usage,
        completedAt: at,
        updatedAt: at,
      },
      run.revision,
      event(run.workflowId, run.id, kind, input.actor, {
        status: input.status,
        ...(input.error === null ? {} : { code: input.error.code }),
      }),
    );
    const owner = await store.get(settled.workflowId);
    if (owner !== null) await announceRun(settled, owner);
    return settled;
  }

  async function execute(input: ExecuteWorkflowInput): Promise<WorkflowRunView> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    return startRun(owner, workflow, {
      key: normaliseKey(input.idempotencyKey ?? null),
      attempt: 1,
      retryOf: null,
      input: input.input ?? {},
      actor: owner,
    });
  }

  /**
   * A run that outlived its deadline, or whose task cannot be read, is not
   * "still running": it is finished badly, and the record should say so rather
   * than sit in `running` for ever.
   */
  async function reconcile(run: WorkflowRun): Promise<WorkflowRun> {
    if (!isActiveRunStatus(run.status)) return run;
    const nowMs = Date.parse(nowIso());
    if (nowMs > Date.parse(run.deadlineAt)) {
      return finish(run, {
        status: 'failed',
        stage: 'timeout',
        outputs: run.output,
        error: {
          code: 'WORKFLOW_RUN_TIMEOUT',
          message: 'The run passed its deadline and was stopped.',
        },
        actor: run.ownerRef,
      });
    }
    if (run.taskId !== null && tasks !== null) {
      const task = await tasks.status({ ownerRef: run.ownerRef, taskId: run.taskId });
      if (task === null) {
        return finish(run, {
          status: 'failed',
          stage: 'interrupted',
          outputs: run.output,
          error: {
            code: 'WORKFLOW_RUN_INTERRUPTED',
            message:
              'The task this run was dispatched as can no longer be read, so the run was stopped.',
          },
          actor: run.ownerRef,
        });
      }
      if (task.status === 'cancelled') {
        return finish(run, {
          status: 'cancelled',
          stage: 'cancelled',
          outputs: run.output,
          error: null,
          actor: run.ownerRef,
        });
      }
    }
    return run;
  }

  async function getRun(input: RunRefInput): Promise<WorkflowRunView> {
    const owner = await actor(input.callerProof);
    const run = await ownedRun(owner, input.workflowId, input.runId);
    return runViewOf(await reconcile(run));
  }

  async function listRuns(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<readonly WorkflowRunView[]> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    const runs = await store.listRuns(workflow.id, WORKFLOW_LIMITS.maxRunsListed);
    return runs.map(runViewOf);
  }

  async function cancelRun(
    input: RunRefInput & { readonly reason?: string },
  ): Promise<WorkflowRunView> {
    const owner = await actor(input.callerProof);
    const run = await ownedRun(owner, input.workflowId, input.runId);
    if (!isActiveRunStatus(run.status)) {
      throw new WorkflowError(
        'WORKFLOW_RUN_NOT_CANCELLABLE',
        `A ${run.status} run cannot be cancelled.`,
        { status: run.status },
      );
    }
    if (run.taskId !== null && tasks !== null) {
      // Best effort: the task graph may already have finished it. A failure here
      // must not leave the run stuck in `running`.
      await tasks
        .cancel({
          ownerRef: owner,
          taskId: run.taskId,
          reason: input.reason ?? 'workflow run cancelled',
        })
        .catch(() => undefined);
    }
    return runViewOf(
      await finish(run, {
        status: 'cancelled',
        stage: 'cancelled',
        outputs: run.output,
        error: null,
        actor: owner,
      }),
    );
  }

  async function retryRun(input: RunRefInput): Promise<WorkflowRunView> {
    const owner = await actor(input.callerProof);
    const run = await ownedRun(owner, input.workflowId, input.runId);
    if (run.status !== 'failed' && run.status !== 'partially_completed') {
      throw new WorkflowError(
        'WORKFLOW_RUN_NOT_RETRYABLE',
        `A ${run.status} run cannot be retried.`,
        { status: run.status },
      );
    }
    const workflow = await ownedWorkflow(owner, input.workflowId);
    // A derived key makes the retry itself idempotent: asking twice returns the
    // same second attempt instead of a third one.
    return startRun(owner, workflow, {
      key: `retry:${run.id}`,
      attempt: run.attempt + 1,
      retryOf: run.id,
      input: run.input,
      actor: owner,
    });
  }

  async function history(
    callerProof: unknown,
    workflowId: string,
  ): Promise<
    readonly { readonly kind: string; readonly occurredAt: string; readonly runId: string | null }[]
  > {
    const owner = await actor(callerProof);
    const workflow = await ownedWorkflow(owner, workflowId);
    const events = await store.history(workflow.id);
    return events.map((entry) => ({
      kind: entry.kind,
      occurredAt: entry.occurredAt,
      runId: entry.runId,
    }));
  }

  /* ------------------------------------------------- event triggers (Step 75) */

  async function listTriggers(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<readonly WorkflowTrigger[]> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (triggers === null) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_INVALID',
        'Event triggers are not configured in this deployment.',
      );
    }
    return triggers.listForWorkflow(workflow.id);
  }

  async function createTrigger(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly trigger: unknown;
  }): Promise<WorkflowTrigger> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (triggers === null) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_INVALID',
        'Event triggers are not configured in this deployment.',
      );
    }
    const draft = validateTriggerDraft(input.trigger, events, workflow.definition);
    const existing = await triggers.listForWorkflow(workflow.id);
    if (existing.some((entry) => entry.eventType === draft.eventType)) {
      throw new WorkflowError(
        'WORKFLOW_TRIGGER_DUPLICATE',
        `This workflow already responds to ${draft.eventType}.`,
        { eventType: draft.eventType },
      );
    }
    const at = nowIso();
    return triggers.create({
      id: newId('wft'),
      workflowId: workflow.id,
      ownerRef: owner,
      projectId: workflow.projectId,
      eventType: draft.eventType,
      conditions: draft.conditions,
      mapping: draft.mapping,
      // A new trigger starts paused: subscribing is a configuration decision,
      // arming it is a separate one.
      status: 'paused',
      revision: 1,
      createdAt: at,
      updatedAt: at,
      createdBy: owner,
    });
  }

  async function updateTrigger(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly triggerId: string;
    readonly expectedRevision: number;
    readonly trigger?: unknown;
    readonly status?: TriggerStatus;
  }): Promise<WorkflowTrigger> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (triggers === null) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_INVALID',
        'Event triggers are not configured in this deployment.',
      );
    }
    const trigger = await ownedTrigger(owner, workflow.id, input.triggerId);
    if (trigger.revision !== input.expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This trigger changed since you loaded it. Reload and try again.',
        { revision: trigger.revision },
      );
    }
    const draft =
      input.trigger === undefined
        ? { eventType: trigger.eventType, conditions: trigger.conditions, mapping: trigger.mapping }
        : validateTriggerDraft(input.trigger, events, workflow.definition);
    if (draft.eventType !== trigger.eventType) {
      const existing = await triggers.listForWorkflow(workflow.id);
      if (existing.some((entry) => entry.eventType === draft.eventType)) {
        throw new WorkflowError(
          'WORKFLOW_TRIGGER_DUPLICATE',
          `This workflow already responds to ${draft.eventType}.`,
          { eventType: draft.eventType },
        );
      }
    }
    return triggers.update(
      {
        ...trigger,
        eventType: draft.eventType,
        conditions: draft.conditions,
        mapping: draft.mapping,
        status: input.status ?? trigger.status,
        revision: trigger.revision + 1,
        updatedAt: nowIso(),
      },
      trigger.revision,
    );
  }

  async function removeTrigger(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly triggerId: string;
  }): Promise<{ readonly removed: boolean }> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (triggers === null) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_INVALID',
        'Event triggers are not configured in this deployment.',
      );
    }
    await ownedTrigger(owner, workflow.id, input.triggerId);
    return { removed: await triggers.remove(input.triggerId) };
  }

  async function ownedTrigger(
    ownerRef: string,
    workflowId: string,
    triggerId: string,
  ): Promise<WorkflowTrigger> {
    const found = await triggers?.get(triggerId);
    // Another owner's trigger is indistinguishable from one that does not exist.
    if (found === null || found === undefined || found.ownerRef !== ownerRef) {
      throw new WorkflowError('WORKFLOW_TRIGGER_NOT_FOUND', 'That trigger does not exist.');
    }
    if (found.workflowId !== workflowId) {
      throw new WorkflowError(
        'WORKFLOW_TRIGGER_NOT_FOUND',
        'That trigger belongs to another workflow.',
      );
    }
    return found;
  }

  async function listDeliveries(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<readonly EventDelivery[]> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (triggers === null) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_INVALID',
        'Event triggers are not configured in this deployment.',
      );
    }
    return triggers.listDeliveries(workflow.id, EVENT_LIMITS.maxDeliveries);
  }

  /**
   * Deliver one event to every active trigger subscribed to it.
   *
   * There is no caller here on purpose. An event is produced inside the platform,
   * and its owner is the owner of the thing that happened, never a header or a
   * body field a browser could set. The only way in is the internal route, which
   * is operator-gated and off in this deployment.
   */
  async function ingestEvent(input: {
    readonly id: string;
    readonly type: string;
    readonly ownerRef: string;
    readonly projectId: string;
    readonly payload: unknown;
    readonly occurredAt?: string;
  }): Promise<{
    readonly accepted: number;
    readonly deliveries: readonly EventDelivery[];
  }> {
    const descriptor = events.get(input.type);
    if (descriptor === null) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_UNKNOWN',
        `"${input.type}" is not a registered event.`,
        {
          eventType: input.type,
        },
      );
    }
    const payload = validateEventPayload(descriptor, input.payload);
    const recorded: EventDelivery[] = [];
    let started = 0;

    const active =
      triggers === null
        ? []
        : await triggers.listActive(input.ownerRef, input.projectId, input.type);

    for (const trigger of active) {
      const { delivery, fresh } = await deliver(trigger, {
        id: input.id,
        type: input.type,
        payload,
        occurredAt: input.occurredAt ?? nowIso(),
        actor: input.ownerRef,
      });
      recorded.push(delivery);
      // Only a delivery this call actually made counts as accepted. A replay is
      // reported with the run it produced last time, not as a second acceptance.
      if (fresh && delivery.status === 'started') started += 1;
    }

    return { accepted: started, deliveries: recorded };
  }

  async function deliver(
    trigger: WorkflowTrigger,
    event: {
      readonly id: string;
      readonly type: string;
      readonly payload: Readonly<Record<string, string | number | boolean>>;
      readonly occurredAt: string;
      readonly actor: string;
    },
  ): Promise<{ readonly delivery: EventDelivery; readonly fresh: boolean }> {
    if (triggers === null) {
      throw new WorkflowError('WORKFLOW_EVENT_INVALID', 'Event triggers are not configured.');
    }
    // A replayed event is answered with the delivery it already produced. No new
    // row, no second run, no second reservation.
    const seen = await triggers.findDelivery(trigger.id, event.id);
    if (seen !== null) return { delivery: seen, fresh: false };

    const base = {
      id: newId('wfd'),
      triggerId: trigger.id,
      workflowId: trigger.workflowId,
      ownerRef: trigger.ownerRef,
      projectId: trigger.projectId,
      eventId: event.id,
      eventType: event.type,
      occurredAt: event.occurredAt,
      recordedAt: nowIso(),
      payload: redactedEventPayload(event.payload),
      attempts: 1,
    };

    const record = async (
      status: DeliveryStatus,
      reason: DeliveryReason,
      detail: string,
      runId: string | null = null,
    ): Promise<{ delivery: EventDelivery; fresh: boolean }> => ({
      delivery: await triggers.recordDelivery({ ...base, status, reason, detail, runId }),
      fresh: true,
    });

    if (!matchesConditions(trigger.conditions, event.payload)) {
      return record(
        'skipped',
        'no_condition_met',
        'The event did not meet this trigger’s conditions.',
      );
    }

    const workflow = await store.get(trigger.workflowId);
    if (workflow === null || workflow.ownerRef !== trigger.ownerRef) {
      return record(
        'rejected',
        'run_refused',
        'The workflow this trigger belongs to no longer exists.',
      );
    }
    if (workflow.status !== 'active') {
      return record(
        'skipped',
        'workflow_not_active',
        `The workflow is ${workflow.status}, so the event was not run.`,
      );
    }

    let mapped: Readonly<Record<string, string | number | boolean>>;
    try {
      mapped = await mappedRunInput(workflow, trigger, event.payload);
    } catch (error) {
      return record('rejected', 'mapping_failed', redactedMessage(error));
    }

    try {
      const run = await startRun(trigger.ownerRef, workflow, {
        // The event's identity is the run's identity: a duplicate cannot double-run.
        key: normaliseKey(`event:${event.id}:${trigger.id}`),
        attempt: 1,
        retryOf: null,
        input: mapped,
        actor: `event:${trigger.id}`,
      });
      return record('started', 'started', `Started run ${run.id}.`, run.id);
    } catch (error) {
      const refused = error instanceof WorkflowError ? error.code : 'WORKFLOW_RUN_REFUSED';
      return record('failed', 'run_refused', `${refused}: ${redactedMessage(error)}`);
    }
  }

  async function mappedRunInput(
    workflow: Workflow,
    trigger: WorkflowTrigger,
    payload: Readonly<Record<string, string | number | boolean>>,
  ): Promise<Readonly<Record<string, string | number | boolean>>> {
    // Re-checked at delivery time: the workflow may have been edited since the
    // trigger was written, and a mapping must never address a step that is gone.
    validateTriggerDraft(
      { eventType: trigger.eventType, conditions: trigger.conditions, mapping: trigger.mapping },
      events,
      workflow.definition,
    );
    return mapEventInput(trigger.mapping, payload);
  }

  /**
   * Announce a terminal run to the trigger system.
   *
   * Called after the run is written, never before, so a subscriber cannot observe a
   * run that does not exist yet. A failure here is logged and swallowed: the run
   * already happened, and an event system must not be able to rewrite that.
   */
  async function announceRun(run: WorkflowRun, workflow: Workflow): Promise<void> {
    if (triggers === null) return;
    // A run started by an event never announces one, so a trigger cannot feed
    // itself or chain into a loop. Cascades are a Step 75 non-goal.
    if (run.idempotencyKey !== null && run.idempotencyKey.startsWith('event:')) return;
    const type = run.status === 'completed' ? 'workflow.run.completed' : 'workflow.run.failed';
    try {
      await ingestEvent({
        id: `${run.id}:${run.status}`,
        type,
        ownerRef: run.ownerRef,
        projectId: workflow.projectId,
        payload: {
          workflowId: workflow.id,
          runId: run.id,
          workflowName: workflow.name,
          ...(run.status === 'completed'
            ? { stepCount: workflow.definition.steps.length }
            : { reason: run.error?.code ?? 'failed' }),
        },
      });
    } catch {
      // The run is the record of what happened; the announcement is a side effect.
    }
  }

  async function retryDelivery(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly deliveryId: string;
  }): Promise<EventDelivery> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (triggers === null) {
      throw new WorkflowError('WORKFLOW_EVENT_INVALID', 'Event triggers are not configured.');
    }
    const list = await triggers.listDeliveries(workflow.id, EVENT_LIMITS.maxDeliveries);
    const delivery = list.find((entry) => entry.id === input.deliveryId);
    if (delivery === undefined) {
      throw new WorkflowError('WORKFLOW_TRIGGER_NOT_FOUND', 'That delivery does not exist.');
    }
    if (delivery.status !== 'failed') {
      throw new WorkflowError(
        'WORKFLOW_EVENT_INVALID',
        `A ${delivery.status} delivery cannot be retried.`,
      );
    }
    if (delivery.attempts >= EVENT_LIMITS.maxAttempts) {
      throw new WorkflowError(
        'WORKFLOW_LIMIT_REACHED',
        `This delivery has used its ${EVENT_LIMITS.maxAttempts} attempts.`,
      );
    }
    const trigger = await ownedTrigger(owner, workflow.id, delivery.triggerId);
    const replayed = await deliver(trigger, {
      id: `${delivery.eventId}#retry${delivery.attempts + 1}`,
      type: delivery.eventType,
      payload: delivery.payload,
      occurredAt: delivery.occurredAt,
      actor: owner,
    });
    return triggers.updateDelivery({ ...replayed.delivery, attempts: delivery.attempts + 1 });
  }

  /* ------------------------------------------------------ schedules (Step 76) */

  function scheduleStoreOrThrow(): WorkflowScheduleStore {
    if (schedules === null) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_UNAVAILABLE',
        'Scheduling is not configured in this deployment.',
      );
    }
    return schedules;
  }

  /** Validate everything a schedule carries, once, so create and edit agree. */
  function scheduleDraft(
    raw: ScheduleDraftInput,
    nowIsoValue: string,
  ): {
    name: string;
    description: string;
    rule: ScheduleRule;
    timeZone: string;
    startsAt: string | null;
    endsAt: string | null;
    retry: ScheduleRetryPolicy;
  } {
    const name = validateWorkflowText(raw.name, 'Schedule name', SCHEDULE_LIMITS.maxNameLength);
    const description =
      raw.description === undefined || raw.description === null
        ? ''
        : validateWorkflowText(raw.description, 'Schedule description', 200);
    const timeZone = raw.timeZone;
    if (typeof timeZone !== 'string' || !isValidTimeZone(timeZone)) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_INVALID',
        `"${String(timeZone)}" is not a timezone this server knows. Use an IANA name such as Europe/London.`,
      );
    }
    const rule: ScheduleRule =
      raw.rule.kind === 'once'
        ? { kind: 'once', at: parseInstant(raw.rule.at, 'The run time') }
        : { kind: 'cron', expression: parseCron(raw.rule.expression).source };
    if (rule.kind === 'once' && Date.parse(rule.at) <= Date.parse(nowIsoValue)) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_INVALID',
        'A one-time schedule must be set in the future.',
      );
    }
    const startsAt =
      raw.startsAt === undefined || raw.startsAt === null
        ? null
        : parseInstant(raw.startsAt, 'The start date');
    const endsAt =
      raw.endsAt === undefined || raw.endsAt === null
        ? null
        : parseInstant(raw.endsAt, 'The end date');
    if (startsAt !== null && endsAt !== null && Date.parse(endsAt) <= Date.parse(startsAt)) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_INVALID',
        'The end date must be after the start date.',
      );
    }
    const retry: ScheduleRetryPolicy = {
      maxAttempts: raw.retry?.maxAttempts ?? DEFAULT_RETRY_POLICY.maxAttempts,
      backoffMs: raw.retry?.backoffMs ?? DEFAULT_RETRY_POLICY.backoffMs,
    };
    if (
      !Number.isInteger(retry.maxAttempts) ||
      retry.maxAttempts < 1 ||
      retry.maxAttempts > SCHEDULE_LIMITS.maxAttempts
    ) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_INVALID',
        `Attempts must be a whole number from 1 to ${SCHEDULE_LIMITS.maxAttempts}.`,
      );
    }
    if (
      !Number.isInteger(retry.backoffMs) ||
      retry.backoffMs < 1_000 ||
      retry.backoffMs > 3_600_000
    ) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_INVALID',
        'The retry delay must be between 1 second and 1 hour.',
      );
    }
    // A rule that can never produce an occurrence is not a schedule.
    if (
      nextOccurrence({ rule, timeZone, startsAt, endsAt }, nowIsoValue) === null &&
      rule.kind === 'cron'
    ) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_INVALID',
        'That schedule has no next run inside its dates, so it would never fire.',
      );
    }
    return { name, description, rule, timeZone, startsAt, endsAt, retry };
  }

  async function createSchedule(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly schedule: ScheduleDraftInput;
  }): Promise<WorkflowSchedule> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    const store_ = scheduleStoreOrThrow();
    // Validation is not bypassed: the stored definition is re-checked against the
    // registry as it is now, so a broken workflow cannot be scheduled.
    validateDefinition(workflow.definition, actions);
    if (workflow.status !== 'active') {
      throw new WorkflowError(
        'WORKFLOW_NOT_ACTIVE',
        `This workflow is ${workflow.status}, so it cannot be scheduled. Activate it first.`,
        { status: workflow.status },
      );
    }
    const at = nowIso();
    const draft = scheduleDraft(input.schedule, at);
    const schedule: WorkflowSchedule = {
      id: newId('sch'),
      workflowId: workflow.id,
      workflowRevision: workflow.revision,
      ownerRef: owner,
      projectId: workflow.projectId,
      name: draft.name,
      description: draft.description,
      timeZone: draft.timeZone,
      rule: draft.rule,
      status: 'active',
      startsAt: draft.startsAt,
      endsAt: draft.endsAt,
      revision: 1,
      createdBy: owner,
      createdAt: at,
      updatedAt: at,
      nextRunAt: nextOccurrence(draft, at),
      lastRunAt: null,
      retry: draft.retry,
      lastError: null,
    };
    const saved = await store_.insert(schedule);
    await store_.audit({
      id: newId('schaudit'),
      scheduleId: saved.id,
      workflowId: saved.workflowId,
      ownerRef: owner,
      kind: 'created',
      detail: { rule: saved.rule, timeZone: saved.timeZone, nextRunAt: saved.nextRunAt },
      occurredAt: at,
    });
    return saved;
  }

  async function listSchedules(input: {
    readonly callerProof: unknown;
    readonly workflowId?: string | null;
  }): Promise<readonly WorkflowSchedule[]> {
    const owner = await actor(input.callerProof);
    const store_ = scheduleStoreOrThrow();
    if (input.workflowId !== undefined && input.workflowId !== null) {
      await ownedWorkflow(owner, input.workflowId);
    }
    return store_.list(owner, { workflowId: input.workflowId ?? null });
  }

  async function getSchedule(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
  }): Promise<WorkflowSchedule> {
    const owner = await actor(input.callerProof);
    const store_ = scheduleStoreOrThrow();
    const found = await store_.get(owner, input.scheduleId);
    if (found === null) {
      throw new WorkflowError('WORKFLOW_SCHEDULE_NOT_FOUND', 'That schedule does not exist.');
    }
    return found;
  }

  async function updateSchedule(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly expectedRevision: number;
    readonly schedule: ScheduleDraftInput;
    /** Adopt the workflow's current revision, after the owner has reviewed it. */
    readonly repinWorkflow?: boolean;
  }): Promise<WorkflowSchedule> {
    const owner = await actor(input.callerProof);
    const store_ = scheduleStoreOrThrow();
    const current = await store_.get(owner, input.scheduleId);
    if (current === null) {
      throw new WorkflowError('WORKFLOW_SCHEDULE_NOT_FOUND', 'That schedule does not exist.');
    }
    const workflow = await ownedWorkflow(owner, current.workflowId);
    const at = nowIso();
    const draft = scheduleDraft(input.schedule, at);
    const pinned = input.repinWorkflow === true ? workflow.revision : current.workflowRevision;
    const status: ScheduleStatus = current.status === 'cancelled' ? 'paused' : current.status;
    const next: WorkflowSchedule = {
      ...current,
      name: draft.name,
      description: draft.description,
      timeZone: draft.timeZone,
      rule: draft.rule,
      startsAt: draft.startsAt,
      endsAt: draft.endsAt,
      retry: draft.retry,
      workflowRevision: pinned,
      status: status === 'completed' ? 'active' : status,
      updatedAt: at,
      nextRunAt: nextOccurrence(draft, at),
      lastError: input.repinWorkflow === true ? null : current.lastError,
    };
    const saved = await store_.update(next, input.expectedRevision);
    await store_.audit({
      id: newId('schaudit'),
      scheduleId: saved.id,
      workflowId: saved.workflowId,
      ownerRef: owner,
      kind: 'updated',
      detail: {
        rule: saved.rule,
        timeZone: saved.timeZone,
        nextRunAt: saved.nextRunAt,
        workflowRevision: saved.workflowRevision,
        repinned: input.repinWorkflow === true,
      },
      occurredAt: at,
    });
    return saved;
  }

  async function setScheduleStatus(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly expectedRevision: number;
    readonly transition: 'pause' | 'resume' | 'cancel';
  }): Promise<WorkflowSchedule> {
    const owner = await actor(input.callerProof);
    const store_ = scheduleStoreOrThrow();
    const current = await store_.get(owner, input.scheduleId);
    if (current === null) {
      throw new WorkflowError('WORKFLOW_SCHEDULE_NOT_FOUND', 'That schedule does not exist.');
    }
    if (input.transition === 'cancel' && current.status === 'cancelled') {
      throw new WorkflowError('WORKFLOW_SCHEDULE_INVALID', 'That schedule is already cancelled.');
    }
    const at = nowIso();
    const status: ScheduleStatus =
      input.transition === 'cancel'
        ? 'cancelled'
        : input.transition === 'pause'
          ? 'paused'
          : 'active';
    const next: WorkflowSchedule = {
      ...current,
      status,
      updatedAt: at,
      nextRunAt:
        status === 'active'
          ? nextOccurrence(current, at)
          : status === 'cancelled'
            ? null
            : current.nextRunAt,
      lastError: status === 'active' ? null : current.lastError,
    };
    const saved = await store_.update(next, input.expectedRevision);
    await store_.audit({
      id: newId('schaudit'),
      scheduleId: saved.id,
      workflowId: saved.workflowId,
      ownerRef: owner,
      kind:
        input.transition === 'cancel' ? 'cancelled' : status === 'active' ? 'resumed' : 'paused',
      detail: { nextRunAt: saved.nextRunAt },
      occurredAt: at,
    });
    return saved;
  }

  async function listScheduleOccurrences(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly limit?: number;
  }): Promise<readonly ScheduleOccurrence[]> {
    const owner = await actor(input.callerProof);
    const store_ = scheduleStoreOrThrow();
    await getSchedule({ callerProof: input.callerProof, scheduleId: input.scheduleId });
    return store_.listOccurrences(
      owner,
      input.scheduleId,
      Math.min(input.limit ?? 20, SCHEDULE_LIMITS.maxOccurrences),
    );
  }

  async function listScheduleAudit(input: {
    readonly callerProof: unknown;
    readonly scheduleId: string;
    readonly limit?: number;
  }): Promise<readonly ScheduleAuditRecord[]> {
    const owner = await actor(input.callerProof);
    const store_ = scheduleStoreOrThrow();
    await getSchedule({ callerProof: input.callerProof, scheduleId: input.scheduleId });
    return store_.listAudit(owner, input.scheduleId, Math.min(input.limit ?? 50, 200));
  }

  /**
   * Run one occurrence whose lease this worker holds.
   *
   * The workflow is read again here, not trusted from the schedule, because the
   * pin is the whole point: a schedule runs the revision it was armed against, and
   * if that is no longer the workflow it stops and says why instead of quietly
   * running something the owner never agreed to.
   */
  async function executeOccurrence(
    claimed: ScheduleOccurrence,
    workerId: string,
  ): Promise<ScheduleOccurrence> {
    const store_ = scheduleStoreOrThrow();
    const schedule = await store_.getById(claimed.scheduleId);
    if (schedule === null) {
      return store_.finish(claimed.id, claimed.revision, {
        status: 'skipped',
        errorCode: 'WORKFLOW_SCHEDULE_NOT_FOUND',
        errorMessage: 'The schedule was removed before this occurrence ran.',
        finishedAt: nowIso(),
        claimOwner: null,
        leaseExpiresAt: null,
      });
    }
    const running = await store_.finish(claimed.id, claimed.revision, {
      status: 'running',
      startedAt: nowIso(),
      claimOwner: workerId,
    });
    const workflow = await store.get(schedule.workflowId);
    const skip = async (code: string, message: string): Promise<ScheduleOccurrence> => {
      const done = await store_.finish(running.id, running.revision, {
        status: 'skipped',
        errorCode: code,
        errorMessage: message,
        finishedAt: nowIso(),
        claimOwner: null,
        leaseExpiresAt: null,
      });
      await store_.audit({
        id: newId('schaudit'),
        scheduleId: schedule.id,
        workflowId: schedule.workflowId,
        ownerRef: schedule.ownerRef,
        kind: 'skipped',
        detail: { occurrenceAt: done.occurrenceAt, code },
        occurredAt: done.finishedAt ?? nowIso(),
      });
      return done;
    };
    if (workflow === null) {
      return skip(
        'WORKFLOW_NOT_FOUND',
        'The workflow this schedule runs no longer exists, so nothing was started.',
      );
    }
    if (workflow.revision !== schedule.workflowRevision) {
      return skip(
        'WORKFLOW_REVISION_CHANGED',
        `This schedule was armed against revision ${schedule.workflowRevision}, but the workflow is now revision ${workflow.revision}. Review the change and re-confirm the schedule.`,
      );
    }
    if (workflow.status !== 'active') {
      return skip(
        'WORKFLOW_NOT_ACTIVE',
        `The workflow is ${workflow.status}, so this occurrence was not started.`,
      );
    }
    try {
      const run = await startRun(schedule.ownerRef, workflow, {
        // The occurrence is the idempotency identity: a recovery or a second
        // worker cannot turn one occurrence into two billable runs. A *retry* is a
        // new attempt, so it derives its own key from the same occurrence: attempt
        // two is one run, however many workers try it.
        key:
          claimed.attempt === 1
            ? claimed.idempotencyKey
            : `${claimed.idempotencyKey}:attempt:${claimed.attempt}`,
        attempt: 1,
        retryOf: null,
        input: {},
        actor: `schedule:${schedule.id}`,
      });
      // A run that starts and then fails is not a success for the schedule: the
      // occurrence says what happened, and the retry policy applies to it.
      if (run.status === 'failed' || run.status === 'cancelled') {
        return settleFailure(
          running,
          schedule,
          run.id,
          run.error?.code ?? 'WORKFLOW_RUN_FAILED',
          run.error?.message ?? 'The run did not complete.',
        );
      }
      const done = await store_.finish(running.id, running.revision, {
        status: 'succeeded',
        runId: run.id,
        errorCode: null,
        errorMessage: null,
        finishedAt: nowIso(),
        claimOwner: null,
        leaseExpiresAt: null,
      });
      await advance(schedule, done, 'succeeded', null);
      return done;
    } catch (error) {
      const code = error instanceof WorkflowError ? error.code : 'WORKFLOW_SCHEDULE_INVALID';
      const message =
        error instanceof WorkflowError ? error.message : 'The run could not be started.';
      return settleFailure(running, schedule, null, code, message);
    }
  }

  /** Record a failed attempt, and say whether another one is coming. */
  async function settleFailure(
    running: ScheduleOccurrence,
    schedule: WorkflowSchedule,
    runId: string | null,
    code: string,
    message: string,
  ): Promise<ScheduleOccurrence> {
    const store_ = scheduleStoreOrThrow();
    const exhausted = running.attempt >= schedule.retry.maxAttempts;
    const retryAt = new Date(
      Date.parse(nowIso()) + schedule.retry.backoffMs * 2 ** (running.attempt - 1),
    ).toISOString();
    const done = await store_.finish(running.id, running.revision, {
      status: exhausted ? 'exhausted' : 'failed',
      runId: runId ?? running.runId,
      errorCode: code,
      errorMessage: redactedMessage(message),
      finishedAt: exhausted ? nowIso() : null,
      nextRetryAt: exhausted ? null : retryAt,
      claimOwner: null,
      leaseExpiresAt: null,
    });
    await advance(schedule, done, exhausted ? 'exhausted' : 'failed', redactedMessage(message));
    return done;
  }

  /** Move the schedule's own clock on, and settle a one-time schedule. */
  async function advance(
    schedule: WorkflowSchedule,
    occurrence: ScheduleOccurrence,
    kind: 'succeeded' | 'failed' | 'exhausted',
    message: string | null,
  ): Promise<void> {
    const store_ = scheduleStoreOrThrow();
    const finished = kind === 'succeeded';
    const next: WorkflowSchedule = {
      ...schedule,
      lastRunAt: finished ? occurrence.occurrenceAt : schedule.lastRunAt,
      nextRunAt:
        finished && schedule.rule.kind === 'once'
          ? null
          : nextOccurrence(
              {
                rule: schedule.rule,
                timeZone: schedule.timeZone,
                startsAt: schedule.startsAt,
                endsAt: schedule.endsAt,
              },
              nowIso(),
            ),
      status:
        finished && schedule.rule.kind === 'once'
          ? 'completed'
          : kind === 'exhausted'
            ? 'paused'
            : schedule.status,
      lastError: finished ? null : message,
      updatedAt: nowIso(),
    };
    try {
      await store_.update(next, schedule.revision);
    } catch {
      // Another worker moved the schedule on first. Its record wins; the
      // occurrence already says what this attempt did.
      return;
    }
    await store_.audit({
      id: newId('schaudit'),
      scheduleId: schedule.id,
      workflowId: schedule.workflowId,
      ownerRef: schedule.ownerRef,
      kind,
      detail: { occurrenceAt: occurrence.occurrenceAt, attempt: occurrence.attempt },
      occurredAt: nowIso(),
    });
  }

  /**
   * One pass of the scheduler. Internal: it is not acting for one owner, and it
   * takes no caller proof, so it is only reachable from the worker and from an
   * operator-gated route.
   *
   * Three jobs, in this order, because the order is what keeps the records honest:
   * leases abandoned by a dead worker are recovered first, then occurrences whose
   * retry is due, then schedules whose next run has arrived.
   */
  async function tickSchedules(input: {
    readonly workerId: string;
    readonly limit?: number;
  }): Promise<{
    readonly recovered: number;
    readonly retried: number;
    readonly started: number;
    readonly skipped: number;
    readonly failed: number;
  }> {
    const store_ = scheduleStoreOrThrow();
    const limit = Math.min(input.limit ?? 20, 100);
    const at = nowIso();
    let recovered = 0;
    let retried = 0;
    let started = 0;
    let skipped = 0;
    let failed = 0;

    const tally = (occurrence: ScheduleOccurrence): void => {
      if (occurrence.status === 'succeeded') started += 1;
      else if (occurrence.status === 'skipped') skipped += 1;
      else failed += 1;
    };

    for (const abandoned of await store_.expiredLeases(at, limit)) {
      const schedule = await store_.getById(abandoned.scheduleId);
      if (schedule === null) continue;
      if (abandoned.attempt >= schedule.retry.maxAttempts) {
        await store_.finish(abandoned.id, abandoned.revision, {
          status: 'exhausted',
          errorCode: 'WORKFLOW_SCHEDULE_LEASE_EXPIRED',
          errorMessage: 'Every attempt was abandoned before it finished.',
          finishedAt: at,
          claimOwner: null,
          leaseExpiresAt: null,
        });
        failed += 1;
        continue;
      }
      const retaken = await store_.finish(abandoned.id, abandoned.revision, {
        status: 'claimed',
        attempt: abandoned.attempt + 1,
        claimOwner: input.workerId,
        leaseExpiresAt: new Date(Date.parse(at) + SCHEDULE_LIMITS.leaseMs).toISOString(),
        claimedAt: at,
      });
      recovered += 1;
      tally(await executeOccurrence(retaken, input.workerId));
    }

    for (const due of await store_.retryDue(at, limit)) {
      const schedule = await store_.getById(due.scheduleId);
      if (schedule === null) continue;
      if (due.attempt >= schedule.retry.maxAttempts) {
        await store_.finish(due.id, due.revision, {
          status: 'exhausted',
          finishedAt: at,
          nextRetryAt: null,
        });
        failed += 1;
        continue;
      }
      const again = await store_.finish(due.id, due.revision, {
        status: 'claimed',
        attempt: due.attempt + 1,
        claimOwner: input.workerId,
        leaseExpiresAt: new Date(Date.parse(at) + SCHEDULE_LIMITS.leaseMs).toISOString(),
        claimedAt: at,
        nextRetryAt: null,
      });
      retried += 1;
      tally(await executeOccurrence(again, input.workerId));
    }

    for (const schedule of await store_.due(at, limit)) {
      if (schedule.nextRunAt === null) continue;
      const claim = await store_.claim({
        scheduleId: schedule.id,
        ownerRef: schedule.ownerRef,
        occurrenceAt: schedule.nextRunAt,
        idempotencyKey: occurrenceKey(schedule.id, schedule.nextRunAt),
        workerId: input.workerId,
        nowIso: at,
        leaseMs: SCHEDULE_LIMITS.leaseMs,
        maxAttempts: schedule.retry.maxAttempts,
      });
      if (!claim.claimed || claim.occurrence === null) {
        // Someone else has it, or it is settled. Either way this pass is done with it.
        skipped += 1;
        continue;
      }
      tally(await executeOccurrence(claim.occurrence, input.workerId));
    }

    return { recovered, retried, started, skipped, failed };
  }

  /** Operator view of the queue: what the worker would pick up right now. */
  async function dueSchedules(input: { readonly limit?: number }): Promise<{
    readonly due: readonly WorkflowSchedule[];
    readonly retries: readonly ScheduleOccurrence[];
    readonly abandoned: readonly ScheduleOccurrence[];
  }> {
    const store_ = scheduleStoreOrThrow();
    const limit = Math.min(input.limit ?? 20, 100);
    const at = nowIso();
    return {
      due: await store_.due(at, limit),
      retries: await store_.retryDue(at, limit),
      abandoned: await store_.expiredLeases(at, limit),
    };
  }

  /* ---------------------------------------------------- version history (Step 74) */

  /**
   * Append a snapshot of the workflow as it now stands.
   *
   * Skips a save that changed nothing, so the history is a list of decisions. A
   * failure here never fails the save: the workflow row is already the truth, and
   * a missing snapshot is healed by `reconcileVersions` on the next read. The
   * refusal is written to the audit so the gap is visible rather than silent.
   */
  async function recordVersion(
    workflow: Workflow,
    source: WorkflowVersionSource,
    restoredFrom: number | null,
    actorRef: string = workflow.ownerRef,
  ): Promise<WorkflowVersion | null> {
    if (versions === null) return null;
    const checksum = checksumOf(workflow);
    try {
      const latest = await versions.latest(workflow.ownerRef, workflow.id);
      if (latest !== null && latest.checksum === checksum && source === 'save') return null;
      const version: WorkflowVersion = {
        id: newId('wfv'),
        workflowId: workflow.id,
        ownerRef: workflow.ownerRef,
        projectId: workflow.projectId,
        version: (latest?.version ?? 0) + 1,
        revision: workflow.revision,
        name: workflow.name,
        description: workflow.description,
        definition: workflow.definition,
        checksum,
        source,
        restoredFrom,
        createdBy: actorRef,
        createdAt: nowIso(),
      };
      return await versions.record(version);
    } catch (error) {
      // The save stands. Record why the history is missing this point.
      try {
        await store.appendEvent(
          event(workflow.id, null, 'workflow.refused', actorRef, {
            stage: 'version.record',
            reason: redactedMessage(error),
          }),
        );
      } catch {
        // Nothing further can be done here, and the next read reconciles.
      }
      return null;
    }
  }

  /**
   * Make sure the newest snapshot describes the workflow as it is now.
   *
   * This is the recovery path for an interrupted or failed version write: the
   * current definition is recorded as a `recovered` version, so history never has
   * a hole where a save used to be. Returns whether anything was recorded.
   */
  async function reconcileVersions(workflow: Workflow, owner: string): Promise<boolean> {
    if (versions === null) return false;
    const latest = await versions.latest(owner, workflow.id);
    if (latest !== null && latest.checksum === checksumOf(workflow)) return false;
    const recorded = await recordVersion(workflow, 'recovered', null, owner);
    return recorded !== null;
  }

  async function listVersions(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
  }): Promise<{ readonly versions: readonly WorkflowVersion[]; readonly recovered: boolean }> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (versions === null) {
      throw new WorkflowError(
        'WORKFLOW_VERSION_UNAVAILABLE',
        'Version history is not configured in this deployment.',
      );
    }
    const recovered = await reconcileVersions(workflow, owner);
    const list = await versions.list(owner, workflow.id);
    return {
      // Newest first, and never more than the cap.
      versions: list
        .slice()
        .sort((left, right) => right.version - left.version)
        .slice(0, VERSION_LIMITS.maxVersions),
      recovered,
    };
  }

  async function getVersion(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly version: number;
  }): Promise<WorkflowVersion> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (versions === null) {
      throw new WorkflowError(
        'WORKFLOW_VERSION_UNAVAILABLE',
        'Version history is not configured in this deployment.',
      );
    }
    await reconcileVersions(workflow, owner);
    const found = await versions.get(owner, workflow.id, input.version);
    if (found === null) {
      throw new WorkflowError('WORKFLOW_VERSION_UNKNOWN', 'This workflow has no such version.', {
        version: input.version,
      });
    }
    return found;
  }

  async function compareVersions(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly from: number;
    readonly to: number | 'current';
  }): Promise<VersionDiff> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (versions === null) {
      throw new WorkflowError(
        'WORKFLOW_VERSION_UNAVAILABLE',
        'Version history is not configured in this deployment.',
      );
    }
    const from = await versions.get(owner, workflow.id, input.from);
    if (from === null) {
      throw new WorkflowError('WORKFLOW_VERSION_UNKNOWN', 'This workflow has no such version.', {
        version: input.from,
      });
    }
    const to: { version: number; snapshot: VersionSnapshot } =
      input.to === 'current'
        ? { version: from.version, snapshot: snapshotOf(workflow) }
        : await (async () => {
            const found = await versions.get(owner, workflow.id, input.to as number);
            if (found === null) {
              throw new WorkflowError(
                'WORKFLOW_VERSION_UNKNOWN',
                'This workflow has no such version.',
                { version: input.to },
              );
            }
            return { version: found.version, snapshot: snapshotOf(found) };
          })();
    return compareSnapshots({ version: from.version, snapshot: snapshotOf(from) }, to);
  }

  /**
   * Go back to a version without destroying anything.
   *
   * The old definition is written forward as a *new* revision through the same
   * compare-and-set every other edit uses, so a stale canvas is refused and the
   * version you came from stays readable. The new snapshot is tagged `restore`
   * with the version it came from.
   */
  async function restoreVersion(input: {
    readonly callerProof: unknown;
    readonly workflowId: string;
    readonly version: number;
    readonly expectedRevision: number;
  }): Promise<{ readonly workflow: WorkflowView; readonly version: WorkflowVersion }> {
    const owner = await actor(input.callerProof);
    const workflow = await ownedWorkflow(owner, input.workflowId);
    if (versions === null) {
      throw new WorkflowError(
        'WORKFLOW_VERSION_UNAVAILABLE',
        'Version history is not configured in this deployment.',
      );
    }
    if (workflow.status === 'archived') {
      throw new WorkflowError(
        'WORKFLOW_TRANSITION_REFUSED',
        'An archived workflow cannot be restored to an earlier version.',
      );
    }
    const target = await versions.get(owner, workflow.id, input.version);
    if (target === null) {
      throw new WorkflowError('WORKFLOW_VERSION_UNKNOWN', 'This workflow has no such version.', {
        version: input.version,
      });
    }
    if (target.checksum === checksumOf(workflow)) {
      throw new WorkflowError(
        'WORKFLOW_VERSION_UNCHANGED',
        'The workflow already matches that version, so there is nothing to restore.',
        { version: input.version },
      );
    }
    const updated = await updateWorkflow(
      {
        callerProof: input.callerProof,
        workflowId: input.workflowId,
        expectedRevision: input.expectedRevision,
        name: target.name,
        description: target.description,
        definition: target.definition,
      },
      { source: 'restore', restoredFrom: target.version },
    );
    const recorded = await versions.latest(owner, workflow.id);
    if (recorded === null) {
      throw new WorkflowError(
        'WORKFLOW_VERSION_UNAVAILABLE',
        'The workflow was restored, but its snapshot could not be read back.',
      );
    }
    return { workflow: updated, version: recorded };
  }

  return {
    registry: actions,
    events,
    listTriggers,
    createTrigger,
    updateTrigger,
    removeTrigger,
    listDeliveries,
    retryDelivery,
    ingestEvent,
    createSchedule,
    listSchedules,
    getSchedule,
    updateSchedule,
    setScheduleStatus,
    listScheduleOccurrences,
    listScheduleAudit,
    tickSchedules,
    dueSchedules,
    async reconcileForTest(runId: string) {
      const run = await store.getRun(runId);
      if (run !== null) await reconcile(run);
    },
    capabilities,
    createWorkflow,
    getWorkflow,
    listWorkflows,
    updateWorkflow,
    setStatus,
    execute,
    getRun,
    listRuns,
    cancelRun,
    retryRun,
    listVersions,
    getVersion,
    compareVersions,
    restoreVersion,
    history,
  };
}
