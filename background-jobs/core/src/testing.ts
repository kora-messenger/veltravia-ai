/**
 * In-memory doubles for the manager's tests.
 *
 * The claim is written as one synchronous read-and-write section on purpose: an
 * `await` between reading a job and marking it claimed is exactly the bug that lets
 * two workers run the same job, so the double must not have one.
 */

import { BackgroundJobError } from './errors.js';
import { creditKey } from './jobs.js';
import type {
  BackgroundJobStore,
  BackgroundJobPatch,
  BackgroundJobListQuery,
  ClaimInput,
  ClaimResult,
  RecoveryResult,
} from './store.js';
import { LEASED_STATUSES } from './store.js';
import type {
  BackgroundJob,
  BackgroundJobApprovalPort,
  BackgroundJobCreditsPort,
  BackgroundJobEvent,
  BackgroundJobIdentityPort,
  BackgroundJobNotifierPort,
  BackgroundJobStatus,
  BackgroundJobTaskPort,
} from './types.js';

function clone(job: BackgroundJob): BackgroundJob {
  return JSON.parse(JSON.stringify(job)) as BackgroundJob;
}

export class MemoryBackgroundJobStore implements BackgroundJobStore {
  private readonly jobs = new Map<string, BackgroundJob>();
  private readonly events: BackgroundJobEvent[] = [];

  async create(job: BackgroundJob): Promise<BackgroundJob> {
    if (this.jobs.has(job.id)) throw new Error(`duplicate job ${job.id}`);
    this.jobs.set(job.id, clone(job));
    return clone(job);
  }

  async get(ownerRef: string, jobId: string): Promise<BackgroundJob | null> {
    const job = this.jobs.get(jobId);
    return job !== undefined && job.ownerRef === ownerRef ? clone(job) : null;
  }

  async findOwner(jobId: string): Promise<string | null> {
    return this.jobs.get(jobId)?.ownerRef ?? null;
  }

  async list(
    ownerRef: string,
    query: BackgroundJobListQuery = {},
  ): Promise<readonly BackgroundJob[]> {
    const status = query.status;
    return [...this.jobs.values()]
      .filter((job) => job.ownerRef === ownerRef)
      .filter((job) => (status === undefined ? true : status.includes(job.status)))
      .filter((job) =>
        query.projectId === undefined || query.projectId === null
          ? true
          : job.projectId === query.projectId,
      )
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, query.limit ?? 50)
      .map(clone);
  }

  async countOpen(ownerRef: string): Promise<number> {
    return [...this.jobs.values()].filter(
      (job) =>
        job.ownerRef === ownerRef &&
        job.status !== 'completed' &&
        job.status !== 'failed' &&
        job.status !== 'cancelled',
    ).length;
  }

  async update(
    ownerRef: string,
    jobId: string,
    expectedRevision: number,
    patch: BackgroundJobPatch,
  ): Promise<BackgroundJob | null> {
    const job = this.jobs.get(jobId);
    if (job === undefined || job.ownerRef !== ownerRef) return null;
    if (job.revision !== expectedRevision) return null;
    const next: BackgroundJob = {
      ...job,
      ...patch,
      revision: job.revision + 1,
      updatedAt: patch.updatedAt ?? job.updatedAt,
    } as BackgroundJob;
    this.jobs.set(jobId, next);
    return clone(next);
  }

  async claim(input: ClaimInput & { claimToken: string }): Promise<ClaimResult> {
    const now = Date.parse(input.nowIso);
    const candidates = [...this.jobs.values()]
      .filter(
        (job) =>
          job.status === 'queued' &&
          (job.nextAttemptAt === null || Date.parse(job.nextAttemptAt) <= now),
      )
      .sort((left, right) =>
        right.priority === left.priority
          ? left.createdAt.localeCompare(right.createdAt)
          : right.priority - left.priority,
      );
    const job = candidates[0];
    if (job === undefined) return { job: null };
    // One synchronous section: nothing can interleave between choosing and marking.
    const claimed: BackgroundJob = {
      ...job,
      status: 'planning',
      stage: 'planning',
      attempts: job.attempts + 1,
      claimOwner: input.workerId,
      claimToken: input.claimToken,
      leaseExpiresAt: new Date(now + input.leaseMs).toISOString(),
      heartbeatAt: input.nowIso,
      nextAttemptAt: null,
      startedAt: job.startedAt ?? input.nowIso,
      revision: job.revision + 1,
      updatedAt: input.nowIso,
    };
    this.jobs.set(job.id, claimed);
    return { job: clone(claimed) };
  }

  async recover(input: { nowIso: string; backoffMs: number }): Promise<RecoveryResult> {
    const now = Date.parse(input.nowIso);
    const recovered: BackgroundJob[] = [];
    const exhausted: BackgroundJob[] = [];
    for (const job of [...this.jobs.values()]) {
      if (!LEASED_STATUSES.includes(job.status)) continue;
      if (job.leaseExpiresAt === null || Date.parse(job.leaseExpiresAt) > now) continue;
      if (job.attempts >= job.maxAttempts) {
        const failed: BackgroundJob = {
          ...job,
          status: 'failed',
          stage: 'finished',
          errorCode: 'BACKGROUND_JOB_ATTEMPTS_EXHAUSTED',
          errorMessage: 'Every attempt ended without the work finishing.',
          claimOwner: null,
          claimToken: null,
          leaseExpiresAt: null,
          finishedAt: input.nowIso,
          revision: job.revision + 1,
          updatedAt: input.nowIso,
        };
        this.jobs.set(job.id, failed);
        exhausted.push(clone(failed));
        continue;
      }
      const requeued: BackgroundJob = {
        ...job,
        status: 'queued',
        stage: 'queued',
        claimOwner: null,
        claimToken: null,
        leaseExpiresAt: null,
        nextAttemptAt: new Date(now + input.backoffMs).toISOString(),
        revision: job.revision + 1,
        updatedAt: input.nowIso,
      };
      this.jobs.set(job.id, requeued);
      recovered.push(clone(requeued));
    }
    return { recovered, exhausted };
  }

  async appendEvent(event: BackgroundJobEvent): Promise<void> {
    this.events.push(JSON.parse(JSON.stringify(event)) as BackgroundJobEvent);
  }

  async listEvents(
    ownerRef: string,
    jobId: string,
    limit = 50,
  ): Promise<readonly BackgroundJobEvent[]> {
    return this.events
      .filter((event) => event.ownerRef === ownerRef && event.jobId === jobId)
      .slice()
      .reverse()
      .slice(0, limit)
      .map((event) => JSON.parse(JSON.stringify(event)) as BackgroundJobEvent);
  }

  /** Test helpers, not part of the port. */
  snapshot(jobId: string): BackgroundJob | null {
    const job = this.jobs.get(jobId);
    return job === undefined ? null : clone(job);
  }

  allEvents(): readonly BackgroundJobEvent[] {
    return this.events.map((event) => JSON.parse(JSON.stringify(event)) as BackgroundJobEvent);
  }
}

export function trustedBackgroundJobIdentity(
  accounts: readonly string[],
): BackgroundJobIdentityPort {
  return {
    async capabilities() {
      return { enabled: true, reason: null, verification: 'trusted' as const };
    },
    async resolveCaller(proof) {
      return typeof proof === 'string' && accounts.includes(proof) ? { accountRef: proof } : null;
    },
  };
}

export function unavailableBackgroundJobIdentity(reason: string): BackgroundJobIdentityPort {
  return {
    async capabilities() {
      return { enabled: false, reason, verification: 'unavailable' as const };
    },
    async resolveCaller() {
      return null;
    },
  };
}

export interface MemoryCreditsState {
  balance: number;
  readonly reservations: Map<string, { readonly credits: number; readonly status: string }>;
  readonly charged: Map<string, number>;
}

/** A credit double that refuses the same way the real path does: by key, once. */
export function memoryCredits(initialBalance = 1000) {
  const state: MemoryCreditsState = {
    balance: initialBalance,
    reservations: new Map(),
    charged: new Map(),
  };
  const port: BackgroundJobCreditsPort = {
    async reserve(input) {
      const existing = state.reservations.get(input.key);
      if (existing !== undefined) {
        return { reservationId: input.key, credits: existing.credits };
      }
      const credits = 10;
      if (state.balance < credits) {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_CREDITS_EXHAUSTED',
          'There are not enough credits to start this job.',
        );
      }
      state.balance -= credits;
      state.reservations.set(input.key, { credits, status: 'held' });
      return { reservationId: input.key, credits };
    },
    async settle(input) {
      const reservation = state.reservations.get(input.key);
      if (reservation === undefined) throw new Error('no reservation');
      if (reservation.status === 'settled') {
        return { credits: state.charged.get(input.key) ?? reservation.credits };
      }
      state.reservations.set(input.key, { ...reservation, status: 'settled' });
      state.charged.set(input.key, reservation.credits);
      return { credits: reservation.credits };
    },
    async release(input) {
      const reservation = state.reservations.get(input.key);
      if (reservation === undefined) return;
      if (reservation.status !== 'held') return;
      state.reservations.set(input.key, { ...reservation, status: 'released' });
      state.balance += reservation.credits;
    },
  };
  return { port, state };
}

export function memoryApprovals() {
  const approvals = new Map<
    string,
    { ownerRef: string; verdict: 'pending' | 'approved' | 'refused' }
  >();
  let counter = 0;
  const port: BackgroundJobApprovalPort = {
    async request(input) {
      counter += 1;
      const approvalId = `approval_${counter}`;
      approvals.set(approvalId, { ownerRef: input.ownerRef, verdict: 'pending' });
      return { approvalId };
    },
    async verify(input) {
      const found = approvals.get(input.approvalId);
      if (found === undefined) return 'missing';
      if (found.ownerRef !== input.ownerRef) return 'missing';
      return found.verdict;
    },
  };
  return {
    port,
    approve(approvalId: string) {
      const found = approvals.get(approvalId);
      if (found !== undefined) approvals.set(approvalId, { ...found, verdict: 'approved' });
    },
    refuse(approvalId: string) {
      const found = approvals.get(approvalId);
      if (found !== undefined) approvals.set(approvalId, { ...found, verdict: 'refused' });
    },
  };
}

export function memoryTasks(options: { readonly failWith?: string } = {}) {
  const dispatched: { jobId: string; ownerRef: string; taskId: string }[] = [];
  const cancelled: { taskId: string; reason: string }[] = [];
  let counter = 0;
  const port: BackgroundJobTaskPort = {
    async dispatch(input) {
      if (options.failWith !== undefined) throw new Error(options.failWith);
      counter += 1;
      const taskId = `task_${counter}`;
      dispatched.push({ jobId: input.jobId, ownerRef: input.ownerRef, taskId });
      return { taskId };
    },
    async cancel(input) {
      cancelled.push({ taskId: input.taskId, reason: input.reason });
    },
  };
  return { port, dispatched, cancelled };
}

export function recordingNotifier() {
  const sent: { jobId: string; kind: string; title: string }[] = [];
  const port: BackgroundJobNotifierPort = {
    async notify(input) {
      sent.push({ jobId: input.jobId, kind: input.kind, title: input.title });
    },
  };
  return { port, sent };
}

/** A notifier that throws, to prove a notification cannot change an outcome. */
export function failingNotifier(): BackgroundJobNotifierPort {
  return {
    async notify() {
      throw new Error('notification transport is down');
    },
  };
}

export function statusOf(job: BackgroundJob): BackgroundJobStatus {
  return job.status;
}

export { creditKey };
