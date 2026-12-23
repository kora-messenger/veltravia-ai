/**
 * The workflow API surface (Step 72).
 *
 * Same rule as the rest of this folder: a payload this build cannot read becomes a
 * typed error rather than a half-filled screen. It matters here because a run's
 * status is the whole answer - a screen that guessed at it would tell an owner
 * their automation succeeded when it did not.
 */
import { apiRequest } from './client';

export type WorkflowStatus = 'draft' | 'active' | 'paused' | 'disabled' | 'archived';

export type WorkflowTransition = 'activate' | 'pause' | 'disable' | 'archive';

export type WorkflowRunStatus =
  'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'partially_completed';

export interface WorkflowActionField {
  readonly name: string;
  readonly type: string;
  readonly required: boolean;
  readonly description: string;
}

export interface WorkflowAction {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly permissions: readonly string[];
  readonly chargeable: boolean;
  readonly available: boolean;
  readonly unavailableReason: string | null;
  readonly fields: readonly WorkflowActionField[];
}

export interface WorkflowCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly statuses: readonly WorkflowStatus[];
  readonly transitions: readonly WorkflowTransition[];
  readonly runStatuses: readonly WorkflowRunStatus[];
  readonly actions: readonly WorkflowAction[];
  readonly limits: {
    readonly maxSteps: number;
    readonly maxWorkflowsPerProject: number;
    readonly maxRunSeconds: number;
    readonly stepTimeoutSeconds: number;
  };
  readonly taskDispatchConfigured: boolean;
  readonly meteringConfigured: boolean;
  readonly executionAvailable: boolean;
}

export interface WorkflowStep {
  readonly id: string;
  readonly action: string;
  readonly input: Readonly<Record<string, string | number | boolean>>;
  readonly dependsOn: readonly string[];
}

export interface WorkflowRecord {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly description: string;
  readonly definition: { readonly steps: readonly WorkflowStep[] };
  readonly status: WorkflowStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastRunAt: string | null;
  readonly runCount: number;
  readonly activatedAt: string | null;
  readonly archivedAt: string | null;
}

export interface WorkflowStepResult {
  readonly stepId: string;
  readonly action: string;
  readonly status: 'completed' | 'failed' | 'skipped';
  readonly output: unknown;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly startedAt: string;
  readonly completedAt: string;
}

export interface WorkflowRunRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly projectId: string;
  readonly status: WorkflowRunStatus;
  readonly stage: string;
  readonly attempt: number;
  readonly retryOf: string | null;
  readonly taskId: string | null;
  readonly output: Readonly<Record<string, WorkflowStepResult>>;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly usage: {
    readonly chargeable: boolean;
    readonly units: number;
    readonly settled: boolean;
    readonly released: boolean;
  };
  readonly startedAt: string | null;
  readonly completedAt: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkflowEventRecord {
  readonly kind: string;
  readonly occurredAt: string;
  readonly runId: string | null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function workflowOf(value: unknown): WorkflowRecord {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.status !== 'string') {
    throw new Error('The workflow API returned a record this build cannot read.');
  }
  return value as unknown as WorkflowRecord;
}

function runOf(value: unknown): WorkflowRunRecord {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.status !== 'string') {
    throw new Error('The workflow API returned a run this build cannot read.');
  }
  return value as unknown as WorkflowRunRecord;
}

export async function getWorkflowCapabilities(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowCapabilities> {
  const raw = await apiRequest<unknown>('/api/workflows/capabilities', options);
  const capabilities = isRecord(raw) ? raw.capabilities : null;
  if (!isRecord(capabilities) || typeof capabilities.enabled !== 'boolean') {
    throw new Error('The workflow API returned capabilities this build cannot read.');
  }
  return capabilities as unknown as WorkflowCapabilities;
}

export async function listWorkflows(
  options: { fetchImpl?: typeof fetch; projectId?: string | null } = {},
): Promise<readonly WorkflowRecord[]> {
  const query =
    options.projectId === undefined || options.projectId === null
      ? ''
      : `?projectId=${encodeURIComponent(options.projectId)}`;
  const raw = await apiRequest<unknown>(`/api/workflows${query}`, options);
  const workflows = isRecord(raw) ? raw.workflows : null;
  if (!Array.isArray(workflows)) {
    throw new Error('The workflow API returned a list this build cannot read.');
  }
  return workflows.map(workflowOf);
}

export async function listRuns(
  workflowId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly WorkflowRunRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/runs`,
    options,
  );
  const runs = isRecord(raw) ? raw.runs : null;
  if (!Array.isArray(runs)) {
    throw new Error('The workflow API returned a run list this build cannot read.');
  }
  return runs.map(runOf);
}

export async function getWorkflowHistory(
  workflowId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly WorkflowEventRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/history`,
    options,
  );
  const events = isRecord(raw) ? raw.events : null;
  if (!Array.isArray(events)) {
    throw new Error('The workflow API returned a history this build cannot read.');
  }
  return events as unknown as readonly WorkflowEventRecord[];
}

export async function setWorkflowStatus(
  input: { workflowId: string; revision: number; transition: WorkflowTransition },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(input.workflowId)}/status`,
    {
      ...options,
      method: 'POST',
      body: { expectedRevision: input.revision, transition: input.transition },
    },
  );
  return workflowOf(isRecord(raw) ? raw.workflow : null);
}

export async function runWorkflow(
  input: { workflowId: string; idempotencyKey?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRunRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(input.workflowId)}/runs`,
    {
      ...options,
      method: 'POST',
      body: input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey },
    },
  );
  return runOf(isRecord(raw) ? raw.run : null);
}

export async function cancelRun(
  input: { workflowId: string; runId: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRunRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(input.workflowId)}/runs/${encodeURIComponent(input.runId)}/cancel`,
    { ...options, method: 'POST', body: {} },
  );
  return runOf(isRecord(raw) ? raw.run : null);
}

export async function retryRun(
  input: { workflowId: string; runId: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRunRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(input.workflowId)}/runs/${encodeURIComponent(input.runId)}/retry`,
    { ...options, method: 'POST', body: {} },
  );
  return runOf(isRecord(raw) ? raw.run : null);
}
