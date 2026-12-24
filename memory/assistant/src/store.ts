/**
 * The memory store port, and an in-memory implementation (Step 78).
 *
 * The port is deliberately small and every read takes an owner. A store that could be
 * asked for a record by id alone would make cross-owner leaks a matter of remembering
 * to check; here the check is the shape of the call.
 */
import {
  MEMORY_CATEGORIES,
  type AssistantMemory,
  type MemoryCategory,
  type MemoryEvent,
  type MemoryQuery,
  type MemorySettings,
  type MemoryStats,
} from './types.js';

export interface MemoryStore {
  insert(memory: AssistantMemory): Promise<AssistantMemory>;
  get(ownerRef: string, memoryId: string): Promise<AssistantMemory | null>;
  /** Every read is scoped; `null` project means "not project-scoped". */
  list(query: MemoryQuery): Promise<readonly AssistantMemory[]>;
  /**
   * Compare-and-set. Returns null when the revision no longer matches, which is how
   * two open tabs cannot silently overwrite each other.
   */
  update(
    ownerRef: string,
    memoryId: string,
    expectedRevision: number,
    patch: Partial<AssistantMemory> & { readonly updatedAt: string },
  ): Promise<AssistantMemory | null>;
  /** Deletion clears the content and keeps a tombstone. Idempotent. */
  tombstone(ownerRef: string, memoryId: string, at: string): Promise<AssistantMemory | null>;
  /** Records a retrieval without changing the revision (it is not an edit). */
  recordRetrieval(ownerRef: string, memoryIds: readonly string[], at: string): Promise<void>;
  appendEvent(event: MemoryEvent): Promise<void>;
  listEvents(
    ownerRef: string,
    memoryId: string | null,
    limit: number,
  ): Promise<readonly MemoryEvent[]>;
  settings(ownerRef: string): Promise<MemorySettings | null>;
  saveSettings(settings: MemorySettings): Promise<MemorySettings>;
  stats(ownerRef: string, now: string): Promise<MemoryStats>;
  /** Ids of active records whose retention has run out, for the expiry pass. */
  expired(now: string, limit: number): Promise<readonly AssistantMemory[]>;
}

const emptyByCategory = (): Record<MemoryCategory, number> => {
  const counts = {} as Record<MemoryCategory, number>;
  for (const category of MEMORY_CATEGORIES) counts[category] = 0;
  return counts;
};

function matchesScope(memory: AssistantMemory, query: MemoryQuery): boolean {
  if (memory.ownerRef !== query.ownerRef) return false;
  if (query.workspaceId !== undefined && query.workspaceId !== null) {
    // A workspace read sees that workspace and anything owner-wide, never another workspace.
    if (memory.workspaceId !== null && memory.workspaceId !== query.workspaceId) return false;
  }
  if (query.projectId !== undefined && query.projectId !== null) {
    if (memory.projectId !== null && memory.projectId !== query.projectId) return false;
  }
  if (query.categories !== undefined && !query.categories.includes(memory.category)) return false;
  return true;
}

export class InMemoryMemoryStore implements MemoryStore {
  private readonly records = new Map<string, AssistantMemory>();
  private readonly events: MemoryEvent[] = [];
  private readonly settingsByOwner = new Map<string, MemorySettings>();

  async insert(memory: AssistantMemory): Promise<AssistantMemory> {
    this.records.set(memory.id, memory);
    return memory;
  }

  async get(ownerRef: string, memoryId: string): Promise<AssistantMemory | null> {
    const found = this.records.get(memoryId);
    if (found === undefined || found.ownerRef !== ownerRef) return null;
    return found;
  }

  async list(query: MemoryQuery): Promise<readonly AssistantMemory[]> {
    const statuses = query.status ?? ['active'];
    const limit = query.limit ?? 50;
    return [...this.records.values()]
      .filter((memory) => matchesScope(memory, query))
      .filter((memory) => statuses.includes(memory.status))
      .filter((memory) => (query.text === undefined ? true : containsText(memory, query.text)))
      .slice(0, limit);
  }

  async update(
    ownerRef: string,
    memoryId: string,
    expectedRevision: number,
    patch: Partial<AssistantMemory> & { readonly updatedAt: string },
  ): Promise<AssistantMemory | null> {
    const found = this.records.get(memoryId);
    if (found === undefined || found.ownerRef !== ownerRef) return null;
    if (found.revision !== expectedRevision) return null;
    const next: AssistantMemory = {
      ...found,
      ...patch,
      ownerRef: found.ownerRef,
      id: found.id,
      revision: found.revision + 1,
      updatedAt: patch.updatedAt,
    };
    this.records.set(memoryId, next);
    return next;
  }

  async tombstone(ownerRef: string, memoryId: string, at: string): Promise<AssistantMemory | null> {
    const found = this.records.get(memoryId);
    if (found === undefined || found.ownerRef !== ownerRef) return null;
    if (found.status === 'deleted') return found;
    // The content is cleared, not hidden: a deleted memory cannot resurface.
    const next: AssistantMemory = {
      ...found,
      title: '[deleted]',
      content: '',
      key: null,
      status: 'deleted',
      pinned: false,
      revision: found.revision + 1,
      updatedAt: at,
    };
    this.records.set(memoryId, next);
    return next;
  }

  async recordRetrieval(ownerRef: string, memoryIds: readonly string[], at: string): Promise<void> {
    for (const id of memoryIds) {
      const found = this.records.get(id);
      if (found === undefined || found.ownerRef !== ownerRef) continue;
      this.records.set(id, {
        ...found,
        retrievalCount: found.retrievalCount + 1,
        lastRetrievedAt: at,
      });
    }
  }

  async appendEvent(event: MemoryEvent): Promise<void> {
    this.events.push(event);
  }

  async listEvents(
    ownerRef: string,
    memoryId: string | null,
    limit: number,
  ): Promise<readonly MemoryEvent[]> {
    return this.events
      .filter((event) => event.ownerRef === ownerRef)
      .filter((event) => (memoryId === null ? true : event.memoryId === memoryId))
      .slice(-limit)
      .reverse();
  }

  async settings(ownerRef: string): Promise<MemorySettings | null> {
    return this.settingsByOwner.get(ownerRef) ?? null;
  }

  async saveSettings(settings: MemorySettings): Promise<MemorySettings> {
    this.settingsByOwner.set(settings.ownerRef, settings);
    return settings;
  }

  async stats(ownerRef: string, now: string): Promise<MemoryStats> {
    const mine = [...this.records.values()].filter((memory) => memory.ownerRef === ownerRef);
    const byCategory = emptyByCategory();
    let active = 0;
    let candidates = 0;
    let expiringSoon = 0;
    const soon = Date.parse(now) + 7 * 86_400_000;
    for (const memory of mine) {
      if (memory.status === 'deleted') continue;
      byCategory[memory.category] += 1;
      if (memory.status === 'active') active += 1;
      if (memory.status === 'candidate') candidates += 1;
      const expiresAt = memory.retention.expiresAt;
      if (expiresAt !== null && memory.status === 'active' && Date.parse(expiresAt) <= soon) {
        expiringSoon += 1;
      }
    }
    return { total: mine.length, active, candidates, expiringSoon, byCategory };
  }

  async expired(now: string, limit: number): Promise<readonly AssistantMemory[]> {
    return [...this.records.values()]
      .filter((memory) => memory.status === 'active' && !memory.pinned)
      .filter((memory) => {
        const expiresAt = memory.retention.expiresAt;
        return expiresAt !== null && Date.parse(expiresAt) <= Date.parse(now);
      })
      .slice(0, limit);
  }
}

function containsText(memory: AssistantMemory, text: string): boolean {
  const needle = text.trim().toLowerCase();
  if (needle === '') return true;
  return `${memory.title}\n${memory.content}`.toLowerCase().includes(needle);
}
