/**
 * Background agent jobs, as this deployment can offer them (Step 77).
 *
 * **Closed on purpose, for the same reason as Steps 67 to 76.** Starting work that
 * runs on its own and spends credits needs proof of who is asking. A caller today is
 * whoever `x-veltravia-owner-ref` says, which is a development stand-in, so no
 * identity provider is passed here: every owner-facing job call refuses with
 * `WORKFLOW_IDENTITY_UNAVAILABLE` before reading a row.
 *
 * What is not simulated is the wiring. A job is dispatched into the real task graph,
 * so it appears where all other work appears and obeys the same ownership guard;
 * credits go through the existing reservation seam rather than a second ledger; and
 * the project lookup is the platform's own project engine. The engine is complete and
 * tested - it is the deployment that cannot yet prove who is calling.
 */
import type { TaskManager } from '@veltravia/orchestration-core';
import type { ProjectEngine } from '@veltravia/project-core';
import {
  MemoryBackgroundJobStore,
  createBackgroundJobManager,
  unavailableBackgroundJobIdentity,
  type BackgroundJobApprovalPort,
  type BackgroundJobCreditsPort,
  type BackgroundJobIdentityPort,
  type BackgroundJobManager,
  type BackgroundJobStore,
  type BackgroundJobTaskPort,
} from '@veltravia/background-jobs-core';

export interface BackgroundJobService {
  readonly manager: BackgroundJobManager;
  readonly identity: BackgroundJobIdentityPort;
  readonly persistent: boolean;
  /** Opaque proof for the identity port. Never an owner name from a header. */
  proofFor(request: unknown): unknown;
}

export interface CreateBackgroundJobServiceOptions {
  readonly projects: ProjectEngine;
  /** The existing task manager. A job is dispatched into it, not into a second queue. */
  readonly tasks: TaskManager | null;
  readonly store?: BackgroundJobStore;
  readonly credits?: BackgroundJobCreditsPort | null;
  readonly approvals?: BackgroundJobApprovalPort | null;
  readonly identity?: BackgroundJobIdentityPort;
}

/** A job becomes a task in the existing graph, with the same ownership guard. */
export function createTaskJobPort(tasks: TaskManager): BackgroundJobTaskPort {
  return {
    async dispatch(input) {
      const task = await tasks.createTask(input.ownerRef, {
        title: input.title,
        objective: input.instruction,
        projectId: input.projectId,
        workspaceId: input.workspaceId,
        createdBy: 'owner',
      });
      return { taskId: task.id };
    },
    async cancel(input) {
      await tasks.cancel(input.ownerRef, input.taskId, input.reason);
    },
  };
}

export function createBackgroundJobService(
  options: CreateBackgroundJobServiceOptions,
): BackgroundJobService {
  const store = options.store ?? new MemoryBackgroundJobStore();
  const identity =
    options.identity ??
    unavailableBackgroundJobIdentity(
      'Background jobs need proof of who is asking. This deployment identifies a caller by a request header, which is not proof.',
    );
  const manager = createBackgroundJobManager({
    store,
    identity,
    projects: {
      async getProject(projectId: string) {
        const project = await options.projects.projects.getProject(projectId);
        if (project === null) return null;
        return {
          id: project.id,
          ownerRef: project.ownerRef,
          name: project.name,
          status: project.status,
        };
      },
    },
    ...(options.tasks === null ? {} : { tasks: createTaskJobPort(options.tasks) }),
    ...(options.credits === undefined || options.credits === null
      ? {}
      : { credits: options.credits }),
    ...(options.approvals === undefined || options.approvals === null
      ? {}
      : { approvals: options.approvals }),
  });

  return {
    manager,
    identity,
    persistent: options.store !== undefined,
    /**
     * No proof exists in this deployment, and none is invented: the identity port
     * refuses before it is ever consulted about a caller.
     */
    proofFor() {
      return undefined;
    },
  };
}
