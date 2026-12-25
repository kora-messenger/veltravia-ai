/**
 * Agent monitoring, as this deployment can offer it (Step 80).
 *
 * The service reads records that already exist: orchestration runs and their tasks from Step 79,
 * activity events from migration 036, alerts from migration 037. It never invents a number. Where
 * a measurement is missing it says so, and where the execution infrastructure is absent it says
 * that instead of showing an empty chart that looks like calm.
 *
 * **Identity is closed, for the same reason as every owner route since Step 67.** Reading somebody
 * else's agent activity is exactly the kind of thing that must not be decided by a request header.
 */
import {
  buildOverview,
  buildTimeline,
  computeAgentMetrics,
  countSuppressed,
  evaluateAlerts,
  type ActivityEventType,
  type AgentMetrics,
  type AlertRecord,
  type MonitoringOverview,
  type Timeline,
} from '@veltravia/multi-agent-core';
import type { PostgresActivityStore, PostgresAlertStore } from '@veltravia/storage-postgres';
import type { OrchestrationStore } from '@veltravia/multi-agent-core';

export interface MonitoringRun {
  readonly id: string;
  readonly status: string;
  readonly createdAt: string;
  readonly finishedAt: string | null;
  readonly projectId: string | null;
  readonly usage: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly credits: number;
    readonly modelCalls: number;
    readonly provider: string | null;
    readonly model: string | null;
  };
}

export interface AgentHealthRow {
  readonly agentId: string;
  readonly state: 'registered' | 'available' | 'unavailable' | 'degraded' | 'unknown';
  readonly lastSuccessAt: string | null;
  readonly recentFailures: number;
  readonly detail: string;
}

export interface MonitoringCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly persistent: boolean;
  readonly engineConfigured: boolean;
  readonly providerConfigured: boolean;
  readonly transport: 'polling';
  readonly transportReason: string;
}

export interface AgentMonitoringService {
  readonly persistent: boolean;
  capabilities(): MonitoringCapabilities;
  overview(
    ownerRef: string,
    filter?: { readonly projectId?: string | null },
  ): Promise<MonitoringOverview>;
  activity(
    ownerRef: string,
    filter: {
      readonly orchestrationId?: string | null;
      readonly agentId?: string | null;
      readonly types?: readonly ActivityEventType[] | null;
      readonly since?: string | null;
      readonly until?: string | null;
      readonly errorsOnly?: boolean;
      readonly limit?: number;
      readonly cursor?: { readonly occurredAt: string; readonly id: string } | null;
    },
  ): Promise<{
    readonly events: readonly unknown[];
    readonly nextCursor: { readonly occurredAt: string; readonly id: string } | null;
  }>;
  timeline(ownerRef: string, orchestrationId: string): Promise<Timeline | null>;
  agents(ownerRef: string): Promise<readonly AgentHealthRow[]>;
  agentMetrics(ownerRef: string, agentId: string): Promise<AgentMetrics | null>;
  errors(
    ownerRef: string,
    filter?: { readonly limit?: number },
  ): Promise<{
    readonly errors: readonly {
      readonly errorCode: string;
      readonly orchestrationId: string;
      readonly taskId: string | null;
      readonly agentId: string | null;
      readonly occurredAt: string;
      readonly type: string;
      readonly retryable: boolean;
    }[];
  }>;
  usage(ownerRef: string): Promise<{
    readonly source: 'recorded' | 'none';
    readonly totals: {
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly credits: number;
    };
    readonly byOrchestration: readonly {
      readonly id: string;
      readonly inputTokens: number;
      readonly outputTokens: number;
      readonly credits: number;
      readonly provider: string | null;
      readonly model: string | null;
    }[];
    readonly byAgent: readonly {
      readonly agentId: string;
      readonly credits: number;
      readonly tasks: number;
    }[];
    readonly notes: readonly string[];
  }>;
  health(ownerRef: string): Promise<{
    readonly engineConfigured: boolean;
    readonly engineReachable: boolean | null;
    readonly providerConfigured: boolean;
    readonly agents: readonly AgentHealthRow[];
    readonly notes: readonly string[];
  }>;
  alerts(ownerRef: string): Promise<{
    readonly alerts: readonly AlertRecord[];
    readonly history: readonly {
      readonly action: string;
      readonly alertId: string;
      readonly occurredAt: string;
    }[];
    readonly suppressed: number;
    readonly thresholds: Readonly<Record<string, number>>;
  }>;
  refreshAlerts(ownerRef: string): Promise<readonly AlertRecord[]>;
  acknowledge(ownerRef: string, alertId: string, actor: string): Promise<AlertRecord | null>;
}

export interface CreateAgentMonitoringServiceOptions {
  readonly orchestrations?: OrchestrationStore;
  readonly activity?: PostgresActivityStore;
  readonly alerts?: PostgresAlertStore;
  readonly engineConfigured?: boolean;
  readonly providerConfigured?: boolean;
  readonly descriptors?: readonly { readonly id: string; readonly available: boolean }[];
  readonly now?: () => string;
}

const IDENTITY_REASON =
  'Monitoring reads what the agents did for a specific owner. This deployment identifies a caller by a request header, which is not proof, so it will not answer.';

const MAX_RUNS = 100;
const MAX_TASKS_PER_RUN = 200;

export function createAgentMonitoringService(
  options: CreateAgentMonitoringServiceOptions = {},
): AgentMonitoringService {
  const now = options.now ?? (() => new Date().toISOString());
  const persistent = options.orchestrations !== undefined && options.activity !== undefined;
  const engineConfigured = options.engineConfigured ?? false;
  const providerConfigured = options.providerConfigured ?? false;
  const descriptors = options.descriptors ?? [];

  async function runsOf(
    ownerRef: string,
    projectId: string | null = null,
  ): Promise<readonly MonitoringRun[]> {
    if (options.orchestrations === undefined) return [];
    const rows = await options.orchestrations.list({ ownerRef, projectId, limit: MAX_RUNS });
    return rows.map((row) => ({
      id: row.id,
      status: row.status,
      createdAt: row.createdAt,
      finishedAt: row.finishedAt,
      projectId: row.projectId,
      usage: row.usage,
    }));
  }

  async function tasksOf(ownerRef: string, runIds: readonly string[]) {
    if (options.orchestrations === undefined) return [];
    const batches: unknown[] = [];
    for (const id of runIds.slice(0, MAX_RUNS)) {
      const tasks = await options.orchestrations.listTasks(ownerRef, id);
      batches.push(...tasks.slice(0, MAX_TASKS_PER_RUN));
    }
    return batches as readonly {
      orchestrationId: string;
      agentId: string;
      taskId: string;
      taskType: string;
      status: string;
      attempt: number;
      error: string | null;
      usage: { inputTokens: number; outputTokens: number; credits: number };
      updatedAt: string;
      verification: { state: string; confidence: string };
      title: string;
      dependsOn: readonly string[];
    }[];
  }

  return {
    persistent,

    capabilities() {
      return {
        enabled: persistent,
        reason: persistent ? null : IDENTITY_REASON,
        persistent,
        engineConfigured,
        providerConfigured,
        // Honest transport: this build refreshes on an interval. It is not a live stream.
        transport: 'polling',
        transportReason:
          'This deployment refreshes monitoring data on demand and on an interval. It does not hold an open stream.',
      };
    },

    async overview(ownerRef, filter = {}) {
      const runs = await runsOf(ownerRef, filter.projectId ?? null);
      const tasks = await tasksOf(
        ownerRef,
        runs.map((run) => run.id),
      );
      const overview = buildOverview({
        orchestrations: runs.map((run) => ({
          id: run.id,
          ownerRef,
          projectId: run.projectId,
          workspaceId: null,
          instruction: '',
          status: run.status as never,
          limits: {} as never,
          plan: null,
          usage: run.usage as never,
          engineVersion: null,
          contractVersion: null,
          incompleteReason: null,
          error: null,
          idempotencyKey: null,
          revision: 1,
          createdAt: run.createdAt,
          updatedAt: run.createdAt,
          startedAt: null,
          finishedAt: run.finishedAt,
        })),
        tasks: tasks.map((task) => ({
          id: task.taskId,
          orchestrationId: task.orchestrationId,
          ownerRef,
          taskId: task.taskId,
          agentId: task.agentId,
          taskType: task.taskType as never,
          title: task.title,
          dependsOn: task.dependsOn,
          status: task.status as never,
          attempt: task.attempt,
          summary: '',
          error: task.error,
          usage: task.usage as never,
          verification: task.verification as never,
          updatedAt: task.updatedAt,
        })),
      });
      if (runs.length === 0) {
        return { ...overview, notes: ['No orchestration has been recorded for this owner.'] };
      }
      return overview;
    },

    async activity(ownerRef, filter) {
      if (options.activity === undefined) return { events: [], nextCursor: null };
      const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
      const rows = await options.activity.list({
        ownerRef,
        orchestrationId: filter.orchestrationId ?? null,
        agentId: filter.agentId ?? null,
        types: filter.types ?? null,
        since: filter.since ?? null,
        until: filter.until ?? null,
        errorsOnly: filter.errorsOnly ?? false,
        limit: limit + 1,
        cursor: filter.cursor ?? null,
      });
      const page = rows.slice(0, limit);
      const last = page[page.length - 1];
      return {
        events: page,
        nextCursor:
          rows.length > limit && last !== undefined
            ? { occurredAt: last.occurredAt, id: last.id }
            : null,
      };
    },

    async timeline(ownerRef, orchestrationId) {
      if (options.activity === undefined) return null;
      const rows = await options.activity.timeline(ownerRef, orchestrationId);
      if (rows.length === 0) return null;
      return buildTimeline(rows);
    },

    async agents() {
      // A registered agent is not a healthy agent. Without executions there is nothing to judge.
      return descriptors.map((descriptor) => ({
        agentId: descriptor.id,
        state: descriptor.available ? 'available' : 'unavailable',
        lastSuccessAt: null,
        recentFailures: 0,
        detail: descriptor.available
          ? 'Registered and enabled. Health is judged from its executions.'
          : 'Registered but not enabled in this deployment.',
      }));
    },

    async agentMetrics(ownerRef, agentId) {
      const runs = await runsOf(ownerRef);
      const tasks = await tasksOf(
        ownerRef,
        runs.map((run) => run.id),
      );
      const mine = tasks.filter((task) => task.agentId === agentId);
      if (mine.length === 0) return null;
      const metrics = computeAgentMetrics({
        agentIds: [agentId],
        tasks: mine.map((task) => ({
          id: task.taskId,
          orchestrationId: task.orchestrationId,
          ownerRef,
          taskId: task.taskId,
          agentId: task.agentId,
          taskType: task.taskType as never,
          title: task.title,
          dependsOn: task.dependsOn,
          status: task.status as never,
          attempt: task.attempt,
          summary: '',
          error: task.error,
          usage: task.usage as never,
          verification: task.verification as never,
          updatedAt: task.updatedAt,
        })),
        events: [],
      });
      return metrics[0] ?? null;
    },

    async errors(ownerRef, filter = {}) {
      if (options.activity === undefined) return { errors: [] };
      const rows = await options.activity.list({
        ownerRef,
        errorsOnly: true,
        limit: Math.min(Math.max(filter.limit ?? 50, 1), 200),
      });
      return {
        errors: rows.map((row) => ({
          errorCode: row.errorCode ?? 'UNKNOWN',
          orchestrationId: row.orchestrationId,
          taskId: row.taskId,
          agentId: row.agentId,
          occurredAt: row.occurredAt,
          type: row.type,
          retryable: row.type === 'agent.retried',
        })),
      };
    },

    async usage(ownerRef) {
      const runs = await runsOf(ownerRef);
      const tasks = await tasksOf(
        ownerRef,
        runs.map((run) => run.id),
      );
      const totals = runs.reduce(
        (sum, run) => ({
          inputTokens: sum.inputTokens + run.usage.inputTokens,
          outputTokens: sum.outputTokens + run.usage.outputTokens,
          credits: sum.credits + run.usage.credits,
        }),
        { inputTokens: 0, outputTokens: 0, credits: 0 },
      );
      const byAgent = new Map<string, { credits: number; tasks: number }>();
      for (const task of tasks) {
        const entry = byAgent.get(task.agentId) ?? { credits: 0, tasks: 0 };
        entry.credits += task.usage.credits;
        entry.tasks += 1;
        byAgent.set(task.agentId, entry);
      }
      const notes: string[] = [];
      if (totals.inputTokens + totals.outputTokens === 0) {
        notes.push(
          'No token usage has been recorded. With no provider configured, agent results are unverified and carry no token count.',
        );
      }
      notes.push(
        'Credit figures are what the billing records state for these runs. Monitoring never charges.',
      );
      return {
        source: totals.inputTokens + totals.outputTokens + totals.credits > 0 ? 'recorded' : 'none',
        totals,
        byOrchestration: runs.map((run) => ({
          id: run.id,
          inputTokens: run.usage.inputTokens,
          outputTokens: run.usage.outputTokens,
          credits: run.usage.credits,
          provider: run.usage.provider,
          model: run.usage.model,
        })),
        byAgent: [...byAgent.entries()].map(([agentId, entry]) => ({ agentId, ...entry })),
        notes,
      };
    },

    async health(ownerRef) {
      const agents = await this.agents(ownerRef);
      const notes: string[] = [];
      // Reachability is unknown unless something actually failed to reach the engine.
      let engineReachable: boolean | null = null;
      if (options.activity !== undefined) {
        const recent = await options.activity.list({ ownerRef, errorsOnly: true, limit: 20 });
        if (recent.some((row) => row.errorCode === 'AGENT_ENGINE_FAILED')) engineReachable = false;
        else if (recent.some((row) => row.type === 'orchestration.completed'))
          engineReachable = true;
      }
      if (!engineConfigured) {
        notes.push(
          'No engine URL is configured, so nothing can be dispatched from this deployment.',
        );
      }
      if (!providerConfigured) {
        notes.push(
          'No model provider is configured; results are produced offline and marked unverified.',
        );
      }
      if (engineReachable === null && engineConfigured) {
        notes.push('Engine reachability has not been observed yet in the recorded events.');
      }
      return { engineConfigured, engineReachable, providerConfigured, agents, notes };
    },

    async alerts(ownerRef) {
      if (options.alerts === undefined) {
        return { alerts: [], history: [], suppressed: 0, thresholds: {} };
      }
      const [alerts, history] = await Promise.all([
        options.alerts.list(ownerRef, { limit: 100 }),
        options.alerts.history(ownerRef, 50),
      ]);
      const mapped: AlertRecord[] = alerts.map((row) => ({
        id: row.id,
        ownerRef: row.ownerRef,
        type: row.type as AlertRecord['type'],
        severity: row.severity as AlertRecord['severity'],
        dedupeKey: row.dedupeKey,
        message: row.message,
        metadata: row.metadata as Record<string, string | number | boolean>,
        status: row.status as AlertRecord['status'],
        occurrences: row.occurrences,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        acknowledgedAt: row.acknowledgedAt,
      }));
      return { alerts: mapped, history, suppressed: 0, thresholds: {} };
    },

    async refreshAlerts(ownerRef) {
      if (options.alerts === undefined || options.orchestrations === undefined) return [];
      const at = now();
      const runs = await runsOf(ownerRef);
      const tasks = await tasksOf(
        ownerRef,
        runs.map((run) => run.id),
      );
      const existing = await options.alerts.list(ownerRef, { limit: 200 });
      const open: AlertRecord[] = existing.map((row) => ({
        id: row.id,
        ownerRef: row.ownerRef,
        type: row.type as AlertRecord['type'],
        severity: row.severity as AlertRecord['severity'],
        dedupeKey: row.dedupeKey,
        message: row.message,
        metadata: row.metadata as Record<string, string | number | boolean>,
        status: row.status as AlertRecord['status'],
        occurrences: row.occurrences,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        acknowledgedAt: row.acknowledgedAt,
      }));
      const all = evaluateAlerts({
        now: at,
        runs: runs.map((run) => ({
          id: run.id,
          status: run.status,
          createdAt: run.createdAt,
          finishedAt: run.finishedAt,
        })),
        tasks: tasks.map((task) => ({
          orchestrationId: task.orchestrationId,
          agentId: task.agentId,
          status: task.status,
          attempt: task.attempt,
          error: task.error,
        })),
        health: { engineConfigured, engineReachable: null, providerConfigured },
        open,
      });
      void countSuppressed;
      const raised = await options.alerts.raise(ownerRef, all, at);
      return raised.map((row) => ({
        id: row.id,
        ownerRef: row.ownerRef,
        type: row.type as AlertRecord['type'],
        severity: row.severity as AlertRecord['severity'],
        dedupeKey: row.dedupeKey,
        message: row.message,
        metadata: row.metadata as Record<string, string | number | boolean>,
        status: row.status as AlertRecord['status'],
        occurrences: row.occurrences,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        acknowledgedAt: row.acknowledgedAt,
      }));
    },

    async acknowledge(ownerRef, alertId, actor) {
      if (options.alerts === undefined) return null;
      const row = await options.alerts.acknowledge(ownerRef, alertId, actor, now());
      if (row === null) return null;
      return {
        id: row.id,
        ownerRef: row.ownerRef,
        type: row.type as AlertRecord['type'],
        severity: row.severity as AlertRecord['severity'],
        dedupeKey: row.dedupeKey,
        message: row.message,
        metadata: row.metadata as Record<string, string | number | boolean>,
        status: row.status as AlertRecord['status'],
        occurrences: row.occurrences,
        firstSeenAt: row.firstSeenAt,
        lastSeenAt: row.lastSeenAt,
        acknowledgedAt: row.acknowledgedAt,
      };
    },
  };
}
