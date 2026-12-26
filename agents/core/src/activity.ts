/**
 * Agent activity (Step 80).
 *
 * The engine already emits structured events; this module is what the platform does with
 * them: normalise to the stored shape, redact, order, and derive the numbers a monitoring
 * screen shows. Every derived figure is computed from records, never estimated. Where the
 * data cannot support a figure, the answer is `null` with a stated reason, because a
 * monitoring screen that invents a success rate is worse than one that says "not enough
 * data".
 */

import type { OrchestrationRecord, OrchestrationTaskRecord } from './persistence.js';

/** One activity event as the engine sends it (snake_case wire shape, Step 80). */
export interface EngineActivityEvent {
  readonly schema_version: string;
  readonly event_id: string;
  readonly orchestration_id: string;
  readonly correlation_id: string;
  readonly sequence: number;
  readonly type: string;
  readonly at: string;
  readonly task_id?: string | null;
  readonly agent_id?: string | null;
  readonly duration_ms?: number | null;
  readonly error_code?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

/** A stored task, as this module needs to read it. */
export type TaskRecord = OrchestrationTaskRecord;

/** The closed vocabulary, mirrored from the engine contract. */
export const ACTIVITY_EVENT_TYPES = [
  'orchestration.created',
  'orchestration.completed',
  'orchestration.failed',
  'orchestration.cancelled',
  'primary.started',
  'planning.started',
  'planning.completed',
  'task.created',
  'agent.selected',
  'delegation.dispatched',
  'agent.started',
  'agent.completed',
  'agent.failed',
  'agent.retried',
  'dependency.waiting',
  'approval.requested',
  'approval.granted',
  'approval.rejected',
  'tool.started',
  'tool.completed',
  'provider.started',
  'provider.completed',
  'verification.started',
  'verification.completed',
  'result.unverified',
  'credits.reserved',
  'credits.committed',
  'credits.released',
  // Browser automation (Step 81). A browser run is not an orchestration, but it is the same
  // kind of fact, so it belongs in the same append-only stream rather than a second one.
  'browser.session.created',
  'browser.session.closed',
  'browser.navigation.started',
  'browser.navigation.completed',
  'browser.page.inspected',
  'browser.element.clicked',
  'browser.element.typed',
  'browser.form.filled',
  'browser.page.scrolled',
  'browser.screenshot.captured',
  'browser.action.verified',
  'browser.session.paused',
  'browser.session.resumed',
  'browser.file.downloaded',
  'browser.file.uploaded',
  'browser.policy.refused',
  'browser.action.timed_out',
  'browser.action.failed',
] as const;

export type ActivityEventType = (typeof ACTIVITY_EVENT_TYPES)[number];

const EVENT_TYPE_SET: ReadonlySet<string> = new Set(ACTIVITY_EVENT_TYPES);

export function isActivityEventType(value: string): value is ActivityEventType {
  return EVENT_TYPE_SET.has(value);
}

/**
 * The browser subset of the vocabulary.
 *
 * Browser approvals deliberately reuse `approval.requested`, `approval.granted` and
 * `approval.rejected` with `source: 'browser'` instead of a parallel trio: an approval is one
 * kind of event whether an agent or a page interaction needs it.
 */
export const BROWSER_ACTIVITY_EVENT_TYPES = [
  'browser.session.created',
  'browser.session.closed',
  'browser.navigation.started',
  'browser.navigation.completed',
  'browser.page.inspected',
  'browser.element.clicked',
  'browser.element.typed',
  'browser.form.filled',
  'browser.page.scrolled',
  'browser.screenshot.captured',
  'browser.action.verified',
  'browser.session.paused',
  'browser.session.resumed',
  'browser.file.downloaded',
  'browser.file.uploaded',
  'browser.policy.refused',
  'browser.action.timed_out',
  'browser.action.failed',
] as const satisfies readonly ActivityEventType[];

export function isBrowserActivityEventType(value: string): boolean {
  return (BROWSER_ACTIVITY_EVENT_TYPES as readonly string[]).includes(value);
}

/** One stored activity event, in the shape the database holds. */
export interface ActivityEventRecord {
  readonly id: string;
  readonly ownerRef: string;
  readonly orchestrationId: string;
  readonly correlationId: string;
  readonly sequence: number;
  readonly type: ActivityEventType;
  readonly occurredAt: string;
  readonly taskId: string | null;
  readonly agentId: string | null;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
  readonly metadata: Readonly<Record<string, string | number | boolean>>;
  readonly schemaVersion: string;
}

/** Keys an event may carry. Anything else is dropped before storage. */
export const SAFE_ACTIVITY_KEYS: ReadonlySet<string> = new Set([
  'agent_id',
  'task_id',
  'task_type',
  'status',
  'attempt',
  'max_attempts',
  'tokens_input',
  'tokens_output',
  'credits',
  'provider',
  'model',
  'operation',
  'tool',
  'duration_ms',
  'error_code',
  'error_category',
  'verified',
  'confidence',
  'task_count',
  'agent_count',
  'concurrency',
  'depth',
  'approval_id',
  'reason',
  'instruction_length',
  'instruction_sha256',
  'queue_wait_ms',
  'source',
  'engine_version',
  'contract_version',
  // Browser metadata (Step 81). A host is not a URL: the path and query are dropped, because a
  // query string is where tokens, search terms and account ids travel.
  'session_id',
  'action',
  'risk',
  'host',
  'scheme',
  'path_length',
  'query_present',
  'http_status',
  'element_role',
  'selector_present',
  'field_count',
  'bytes',
  'content_type',
  'file_extension',
  'viewport_width',
  'viewport_height',
]);

const SECRET_SHAPED =
  /(sk-[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}|api[_-]?key\s*[:=]|password\s*[:=]|-----BEGIN [A-Z ]+-----)/i;

export const REDACTED = '[redacted]';

/** Redact one metadata value: scalars only, short, never credential-shaped. */
export function redactActivityValue(value: unknown): string | number | boolean | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean' || typeof value === 'number') return value;
  const text = String(value);
  if (SECRET_SHAPED.test(text)) return REDACTED;
  return text.slice(0, 200);
}

/** Keep allow-listed keys with redacted values. Unknown keys are dropped, not stored. */
export function redactActivityMetadata(
  metadata: Readonly<Record<string, unknown>> | null | undefined,
): Readonly<Record<string, string | number | boolean>> {
  if (!metadata) return {};
  const clean: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(metadata)) {
    if (!SAFE_ACTIVITY_KEYS.has(key)) continue;
    const redacted = redactActivityValue(value);
    if (redacted === null) continue;
    clean[key] = redacted;
  }
  return clean;
}

/**
 * The safe description of where a browser action pointed.
 *
 * Only the host survives, plus the shape of the rest: how long the path was and whether a query
 * string existed. That is enough to read a timeline and useless to anyone hoping to recover a
 * token or a search term from monitoring.
 */
export function browserTargetMetadata(
  url: string | null | undefined,
): Record<string, string | number | boolean> {
  if (typeof url !== 'string' || url.trim() === '') return {};
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return { scheme: 'invalid' };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { scheme: parsed.protocol.replace(':', '') };
  }
  return {
    scheme: parsed.protocol.replace(':', ''),
    host: parsed.hostname.toLowerCase(),
    path_length: parsed.pathname.length,
    query_present: parsed.search !== '',
  };
}

/**
 * Turn the engine's activity into storable records.
 *
 * The event id is derived from the run and the engine's own sequence, so ingesting the same
 * response twice writes each event once: idempotency is a property of the id, not of a
 * dedupe pass.
 */
export function toActivityRecords(input: {
  readonly ownerRef: string;
  readonly orchestrationId: string;
  readonly events: readonly EngineActivityEvent[];
}): readonly ActivityEventRecord[] {
  return input.events
    .filter((event) => isActivityEventType(event.type))
    .map((event) => ({
      id: `${input.orchestrationId}:${event.sequence}`,
      ownerRef: input.ownerRef,
      orchestrationId: input.orchestrationId,
      correlationId: event.correlation_id,
      sequence: event.sequence,
      type: event.type as ActivityEventType,
      occurredAt: event.at,
      taskId: event.task_id ?? null,
      agentId: event.agent_id ?? null,
      durationMs: event.duration_ms ?? null,
      errorCode: event.error_code ?? null,
      metadata: redactActivityMetadata(event.metadata),
      schemaVersion: event.schema_version,
    }))
    .sort((left, right) => left.sequence - right.sequence);
}

/** A lane on the timeline: one task's real span, from its own events. */
export interface TimelineLane {
  readonly taskId: string;
  readonly agentId: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly state: 'running' | 'completed' | 'failed' | 'retried' | 'waiting' | 'unknown';
  readonly retries: number;
  readonly errorCode: string | null;
}

export interface Timeline {
  readonly orchestrationId: string;
  readonly correlationId: string | null;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
  readonly durationMs: number | null;
  readonly lanes: readonly TimelineLane[];
  /** True when at least two lanes overlap in wall clock, so the UI can say so. */
  readonly concurrent: boolean;
  readonly events: readonly ActivityEventRecord[];
}

/**
 * Rebuild the timeline from events.
 *
 * Overlap is computed from real timestamps, not from the order tasks were dispatched: two
 * lanes that share any instant are concurrent, and the UI is told so rather than left to
 * draw a sequential list.
 */
export function buildTimeline(events: readonly ActivityEventRecord[]): Timeline {
  const ordered = [...events].sort((left, right) => left.sequence - right.sequence);
  const orchestration = ordered[0]?.orchestrationId ?? '';
  const lanes = new Map<string, TimelineLane>();

  for (const event of ordered) {
    if (!event.taskId) continue;
    const current = lanes.get(event.taskId) ?? {
      taskId: event.taskId,
      agentId: event.agentId,
      startedAt: null,
      finishedAt: null,
      durationMs: null,
      state: 'unknown' as const,
      retries: 0,
      errorCode: null,
    };
    const next = { ...current } as {
      -readonly [K in keyof TimelineLane]: TimelineLane[K];
    };
    if (event.type === 'agent.started' && next.startedAt === null) {
      next.startedAt = event.occurredAt;
      if (next.state === 'unknown') next.state = 'running';
    }
    if (event.type === 'agent.retried') {
      next.retries += 1;
      next.state = 'retried';
    }
    if (event.type === 'agent.completed') {
      next.finishedAt = event.occurredAt;
      next.durationMs = event.durationMs ?? next.durationMs;
      next.state = 'completed';
    }
    if (event.type === 'agent.failed') {
      next.finishedAt = event.occurredAt;
      next.durationMs = event.durationMs ?? next.durationMs;
      next.state = 'failed';
      next.errorCode = event.errorCode;
    }
    if (event.type === 'dependency.waiting' && next.state === 'unknown') {
      next.state = 'waiting';
    }
    lanes.set(event.taskId, next);
  }

  const orderedLanes = [...lanes.values()].sort((left, right) =>
    (left.startedAt ?? '') < (right.startedAt ?? '') ? -1 : 1,
  );
  const started =
    ordered.find((event) => event.type === 'orchestration.created')?.occurredAt ?? null;
  const finishedAt =
    ordered.find((event) => event.type.startsWith('orchestration.') && event !== ordered[0])
      ?.occurredAt ?? null;

  return {
    orchestrationId: orchestration,
    correlationId: ordered[0]?.correlationId ?? null,
    startedAt: started,
    finishedAt: lastTerminal(ordered)?.occurredAt ?? finishedAt,
    durationMs: durationBetween(started, lastTerminal(ordered)?.occurredAt ?? null),
    lanes: orderedLanes,
    concurrent: hasOverlap(orderedLanes),
    events: ordered,
  };
}

function lastTerminal(events: readonly ActivityEventRecord[]): ActivityEventRecord | undefined {
  return [...events]
    .reverse()
    .find(
      (event) =>
        event.type === 'orchestration.completed' ||
        event.type === 'orchestration.failed' ||
        event.type === 'orchestration.cancelled',
    );
}

function durationBetween(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null;
  const from = Date.parse(start);
  const to = Date.parse(end);
  if (Number.isNaN(from) || Number.isNaN(to) || to < from) return null;
  return to - from;
}

function hasOverlap(lanes: readonly TimelineLane[]): boolean {
  const spans = lanes
    .filter((lane) => lane.startedAt !== null && lane.finishedAt !== null)
    .map((lane) => ({
      start: Date.parse(lane.startedAt as string),
      end: Date.parse(lane.finishedAt as string),
    }))
    .filter((span) => !Number.isNaN(span.start) && !Number.isNaN(span.end))
    .sort((left, right) => left.start - right.start);
  for (let index = 1; index < spans.length; index += 1) {
    if (spans[index]!.start < spans[index - 1]!.end) return true;
  }
  return false;
}

/** How much evidence a metric has. A rate over two runs is not a rate. */
export type MetricAvailability = 'reported' | 'insufficient_data' | 'no_activity';

export interface AgentMetrics {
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
  readonly availability: MetricAvailability;
  /** Why a figure is missing, in words the UI can print. */
  readonly notes: readonly string[];
}

/** Below this many finished executions a rate is reported as insufficient data. */
export const MIN_SAMPLE_FOR_RATE = 3;

/**
 * Per-agent metrics from task records and their events.
 *
 * Durations come from measured `duration_ms` values only. An execution whose duration was
 * never recorded is excluded from the average and counted in the notes, so a mean cannot be
 * quietly dragged down by zeros.
 */
export function computeAgentMetrics(input: {
  readonly agentIds: readonly string[];
  readonly tasks: readonly OrchestrationTaskRecord[];
  readonly events: readonly ActivityEventRecord[];
}): readonly AgentMetrics[] {
  const eventsByTask = new Map<string, ActivityEventRecord[]>();
  for (const event of input.events) {
    if (!event.taskId) continue;
    const list = eventsByTask.get(event.taskId) ?? [];
    list.push(event);
    eventsByTask.set(event.taskId, list);
  }

  return input.agentIds.map((agentId) => {
    const tasks = input.tasks.filter((task) => task.agentId === agentId);
    const finished = tasks.filter(
      (task) => task.status === 'completed' || task.status === 'failed',
    );
    const succeeded = tasks.filter((task) => task.status === 'completed').length;
    const failed = tasks.filter((task) => task.status === 'failed').length;
    const durations: number[] = [];
    let retries = 0;
    let tokensInput = 0;
    let tokensOutput = 0;
    let credits = 0;
    let missingDurations = 0;

    for (const task of tasks) {
      for (const event of eventsByTask.get(task.taskId) ?? []) {
        if (event.type === 'agent.retried') retries += 1;
        if (
          event.durationMs !== null &&
          (event.type === 'agent.completed' || event.type === 'agent.failed')
        ) {
          durations.push(event.durationMs);
        }
        const tokensIn = event.metadata['tokens_input'];
        const tokensOut = event.metadata['tokens_output'];
        const creditValue = event.metadata['credits'];
        if (typeof tokensIn === 'number') tokensInput += tokensIn;
        if (typeof tokensOut === 'number') tokensOutput += tokensOut;
        if (typeof creditValue === 'number') credits += creditValue;
      }
      if (
        (task.status === 'completed' || task.status === 'failed') &&
        !durations.some((value) => Number.isFinite(value))
      ) {
        missingDurations += 1;
      }
    }

    const notes: string[] = [];
    if (tasks.length === 0) notes.push('This agent has not been asked to do anything yet.');
    if (tasks.length > 0 && tasks.length < MIN_SAMPLE_FOR_RATE) {
      notes.push(`Only ${tasks.length} execution(s): a rate over so few is not a rate.`);
    }
    if (missingDurations > 0) {
      notes.push(`${missingDurations} execution(s) have no measured duration.`);
    }

    const availability: MetricAvailability =
      tasks.length === 0
        ? 'no_activity'
        : finished.length < MIN_SAMPLE_FOR_RATE
          ? 'insufficient_data'
          : 'reported';

    return {
      agentId,
      executions: tasks.length,
      succeeded,
      failed,
      successRate: finished.length === 0 ? null : succeeded / finished.length,
      averageDurationMs: durations.length === 0 ? null : Math.round(mean(durations)),
      medianDurationMs: durations.length === 0 ? null : Math.round(median(durations)),
      retries,
      retryRate: tasks.length === 0 ? null : retries / tasks.length,
      tokensInput,
      tokensOutput,
      credits,
      availability,
      notes,
    };
  });
}

function mean(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0) / values.length;
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[middle]!;
  return (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** The overview a dashboard shows. Every field is a count or a measured figure. */
export interface MonitoringOverview {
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

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(['queued', 'running', 'planning', 'assigned']);

export function buildOverview(input: {
  readonly orchestrations: readonly OrchestrationRecord[];
  readonly tasks: readonly OrchestrationTaskRecord[];
}): MonitoringOverview {
  const runs = input.orchestrations;
  const durations = runs
    .map((run) => {
      if (!run.createdAt || !run.finishedAt) return null;
      const value = Date.parse(run.finishedAt) - Date.parse(run.createdAt);
      return Number.isFinite(value) && value >= 0 ? value : null;
    })
    .filter((value): value is number => value !== null);

  const tokensInput = runs.reduce((total, run) => total + (run.usage?.inputTokens ?? 0), 0);
  const tokensOutput = runs.reduce((total, run) => total + (run.usage?.outputTokens ?? 0), 0);
  const credits = runs.reduce((total, run) => total + (run.usage?.credits ?? 0), 0);

  const notes: string[] = [];
  if (durations.length === 0 && runs.length > 0) {
    notes.push('No run has both a start and a finish time, so there is no average duration.');
  }
  if (runs.length > 0 && tokensInput + tokensOutput === 0) {
    notes.push('No token usage has been recorded for these runs.');
  }

  const buckets = new Map<string, { failed: number; total: number }>();
  for (const run of runs) {
    const bucket = (run.createdAt ?? '').slice(0, 10) || 'unknown';
    const entry = buckets.get(bucket) ?? { failed: 0, total: 0 };
    entry.total += 1;
    if (run.status === 'failed') entry.failed += 1;
    buckets.set(bucket, entry);
  }

  return {
    orchestrations: runs.length,
    completed: runs.filter((run) => run.status === 'completed').length,
    failed: runs.filter((run) => run.status === 'failed').length,
    active: runs.filter((run) => ACTIVE_STATUSES.has(run.status)).length,
    cancelled: runs.filter((run) => run.status === 'cancelled').length,
    tasks: input.tasks.length,
    // Task states in this platform are the Step 42 vocabulary: pending is the waiting one.
    tasksPending: input.tasks.filter((task) => task.status === 'pending').length,
    tasksBlocked: input.tasks.filter((task) => task.status === 'running' && task.error !== null)
      .length,
    averageDurationMs: durations.length === 0 ? null : Math.round(mean(durations)),
    tokensInput,
    tokensOutput,
    credits,
    usageSource: tokensInput + tokensOutput + credits > 0 ? 'recorded' : 'none',
    failureTrend: [...buckets.entries()]
      .sort((left, right) => (left[0] < right[0] ? 1 : -1))
      .slice(0, 14)
      .map(([bucket, entry]) => ({ bucket, ...entry })),
    notes,
  };
}

/** Health is a claim about now, so it is derived from evidence, never from registration. */
export type AgentHealthState = 'available' | 'degraded' | 'unavailable' | 'unknown';

export interface AgentHealth {
  readonly agentId: string;
  readonly registered: boolean;
  readonly state: AgentHealthState;
  readonly lastSuccessAt: string | null;
  readonly lastFailureAt: string | null;
  readonly recentFailures: number;
  readonly reason: string;
}

/**
 * Classify one agent.
 *
 * Registered is not healthy: an agent is `unknown` until it has run, `degraded` after repeated
 * recent failures, and `unavailable` when the engine that would run it is not reachable.
 */
export function classifyAgentHealth(input: {
  readonly agentId: string;
  readonly registered: boolean;
  readonly engineReachable: boolean;
  readonly tasks: readonly OrchestrationTaskRecord[];
  readonly recentWindow?: number;
}): AgentHealth {
  const window = input.recentWindow ?? 10;
  const finished = input.tasks
    .filter((task) => task.status === 'completed' || task.status === 'failed')
    .slice(-window);
  const failures = finished.filter((task) => task.status === 'failed').length;
  const successes = finished.filter((task) => task.status === 'completed');
  const lastSuccessAt = successes.at(-1)?.updatedAt ?? null;
  const lastFailure = [...finished].reverse().find((task) => task.status === 'failed');
  const lastFailureAt = lastFailure?.updatedAt ?? null;

  if (!input.registered) {
    return {
      agentId: input.agentId,
      registered: false,
      state: 'unavailable',
      lastSuccessAt,
      lastFailureAt,
      recentFailures: failures,
      reason: 'This agent is not in the engine registry.',
    };
  }
  if (!input.engineReachable) {
    return {
      agentId: input.agentId,
      registered: true,
      state: 'unavailable',
      lastSuccessAt,
      lastFailureAt,
      recentFailures: failures,
      reason: 'The AI engine is not reachable, so this agent cannot run.',
    };
  }
  if (finished.length === 0) {
    return {
      agentId: input.agentId,
      registered: true,
      state: 'unknown',
      lastSuccessAt,
      lastFailureAt,
      recentFailures: 0,
      reason: 'Registered, but it has not run yet: there is no evidence either way.',
    };
  }
  if (failures >= Math.ceil(finished.length / 2)) {
    return {
      agentId: input.agentId,
      registered: true,
      state: 'degraded',
      lastSuccessAt,
      lastFailureAt,
      recentFailures: failures,
      reason: `${failures} of its last ${finished.length} executions failed.`,
    };
  }
  return {
    agentId: input.agentId,
    registered: true,
    state: 'available',
    lastSuccessAt,
    lastFailureAt,
    recentFailures: failures,
    reason: `${successes.length} of its last ${finished.length} executions succeeded.`,
  };
}
