/**
 * Background job management.
 *
 * The manager is the only thing that decides what a job's status is. A worker can
 * report progress, ask for an approval, finish or fail, but only while it holds the
 * lease: the claim token it was given is checked on every write, so a worker that was
 * replaced after a crash cannot come back and overwrite the record.
 *
 * It never executes the work. `tick` recovers abandoned jobs, then claims what is due
 * and hands each one to the existing task engine; the stages that follow are reported
 * by whatever is running the task.
 */

import { BackgroundJobError, type BackgroundJobErrorCode } from './errors.js';
import {
  BACKGROUND_JOB_LIMITS,
  assertTransition,
  creditKey,
  isCancellable,
  nextAttemptAt,
  normaliseJobDraft,
  progressOf,
  redactDetail,
  redactText,
  retryDelayMs,
} from './jobs.js';
import { LEASED_STATUSES, type BackgroundJobStore } from './store.js';
import type {
  BackgroundJob,
  BackgroundJobApprovalPort,
  BackgroundJobCreditsPort,
  BackgroundJobEvent,
  BackgroundJobEventKind,
  BackgroundJobIdentityPort,
  BackgroundJobLimits,
  BackgroundJobNotifierPort,
  BackgroundJobProgress,
  BackgroundJobResult,
  BackgroundJobStage,
  BackgroundJobStatus,
  BackgroundJobTaskPort,
  BackgroundJobUsage,
} from './types.js';

export interface BackgroundJobProjectPort {
  getProject(projectId: string): Promise<{
    readonly id: string;
    readonly ownerRef: string;
    readonly name: string;
    readonly status: string;
  } | null>;
}

export interface BackgroundJobManagerOptions {
  readonly store: BackgroundJobStore;
  readonly identity: BackgroundJobIdentityPort;
  readonly projects: BackgroundJobProjectPort;
  readonly tasks?: BackgroundJobTaskPort;
  readonly credits?: BackgroundJobCreditsPort;
  readonly approvals?: BackgroundJobApprovalPort;
  readonly notifier?: BackgroundJobNotifierPort;
  readonly limits?: Partial<BackgroundJobLimits>;
  readonly now?: () => Date;
  readonly newId?: (prefix: string) => string;
}

export interface SubmitJobInput {
  readonly callerProof: unknown;
  readonly projectId: string;
  readonly workspaceId?: string | null;
  readonly title: string;
  readonly instruction: string;
  readonly priority?: number;
  readonly maxAttempts?: number;
}

export interface JobTickResult {
  readonly recovered: number;
  readonly exhausted: number;
  readonly claimed: number;
  readonly dispatched: number;
  readonly failed: number;
}

const EMPTY_USAGE: BackgroundJobUsage = {
  reservedCredits: null,
  settledCredits: null,
  releasedCredits: null,
  inputTokens: null,
  outputTokens: null,
  reservationId: null,
  settledAt: null,
};

export interface BackgroundJobManager {
  capabilities(): Promise<{
    readonly enabled: boolean;
    readonly reason: string | null;
  }>;
  submit(input: SubmitJobInput): Promise<BackgroundJob>;
  get(input: { readonly callerProof: unknown; readonly jobId: string }): Promise<BackgroundJob>;
  list(input: {
    readonly callerProof: unknown;
    readonly status?: readonly BackgroundJobStatus[];
    readonly projectId?: string | null;
    readonly limit?: number;
  }): Promise<readonly BackgroundJob[]>;
  history(input: {
    readonly callerProof: unknown;
    readonly jobId: string;
  }): Promise<readonly BackgroundJobEvent[]>;
  cancel(input: {
    readonly callerProof: unknown;
    readonly jobId: string;
    readonly reason?: string;
  }): Promise<BackgroundJob>;
  resumeAfterApproval(input: {
    readonly callerProof: unknown;
    readonly jobId: string;
    readonly approvalId: string;
  }): Promise<BackgroundJob>;
  tick(input: { readonly workerId: string; readonly limit?: number }): Promise<JobTickResult>;
  heartbeat(input: {
    readonly workerId: string;
    readonly jobId: string;
    readonly claimToken: string;
    readonly progress?: BackgroundJobProgress;
  }): Promise<BackgroundJob>;
  recordProgress(input: {
    readonly workerId: string;
    readonly jobId: string;
    readonly claimToken: string;
    readonly stage: BackgroundJobStage;
    readonly stagesCompleted?: number;
    readonly stagesTotal?: number | null;
    readonly note?: string | null;
  }): Promise<BackgroundJob>;
  requestApproval(input: {
    readonly workerId: string;
    readonly jobId: string;
    readonly claimToken: string;
    readonly action: string;
    readonly riskLevel: 'low' | 'medium' | 'high';
    readonly summary: string;
  }): Promise<BackgroundJob>;
  complete(input: {
    readonly workerId: string;
    readonly jobId: string;
    readonly claimToken: string;
    readonly result: BackgroundJobResult;
    readonly inputTokens?: number | null;
    readonly outputTokens?: number | null;
  }): Promise<BackgroundJob>;
  fail(input: {
    readonly workerId: string;
    readonly jobId: string;
    readonly claimToken: string;
    readonly code: string;
    readonly message: string;
    readonly retryable?: boolean;
  }): Promise<BackgroundJob>;
  /** The owner's answer to work that was handed in. */
  review(input: {
    readonly callerProof: unknown;
    readonly jobId: string;
    readonly decision: 'accept' | 'reject';
    readonly note?: string;
  }): Promise<BackgroundJob>;
}

export function createBackgroundJobManager(
  options: BackgroundJobManagerOptions,
): BackgroundJobManager {
  const limits: BackgroundJobLimits = { ...BACKGROUND_JOB_LIMITS, ...options.limits };
  const nowIso = () => (options.now?.() ?? new Date()).toISOString();
  let counter = 0;
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${++counter}`);

  async function capabilities() {
    const state = await options.identity.capabilities();
    return { enabled: state.enabled, reason: state.reason };
  }

  /** Resolve the caller, or refuse. Nothing here reads a header. */
  async function actor(proof: unknown): Promise<string> {
    const state = await options.identity.capabilities();
    if (!state.enabled) {
      throw new BackgroundJobError(
        'WORKFLOW_IDENTITY_UNAVAILABLE',
        state.reason ??
          'This deployment cannot verify who is calling, so background jobs are unavailable.',
      );
    }
    const caller = await options.identity.resolveCaller(proof);
    if (caller === null) {
      throw new BackgroundJobError(
        'BACKGROUND_JOB_ACTOR_UNVERIFIED',
        'That request could not be attributed to an account.',
      );
    }
    return caller.accountRef;
  }

  async function owned(ownerRef: string, jobId: string): Promise<BackgroundJob> {
    const job = await options.store.get(ownerRef, jobId);
    if (job === null) {
      // Another owner's job is not "forbidden": it does not exist for this caller.
      throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
    }
    return job;
  }

  async function record(
    job: BackgroundJob,
    kind: BackgroundJobEventKind,
    detail: Readonly<Record<string, unknown>> = {},
    actorRef: string | null = null,
  ): Promise<void> {
    await options.store.appendEvent({
      id: newId('bjobevent'),
      jobId: job.id,
      ownerRef: job.ownerRef,
      kind,
      status: job.status,
      stage: job.stage,
      detail: redactDetail(detail),
      actor: actorRef,
      occurredAt: nowIso(),
    });
  }

  /** A status update that must not be able to change the outcome. */
  async function notify(
    job: BackgroundJob,
    kind: BackgroundJobEventKind,
    title: string,
    body: string,
  ): Promise<void> {
    if (options.notifier === undefined) return;
    try {
      await options.notifier.notify({ ownerRef: job.ownerRef, jobId: job.id, kind, title, body });
    } catch {
      // A notification that fails is not a job that failed.
    }
  }

  async function write(
    job: BackgroundJob,
    patch: Parameters<BackgroundJobStore['update']>[3],
  ): Promise<BackgroundJob> {
    const updated = await options.store.update(job.ownerRef, job.id, job.revision, patch);
    if (updated === null) {
      throw new BackgroundJobError(
        'BACKGROUND_JOB_REVISION_CONFLICT',
        'That job changed while this request was in flight. Reload and try again.',
      );
    }
    return updated;
  }

  /**
   * The worker's proof of ownership, checked before any write it makes.
   *
   * `token` is compared, not merely present: after a takeover the old worker's token
   * is stale, so its late "completed" cannot overwrite the new worker's work.
   */
  function assertLease(job: BackgroundJob, workerId: string, claimToken: string): void {
    if (job.claimToken !== claimToken || job.claimOwner !== workerId) {
      throw new BackgroundJobError(
        'BACKGROUND_JOB_LEASE_LOST',
        'This worker no longer holds the job. Stop working on it.',
      );
    }
    if (job.leaseExpiresAt !== null && Date.parse(job.leaseExpiresAt) <= Date.parse(nowIso())) {
      throw new BackgroundJobError(
        'BACKGROUND_JOB_LEASE_LOST',
        'This worker’s lease expired. Stop working on it.',
      );
    }
    if (job.cancelRequestedAt !== null) {
      throw new BackgroundJobError(
        'BACKGROUND_JOB_CANCELLED',
        'Cancellation was requested. Stop working on this job.',
      );
    }
  }

  function requirePort<T>(port: T | undefined, code: BackgroundJobErrorCode, message: string): T {
    if (port === undefined) throw new BackgroundJobError(code, message);
    return port;
  }

  async function releaseCredits(job: BackgroundJob, reason: string): Promise<BackgroundJobUsage> {
    const reservationId = job.usage.reservationId;
    if (reservationId === null || options.credits === undefined) return job.usage;
    await options.credits.release({
      reservationId,
      ownerRef: job.ownerRef,
      key: creditKey(job.id, job.attempts),
      reason,
    });
    return { ...job.usage, releasedCredits: job.usage.reservedCredits, reservationId: null };
  }

  async function settleCredits(
    job: BackgroundJob,
    inputTokens: number | null,
    outputTokens: number | null,
  ): Promise<BackgroundJobUsage> {
    const reservationId = job.usage.reservationId;
    if (reservationId === null || options.credits === undefined) return job.usage;
    const settled = await options.credits.settle({
      reservationId,
      ownerRef: job.ownerRef,
      key: creditKey(job.id, job.attempts),
      inputTokens,
      outputTokens,
    });
    return {
      ...job.usage,
      settledCredits: settled.credits,
      inputTokens,
      outputTokens,
      reservationId: null,
      settledAt: nowIso(),
    };
  }

  async function cancelTask(job: BackgroundJob, reason: string): Promise<void> {
    if (job.taskId === null || options.tasks === undefined) return;
    try {
      await options.tasks.cancel({ ownerRef: job.ownerRef, taskId: job.taskId, reason });
    } catch {
      // The record is what matters: the job is cancelled either way, and the task
      // engine's own cancellation state is reported by it, not invented here.
    }
  }

  async function finaliseCancellation(
    job: BackgroundJob,
    reason: string,
    actorRef: string | null,
  ): Promise<BackgroundJob> {
    const usage = await releaseCredits(job, 'cancelled');
    await cancelTask(job, reason);
    const cancelled = await write(job, {
      status: 'cancelled',
      stage: 'finished',
      cancelReason: redactText(reason),
      cancelRequestedAt: job.cancelRequestedAt ?? nowIso(),
      cancelRequestedBy: actorRef,
      usage,
      claimOwner: null,
      claimToken: null,
      leaseExpiresAt: null,
      finishedAt: nowIso(),
      updatedAt: nowIso(),
    });
    if (usage.releasedCredits !== null) {
      await record(cancelled, 'usage_released', { credits: usage.releasedCredits }, actorRef);
    }
    await record(cancelled, 'cancelled', { reason: redactText(reason) }, actorRef);
    await notify(cancelled, 'cancelled', 'Background job cancelled', cancelled.title);
    return cancelled;
  }

  function liveLease(job: BackgroundJob): boolean {
    return (
      LEASED_STATUSES.includes(job.status) &&
      job.leaseExpiresAt !== null &&
      Date.parse(job.leaseExpiresAt) > Date.parse(nowIso())
    );
  }

  return {
    capabilities,

    async submit(input) {
      const ownerRef = await actor(input.callerProof);
      const draft = normaliseJobDraft({ ...input, limits });
      const project = await options.projects.getProject(input.projectId);
      if (project === null || project.ownerRef !== ownerRef) {
        // A project that belongs to somebody else is not a project this caller has.
        throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That project does not exist.');
      }
      if (project.status !== 'active') {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_INVALID_REQUEST',
          'That project is not active, so it cannot take new work.',
        );
      }
      const open = await options.store.countOpen(ownerRef);
      if (open >= limits.maxOpenJobs) {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_LIMIT_REACHED',
          `You already have ${open} unfinished background jobs. Finish or cancel one first.`,
          { open, max: limits.maxOpenJobs },
        );
      }
      const at = nowIso();
      const job: BackgroundJob = {
        id: newId('bgjob'),
        ownerRef,
        workspaceId: input.workspaceId ?? null,
        projectId: project.id,
        title: draft.title,
        instruction: draft.instruction,
        status: 'queued',
        stage: 'queued',
        priority: draft.priority,
        taskId: null,
        attempts: 0,
        maxAttempts: draft.maxAttempts,
        claimOwner: null,
        claimToken: null,
        leaseExpiresAt: null,
        heartbeatAt: null,
        nextAttemptAt: null,
        cancelRequestedAt: null,
        cancelRequestedBy: null,
        cancelReason: null,
        approvalId: null,
        blockedReason: null,
        blockedDetail: null,
        progress: progressOf({ stage: 'queued', at }),
        usage: EMPTY_USAGE,
        result: null,
        errorCode: null,
        errorMessage: null,
        revision: 1,
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        finishedAt: null,
        createdBy: ownerRef,
      };
      const created = await options.store.create(job);
      await record(
        created,
        'submitted',
        { title: created.title, priority: created.priority },
        ownerRef,
      );
      return created;
    },

    async get(input) {
      const ownerRef = await actor(input.callerProof);
      return owned(ownerRef, input.jobId);
    },

    async list(input) {
      const ownerRef = await actor(input.callerProof);
      return options.store.list(ownerRef, {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
        limit: Math.min(input.limit ?? limits.listLimit, limits.listLimit),
      });
    },

    async history(input) {
      const ownerRef = await actor(input.callerProof);
      await owned(ownerRef, input.jobId);
      return options.store.listEvents(ownerRef, input.jobId);
    },

    async cancel(input) {
      const ownerRef = await actor(input.callerProof);
      const job = await owned(ownerRef, input.jobId);
      if (!isCancellable(job.status)) {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_NOT_CANCELLABLE',
          job.status === 'completed'
            ? 'That job already completed.'
            : 'That job is already cancelled.',
        );
      }
      const reason = input.reason === undefined ? 'Cancelled by the owner.' : input.reason;

      // Running work is stopped by the worker, which sees the request on its next
      // write. Queued or blocked work has nobody to tell, so it stops now.
      if (liveLease(job)) {
        const marked = await write(job, {
          cancelRequestedAt: nowIso(),
          cancelRequestedBy: ownerRef,
          cancelReason: redactText(reason),
          updatedAt: nowIso(),
        });
        await record(marked, 'cancellation_requested', { reason: redactText(reason) }, ownerRef);
        return marked;
      }
      assertTransition(job.status, 'cancelled');
      return finaliseCancellation(job, reason, ownerRef);
    },

    async resumeAfterApproval(input) {
      const ownerRef = await actor(input.callerProof);
      const job = await owned(ownerRef, input.jobId);
      if (job.approvalId === null) {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_APPROVAL_MISMATCH',
          'That job is not waiting on an approval.',
        );
      }
      if (job.approvalId !== input.approvalId) {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_APPROVAL_MISMATCH',
          'That approval does not belong to this job.',
        );
      }
      if (job.status !== 'blocked') {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_TRANSITION_REFUSED',
          'Only a blocked job can be resumed.',
          { status: job.status },
        );
      }
      const approvals = requirePort(
        options.approvals,
        'BACKGROUND_JOB_APPROVAL_REQUIRED',
        'Approvals are not connected in this deployment.',
      );
      // Re-read it: the job's own record of an approval is not evidence that it is
      // still valid, and it is never re-used after this point.
      const verdict = await approvals.verify({ ownerRef, approvalId: input.approvalId });
      if (verdict !== 'approved') {
        await record(
          job,
          verdict === 'pending' ? 'blocked' : 'approval_refused',
          { verdict },
          ownerRef,
        );
        throw new BackgroundJobError(
          verdict === 'pending'
            ? 'BACKGROUND_JOB_APPROVAL_REQUIRED'
            : 'BACKGROUND_JOB_APPROVAL_REFUSED',
          verdict === 'pending'
            ? 'That approval has not been granted yet.'
            : 'That approval was refused or is no longer valid.',
        );
      }
      const resumed = await write(job, {
        status: 'running',
        stage: 'executing',
        approvalId: null,
        blockedReason: null,
        blockedDetail: null,
        progress: progressOf({
          stage: 'executing',
          stagesCompleted: job.progress.stagesCompleted,
          stagesTotal: job.progress.stagesTotal,
          note: 'Approved; work resumed.',
          at: nowIso(),
        }),
        updatedAt: nowIso(),
      });
      await record(resumed, 'approval_granted', { approvalId: input.approvalId }, ownerRef);
      return resumed;
    },

    async tick(input) {
      const at = nowIso();
      const recovery = await options.store.recover({ nowIso: at, backoffMs: limits.backoffMs });
      for (const job of recovery.recovered) {
        await record(job, 'lease_recovered', {
          attempt: job.attempts,
          nextAttemptAt: job.nextAttemptAt,
        });
      }
      for (const job of recovery.exhausted) {
        await record(job, 'failed', { code: job.errorCode, attempt: job.attempts });
        await notify(job, 'failed', 'Background job failed', job.title);
      }

      const result = {
        recovered: recovery.recovered.length,
        exhausted: recovery.exhausted.length,
        claimed: 0,
        dispatched: 0,
        failed: 0,
      };
      const budget = Math.max(1, Math.min(input.limit ?? 5, 20));
      for (let index = 0; index < budget; index += 1) {
        const claimToken = newId('bjclaim');
        const claim = await options.store.claim({
          workerId: input.workerId,
          claimToken,
          nowIso: at,
          leaseMs: limits.leaseMs,
        });
        if (claim.job === null) break;
        result.claimed += 1;
        let job = claim.job;
        await record(job, 'claimed', { workerId: input.workerId, attempt: job.attempts });

        // Money before work: a job that cannot pay does not start.
        if (options.credits !== undefined) {
          try {
            const held = await options.credits.reserve({
              ownerRef: job.ownerRef,
              jobId: job.id,
              attempt: job.attempts,
              key: creditKey(job.id, job.attempts),
            });
            job = await write(job, {
              usage: {
                ...job.usage,
                reservationId: held.reservationId,
                reservedCredits: held.credits,
              },
              updatedAt: nowIso(),
            });
            await record(job, 'usage_reserved', { credits: held.credits, attempt: job.attempts });
          } catch (error) {
            const code =
              error instanceof BackgroundJobError
                ? error.code
                : 'BACKGROUND_JOB_METERING_UNAVAILABLE';
            const failed = await write(job, {
              status: 'failed',
              stage: 'finished',
              errorCode: code,
              errorMessage: redactText(
                error instanceof Error ? error.message : 'Credits could not be reserved.',
              ),
              claimOwner: null,
              claimToken: null,
              leaseExpiresAt: null,
              finishedAt: nowIso(),
              updatedAt: nowIso(),
            });
            await record(failed, 'failed', { code });
            await notify(failed, 'failed', 'Background job failed', failed.title);
            result.failed += 1;
            continue;
          }
        }

        if (options.tasks === undefined) {
          const failed = await write(job, {
            status: 'blocked',
            stage: 'assigning',
            blockedReason: 'task_dispatch_unavailable',
            blockedDetail: 'No task engine is connected in this deployment.',
            usage: await releaseCredits(job, 'dispatch-unavailable'),
            claimOwner: null,
            claimToken: null,
            leaseExpiresAt: null,
            updatedAt: nowIso(),
          });
          await record(failed, 'blocked', { reason: 'task_dispatch_unavailable' });
          result.failed += 1;
          continue;
        }

        try {
          const dispatched = await options.tasks.dispatch({
            ownerRef: job.ownerRef,
            projectId: job.projectId,
            workspaceId: job.workspaceId,
            jobId: job.id,
            title: job.title,
            instruction: job.instruction,
          });
          const assigned = await write(job, {
            status: 'assigned',
            stage: 'assigning',
            taskId: dispatched.taskId,
            progress: progressOf({
              stage: 'assigning',
              stagesCompleted: job.progress.stagesCompleted,
              stagesTotal: job.progress.stagesTotal,
              note: 'Handed to the task engine.',
              at: nowIso(),
            }),
            updatedAt: nowIso(),
          });
          await record(assigned, 'progress', { taskId: dispatched.taskId, stage: 'assigning' });
          await notify(assigned, 'claimed', 'Background job started', assigned.title);
          result.dispatched += 1;
        } catch (error) {
          const message = error instanceof Error ? error.message : 'The task could not be started.';
          const retryAt = nextAttemptAt(job.attempts, at, limits.backoffMs);
          const retryable = job.attempts < job.maxAttempts;
          const failed = await write(job, {
            status: retryable ? 'queued' : 'failed',
            stage: retryable ? 'queued' : 'finished',
            errorCode: 'BACKGROUND_JOB_TASK_DISPATCH_UNAVAILABLE',
            errorMessage: redactText(message),
            nextAttemptAt: retryable ? retryAt : null,
            usage: await releaseCredits(job, 'dispatch-failed'),
            claimOwner: null,
            claimToken: null,
            leaseExpiresAt: null,
            ...(retryable ? {} : { finishedAt: nowIso() }),
            updatedAt: nowIso(),
          });
          await record(failed, retryable ? 'retry_scheduled' : 'failed', {
            code: 'BACKGROUND_JOB_TASK_DISPATCH_UNAVAILABLE',
            retryAt: retryable ? retryAt : null,
          });
          result.failed += 1;
        }
      }
      return result;
    },

    async heartbeat(input) {
      const job = await options.store.get(await ownerOf(input.jobId), input.jobId);
      if (job === null) {
        throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
      }
      assertLease(job, input.workerId, input.claimToken);
      return write(job, {
        heartbeatAt: nowIso(),
        leaseExpiresAt: new Date(Date.parse(nowIso()) + limits.leaseMs).toISOString(),
        ...(input.progress === undefined ? {} : { progress: input.progress }),
        updatedAt: nowIso(),
      });
    },

    async recordProgress(input) {
      const job = await options.store.get(await ownerOf(input.jobId), input.jobId);
      if (job === null) {
        throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
      }
      assertLease(job, input.workerId, input.claimToken);
      const progress = progressOf({
        stage: input.stage,
        stagesCompleted: input.stagesCompleted ?? job.progress.stagesCompleted,
        stagesTotal: input.stagesTotal === undefined ? job.progress.stagesTotal : input.stagesTotal,
        note: input.note ?? null,
        at: nowIso(),
      });
      const nextStatus: BackgroundJobStatus =
        input.stage === 'awaiting_review'
          ? 'awaiting_review'
          : job.status === 'assigned' || job.status === 'planning'
            ? 'running'
            : job.status;
      assertTransition(job.status, nextStatus);
      const updated = await write(job, {
        status: nextStatus,
        stage: input.stage,
        progress,
        heartbeatAt: nowIso(),
        leaseExpiresAt: new Date(Date.parse(nowIso()) + limits.leaseMs).toISOString(),
        updatedAt: nowIso(),
      });
      await record(updated, 'progress', {
        stage: input.stage,
        stagesCompleted: progress.stagesCompleted,
        stagesTotal: progress.stagesTotal,
      });
      return updated;
    },

    async requestApproval(input) {
      const job = await options.store.get(await ownerOf(input.jobId), input.jobId);
      if (job === null) {
        throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
      }
      assertLease(job, input.workerId, input.claimToken);
      const approvals = requirePort(
        options.approvals,
        'BACKGROUND_JOB_APPROVAL_REQUIRED',
        'Approvals are not connected in this deployment.',
      );
      const request = await approvals.request({
        ownerRef: job.ownerRef,
        jobId: job.id,
        action: input.action,
        riskLevel: input.riskLevel,
        summary: input.summary,
      });
      assertTransition(job.status, 'blocked');
      const blocked = await write(job, {
        status: 'blocked',
        stage: 'awaiting_approval',
        approvalId: request.approvalId,
        blockedReason: 'approval',
        blockedDetail: redactText(input.summary),
        // A blocked job holds no lease: nobody is working, so nobody can be timed out.
        claimOwner: null,
        claimToken: null,
        leaseExpiresAt: null,
        progress: progressOf({
          stage: 'awaiting_approval',
          stagesCompleted: job.progress.stagesCompleted,
          stagesTotal: job.progress.stagesTotal,
          note: redactText(input.summary),
          at: nowIso(),
        }),
        updatedAt: nowIso(),
      });
      await record(blocked, 'approval_requested', {
        approvalId: request.approvalId,
        action: input.action,
        riskLevel: input.riskLevel,
      });
      await notify(blocked, 'approval_requested', 'Approval needed', blocked.title);
      return blocked;
    },

    async complete(input) {
      const job = await options.store.get(await ownerOf(input.jobId), input.jobId);
      if (job === null) {
        throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
      }
      assertLease(job, input.workerId, input.claimToken);
      const usage = await settleCredits(job, input.inputTokens ?? null, input.outputTokens ?? null);
      /**
       * Handing work in is not the same as having it accepted. A worker that finishes
       * puts the job in `awaiting_review`; only an accepted review makes it
       * `completed`. Both moves are in the table, so neither can be forced.
       */
      const target: BackgroundJobStatus =
        job.status === 'awaiting_review' ? 'completed' : 'awaiting_review';
      assertTransition(job.status, target);
      const done = await write(job, {
        status: target,
        stage: 'finished',
        result: {
          summary: redactText(input.result.summary),
          deliverables: input.result.deliverables.slice(0, 50).map((entry) => redactText(entry)),
          verificationRunId: input.result.verificationRunId,
        },
        usage,
        progress: progressOf({
          stage: 'finished',
          stagesCompleted: job.progress.stagesTotal ?? job.progress.stagesCompleted,
          stagesTotal: job.progress.stagesTotal,
          note: null,
          at: nowIso(),
        }),
        claimOwner: null,
        claimToken: null,
        leaseExpiresAt: null,
        finishedAt: nowIso(),
        updatedAt: nowIso(),
      });
      if (usage.settledCredits !== null) {
        await record(done, 'usage_settled', {
          credits: usage.settledCredits,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
        });
      }
      await record(done, 'completed', {
        deliverables: done.result?.deliverables.length ?? 0,
        credits: usage.settledCredits,
      });
      await notify(done, 'completed', 'Background job completed', done.title);
      return done;
    },

    async fail(input) {
      const job = await options.store.get(await ownerOf(input.jobId), input.jobId);
      if (job === null) {
        throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
      }
      assertLease(job, input.workerId, input.claimToken);
      const retryable = input.retryable !== false && job.attempts < job.maxAttempts;
      const usage = retryable ? job.usage : await releaseCredits(job, 'failed');
      const retryAt = retryable ? nextAttemptAt(job.attempts, nowIso(), limits.backoffMs) : null;
      const target: BackgroundJobStatus = retryable ? 'queued' : 'failed';
      assertTransition(job.status, target);
      const updated = await write(job, {
        status: target,
        stage: retryable ? 'queued' : 'finished',
        errorCode: input.code,
        errorMessage: redactText(input.message),
        nextAttemptAt: retryAt,
        usage,
        claimOwner: null,
        claimToken: null,
        leaseExpiresAt: null,
        ...(retryable ? {} : { finishedAt: nowIso() }),
        updatedAt: nowIso(),
      });
      if (usage.releasedCredits !== null) {
        await record(updated, 'usage_released', { credits: usage.releasedCredits });
      }
      await record(updated, retryable ? 'retry_scheduled' : 'failed', {
        code: input.code,
        retryAt,
        attempt: job.attempts,
        backoffMs: retryDelayMs(job.attempts, limits.backoffMs),
      });
      if (!retryable) await notify(updated, 'failed', 'Background job failed', updated.title);
      return updated;
    },

    async review(input) {
      const ownerRef = await actor(input.callerProof);
      const job = await owned(ownerRef, input.jobId);
      if (job.status !== 'awaiting_review') {
        throw new BackgroundJobError(
          'BACKGROUND_JOB_TRANSITION_REFUSED',
          'Only work that was handed in can be reviewed.',
          { status: job.status },
        );
      }
      const note = input.note === undefined ? null : redactText(input.note);
      if (input.decision === 'accept') {
        const accepted = await write(job, {
          status: 'completed',
          stage: 'finished',
          finishedAt: nowIso(),
          updatedAt: nowIso(),
        });
        await record(accepted, 'completed', { decision: 'accepted', note }, ownerRef);
        await notify(accepted, 'completed', 'Background job completed', accepted.title);
        return accepted;
      }
      const rejected = await write(job, {
        status: 'failed',
        stage: 'finished',
        errorCode: 'BACKGROUND_JOB_REVIEW_REFUSED',
        errorMessage: note ?? 'The work was rejected on review.',
        finishedAt: nowIso(),
        updatedAt: nowIso(),
      });
      await record(rejected, 'failed', { decision: 'rejected', note }, ownerRef);
      await notify(rejected, 'failed', 'Background job rejected', rejected.title);
      return rejected;
    },
  };

  /**
   * A worker write arrives with a job id and a claim token, not with an identity:
   * the token is the authority, and the owner is read from the job it holds. That is
   * why this lookup is by id and why the lease check follows immediately.
   */
  async function ownerOf(jobId: string): Promise<string> {
    const found = await options.store.findOwner(jobId);
    if (found === null) {
      throw new BackgroundJobError('BACKGROUND_JOB_NOT_FOUND', 'That job does not exist.');
    }
    return found;
  }
}
