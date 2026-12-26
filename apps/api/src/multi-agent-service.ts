/**
 * Multi-agent orchestration, as this deployment can offer it (Step 79).
 *
 * Same posture as every subsystem since Step 67, for the same reason: this is the layer that
 * decides who may delegate work, what an agent may touch and whose credits are spent, and a
 * caller today is whoever an `x-veltravia-owner-ref` header says. So no identity provider is
 * passed here, and every owner-facing route refuses with `AGENT_IDENTITY_UNAVAILABLE` before
 * reading or spending anything.
 *
 * What is real and tested underneath: the orchestration record and its task rows, the
 * delegation graph and its limits, capability-based tool authorization with approvals,
 * contract validation in both directions, the bridge to the Python engine, truthful status
 * reporting, usage aggregation and a credit hold taken before the engine is called.
 */

import { randomUUID } from 'node:crypto';

import {
  DEFAULT_ORCHESTRATION_LIMITS,
  EngineUnavailable,
  clampLimits,
  createEngineClient,
  engineSettingsFromEnv,
  headline,
  reportOutcome,
  type AgentDescriptor,
  type AgentTool,
  type EngineClient,
  type EngineOutcome,
  type EngineRequestInput,
  type OrchestrationLimits,
  type OrchestrationRecord,
  type OrchestrationStore,
  type OrchestrationTaskRecord,
  type UsageReport,
} from '@veltravia/multi-agent-core';

export interface AgentIdentityPort {
  /** Resolves the owner from proof the server trusts, or returns null. */
  ownerFrom(proof: unknown): Promise<string | null>;
}

export function trustedAgentIdentity(owners: readonly string[]): AgentIdentityPort {
  const allowed = new Set(owners);
  return {
    async ownerFrom(proof) {
      return typeof proof === 'string' && allowed.has(proof) ? proof : null;
    },
  };
}

export function unavailableAgentIdentity(): AgentIdentityPort {
  return {
    async ownerFrom() {
      return null;
    },
  };
}

/** Credits, through the existing wallet rather than a second ledger. */
export interface OrchestrationBillingPort {
  reserve(input: {
    ownerRef: string;
    projectId: string | null;
    credits: number;
    operationKey: string;
  }): Promise<string>;
  settle(input: {
    ownerRef: string;
    holdId: string;
    credits: number;
    operationKey: string;
  }): Promise<void>;
  release(input: { ownerRef: string; holdId: string; reason: string }): Promise<void>;
}

export interface MultiAgentCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly persistent: boolean;
  readonly engineConfigured: boolean;
  readonly billingConnected: boolean;
  readonly contractVersion: string;
  readonly agents: readonly AgentDescriptor[];
  readonly limits: OrchestrationLimits;
}

export interface SubmitInput {
  readonly instruction: string;
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly allowedTools?: readonly AgentTool[];
  readonly requestedAgents?: readonly string[];
  readonly limits?: Partial<OrchestrationLimits>;
  readonly idempotencyKey?: string | null;
  readonly context?: {
    readonly taskContext?: Readonly<Record<string, string>>;
    readonly projectContext?: Readonly<Record<string, string>>;
    readonly shared?: Readonly<Record<string, string>>;
    readonly private?: Readonly<Record<string, string>>;
    readonly memoryBlock?: string;
  };
}

export interface SubmitResult {
  readonly orchestration: OrchestrationRecord;
  readonly tasks: readonly OrchestrationTaskRecord[];
  readonly headline: string;
  readonly delegated: boolean;
}

export interface MultiAgentService {
  readonly persistent: boolean;
  readonly engineConfigured: boolean;
  capabilities(): Promise<MultiAgentCapabilities>;
  submit(ownerRef: string, input: SubmitInput): Promise<SubmitResult>;
  list(
    ownerRef: string,
    filter?: { projectId?: string | null; limit?: number },
  ): Promise<readonly OrchestrationRecord[]>;
  get(
    ownerRef: string,
    id: string,
  ): Promise<{
    orchestration: OrchestrationRecord;
    tasks: readonly OrchestrationTaskRecord[];
  } | null>;
  events(
    ownerRef: string,
    id: string,
  ): Promise<
    readonly { kind: string; detail: Readonly<Record<string, unknown>>; occurredAt: string }[]
  >;
  cancel(ownerRef: string, id: string): Promise<OrchestrationRecord | null>;
  descriptors(): readonly AgentDescriptor[];
}

export interface CreateMultiAgentServiceOptions {
  readonly store?: OrchestrationStore;
  readonly engine?: EngineClient;
  readonly billing?: OrchestrationBillingPort;
  readonly now?: () => string;
  readonly newId?: (prefix: string) => string;
}

const AGENT_DESCRIPTORS: readonly AgentDescriptor[] = [
  ['primary', 'Primary Agent', ['general'], ['documents.read', 'project.read']],
  ['research', 'Research Agent', ['research'], ['documents.read', 'project.read']],
  [
    'browser',
    'Browser Agent',
    ['browser'],
    ['browser.read', 'browser.act', 'browser.screenshot', 'browser.download', 'browser.upload'],
  ],
  ['coding', 'Coding Agent', ['coding'], ['project.read', 'project.write', 'tests.run']],
  ['testing', 'Testing Agent', ['testing'], ['project.read', 'tests.run']],
  ['data_analysis', 'Data Analysis Agent', ['data_analysis'], ['documents.read', 'project.read']],
  ['writing', 'Writing Agent', ['writing'], ['documents.read', 'project.read']],
  ['planning', 'Planning Agent', ['planning'], ['project.read']],
  ['security', 'Security Agent', ['security'], ['project.read', 'documents.read']],
  ['review', 'Review Agent', ['review'], ['project.read', 'documents.read']],
].map(([id, name, taskTypes, tools]) => ({
  id: id as string,
  name: name as string,
  version: '1.0.0',
  taskTypes: taskTypes as AgentDescriptor['taskTypes'],
  tools: tools as readonly AgentTool[],
  contextAccess:
    id === 'primary' ? ('task_project_and_memory' as const) : ('task_and_project' as const),
  maxTokens: 8_000,
  timeoutSeconds: 240,
  available: true,
}));

const ZERO_USAGE: UsageReport = {
  inputTokens: 0,
  outputTokens: 0,
  credits: 0,
  modelCalls: 0,
  provider: null,
  model: null,
};

export function createMultiAgentService(
  options: CreateMultiAgentServiceOptions = {},
): MultiAgentService {
  const engine = options.engine ?? createEngineClient(engineSettingsFromEnv());
  const now = options.now ?? (() => new Date().toISOString());
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${randomUUID()}`);
  // With no store there is nowhere to put a run, so nothing is offered rather than pretending.
  const store = options.store;

  return {
    persistent: store !== undefined,
    engineConfigured: engine.configured,
    descriptors() {
      return AGENT_DESCRIPTORS;
    },
    async capabilities() {
      return {
        enabled: false,
        reason:
          'Delegating work needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.',
        persistent: store !== undefined,
        engineConfigured: engine.configured,
        billingConnected: options.billing !== undefined,
        contractVersion: '1.0',
        agents: AGENT_DESCRIPTORS,
        limits: DEFAULT_ORCHESTRATION_LIMITS,
      };
    },

    async submit(ownerRef, input) {
      if (store === undefined) {
        throw new EngineUnavailable(
          'AGENT_ENGINE_NOT_CONFIGURED',
          'This deployment has no orchestration store, so a run could not be recorded.',
        );
      }
      const at = now();
      const limits = clampLimits(input.limits ?? {});
      const record = await store.create({
        id: newId('orch'),
        ownerRef,
        projectId: input.projectId ?? null,
        workspaceId: input.workspaceId ?? null,
        instruction: input.instruction,
        status: 'queued',
        limits,
        plan: null,
        usage: ZERO_USAGE,
        engineVersion: null,
        contractVersion: null,
        incompleteReason: null,
        error: null,
        idempotencyKey: input.idempotencyKey ?? null,
        revision: 1,
        createdAt: at,
        updatedAt: at,
        startedAt: null,
        finishedAt: null,
      });
      if (record.status !== 'queued') {
        // A repeated submission returns the run that already exists, with its tasks.
        return {
          orchestration: record,
          tasks: await store.listTasks(ownerRef, record.id),
          headline: 'This request was already submitted; here is the run it produced.',
          delegated: false,
        };
      }
      await store.appendEvent({
        id: newId('orch_evt'),
        ownerRef,
        orchestrationId: record.id,
        kind: 'submitted',
        detail: { instructionLength: input.instruction.length },
        occurredAt: at,
      });

      // The hold comes before the engine call: a run that cannot be paid for is not started.
      let holdId: string | null = null;
      if (options.billing !== undefined && limits.maxCredits > 0) {
        try {
          holdId = await options.billing.reserve({
            ownerRef,
            projectId: record.projectId,
            credits: limits.maxCredits,
            operationKey: record.id,
          });
        } catch (error) {
          const message = error instanceof Error ? error.message : 'the credit hold was refused';
          const failed = await store.patch(ownerRef, record.id, record.revision, {
            status: 'failed',
            error: { code: 'AGENT_CREDITS_UNAVAILABLE', message },
            updatedAt: now(),
            finishedAt: now(),
            incompleteReason: 'No credit hold could be taken, so no agent was dispatched.',
          });
          return {
            orchestration: failed ?? record,
            tasks: [],
            headline: 'The run could not start because no credit hold could be taken.',
            delegated: false,
          };
        }
      }

      const running = await store.patch(ownerRef, record.id, record.revision, {
        status: 'running',
        startedAt: now(),
        updatedAt: now(),
      });
      const active = running ?? record;
      const request: EngineRequestInput = {
        requestId: active.id,
        ownerRef,
        projectId: active.projectId,
        workspaceId: active.workspaceId,
        instruction: input.instruction,
        allowedTools: input.allowedTools ?? ['project.read', 'documents.read'],
        requestedAgents: input.requestedAgents ?? [],
        limits,
        now: at,
        context: {
          taskContext: input.context?.taskContext ?? {},
          projectContext: input.context?.projectContext ?? {},
          shared: input.context?.shared ?? {},
          private: input.context?.private ?? {},
          memoryBlock: input.context?.memoryBlock ?? '',
        },
      };

      let outcome: EngineOutcome | null = null;
      let failure: { code: string; message: string } | null = null;
      try {
        outcome = await engine.orchestrate(request);
      } catch (error) {
        failure =
          error instanceof EngineUnavailable
            ? { code: error.code, message: error.message }
            : {
                code: 'AGENT_ENGINE_FAILED',
                message: error instanceof Error ? error.message : 'the engine call failed',
              };
      }

      if (holdId !== null && options.billing !== undefined) {
        try {
          if (outcome === null) {
            await options.billing.release({
              ownerRef,
              holdId,
              reason: 'the orchestration did not run',
            });
          } else {
            await options.billing.settle({
              ownerRef,
              holdId,
              credits: Math.min(outcome.usage.credits, limits.maxCredits),
              operationKey: active.id,
            });
          }
        } catch {
          // A settlement failure must not turn a finished run into a failed one; it is the
          // wallet's business and it keeps its own hold until it expires.
        }
      }

      if (outcome === null || failure !== null) {
        const finishedAt = now();
        const failed = await store.patch(ownerRef, active.id, active.revision, {
          status: failure?.code === 'AGENT_ENGINE_NOT_CONFIGURED' ? 'engine_unavailable' : 'failed',
          error: failure ?? {
            code: 'AGENT_ENGINE_FAILED',
            message: 'the engine produced no result',
          },
          updatedAt: finishedAt,
          finishedAt,
          incompleteReason: 'No agent was dispatched, so nothing was delegated.',
        });
        await store.appendEvent({
          id: newId('orch_evt'),
          ownerRef,
          orchestrationId: active.id,
          kind: 'engine_failed',
          detail: { code: failure?.code ?? 'AGENT_ENGINE_FAILED' },
          occurredAt: finishedAt,
        });
        return {
          orchestration: failed ?? active,
          tasks: [],
          headline: 'The engine is unavailable, so no agent was dispatched.',
          delegated: false,
        };
      }

      const report = reportOutcome(outcome);
      const tasks: OrchestrationTaskRecord[] = outcome.results.map((result) => ({
        id: newId('orch_task'),
        orchestrationId: active.id,
        ownerRef,
        taskId: result.taskId,
        agentId: result.agentId,
        taskType:
          outcome.plan.tasks.find((task) => task.id === result.taskId)?.taskType ?? 'general',
        title: outcome.plan.tasks.find((task) => task.id === result.taskId)?.title ?? result.taskId,
        dependsOn: outcome.plan.tasks.find((task) => task.id === result.taskId)?.dependsOn ?? [],
        status: result.status,
        attempt: result.attempts,
        summary: result.summary,
        error: result.error,
        usage: result.usage,
        verification: {
          state: result.verification.state,
          confidence: result.verification.confidence,
        },
        updatedAt: now(),
      }));
      await store.replaceTasks(ownerRef, active.id, tasks);

      const finishedAt = now();
      const settled = await store.patch(ownerRef, active.id, active.revision, {
        status: report.status,
        plan: outcome.plan,
        usage: report.usage,
        engineVersion: outcome.engineVersion,
        contractVersion: outcome.contractVersion,
        incompleteReason: report.incompleteReason,
        updatedAt: finishedAt,
        finishedAt,
      });
      await store.appendEvent({
        id: newId('orch_evt'),
        ownerRef,
        orchestrationId: active.id,
        kind: 'finished',
        detail: {
          status: report.status,
          tasks: tasks.length,
          agents: outcome.plan.agentIds.length,
          credits: report.usage.credits,
        },
        occurredAt: finishedAt,
      });
      return {
        orchestration: settled ?? active,
        tasks,
        headline: headline(report, outcome),
        delegated: !outcome.plan.primaryHandles,
      };
    },

    async list(ownerRef, filter = {}) {
      if (store === undefined) return [];
      return store.list({
        ownerRef,
        ...(filter.projectId === undefined ? {} : { projectId: filter.projectId }),
        limit: filter.limit ?? 50,
      });
    },

    async get(ownerRef, id) {
      if (store === undefined) return null;
      const orchestration = await store.get(ownerRef, id);
      if (orchestration === null) return null;
      return { orchestration, tasks: await store.listTasks(ownerRef, id) };
    },

    async events(ownerRef, id) {
      if (store === undefined) return [];
      const events = await store.listEvents(ownerRef, id, 200);
      return events.map((event) => ({
        kind: event.kind,
        detail: event.detail,
        occurredAt: event.occurredAt,
      }));
    },

    async cancel(ownerRef, id) {
      if (store === undefined) return null;
      const current = await store.get(ownerRef, id);
      if (current === null) return null;
      if (current.status !== 'queued' && current.status !== 'running') return current;
      const at = now();
      const cancelled = await store.patch(ownerRef, id, current.revision, {
        status: 'cancelled',
        updatedAt: at,
        finishedAt: at,
        incompleteReason: 'Cancelled before it finished.',
      });
      await store.appendEvent({
        id: newId('orch_evt'),
        ownerRef,
        orchestrationId: id,
        kind: 'cancelled',
        detail: {},
        occurredAt: at,
      });
      return cancelled;
    },
  };
}
