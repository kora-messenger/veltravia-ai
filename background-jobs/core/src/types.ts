/**
 * The shapes a background job is made of.
 *
 * A background job is a durable envelope around work the product already knows how
 * to do. It carries who asked, what they asked for, which stage the work is at, the
 * lease that stops two workers running it, the approval it is waiting on and what it
 * cost. It does not execute anything itself: `tick` hands the work to the existing
 * task engine and records what happens.
 */

/** The lifecycle the product promised, in one place. */
export type BackgroundJobStatus =
  | 'queued'
  | 'planning'
  | 'assigned'
  | 'running'
  | 'blocked'
  | 'partially_completed'
  | 'awaiting_review'
  | 'completed'
  | 'failed'
  | 'cancelled';

/** The finer stage a running job is at, for the screen and for recovery. */
export type BackgroundJobStage =
  | 'queued'
  | 'planning'
  | 'assigning'
  | 'executing'
  | 'verifying'
  | 'awaiting_approval'
  | 'awaiting_review'
  | 'finished';

export interface BackgroundJobUsage {
  /** Held before chargeable work; `null` means nothing was chargeable. */
  readonly reservedCredits: number | null;
  readonly settledCredits: number | null;
  readonly releasedCredits: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reservationId: string | null;
  readonly settledAt: string | null;
}

/**
 * Progress is reported, never invented.
 *
 * `percent` is `null` until the work declares how many stages it has, and it stays
 * below 100 until the job is actually finished, so a screen can show a stage without
 * pretending to know how far along it is.
 */
export interface BackgroundJobProgress {
  readonly stage: BackgroundJobStage;
  readonly stagesCompleted: number;
  readonly stagesTotal: number | null;
  readonly percent: number | null;
  readonly note: string | null;
  readonly updatedAt: string;
}

export interface BackgroundJobResult {
  readonly summary: string;
  readonly deliverables: readonly string[];
  readonly verificationRunId: string | null;
}

export interface BackgroundJob {
  readonly id: string;
  readonly ownerRef: string;
  readonly workspaceId: string | null;
  readonly projectId: string;
  readonly title: string;
  readonly instruction: string;
  readonly status: BackgroundJobStatus;
  readonly stage: BackgroundJobStage;
  readonly priority: number;
  readonly taskId: string | null;
  readonly attempts: number;
  readonly maxAttempts: number;
  readonly claimOwner: string | null;
  /** Changes on every claim: a stale worker's writes are refused by this. */
  readonly claimToken: string | null;
  readonly leaseExpiresAt: string | null;
  readonly heartbeatAt: string | null;
  readonly nextAttemptAt: string | null;
  readonly cancelRequestedAt: string | null;
  readonly cancelRequestedBy: string | null;
  readonly cancelReason: string | null;
  readonly approvalId: string | null;
  readonly blockedReason: string | null;
  readonly blockedDetail: string | null;
  readonly progress: BackgroundJobProgress;
  readonly usage: BackgroundJobUsage;
  readonly result: BackgroundJobResult | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly createdBy: string | null;
}

export type BackgroundJobEventKind =
  | 'submitted'
  | 'claimed'
  | 'progress'
  | 'approval_requested'
  | 'approval_granted'
  | 'approval_refused'
  | 'blocked'
  | 'resumed'
  | 'retry_scheduled'
  | 'cancellation_requested'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'lease_recovered'
  | 'usage_reserved'
  | 'usage_settled'
  | 'usage_released';

export interface BackgroundJobEvent {
  readonly id: string;
  readonly jobId: string;
  readonly ownerRef: string;
  readonly kind: BackgroundJobEventKind;
  readonly status: BackgroundJobStatus;
  readonly stage: BackgroundJobStage;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly actor: string | null;
  readonly occurredAt: string;
}

export interface BackgroundJobIdentityPort {
  capabilities(): Promise<{
    readonly enabled: boolean;
    readonly reason: string | null;
    readonly verification: 'unavailable' | 'trusted';
  }>;
  resolveCaller(proof: unknown): Promise<{ readonly accountRef: string } | null>;
}

/** The existing task engine, as a job needs it. There is no second queue here. */
export interface BackgroundJobTaskPort {
  dispatch(input: {
    readonly ownerRef: string;
    readonly projectId: string;
    readonly workspaceId: string | null;
    readonly jobId: string;
    readonly title: string;
    readonly instruction: string;
  }): Promise<{ readonly taskId: string }>;
  cancel(input: {
    readonly ownerRef: string;
    readonly taskId: string;
    readonly reason: string;
  }): Promise<void>;
}

/**
 * The existing credit path, as a job needs it.
 *
 * `key` is the idempotency identity: the same key reserves once, however many times
 * a retry, a recovery or a second worker asks.
 */
export interface BackgroundJobCreditsPort {
  reserve(input: {
    readonly ownerRef: string;
    readonly jobId: string;
    readonly attempt: number;
    readonly key: string;
  }): Promise<{
    readonly reservationId: string;
    readonly credits: number;
  }>;
  settle(input: {
    readonly reservationId: string;
    readonly ownerRef: string;
    readonly key: string;
    readonly inputTokens: number | null;
    readonly outputTokens: number | null;
  }): Promise<{ readonly credits: number }>;
  release(input: {
    readonly reservationId: string;
    readonly ownerRef: string;
    readonly key: string;
    readonly reason: string;
  }): Promise<void>;
}

/** The existing approval framework, as a job needs it. */
export interface BackgroundJobApprovalPort {
  request(input: {
    readonly ownerRef: string;
    readonly jobId: string;
    readonly action: string;
    readonly riskLevel: 'low' | 'medium' | 'high';
    readonly summary: string;
  }): Promise<{ readonly approvalId: string }>;
  /**
   * Re-reads the approval and answers whether it may be acted on *now*. A job never
   * trusts its own record of an approval, and never re-uses one.
   */
  verify(input: {
    readonly ownerRef: string;
    readonly approvalId: string;
  }): Promise<'approved' | 'pending' | 'refused' | 'missing'>;
}

/** In-app status updates, through whatever the product already has. */
export interface BackgroundJobNotifierPort {
  notify(input: {
    readonly ownerRef: string;
    readonly jobId: string;
    readonly kind: BackgroundJobEventKind;
    readonly title: string;
    readonly body: string;
  }): Promise<void>;
}

export interface BackgroundJobLimits {
  readonly titleMaxLength: number;
  readonly instructionMaxLength: number;
  readonly listLimit: number;
  readonly maxAttempts: number;
  readonly backoffMs: number;
  readonly leaseMs: number;
  readonly maxPriority: number;
  readonly maxOpenJobs: number;
  readonly noteMaxLength: number;
}
