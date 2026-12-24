/**
 * An in-memory store, for tests and for a deployment with no database.
 *
 * It implements the same port as PostgreSQL, with the same compare-and-set and idempotency
 * behaviour, so a test that passes here is testing the orchestration rather than the plumbing.
 * It is not a fallback for production: `capabilities().persistent` is false and the API says so.
 */

import type {
  OrchestrationEventRecord,
  OrchestrationListFilter,
  OrchestrationRecord,
  OrchestrationStore,
  OrchestrationTaskRecord,
} from './persistence.js';

export class InMemoryOrchestrationStore implements OrchestrationStore {
  private readonly runs = new Map<string, OrchestrationRecord>();
  private readonly tasks = new Map<string, OrchestrationTaskRecord[]>();
  private readonly events: OrchestrationEventRecord[] = [];

  async create(record: OrchestrationRecord): Promise<OrchestrationRecord> {
    if (record.idempotencyKey !== null) {
      const existing = await this.findByIdempotencyKey(record.ownerRef, record.idempotencyKey);
      if (existing !== null) return existing;
    }
    if (this.runs.has(record.id)) throw new Error(`orchestration ${record.id} already exists`);
    this.runs.set(record.id, record);
    return record;
  }

  async get(ownerRef: string, id: string): Promise<OrchestrationRecord | null> {
    const record = this.runs.get(id);
    return record === undefined || record.ownerRef !== ownerRef ? null : record;
  }

  async findByIdempotencyKey(ownerRef: string, key: string): Promise<OrchestrationRecord | null> {
    for (const record of this.runs.values()) {
      if (record.ownerRef === ownerRef && record.idempotencyKey === key) return record;
    }
    return null;
  }

  async list(filter: OrchestrationListFilter): Promise<readonly OrchestrationRecord[]> {
    return [...this.runs.values()]
      .filter((record) => record.ownerRef === filter.ownerRef)
      .filter(
        (record) =>
          filter.projectId === undefined ||
          filter.projectId === null ||
          record.projectId === filter.projectId,
      )
      .filter((record) => filter.status === undefined || filter.status.includes(record.status))
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, Math.min(filter.limit ?? 50, 200));
  }

  async patch(
    ownerRef: string,
    id: string,
    expectedRevision: number,
    patch: Partial<OrchestrationRecord> & { readonly updatedAt: string },
  ): Promise<OrchestrationRecord | null> {
    const current = await this.get(ownerRef, id);
    if (current === null || current.revision !== expectedRevision) return null;
    const next: OrchestrationRecord = { ...current, ...patch, revision: current.revision + 1 };
    this.runs.set(id, next);
    return next;
  }

  async replaceTasks(
    ownerRef: string,
    orchestrationId: string,
    tasks: readonly OrchestrationTaskRecord[],
  ): Promise<void> {
    this.tasks.set(
      `${ownerRef}:${orchestrationId}`,
      [...tasks].sort((left, right) => left.taskId.localeCompare(right.taskId)),
    );
  }

  async listTasks(
    ownerRef: string,
    orchestrationId: string,
  ): Promise<readonly OrchestrationTaskRecord[]> {
    return this.tasks.get(`${ownerRef}:${orchestrationId}`) ?? [];
  }

  async appendEvent(event: OrchestrationEventRecord): Promise<void> {
    this.events.push(event);
  }

  async listEvents(
    ownerRef: string,
    orchestrationId: string,
    limit: number,
  ): Promise<readonly OrchestrationEventRecord[]> {
    return this.events
      .filter((event) => event.ownerRef === ownerRef && event.orchestrationId === orchestrationId)
      .sort((left, right) => left.occurredAt.localeCompare(right.occurredAt))
      .slice(0, Math.min(limit, 200));
  }
}
