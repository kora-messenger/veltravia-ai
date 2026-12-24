/**
 * The orchestration API surface (Step 79).
 *
 * A payload this build cannot read becomes a typed error, not a half-filled screen: this page
 * exists to say truthfully what the agents did, so a guessed field would be a false claim about
 * work somebody is relying on.
 */
import { apiRequest } from './client';

export type OrchestrationStatus =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partially_completed'
  | 'failed'
  | 'cancelled'
  | 'budget_exhausted'
  | 'engine_unavailable';

export interface AgentDescriptorView {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly taskTypes: readonly string[];
  readonly tools: readonly string[];
  readonly contextAccess: string;
  readonly available: boolean;
}

export interface OrchestrationCapabilitiesView {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly persistent: boolean;
  readonly engineConfigured: boolean;
  readonly billingConnected: boolean;
  readonly contractVersion: string;
  readonly agents: readonly AgentDescriptorView[];
}

export interface OrchestrationRunView {
  readonly id: string;
  readonly instruction: string;
  readonly status: OrchestrationStatus;
  readonly projectId: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt: string | null;
  readonly incompleteReason: string | null;
  readonly engineVersion: string | null;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly credits: number;
    readonly modelCalls: number;
    readonly provider: string | null;
    readonly model: string | null;
  };
  readonly plan: {
    readonly primaryHandles: boolean;
    readonly rationale: string;
    readonly agentIds: readonly string[];
  } | null;
}

export interface OrchestrationTaskView {
  readonly taskId: string;
  readonly agentId: string;
  readonly taskType: string;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly status: string;
  readonly attempt: number;
  readonly summary: string;
  readonly error: string | null;
  readonly verification: { readonly state: string; readonly confidence: string };
}

export interface OrchestrationDetailView {
  readonly orchestration: OrchestrationRunView;
  readonly tasks: readonly OrchestrationTaskView[];
}

type Options = { readonly fetchImpl?: typeof fetch };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function recordOf<T>(raw: unknown, key: string, what: string): T {
  const value = isRecord(raw) ? raw[key] : null;
  if (!isRecord(value)) {
    throw new Error(`The orchestration API returned ${what} this build cannot read.`);
  }
  return value as unknown as T;
}

function listOf<T>(raw: unknown, key: string, what: string): readonly T[] {
  const value = isRecord(raw) ? raw[key] : null;
  if (!Array.isArray(value)) {
    throw new Error(`The orchestration API returned ${what} this build cannot read.`);
  }
  return value as readonly T[];
}

export async function fetchOrchestrationCapabilities(
  options: Options = {},
): Promise<OrchestrationCapabilitiesView> {
  return recordOf<OrchestrationCapabilitiesView>(
    await apiRequest<unknown>('/api/orchestrations/capabilities', options),
    'capabilities',
    'capabilities',
  );
}

export async function listOrchestrations(
  options: Options = {},
): Promise<readonly OrchestrationRunView[]> {
  return listOf<OrchestrationRunView>(
    await apiRequest<unknown>('/api/orchestrations', options),
    'orchestrations',
    'a list',
  );
}

export async function fetchOrchestration(
  id: string,
  options: Options = {},
): Promise<OrchestrationDetailView> {
  const raw = await apiRequest<unknown>(`/api/orchestrations/${encodeURIComponent(id)}`, options);
  const orchestration = recordOf<OrchestrationRunView>(raw, 'orchestration', 'a run');
  const tasks =
    isRecord(raw) && Array.isArray(raw['tasks'])
      ? (raw['tasks'] as readonly OrchestrationTaskView[])
      : [];
  return { orchestration, tasks };
}

export async function cancelOrchestration(
  id: string,
  options: Options = {},
): Promise<OrchestrationRunView> {
  return recordOf<OrchestrationRunView>(
    await apiRequest<unknown>(`/api/orchestrations/${encodeURIComponent(id)}/cancel`, {
      ...options,
      method: 'POST',
    }),
    'orchestration',
    'a run',
  );
}

export async function fetchOrchestrationEvents(
  id: string,
  options: Options = {},
): Promise<readonly { readonly kind: string; readonly occurredAt: string }[]> {
  return listOf<{ kind: string; occurredAt: string }>(
    await apiRequest<unknown>(`/api/orchestrations/${encodeURIComponent(id)}/events`, options),
    'events',
    'events',
  );
}
