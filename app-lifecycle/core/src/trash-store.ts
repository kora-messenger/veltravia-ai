/**
 * The in-memory Trash store: what the tests and a deployment without a database
 * use. It keeps the same guarantees the Postgres store does - create is
 * idempotent, update is a compare-and-set on `revision` - so a rule that passes
 * here is not passing because the store was lenient.
 */

import {
  TrashRevisionConflictError,
  type AppTrashStore,
  type TrashEvent,
  type TrashChangeSet,
  type TrashEntry,
  type TrashQuery,
} from './trash.js';
import { sortTrashEntries } from './trash.js';

export class InMemoryAppTrashStore implements AppTrashStore {
  readonly #entries = new Map<string, TrashEntry>();
  readonly #events = new Map<string, TrashEvent[]>();

  async appendEvent(event: TrashEvent): Promise<void> {
    const list = this.#events.get(event.projectId) ?? [];
    list.push(event);
    this.#events.set(event.projectId, list);
  }

  async listEvents(projectId: string, limit: number): Promise<TrashEvent[]> {
    // Newest first. Append order is the truth here: two events can share a
    // millisecond, and sorting by timestamp would make their order arbitrary.
    const list = [...(this.#events.get(projectId) ?? [])].reverse();
    return list.slice(0, Math.max(limit, 1));
  }

  async create(entry: TrashEntry): Promise<TrashEntry> {
    const existing = this.#entries.get(entry.projectId);
    if (existing !== undefined) return existing;
    this.#entries.set(entry.projectId, entry);
    return entry;
  }

  async get(projectId: string): Promise<TrashEntry | null> {
    return this.#entries.get(projectId) ?? null;
  }

  async list(query: TrashQuery): Promise<TrashEntry[]> {
    const search = query.search?.trim().toLowerCase() ?? '';
    const from = query.deletedFrom === undefined ? null : Date.parse(query.deletedFrom);
    const to = query.deletedTo === undefined ? null : Date.parse(query.deletedTo);
    const rows = [...this.#entries.values()].filter((entry) => {
      if (entry.ownerRef !== query.ownerRef) return false;
      if (query.statuses !== undefined && !query.statuses.includes(entry.status)) return false;
      if (search !== '') {
        const haystack = `${entry.appName} ${entry.appDescription}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      const deletedAt = Date.parse(entry.deletedAt);
      if (from !== null && Number.isFinite(from) && deletedAt < from) return false;
      if (to !== null && Number.isFinite(to) && deletedAt >= to) return false;
      return true;
    });
    const sorted = sortTrashEntries(rows, query.sort ?? 'deleted', query.direction ?? 'desc');
    return query.limit === undefined ? sorted : sorted.slice(0, query.limit);
  }

  async update(projectId: string, change: TrashChangeSet): Promise<TrashEntry> {
    const existing = this.#entries.get(projectId);
    if (existing === undefined) throw new TrashRevisionConflictError();
    if (existing.revision !== change.expectedRevision) throw new TrashRevisionConflictError();
    const updated: TrashEntry = {
      ...existing,
      ...(change.status === undefined ? {} : { status: change.status }),
      ...(change.purgeAttempts === undefined ? {} : { purgeAttempts: change.purgeAttempts }),
      ...(change.lastPurgeAttemptAt === undefined
        ? {}
        : { lastPurgeAttemptAt: change.lastPurgeAttemptAt }),
      ...(change.lastFailureCode === undefined ? {} : { lastFailureCode: change.lastFailureCode }),
      ...(change.restoredAt === undefined ? {} : { restoredAt: change.restoredAt }),
      ...(change.restoredBy === undefined ? {} : { restoredBy: change.restoredBy }),
      ...(change.purgedAt === undefined ? {} : { purgedAt: change.purgedAt }),
      ...(change.purgedBy === undefined ? {} : { purgedBy: change.purgedBy }),
      revision: existing.revision + 1,
      updatedAt: change.updatedAt,
    };
    this.#entries.set(projectId, updated);
    return updated;
  }

  async listDue(now: string, limit: number, ownerRef?: string): Promise<TrashEntry[]> {
    const at = Date.parse(now);
    return [...this.#entries.values()]
      .filter((entry) => {
        if (ownerRef !== undefined && entry.ownerRef !== ownerRef) return false;
        if (entry.status === 'purged' || entry.status === 'restored') return false;
        const deadline = Date.parse(entry.purgeAfter);
        return Number.isFinite(deadline) && deadline <= at;
      })
      .sort((left, right) => Date.parse(left.purgeAfter) - Date.parse(right.purgeAfter))
      .slice(0, Math.max(limit, 1));
  }

  async remove(projectId: string): Promise<void> {
    const existing = this.#entries.get(projectId);
    if (existing === undefined) return;
    if (existing.status === 'purged') return;
    this.#entries.delete(projectId);
  }

  async listDueOwners(now: string): Promise<string[]> {
    const due = await this.listDue(now, Number.MAX_SAFE_INTEGER);
    return [...new Set(due.map((entry) => entry.ownerRef))].sort();
  }
}
