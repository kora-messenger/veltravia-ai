/**
 * What an orchestration looks like once it is stored (Step 79).
 *
 * The engine is stateless: it answers one request and forgets it. Durability is this
 * platform's job, so the record here is the truth about a run: what was planned, which agents
 * were dispatched, what each returned, what it cost, and how it ended. The port is declared in
 * this package so the API and the PostgreSQL store agree on one shape.
 */

import type {
  OrchestrationLimits,
  OrchestrationPlan,
  OrchestrationStatus,
  TaskStatus,
  TaskType,
  UsageReport,
  VerificationState,
} from './types.js';

export interface OrchestrationRecord {
  readonly id: string;
  readonly ownerRef: string;
  readonly projectId: string | null;
  readonly workspaceId: string | null;
  readonly instruction: string;
  readonly status: OrchestrationStatus;
  readonly limits: OrchestrationLimits;
  readonly plan: OrchestrationPlan | null;
  readonly usage: UsageReport;
  readonly engineVersion: string | null;
  readonly contractVersion: string | null;
  readonly incompleteReason: string | null;
  readonly error: { readonly code: string; readonly message: string } | null;
  readonly idempotencyKey: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly startedAt: string | null;
  readonly finishedAt: string | null;
}

export interface OrchestrationTaskRecord {
  readonly id: string;
  readonly orchestrationId: string;
  readonly ownerRef: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly taskType: TaskType;
  readonly title: string;
  readonly dependsOn: readonly string[];
  readonly status: TaskStatus;
  readonly attempt: number;
  readonly summary: string;
  readonly error: string | null;
  readonly usage: UsageReport;
  readonly verification: { readonly state: VerificationState; readonly confidence: string };
  readonly updatedAt: string;
}

export interface OrchestrationEventRecord {
  readonly id: string;
  readonly ownerRef: string;
  readonly orchestrationId: string;
  readonly kind: string;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

export interface OrchestrationListFilter {
  readonly ownerRef: string;
  readonly projectId?: string | null;
  readonly status?: readonly OrchestrationStatus[];
  readonly limit?: number;
}

export interface OrchestrationStore {
  /** Insert once per (owner, idempotency key): a retried request returns the first run. */
  create(record: OrchestrationRecord): Promise<OrchestrationRecord>;
  get(ownerRef: string, id: string): Promise<OrchestrationRecord | null>;
  findByIdempotencyKey(ownerRef: string, key: string): Promise<OrchestrationRecord | null>;
  list(filter: OrchestrationListFilter): Promise<readonly OrchestrationRecord[]>;
  /** Compare-and-set on revision; returns null when another writer won. */
  patch(
    ownerRef: string,
    id: string,
    expectedRevision: number,
    patch: Partial<OrchestrationRecord> & { readonly updatedAt: string },
  ): Promise<OrchestrationRecord | null>;
  replaceTasks(
    ownerRef: string,
    orchestrationId: string,
    tasks: readonly OrchestrationTaskRecord[],
  ): Promise<void>;
  listTasks(ownerRef: string, orchestrationId: string): Promise<readonly OrchestrationTaskRecord[]>;
  appendEvent(event: OrchestrationEventRecord): Promise<void>;
  listEvents(
    ownerRef: string,
    orchestrationId: string,
    limit: number,
  ): Promise<readonly OrchestrationEventRecord[]>;
}
