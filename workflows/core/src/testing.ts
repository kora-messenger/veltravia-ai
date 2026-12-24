/**
 * In-process doubles, with the same refusals as the durable ones.
 *
 * The memory store is not a toy: it applies the compare-and-set, refuses a second
 * non-terminal run for one workflow, and refuses a duplicate idempotency key, so a
 * test that passes here is not passing because the rules were skipped.
 */
import { WorkflowError } from './errors.js';
import type {
  Workflow,
  WorkflowEvent,
  WorkflowIdentityPort,
  WorkflowRun,
  WorkflowStore,
} from './types.js';
import { isActiveRunStatus } from './types.js';
import type { WorkflowVersion, WorkflowVersionPort } from './versions.js';

/**
 * In-memory version history (Step 74), for tests and for a deployment without a
 * database. Immutability is enforced here the same way Postgres enforces it: a
 * recorded snapshot is never handed back for mutation, and a version number can
 * only be written once.
 */
export class MemoryWorkflowVersionStore implements WorkflowVersionPort {
  readonly #versions = new Map<string, WorkflowVersion[]>();

  async record(version: WorkflowVersion): Promise<WorkflowVersion> {
    const key = `${version.ownerRef}:${version.workflowId}`;
    const existing = this.#versions.get(key) ?? [];
    if (existing.some((candidate) => candidate.version === version.version)) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        `Version ${version.version} of this workflow already exists.`,
      );
    }
    const frozen = Object.freeze({
      ...version,
      definition: Object.freeze({
        ...version.definition,
        steps: Object.freeze(version.definition.steps.map((step) => Object.freeze({ ...step }))),
      }),
    });
    this.#versions.set(
      key,
      [...existing, frozen].sort((left, right) => left.version - right.version),
    );
    return frozen;
  }

  async list(ownerRef: string, workflowId: string): Promise<readonly WorkflowVersion[]> {
    const all = this.#versions.get(`${ownerRef}:${workflowId}`) ?? [];
    return all.slice().sort((left, right) => right.version - left.version);
  }

  async get(
    ownerRef: string,
    workflowId: string,
    version: number,
  ): Promise<WorkflowVersion | null> {
    const all = this.#versions.get(`${ownerRef}:${workflowId}`) ?? [];
    return all.find((candidate) => candidate.version === version) ?? null;
  }

  async latest(ownerRef: string, workflowId: string): Promise<WorkflowVersion | null> {
    const all = this.#versions.get(`${ownerRef}:${workflowId}`) ?? [];
    return all.length === 0 ? null : (all[all.length - 1] as WorkflowVersion);
  }
}

export class MemoryWorkflowStore implements WorkflowStore {
  readonly #workflows = new Map<string, Workflow>();
  readonly #runs = new Map<string, WorkflowRun>();
  readonly #events: WorkflowEvent[] = [];

  async create(workflow: Workflow, event: WorkflowEvent): Promise<Workflow> {
    if (this.#workflows.has(workflow.id)) {
      throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'That workflow id already exists.');
    }
    this.#workflows.set(workflow.id, workflow);
    this.#events.push(event);
    return workflow;
  }

  async get(workflowId: string): Promise<Workflow | null> {
    return this.#workflows.get(workflowId) ?? null;
  }

  async listForOwner(ownerRef: string): Promise<readonly Workflow[]> {
    return [...this.#workflows.values()].filter((workflow) => workflow.ownerRef === ownerRef);
  }

  async update(
    workflow: Workflow,
    expectedRevision: number,
    event: WorkflowEvent,
  ): Promise<Workflow> {
    const current = this.#workflows.get(workflow.id);
    if (current === undefined) {
      throw new WorkflowError('WORKFLOW_NOT_FOUND', 'That workflow does not exist.');
    }
    if (current.revision !== expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This workflow changed since you loaded it.',
        { revision: current.revision },
      );
    }
    const next: Workflow = { ...workflow, revision: expectedRevision + 1 };
    this.#workflows.set(next.id, next);
    this.#events.push(event);
    return next;
  }

  async recordRun(workflowId: string, at: string): Promise<void> {
    const current = this.#workflows.get(workflowId);
    if (current === undefined) return;
    this.#workflows.set(workflowId, {
      ...current,
      runCount: current.runCount + 1,
      lastRunAt: at,
    });
  }

  async createRun(run: WorkflowRun, event: WorkflowEvent): Promise<WorkflowRun> {
    for (const existing of this.#runs.values()) {
      if (existing.workflowId !== run.workflowId) continue;
      if (isActiveRunStatus(existing.status)) {
        throw new WorkflowError(
          'WORKFLOW_RUN_CONFLICT',
          'This workflow already has a run in flight.',
          { runId: existing.id },
        );
      }
      if (
        run.idempotencyKey !== null &&
        existing.idempotencyKey !== null &&
        existing.idempotencyKey === run.idempotencyKey
      ) {
        throw new WorkflowError(
          'WORKFLOW_IDEMPOTENCY_CONFLICT',
          'This idempotency key was already used for another run.',
          { runId: existing.id },
        );
      }
    }
    this.#runs.set(run.id, run);
    this.#events.push(event);
    return run;
  }

  async getRun(runId: string): Promise<WorkflowRun | null> {
    return this.#runs.get(runId) ?? null;
  }

  async findRunByIdempotencyKey(workflowId: string, key: string): Promise<WorkflowRun | null> {
    for (const run of this.#runs.values()) {
      if (run.workflowId === workflowId && run.idempotencyKey === key) return run;
    }
    return null;
  }

  async findActiveRun(workflowId: string): Promise<WorkflowRun | null> {
    for (const run of this.#runs.values()) {
      if (run.workflowId === workflowId && isActiveRunStatus(run.status)) return run;
    }
    return null;
  }

  async updateRun(
    run: WorkflowRun,
    expectedRevision: number,
    event: WorkflowEvent | null,
  ): Promise<WorkflowRun> {
    const current = this.#runs.get(run.id);
    if (current === undefined) {
      throw new WorkflowError('WORKFLOW_RUN_NOT_FOUND', 'That run does not exist.');
    }
    if (current.revision !== expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This run changed since it was loaded.',
        { revision: current.revision },
      );
    }
    const next: WorkflowRun = { ...run, revision: expectedRevision + 1 };
    this.#runs.set(next.id, next);
    if (event !== null) this.#events.push(event);
    return next;
  }

  async listRuns(workflowId: string, limit: number): Promise<readonly WorkflowRun[]> {
    return [...this.#runs.values()]
      .filter((run) => run.workflowId === workflowId)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit);
  }

  async appendEvent(event: WorkflowEvent): Promise<void> {
    this.#events.push(event);
  }

  async history(workflowId: string): Promise<readonly WorkflowEvent[]> {
    return this.#events.filter((event) => event.workflowId === workflowId);
  }

  /** Test helper: every run, for asserting that nothing extra was created. */
  allRuns(): readonly WorkflowRun[] {
    return [...this.#runs.values()];
  }
}

/** A deployment that can prove who a caller is. */
export function trustedWorkflowIdentity(accounts: readonly string[]): WorkflowIdentityPort {
  return {
    async capabilities() {
      return { enabled: true, reason: null, verification: 'trusted' };
    },
    async resolveCaller(proof) {
      if (typeof proof !== 'string') return null;
      return accounts.includes(proof) ? { accountRef: proof } : null;
    },
  };
}

/** The deployment this repository actually ships: no identity provider. */
export function unavailableWorkflowIdentity(reason: string): WorkflowIdentityPort {
  return {
    async capabilities() {
      return { enabled: false, reason, verification: 'unavailable' };
    },
    async resolveCaller() {
      return null;
    },
  };
}
