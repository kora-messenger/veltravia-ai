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

export interface WorkflowLayoutNode {
  readonly id: string;
  readonly x: number;
  readonly y: number;
  readonly label?: string;
}

export interface WorkflowRecord {
  readonly id: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly name: string;
  readonly description: string;
  readonly definition: {
    readonly steps: readonly WorkflowStep[];
    /** Where each node sits on the canvas. Presentation only. */
    readonly layout?: { readonly nodes: readonly WorkflowLayoutNode[] };
  };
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

export interface BuilderPosition {
  readonly x: number;
  readonly y: number;
}

export interface BuilderNodeModel {
  readonly id: string;
  readonly action: string;
  readonly label: string | null;
  readonly input: Readonly<Record<string, unknown>>;
  readonly position: BuilderPosition;
}

export interface BuilderEdgeModel {
  readonly from: string;
  readonly to: string;
}

export interface BuilderGraphModel {
  readonly nodes: readonly BuilderNodeModel[];
  readonly edges: readonly BuilderEdgeModel[];
}

export interface BuilderIssue {
  readonly code: string;
  readonly severity: 'error' | 'warning';
  readonly nodeId: string | null;
  readonly field: string | null;
  readonly message: string;
  readonly fix: string;
}

export interface BuilderAnalysis {
  readonly executable: boolean;
  readonly issues: readonly BuilderIssue[];
  readonly order: readonly string[];
  readonly definition: {
    readonly steps: readonly WorkflowStep[];
    readonly layout?: {
      readonly nodes: readonly { id: string; x: number; y: number; label?: string }[];
    };
  } | null;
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

/**
 * Ask the server to check a canvas (Step 73).
 *
 * The server runs the same analysis the builder would, from the workflow core, so
 * this is the authoritative answer: the screen shows what comes back here rather
 * than keeping a second copy of the rules that could drift from the engine's.
 */
export async function validateWorkflowGraph(
  input: { graph: BuilderGraphModel } | { definition: unknown },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<BuilderAnalysis> {
  const raw = await apiRequest<unknown>('/api/workflows/validate', {
    ...options,
    method: 'POST',
    body: input,
  });
  const analysis = isRecord(raw) ? raw.analysis : null;
  if (!isRecord(analysis) || typeof analysis.executable !== 'boolean') {
    throw new Error('The workflow API returned a validation this build cannot read.');
  }
  return analysis as unknown as BuilderAnalysis;
}

export async function createWorkflow(
  input: {
    projectId: string;
    name: string;
    description?: string;
    definition: unknown;
  },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRecord> {
  const raw = await apiRequest<unknown>('/api/workflows', {
    ...options,
    method: 'POST',
    body: {
      projectId: input.projectId,
      name: input.name,
      ...(input.description === undefined ? {} : { description: input.description }),
      definition: input.definition,
    },
  });
  return workflowOf(isRecord(raw) ? raw.workflow : null);
}

export async function updateWorkflow(
  input: {
    workflowId: string;
    revision: number;
    name?: string;
    description?: string;
    definition?: unknown;
  },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRecord> {
  const raw = await apiRequest<unknown>(`/api/workflows/${encodeURIComponent(input.workflowId)}`, {
    ...options,
    method: 'PATCH',
    body: {
      expectedRevision: input.revision,
      ...(input.name === undefined ? {} : { name: input.name }),
      ...(input.description === undefined ? {} : { description: input.description }),
      ...(input.definition === undefined ? {} : { definition: input.definition }),
    },
  });
  return workflowOf(isRecord(raw) ? raw.workflow : null);
}

export async function getWorkflow(
  workflowId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}`,
    options,
  );
  return workflowOf(isRecord(raw) ? raw.workflow : null);
}

/** The action catalogue the builder offers. */
export async function listWorkflowActions(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly WorkflowAction[]> {
  const raw = await apiRequest<unknown>('/api/workflows/actions', options);
  const actions = isRecord(raw) ? raw.actions : null;
  if (!Array.isArray(actions)) {
    throw new Error('The workflow API returned an action list this build cannot read.');
  }
  return actions as unknown as readonly WorkflowAction[];
}

/* ------------------------------------------------ version history (Step 74) */

export interface WorkflowVersionRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly version: number;
  readonly revision: number;
  readonly name: string;
  readonly description: string;
  readonly checksum: string;
  readonly source: 'save' | 'restore' | 'recovered';
  readonly restoredFrom: number | null;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly definition: {
    readonly steps: readonly WorkflowStep[];
    readonly layout?: { readonly nodes: readonly WorkflowLayoutNode[] };
  };
}

export interface WorkflowVersionDiff {
  readonly identical: boolean;
  readonly nameChanged: boolean;
  readonly descriptionChanged: boolean;
  readonly fromName: string;
  readonly toName: string;
  readonly added: readonly string[];
  readonly removed: readonly string[];
  readonly changed: readonly { readonly id: string; readonly changes: readonly string[] }[];
  readonly reordered: boolean;
}

export async function listWorkflowVersions(
  workflowId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ versions: readonly WorkflowVersionRecord[]; recovered: boolean }> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/versions`,
    options,
  );
  const versions = isRecord(raw) ? raw.versions : null;
  if (!Array.isArray(versions)) {
    throw new Error('The workflow API returned a version list this build cannot read.');
  }
  return {
    versions: versions as readonly WorkflowVersionRecord[],
    recovered: isRecord(raw) && raw.recovered === true,
  };
}

export async function compareWorkflowVersions(
  workflowId: string,
  from: number,
  to: number | 'current',
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowVersionDiff> {
  const query = `?from=${from}&to=${to === 'current' ? 'current' : String(to)}`;
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/versions/compare${query}`,
    options,
  );
  const diff = isRecord(raw) ? raw.diff : null;
  if (!isRecord(diff)) {
    throw new Error('The workflow API returned a comparison this build cannot read.');
  }
  return diff as unknown as WorkflowVersionDiff;
}

export async function restoreWorkflowVersion(
  workflowId: string,
  version: number,
  expectedRevision: number,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/versions/${version}/restore`,
    { ...options, method: 'POST', body: { expectedRevision } },
  );
  const workflow = isRecord(raw) ? raw.workflow : null;
  if (!isRecord(workflow)) {
    throw new Error('The workflow API returned a restore result this build cannot read.');
  }
  return workflow as unknown as WorkflowRecord;
}

/* ------------------------------------------------ event triggers (Step 75) */

export interface WorkflowEventField {
  readonly name: string;
  readonly type: 'string' | 'number' | 'boolean';
  readonly required: boolean;
  readonly description: string;
}

export interface WorkflowEventType {
  readonly type: string;
  readonly title: string;
  readonly description: string;
  readonly emitted: boolean;
  readonly fields: readonly WorkflowEventField[];
}

export interface TriggerConditionRecord {
  readonly field: string;
  readonly operator: string;
  readonly value: string | null;
}

export interface TriggerMappingRecord {
  readonly target: string;
  readonly source: string;
}

export interface WorkflowTriggerRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly eventType: string;
  readonly conditions: readonly TriggerConditionRecord[];
  readonly mapping: readonly TriggerMappingRecord[];
  readonly status: 'active' | 'paused';
  readonly revision: number;
  readonly updatedAt: string;
}

export interface EventDeliveryRecord {
  readonly id: string;
  readonly eventId: string;
  readonly eventType: string;
  readonly status: 'started' | 'skipped' | 'rejected' | 'failed';
  readonly reason: string;
  readonly detail: string;
  readonly runId: string | null;
  readonly attempts: number;
  readonly recordedAt: string;
  readonly payload: Readonly<Record<string, string>>;
}

export async function listWorkflowEvents(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly WorkflowEventType[]> {
  const raw = await apiRequest<unknown>('/api/workflows/events', options);
  const events = isRecord(raw) ? raw.events : null;
  if (!Array.isArray(events)) {
    throw new Error('The workflow API returned an event catalogue this build cannot read.');
  }
  return events as unknown as readonly WorkflowEventType[];
}

export async function listWorkflowTriggers(
  workflowId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly WorkflowTriggerRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/triggers`,
    options,
  );
  const triggers = isRecord(raw) ? raw.triggers : null;
  return Array.isArray(triggers) ? (triggers as unknown as readonly WorkflowTriggerRecord[]) : [];
}

export async function listWorkflowDeliveries(
  workflowId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly EventDeliveryRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/deliveries`,
    options,
  );
  const deliveries = isRecord(raw) ? raw.deliveries : null;
  return Array.isArray(deliveries) ? (deliveries as unknown as readonly EventDeliveryRecord[]) : [];
}

export async function createWorkflowTrigger(
  workflowId: string,
  trigger: {
    eventType: string;
    conditions: readonly TriggerConditionRecord[];
    mapping: readonly TriggerMappingRecord[];
  },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowTriggerRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/triggers`,
    { ...options, method: 'POST', body: { trigger } },
  );
  const saved = isRecord(raw) ? raw.trigger : null;
  if (!isRecord(saved)) throw new Error('The trigger was not saved.');
  return saved as unknown as WorkflowTriggerRecord;
}

export async function updateWorkflowTrigger(
  workflowId: string,
  triggerId: string,
  change: { expectedRevision: number; status?: 'active' | 'paused' },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowTriggerRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/triggers/${encodeURIComponent(triggerId)}`,
    { ...options, method: 'PATCH', body: change },
  );
  const saved = isRecord(raw) ? raw.trigger : null;
  if (!isRecord(saved)) throw new Error('The trigger was not updated.');
  return saved as unknown as WorkflowTriggerRecord;
}

export async function removeWorkflowTrigger(
  workflowId: string,
  triggerId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/triggers/${encodeURIComponent(triggerId)}`,
    { ...options, method: 'DELETE' },
  );
}

/* --------------------------------------------------- schedules (Step 76) */

export interface WorkflowScheduleRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly workflowRevision: number;
  readonly projectId: string;
  readonly name: string;
  readonly description: string;
  readonly timeZone: string;
  readonly rule:
    | { readonly kind: 'once'; readonly at: string }
    | { readonly kind: 'cron'; readonly expression: string };
  readonly status: 'active' | 'paused' | 'completed' | 'cancelled';
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly retry: { readonly maxAttempts: number; readonly backoffMs: number };
  readonly lastError: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface ScheduleOccurrenceRecord {
  readonly id: string;
  readonly scheduleId: string;
  readonly occurrenceAt: string;
  readonly status: 'claimed' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'exhausted';
  readonly attempt: number;
  readonly runId: string | null;
  readonly errorCode: string | null;
  readonly errorMessage: string | null;
  readonly nextRetryAt: string | null;
  readonly finishedAt: string | null;
}

export interface ScheduleDraft {
  readonly name: string;
  readonly description?: string | null;
  readonly rule:
    | { readonly kind: 'once'; readonly at: string }
    | { readonly kind: 'cron'; readonly expression: string };
  readonly timeZone: string;
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
  readonly retry?: { readonly maxAttempts?: number; readonly backoffMs?: number };
}

export async function listSchedules(
  options: { fetchImpl?: typeof fetch; workflowId?: string | null } = {},
): Promise<readonly WorkflowScheduleRecord[]> {
  const path =
    options.workflowId === undefined || options.workflowId === null
      ? '/api/schedules'
      : `/api/workflows/${encodeURIComponent(options.workflowId)}/schedules`;
  const raw = await apiRequest<unknown>(path, options);
  const schedules = isRecord(raw) ? raw.schedules : null;
  if (!Array.isArray(schedules)) {
    throw new Error('The schedule API returned a list this build cannot read.');
  }
  return schedules as readonly WorkflowScheduleRecord[];
}

export async function createSchedule(
  workflowId: string,
  schedule: ScheduleDraft,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowScheduleRecord> {
  const raw = await apiRequest<unknown>(
    `/api/workflows/${encodeURIComponent(workflowId)}/schedules`,
    { ...options, method: 'POST', body: { schedule } },
  );
  return readSchedule(raw);
}

export async function updateSchedule(
  scheduleId: string,
  expectedRevision: number,
  schedule: ScheduleDraft,
  options: { fetchImpl?: typeof fetch; repinWorkflow?: boolean } = {},
): Promise<WorkflowScheduleRecord> {
  const raw = await apiRequest<unknown>(`/api/schedules/${encodeURIComponent(scheduleId)}`, {
    ...options,
    method: 'PATCH',
    body: {
      expectedRevision,
      schedule,
      ...(options.repinWorkflow === true ? { repinWorkflow: true } : {}),
    },
  });
  return readSchedule(raw);
}

export async function setScheduleStatus(
  scheduleId: string,
  expectedRevision: number,
  transition: 'pause' | 'resume' | 'cancel',
  options: { fetchImpl?: typeof fetch } = {},
): Promise<WorkflowScheduleRecord> {
  const raw = await apiRequest<unknown>(
    `/api/schedules/${encodeURIComponent(scheduleId)}/${transition}`,
    { ...options, method: 'POST', body: { expectedRevision } },
  );
  return readSchedule(raw);
}

export async function listScheduleOccurrences(
  scheduleId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly ScheduleOccurrenceRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/schedules/${encodeURIComponent(scheduleId)}/occurrences`,
    options,
  );
  const occurrences = isRecord(raw) ? raw.occurrences : null;
  if (!Array.isArray(occurrences)) {
    throw new Error('The schedule API returned history this build cannot read.');
  }
  return occurrences as readonly ScheduleOccurrenceRecord[];
}

function readSchedule(raw: unknown): WorkflowScheduleRecord {
  const schedule = isRecord(raw) ? raw.schedule : null;
  if (!isRecord(schedule) || typeof schedule['id'] !== 'string') {
    throw new Error('The schedule API returned a record this build cannot read.');
  }
  return schedule as unknown as WorkflowScheduleRecord;
}
