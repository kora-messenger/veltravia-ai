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
}

export interface WorkflowManager {
  /** The actions this manager can run. The builder validates against the same set. */
  readonly registry: WorkflowActionRegistry;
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

    return store.updateRun(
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
