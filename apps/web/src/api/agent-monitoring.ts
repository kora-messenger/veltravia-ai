/**
 * The monitoring API surface (Step 80).
 *
 * A payload this build cannot read becomes a typed error rather than a half-filled dashboard.
 * That matters here more than anywhere: a monitoring screen that guesses is worse than one that
 * says it could not read the records.
 */
import { apiRequest } from './client';

export interface MonitoringCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly persistent: boolean;
  readonly engineConfigured: boolean;
  readonly providerConfigured: boolean;
  readonly transport: 'polling';
  readonly transportReason: string;
}

export interface OverviewView {
  readonly orchestrations: number;
  readonly completed: number;
  readonly failed: number;
  readonly active: number;
  readonly cancelled: number;
  readonly tasks: number;
  readonly tasksPending: number;
  readonly tasksBlocked: number;
  readonly averageDurationMs: number | null;
  readonly tokensInput: number;
  readonly tokensOutput: number;
  readonly credits: number;
  readonly usageSource: 'recorded' | 'none';
  readonly failureTrend: readonly {
    readonly bucket: string;
    readonly failed: number;
    readonly total: number;
  }[];
  readonly notes: readonly string[];
}

export interface ActivityEventView {
  readonly id: string;
  readonly orchestrationId: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly taskId: string | null;
  readonly agentId: string | null;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
  readonly sequence: number;
}

export interface TimelineView {
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly lanes: readonly {
    readonly taskId: string;
    readonly agentId: string | null;
    readonly startedAt: string;
    readonly finishedAt: string | null;
    readonly durationMs: number | null;
    readonly state: string;
    readonly retries: number;
    readonly concurrent: boolean;
  }[];
  readonly notes: readonly string[];
}

export interface AgentHealthView {
  readonly agentId: string;
  readonly state: 'registered' | 'available' | 'unavailable' | 'degraded' | 'unknown';
  readonly lastSuccessAt: string | null;
  readonly recentFailures: number;
  readonly detail: string;
}

export interface AgentMetricsView {
  readonly agentId: string;
  readonly executions: number;
  readonly succeeded: number;
  readonly failed: number;
  readonly successRate: number | null;
  readonly averageDurationMs: number | null;
  readonly medianDurationMs: number | null;
  readonly retries: number;
  readonly retryRate: number | null;
  readonly tokensInput: number;
  readonly tokensOutput: number;
  readonly credits: number;
  readonly availability: 'reported' | 'insufficient_data' | 'no_activity';
  readonly notes: readonly string[];
}

export interface AlertView {
  readonly id: string;
  readonly type: string;
  readonly severity: 'warning' | 'critical';
  readonly message: string;
  readonly status: 'open' | 'acknowledged';
  readonly occurrences: number;
  readonly lastSeenAt: string;
  readonly acknowledgedAt: string | null;
}

export class MonitoringError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = 'MonitoringError';
  }
}

interface Options {
  readonly fetchImpl?: typeof fetch;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function recordOf<T>(raw: unknown, key: string, what: string): T {
  if (!isRecord(raw) || !isRecord(raw[key])) {
    throw new MonitoringError('MONITORING_PAYLOAD_INVALID', `The server did not return ${what}.`);
  }
  return raw[key] as T;
}

export async function fetchMonitoringCapabilities(
  options: Options = {},
): Promise<MonitoringCapabilities> {
  const raw = await apiRequest<unknown>('/api/agent-monitoring/capabilities', options);
  return recordOf<MonitoringCapabilities>(raw, 'capabilities', 'monitoring capabilities');
}

export async function fetchOverview(options: Options = {}): Promise<OverviewView> {
  const raw = await apiRequest<unknown>('/api/agent-monitoring/overview', options);
  return recordOf<OverviewView>(raw, 'overview', 'an overview');
}

export async function fetchActivity(
  query: {
    readonly limit?: number;
    readonly cursor?: string | null;
    readonly agentId?: string | null;
    readonly errorsOnly?: boolean;
  } = {},
  options: Options = {},
): Promise<{ readonly events: readonly ActivityEventView[]; readonly nextCursor: string | null }> {
  const params = new URLSearchParams();
  params.set('limit', String(query.limit ?? 25));
  if (query.cursor) params.set('cursor', query.cursor);
  if (query.agentId) params.set('agentId', query.agentId);
  if (query.errorsOnly) params.set('errorsOnly', 'true');
  const raw = await apiRequest<unknown>(
    `/api/agent-monitoring/activity?${params.toString()}`,
    options,
  );
  if (!isRecord(raw) || !Array.isArray(raw['events'])) {
    throw new MonitoringError(
      'MONITORING_PAYLOAD_INVALID',
      'The server did not return an activity feed.',
    );
  }
  return {
    events: raw['events'] as readonly ActivityEventView[],
    nextCursor: typeof raw['nextCursor'] === 'string' ? raw['nextCursor'] : null,
  };
}

export async function fetchTimeline(id: string, options: Options = {}): Promise<TimelineView> {
  const raw = await apiRequest<unknown>(
    `/api/agent-monitoring/orchestrations/${encodeURIComponent(id)}/timeline`,
    options,
  );
  return recordOf<TimelineView>(raw, 'timeline', 'a timeline');
}

export async function fetchAgents(options: Options = {}): Promise<readonly AgentHealthView[]> {
  const raw = await apiRequest<unknown>('/api/agent-monitoring/agents', options);
  if (!isRecord(raw) || !Array.isArray(raw['agents'])) {
    throw new MonitoringError('MONITORING_PAYLOAD_INVALID', 'The server did not return agents.');
  }
  return raw['agents'] as readonly AgentHealthView[];
}

export async function fetchAgentMetrics(
  id: string,
  options: Options = {},
): Promise<{ readonly metrics: AgentMetricsView | null; readonly availability: string }> {
  const raw = await apiRequest<unknown>(
    `/api/agent-monitoring/agents/${encodeURIComponent(id)}/metrics`,
    options,
  );
  if (!isRecord(raw)) {
    throw new MonitoringError('MONITORING_PAYLOAD_INVALID', 'The server did not return metrics.');
  }
  return {
    metrics: isRecord(raw['metrics']) ? (raw['metrics'] as unknown as AgentMetricsView) : null,
    availability: typeof raw['availability'] === 'string' ? raw['availability'] : 'no_activity',
  };
}

export async function fetchUsage(options: Options = {}): Promise<{
  readonly source: 'recorded' | 'none';
  readonly totals: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly credits: number;
  };
  readonly byOrchestration: readonly { readonly id: string; readonly credits: number }[];
  readonly byAgent: readonly {
    readonly agentId: string;
    readonly credits: number;
    readonly tasks: number;
  }[];
  readonly notes: readonly string[];
}> {
  const raw = await apiRequest<unknown>('/api/agent-monitoring/usage', options);
  if (!isRecord(raw) || !isRecord(raw['totals'])) {
    throw new MonitoringError('MONITORING_PAYLOAD_INVALID', 'The server did not return usage.');
  }
  return raw as never;
}

export async function fetchHealth(options: Options = {}): Promise<{
  readonly engineConfigured: boolean;
  readonly engineReachable: boolean | null;
  readonly providerConfigured: boolean;
  readonly agents: readonly AgentHealthView[];
  readonly notes: readonly string[];
}> {
  const raw = await apiRequest<unknown>('/api/agent-monitoring/health', options);
  if (!isRecord(raw) || !Array.isArray(raw['agents'])) {
    throw new MonitoringError('MONITORING_PAYLOAD_INVALID', 'The server did not return health.');
  }
  return raw as never;
}

export async function fetchAlerts(options: Options = {}): Promise<{
  readonly alerts: readonly AlertView[];
  readonly history: readonly {
    readonly action: string;
    readonly alertId: string;
    readonly occurredAt: string;
  }[];
}> {
  const raw = await apiRequest<unknown>('/api/agent-monitoring/alerts', options);
  if (!isRecord(raw) || !Array.isArray(raw['alerts'])) {
    throw new MonitoringError('MONITORING_PAYLOAD_INVALID', 'The server did not return alerts.');
  }
  return raw as never;
}

export async function acknowledgeAlert(id: string, options: Options = {}): Promise<AlertView> {
  const raw = await apiRequest<unknown>(
    `/api/agent-monitoring/alerts/${encodeURIComponent(id)}/acknowledge`,
    { ...options, method: 'POST' },
  );
  return recordOf<AlertView>(raw, 'alert', 'an alert');
}
