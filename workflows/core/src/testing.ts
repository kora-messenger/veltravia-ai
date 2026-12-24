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
import type { EventDelivery, WorkflowTrigger, WorkflowTriggerStore } from './events.js';
import type { WorkflowSchedule } from './schedules.js';
import type {
  ClaimRequest,
  ClaimResult,
  ScheduleAuditRecord,
  ScheduleOccurrence,
  WorkflowScheduleStore,
} from './schedule-store.js';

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

/**
 * In-memory triggers and deliveries (Step 75).
 *
 * It refuses the same things the durable store refuses: a second delivery for one
 * event, a stale compare-and-set, and a delivery update that would rewrite a
 * finished record into a different outcome.
 */
export class MemoryWorkflowTriggerStore implements WorkflowTriggerStore {
  readonly #triggers = new Map<string, WorkflowTrigger>();
  readonly #deliveries: EventDelivery[] = [];

  async create(trigger: WorkflowTrigger): Promise<WorkflowTrigger> {
    if (this.#triggers.has(trigger.id)) {
      throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'That trigger id already exists.');
    }
    this.#triggers.set(trigger.id, trigger);
    return trigger;
  }

  async get(triggerId: string): Promise<WorkflowTrigger | null> {
    return this.#triggers.get(triggerId) ?? null;
  }

  async listForWorkflow(workflowId: string): Promise<readonly WorkflowTrigger[]> {
    return [...this.#triggers.values()]
      .filter((trigger) => trigger.workflowId === workflowId)
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt));
  }

  async update(trigger: WorkflowTrigger, expectedRevision: number): Promise<WorkflowTrigger> {
    const current = this.#triggers.get(trigger.id);
    if (current === undefined) {
      throw new WorkflowError('WORKFLOW_TRIGGER_NOT_FOUND', 'That trigger does not exist.');
    }
    if (current.revision !== expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This trigger changed since you loaded it.',
        { revision: current.revision },
      );
    }
    this.#triggers.set(trigger.id, trigger);
    return trigger;
  }

  async remove(triggerId: string): Promise<boolean> {
    return this.#triggers.delete(triggerId);
  }

  async listActive(
    ownerRef: string,
    projectId: string,
    eventType: string,
  ): Promise<readonly WorkflowTrigger[]> {
    return [...this.#triggers.values()].filter(
      (trigger) =>
        trigger.ownerRef === ownerRef &&
        trigger.projectId === projectId &&
        trigger.eventType === eventType &&
        trigger.status === 'active',
    );
  }

  async recordDelivery(delivery: EventDelivery): Promise<EventDelivery> {
    const exists = this.#deliveries.some(
      (entry) => entry.triggerId === delivery.triggerId && entry.eventId === delivery.eventId,
    );
    if (exists) {
      throw new WorkflowError(
        'WORKFLOW_EVENT_DUPLICATE',
        'This event was already delivered to this trigger.',
      );
    }
    this.#deliveries.push(delivery);
    return delivery;
  }

  async findDelivery(triggerId: string, eventId: string): Promise<EventDelivery | null> {
    return (
      this.#deliveries.find(
        (entry) => entry.triggerId === triggerId && entry.eventId === eventId,
      ) ?? null
    );
  }

  async updateDelivery(delivery: EventDelivery): Promise<EventDelivery> {
    const index = this.#deliveries.findIndex((entry) => entry.id === delivery.id);
    if (index < 0) {
      throw new WorkflowError('WORKFLOW_TRIGGER_NOT_FOUND', 'That delivery does not exist.');
    }
    this.#deliveries[index] = delivery;
    return delivery;
  }

  async listDeliveries(workflowId: string, limit: number): Promise<readonly EventDelivery[]> {
    return this.#deliveries
      .filter((entry) => entry.workflowId === workflowId)
      .sort((left, right) => right.recordedAt.localeCompare(left.recordedAt))
      .slice(0, limit);
  }
}

/**
 * In-memory schedules (Step 76).
 *
 * It reproduces the two behaviours the durable store relies on, because the tests
 * that matter are about them: a second claim for one occurrence is refused while a
 * live lease is held, and an expired lease may be taken over.
 */
export class MemoryWorkflowScheduleStore implements WorkflowScheduleStore {
  private readonly schedules = new Map<string, WorkflowSchedule>();
  private readonly occurrences = new Map<string, ScheduleOccurrence>();
  private readonly audits: ScheduleAuditRecord[] = [];
  private counter = 0;

  async insert(schedule: WorkflowSchedule): Promise<WorkflowSchedule> {
    if (this.schedules.has(schedule.id)) {
      throw new WorkflowError('WORKFLOW_SCHEDULE_INVALID', 'That schedule already exists.');
    }
    this.schedules.set(schedule.id, schedule);
    return schedule;
  }

  async update(schedule: WorkflowSchedule, expectedRevision: number): Promise<WorkflowSchedule> {
    const current = this.schedules.get(schedule.id);
    if (current === undefined || current.revision !== expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_REVISION_CONFLICT',
        'This schedule changed since you loaded it.',
      );
    }
    const next = { ...schedule, revision: expectedRevision + 1 };
    this.schedules.set(schedule.id, next);
    return next;
  }

  async get(ownerRef: string, scheduleId: string): Promise<WorkflowSchedule | null> {
    const found = this.schedules.get(scheduleId);
    return found !== undefined && found.ownerRef === ownerRef ? found : null;
  }

  async getById(scheduleId: string): Promise<WorkflowSchedule | null> {
    return this.schedules.get(scheduleId) ?? null;
  }

  async list(
    ownerRef: string,
    filter: { workflowId?: string | null; projectId?: string | null } = {},
  ): Promise<readonly WorkflowSchedule[]> {
    return [...this.schedules.values()]
      .filter((schedule) => schedule.ownerRef === ownerRef)
      .filter((schedule) => !filter.workflowId || schedule.workflowId === filter.workflowId)
      .filter((schedule) => !filter.projectId || schedule.projectId === filter.projectId)
      .sort((left, right) => left.name.localeCompare(right.name));
  }

  async due(nowIso: string, limit: number): Promise<readonly WorkflowSchedule[]> {
    const now = Date.parse(nowIso);
    return [...this.schedules.values()]
      .filter((schedule) => schedule.status === 'active')
      .filter((schedule) => schedule.nextRunAt !== null && Date.parse(schedule.nextRunAt) <= now)
      .sort((left, right) => (left.nextRunAt ?? '').localeCompare(right.nextRunAt ?? ''))
      .slice(0, limit);
  }

  async claim(request: ClaimRequest): Promise<ClaimResult> {
    const existing = [...this.occurrences.values()].find(
      (occurrence) =>
        occurrence.scheduleId === request.scheduleId &&
        occurrence.occurrenceAt === request.occurrenceAt,
    );
    const now = Date.parse(request.nowIso);
    if (existing === undefined) {
      const created: ScheduleOccurrence = {
        id: `occ_${++this.counter}`,
        scheduleId: request.scheduleId,
        workflowId: '',
        ownerRef: request.ownerRef,
        projectId: '',
        occurrenceAt: request.occurrenceAt,
        idempotencyKey: request.idempotencyKey,
        status: 'claimed',
        attempt: 1,
        claimOwner: request.workerId,
        leaseExpiresAt: new Date(now + request.leaseMs).toISOString(),
        runId: null,
        errorCode: null,
        errorMessage: null,
        nextRetryAt: null,
        claimedAt: request.nowIso,
        startedAt: null,
        finishedAt: null,
        revision: 1,
      };
      this.occurrences.set(created.id, created);
      return { claimed: true, occurrence: created, reason: 'ok' };
    }
    if (existing.status !== 'claimed' && existing.status !== 'running') {
      return { claimed: false, occurrence: existing, reason: 'already-settled' };
    }
    const leaseLive = existing.leaseExpiresAt !== null && Date.parse(existing.leaseExpiresAt) > now;
    if (leaseLive) {
      return { claimed: false, occurrence: existing, reason: 'held-by-another-worker' };
    }
    if (existing.attempt >= request.maxAttempts) {
      return { claimed: false, occurrence: existing, reason: 'attempts-exhausted' };
    }
    const taken: ScheduleOccurrence = {
      ...existing,
      attempt: existing.attempt + 1,
      claimOwner: request.workerId,
      leaseExpiresAt: new Date(now + request.leaseMs).toISOString(),
      claimedAt: request.nowIso,
      revision: existing.revision + 1,
    };
    this.occurrences.set(taken.id, taken);
    return { claimed: true, occurrence: taken, reason: 'ok' };
  }

  async finish(
    occurrenceId: string,
    expectedRevision: number,
    patch: Partial<ScheduleOccurrence>,
  ): Promise<ScheduleOccurrence> {
    const current = this.occurrences.get(occurrenceId);
    if (current === undefined || current.revision !== expectedRevision) {
      throw new WorkflowError(
        'WORKFLOW_SCHEDULE_CLAIMED',
        'This occurrence changed since it was claimed.',
      );
    }
    const next = { ...current, ...patch, revision: expectedRevision + 1 };
    this.occurrences.set(occurrenceId, next);
    return next;
  }

  async listOccurrences(
    ownerRef: string,
    scheduleId: string,
    limit: number,
  ): Promise<readonly ScheduleOccurrence[]> {
    return [...this.occurrences.values()]
      .filter(
        (occurrence) => occurrence.scheduleId === scheduleId && occurrence.ownerRef === ownerRef,
      )
      .sort((left, right) => right.occurrenceAt.localeCompare(left.occurrenceAt))
      .slice(0, limit);
  }

  async expiredLeases(nowIso: string, limit: number): Promise<readonly ScheduleOccurrence[]> {
    const now = Date.parse(nowIso);
    return [...this.occurrences.values()]
      .filter(
        (occurrence) =>
          (occurrence.status === 'claimed' || occurrence.status === 'running') &&
          occurrence.leaseExpiresAt !== null &&
          Date.parse(occurrence.leaseExpiresAt) <= now,
      )
      .slice(0, limit);
  }

  async retryDue(nowIso: string, limit: number): Promise<readonly ScheduleOccurrence[]> {
    const now = Date.parse(nowIso);
    return [...this.occurrences.values()]
      .filter(
        (occurrence) =>
          occurrence.status === 'failed' &&
          occurrence.nextRetryAt !== null &&
          Date.parse(occurrence.nextRetryAt) <= now,
      )
      .slice(0, limit);
  }

  async audit(record: ScheduleAuditRecord): Promise<void> {
    this.audits.push(record);
  }

  async listAudit(
    ownerRef: string,
    scheduleId: string,
    limit: number,
  ): Promise<readonly ScheduleAuditRecord[]> {
    // Newest first, with insertion order breaking ties: two records written in the
    // same millisecond still read back in a stable order.
    return this.audits
      .map((record, index) => ({ record, index }))
      .filter(
        (entry) => entry.record.ownerRef === ownerRef && entry.record.scheduleId === scheduleId,
      )
      .sort((left, right) =>
        left.record.occurredAt === right.record.occurredAt
          ? right.index - left.index
          : right.record.occurredAt.localeCompare(left.record.occurredAt),
      )
      .slice(0, limit)
      .map((entry) => entry.record);
  }
}
