/**
 * The workflow engine, as this deployment can offer it (Step 72).
 *
 * **Closed on purpose, for the same reason as Steps 67 to 71.** Running an
 * automation on somebody's application needs proof of who is asking. A caller
 * today is whoever `x-veltravia-owner-ref` says, which is a development stand-in,
 * so no identity provider is passed: every owner-facing workflow call refuses with
 * `WORKFLOW_IDENTITY_UNAVAILABLE` before reading a row.
 *
 * What is *not* simulated is the rest of the wiring. Runs are dispatched into the
 * real task graph, so a workflow run is a task like any other; credits go through
 * the existing background-job reservation seam rather than a second ledger; and
 * the project lookup is the platform's own project engine. The engine is complete
 * and tested - it is the deployment that cannot yet prove who is calling.
 */
import type { TaskManager } from '@veltravia/orchestration-core';
import type { ProjectEngine } from '@veltravia/project-core';
import {
  createWorkflowManager,
  type WorkflowActionRegistry,
  unavailableWorkflowIdentity,
  MemoryWorkflowStore,
  MemoryWorkflowVersionStore,
  type WorkflowIdentityPort,
  type WorkflowManager,
  type WorkflowMeteringPort,
  type WorkflowStore,
  type WorkflowTaskPort,
  type WorkflowVersionPort,
  type WorkflowTriggerStore,
  type WorkflowScheduleStore,
} from '@veltravia/workflow-core';

import type { UsageService } from './usage-service.js';

export interface WorkflowService {
  readonly manager: WorkflowManager;
  /**
   * The actions this process can run. The builder's validation route reads the
   * same registry the manager executes with, so the canvas and the engine can
   * never disagree about what exists.
   */
  readonly registry: WorkflowActionRegistry;
  readonly identity: WorkflowIdentityPort;
  readonly versions: WorkflowVersionPort | null;
  readonly persistent: boolean;
  /** Opaque proof for the identity port. Never an owner name from a header. */
  proofFor(request: unknown): unknown;
}

export interface CreateWorkflowServiceOptions {
  readonly projects: ProjectEngine;
  /** The existing task manager. A run is a task, not a parallel queue. */
  readonly tasks: TaskManager | null;
  readonly usage?: UsageService | null;
  readonly store?: WorkflowStore;
  /** Version history. Without one the manager keeps no snapshots. */
  readonly versions?: WorkflowVersionPort | null;
  /** Event triggers. Without one, no event can reach a workflow. */
  readonly triggers?: WorkflowTriggerStore | null;
  /** Schedules. Without one, scheduling is closed. */
  readonly schedules?: WorkflowScheduleStore | null;
  readonly identity?: WorkflowIdentityPort;
  readonly now?: () => Date;
  readonly newId?: (prefix: string) => string;
}

/**
 * Runs become tasks in the existing graph.
 *
 * `dispatch` creates a real task through the same manager every other route uses,
 * so a workflow run appears in the task list, obeys the same ownership guard, and
 * can be cancelled through the same lifecycle. There is no second execution queue.
 */
export function createTaskWorkflowPort(tasks: TaskManager): WorkflowTaskPort {
  return {
    async dispatch(input) {
      const task = await tasks.createTask(input.ownerRef, {
        title: input.title,
        objective: input.objective,
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        createdBy: 'owner',
      });
      return { taskId: task.id };
    },
    async cancel(input) {
      await tasks.cancel(input.ownerRef, input.taskId, input.reason);
    },
    async status(input) {
      try {
        const task = await tasks.getTask(input.ownerRef, input.taskId);
        return { status: task.status };
      } catch {
        // Unreadable is not "still running": the engine turns this into an
        // interrupted run rather than waiting for ever.
        return null;
      }
    },
  };
}

/**
 * Credits go through the Step 52 background-job reservation, the same seam an
 * execution intake uses. A reservation is taken before a chargeable run starts,
 * settled when it completes, and released when it does not.
 */
export function createUsageWorkflowMetering(usage: UsageService): WorkflowMeteringPort {
  return {
    async reserve(input) {
      const reservation = await usage.guardBackgroundJob({
        ownerRef: input.ownerRef,
        projectId: input.projectId,
        operationKey: input.operationKey,
      });
      return { reservationId: reservation?.id ?? input.operationKey };
    },
    async settle(input) {
      await usage.settleJob({
        ownerRef: input.ownerRef,
        projectId: input.projectId,
        operationKey: input.operationKey,
        outcome: 'completed',
      });
    },
    async release(input) {
      await usage.settleJob({
        ownerRef: input.ownerRef,
        projectId: input.projectId,
        operationKey: input.operationKey,
        outcome: 'released',
      });
    },
  };
}

export function createWorkflowService(options: CreateWorkflowServiceOptions): WorkflowService {
  const identity =
    options.identity ??
    unavailableWorkflowIdentity(
      'Workflows need a trusted account identity, and this deployment has none: a caller is ' +
        'identified by a request header, which is not proof that anyone owns an account. Creating, ' +
        'editing, activating and running a workflow is closed until real authentication is connected.',
    );
  const store = options.store ?? new MemoryWorkflowStore();
  const versionsPort: WorkflowVersionPort | null =
    options.versions === undefined ? new MemoryWorkflowVersionStore() : options.versions;
  const manager = createWorkflowManager({
    projects: {
      async getProject(projectId: string) {
        const project = await options.projects.projects.getProject(projectId);
        return {
          id: project.id,
          ownerRef: project.ownerRef,
          name: project.name,
          status: project.status,
          revision: project.revision,
        };
      },
    },
    store,
    identity,
    versions: versionsPort,
    triggers: options.triggers === undefined ? null : options.triggers,
    schedules: options.schedules === undefined ? null : options.schedules,
    tasks: options.tasks === null ? null : createTaskWorkflowPort(options.tasks),
    // The credit seam is the existing usage service, not a new ledger.
    metering:
      options.usage === undefined || options.usage === null
        ? null
        : createUsageWorkflowMetering(options.usage),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
  });
  return {
    manager,
    registry: manager.registry,
    versions: versionsPort,
    identity,
    persistent: options.store !== undefined,
    proofFor: (request) => ({ request }),
  };
}
