/**
 * The background job API surface (Step 77).
 *
 * Same rule as the rest of this folder: a payload this build cannot read becomes a
 * typed error rather than a half-filled screen. A job's status and progress are the
 * whole answer, so guessing at them would tell an owner their work is further along
 * than it is.
 */
import { apiRequest } from './client';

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

export type BackgroundJobStage =
  | 'queued'
  | 'planning'
  | 'assigning'
  | 'executing'
  | 'verifying'
  | 'awaiting_approval'
  | 'awaiting_review'
  | 'finished';

export interface BackgroundJobProgress {
  readonly stage: BackgroundJobStage;
  readonly stagesCompleted: number;
  readonly stagesTotal: number | null;
  readonly percent: number | null;
  readonly note: string | null;
  readonly updatedAt: string;
}

export interface BackgroundJobUsage {
  readonly reservedCredits: number | null;
  readonly settledCredits: number | null;
  readonly releasedCredits: number | null;
  readonly inputTokens: number | null;
  readonly outputTokens: number | null;
  readonly reservationId: string | null;
  readonly settledAt: string | null;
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
  readonly approvalId: string | null;
  readonly blockedReason: string | null;
  readonly blockedDetail: string | null;
  readonly cancelRequestedAt: string | null;
  readonly cancelReason: string | null;
  readonly progress: BackgroundJobProgress;
  readonly usage: BackgroundJobUsage;
  readonly result: {
    readonly summary: string;
    readonly deliverables: readonly string[];
    readonly verificationRunId: string | null;
  } | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface BackgroundJobEvent {
  readonly id: string;
  readonly kind: string;
  readonly status: BackgroundJobStatus;
  readonly stage: BackgroundJobStage;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export interface BackgroundJobCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly statuses: readonly BackgroundJobStatus[];
  readonly persistent: boolean;
  readonly limits: {
    readonly titleMaxLength: number;
    readonly instructionMaxLength: number;
    readonly maxAttempts: number;
    readonly maxOpenJobs: number;
    readonly maxPriority: number;
  };
}

export async function fetchBackgroundJobCapabilities(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<BackgroundJobCapabilities> {
  const raw = await apiRequest<unknown>('/api/background-jobs/capabilities', options);
  const capabilities = isRecord(raw) ? raw.capabilities : null;
  if (!isRecord(capabilities)) {
    throw new Error('The background job API returned capabilities this build cannot read.');
  }
  return capabilities as unknown as BackgroundJobCapabilities;
}

export async function listBackgroundJobs(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly BackgroundJob[]> {
  const raw = await apiRequest<unknown>('/api/background-jobs', options);
  const jobs = isRecord(raw) ? raw.jobs : null;
  if (!Array.isArray(jobs)) {
    throw new Error('The background job API returned a list this build cannot read.');
  }
  return jobs as readonly BackgroundJob[];
}

export async function submitBackgroundJob(
  input: { readonly projectId: string; readonly title: string; readonly instruction: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<BackgroundJob> {
  const raw = await apiRequest<unknown>('/api/background-jobs', {
    ...options,
    method: 'POST',
    body: input,
  });
  return readJob(raw);
}

export async function cancelBackgroundJob(
  jobId: string,
  options: { fetchImpl?: typeof fetch; reason?: string } = {},
): Promise<BackgroundJob> {
  const raw = await apiRequest<unknown>(
    `/api/background-jobs/${encodeURIComponent(jobId)}/cancel`,
    {
      ...options,
      method: 'POST',
      body: { ...(options.reason === undefined ? {} : { reason: options.reason }) },
    },
  );
  return readJob(raw);
}

export async function reviewBackgroundJob(
  jobId: string,
  decision: 'accept' | 'reject',
  options: { fetchImpl?: typeof fetch; note?: string } = {},
): Promise<BackgroundJob> {
  const raw = await apiRequest<unknown>(
    `/api/background-jobs/${encodeURIComponent(jobId)}/review`,
    {
      ...options,
      method: 'POST',
      body: { decision, ...(options.note === undefined ? {} : { note: options.note }) },
    },
  );
  return readJob(raw);
}

export async function fetchBackgroundJobHistory(
  jobId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly BackgroundJobEvent[]> {
  const raw = await apiRequest<unknown>(
    `/api/background-jobs/${encodeURIComponent(jobId)}/history`,
    options,
  );
  const events = isRecord(raw) ? raw.events : null;
  if (!Array.isArray(events)) {
    throw new Error('The background job API returned history this build cannot read.');
  }
  return events as readonly BackgroundJobEvent[];
}

function readJob(raw: unknown): BackgroundJob {
  const job = isRecord(raw) ? raw.job : null;
  if (!isRecord(job) || typeof job.id !== 'string') {
    throw new Error('The background job API returned a record this build cannot read.');
  }
  return job as unknown as BackgroundJob;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}
