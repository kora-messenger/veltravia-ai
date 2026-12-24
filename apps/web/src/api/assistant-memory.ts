/**
 * The assistant memory API surface (Step 78).
 *
 * Same rule as the rest of this folder: a payload this build cannot read becomes a typed
 * error rather than a half-filled screen. It matters more here than anywhere else, because
 * this screen's whole job is to tell someone truthfully what is stored about them: a
 * guessed record or a made-up count would be a lie about their own data.
 */
import { apiRequest } from './client';

export const MEMORY_CATEGORIES = [
  'user',
  'project',
  'conversation',
  'task',
  'knowledge',
  'temporary',
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

export const MEMORY_CATEGORY_LABELS: Readonly<Record<MemoryCategory, string>> = {
  user: 'About you',
  project: 'Projects',
  conversation: 'Conversations',
  task: 'Tasks',
  knowledge: 'Knowledge',
  temporary: 'Temporary',
};

export type MemoryStatus = 'candidate' | 'active' | 'archived' | 'superseded' | 'deleted';

export interface MemorySource {
  readonly origin: string;
  readonly referenceId: string | null;
  readonly label: string | null;
  readonly conversationId: string | null;
}

export interface AssistantMemoryRecord {
  readonly id: string;
  readonly category: MemoryCategory;
  readonly key: string | null;
  readonly title: string;
  readonly content: string;
  readonly source: MemorySource;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly verification: 'verified' | 'unverified' | 'stale';
  readonly sensitivity: 'public' | 'internal' | 'private' | 'sensitive';
  readonly status: MemoryStatus;
  readonly retention: {
    readonly kind: 'permanent' | 'until' | 'ttl';
    readonly expiresAt: string | null;
  };
  readonly pinned: boolean;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly projectId: string | null;
  readonly workspaceId: string | null;
}

export interface MemorySettingsView {
  readonly automaticMemoryEnabled: boolean;
  readonly autoAcceptCandidates: boolean;
  readonly conversationRetentionDays: number | null;
  readonly disabledCategories: readonly MemoryCategory[];
  readonly sensitiveConsent: boolean;
  readonly updatedAt: string;
}

export interface MemoryStatsView {
  readonly total: number;
  readonly active: number;
  readonly candidates: number;
  readonly expiringSoon: number;
  readonly byCategory: Readonly<Record<MemoryCategory, number>>;
}

export interface MemoryCapabilitiesView {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly persistent: boolean;
  readonly categories: readonly MemoryCategory[];
}

export interface MemoryEventView {
  readonly id: string;
  readonly kind: string;
  readonly memoryId: string | null;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly occurredAt: string;
}

type Options = { readonly fetchImpl?: typeof fetch };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function listOf<T>(raw: unknown, key: string, what: string): readonly T[] {
  const value = isRecord(raw) ? raw[key] : null;
  if (!Array.isArray(value)) {
    throw new Error(`The memory API returned ${what} this build cannot read.`);
  }
  return value as readonly T[];
}

function recordOf<T>(raw: unknown, key: string, what: string): T {
  const value = isRecord(raw) ? raw[key] : null;
  if (!isRecord(value)) {
    throw new Error(`The memory API returned ${what} this build cannot read.`);
  }
  return value as unknown as T;
}

export async function fetchMemoryCapabilities(
  options: Options = {},
): Promise<MemoryCapabilitiesView> {
  return recordOf<MemoryCapabilitiesView>(
    await apiRequest<unknown>('/api/memory/capabilities', options),
    'capabilities',
    'capabilities',
  );
}

export async function fetchMemoryStats(options: Options = {}): Promise<MemoryStatsView> {
  return recordOf<MemoryStatsView>(
    await apiRequest<unknown>('/api/memory/stats', options),
    'stats',
    'counts',
  );
}

export async function fetchMemorySettings(options: Options = {}): Promise<MemorySettingsView> {
  return recordOf<MemorySettingsView>(
    await apiRequest<unknown>('/api/memory/settings', options),
    'settings',
    'settings',
  );
}

export async function updateMemorySettings(
  input: Partial<{
    automaticMemoryEnabled: boolean;
    autoAcceptCandidates: boolean;
    conversationRetentionDays: number | null;
    disabledCategories: readonly MemoryCategory[];
    sensitiveConsent: boolean;
  }>,
  options: Options = {},
): Promise<MemorySettingsView> {
  return recordOf<MemorySettingsView>(
    await apiRequest<unknown>('/api/memory/settings', { ...options, method: 'PATCH', body: input }),
    'settings',
    'settings',
  );
}

export async function listMemories(
  filters: {
    readonly text?: string;
    readonly categories?: readonly MemoryCategory[];
    readonly status?: readonly string[];
    readonly projectId?: string;
    readonly limit?: number;
  } = {},
  options: Options = {},
): Promise<readonly AssistantMemoryRecord[]> {
  const query = new URLSearchParams();
  if (filters.text !== undefined && filters.text !== '') query.set('text', filters.text);
  if (filters.categories !== undefined && filters.categories.length > 0) {
    query.set('categories', filters.categories.join(','));
  }
  if (filters.status !== undefined && filters.status.length > 0) {
    query.set('status', filters.status.join(','));
  }
  if (filters.projectId !== undefined) query.set('projectId', filters.projectId);
  if (filters.limit !== undefined) query.set('limit', String(filters.limit));
  const suffix = query.toString() === '' ? '' : `?${query.toString()}`;
  return listOf<AssistantMemoryRecord>(
    await apiRequest<unknown>(`/api/memory${suffix}`, options),
    'memories',
    'a list',
  );
}

export async function rememberMemory(
  input: {
    readonly category: MemoryCategory;
    readonly title: string;
    readonly content: string;
    readonly projectId?: string;
    readonly retentionDays?: number;
  },
  options: Options = {},
): Promise<AssistantMemoryRecord> {
  return recordOf<AssistantMemoryRecord>(
    await apiRequest<unknown>('/api/memory', { ...options, method: 'POST', body: input }),
    'memory',
    'a record',
  );
}

export async function updateMemory(
  memoryId: string,
  input: {
    readonly expectedRevision: number;
    readonly title?: string;
    readonly content?: string;
    readonly pinned?: boolean;
    readonly retentionDays?: number;
  },
  options: Options = {},
): Promise<AssistantMemoryRecord> {
  return recordOf<AssistantMemoryRecord>(
    await apiRequest<unknown>(`/api/memory/${encodeURIComponent(memoryId)}`, {
      ...options,
      method: 'PATCH',
      body: input,
    }),
    'memory',
    'a record',
  );
}

export async function correctMemory(
  memoryId: string,
  input: { readonly expectedRevision: number; readonly title?: string; readonly content?: string },
  options: Options = {},
): Promise<AssistantMemoryRecord> {
  return recordOf<AssistantMemoryRecord>(
    await apiRequest<unknown>(`/api/memory/${encodeURIComponent(memoryId)}/correct`, {
      ...options,
      method: 'POST',
      body: input,
    }),
    'memory',
    'a record',
  );
}

export async function forgetMemory(
  memoryId: string,
  options: Options = {},
): Promise<AssistantMemoryRecord> {
  return recordOf<AssistantMemoryRecord>(
    await apiRequest<unknown>(`/api/memory/${encodeURIComponent(memoryId)}`, {
      ...options,
      method: 'DELETE',
    }),
    'memory',
    'a record',
  );
}

export async function decideCandidate(
  memoryId: string,
  decision: 'accept' | 'reject',
  expectedRevision: number,
  options: Options = {},
): Promise<AssistantMemoryRecord> {
  return recordOf<AssistantMemoryRecord>(
    await apiRequest<unknown>(`/api/memory/${encodeURIComponent(memoryId)}/${decision}`, {
      ...options,
      method: 'POST',
      body: { expectedRevision },
    }),
    'memory',
    'a record',
  );
}

export async function clearMemoryScope(
  scope: { readonly projectId?: string; readonly category?: MemoryCategory },
  options: Options = {},
): Promise<{ readonly deleted: number }> {
  return recordOf<{ readonly deleted: number }>(
    await apiRequest<unknown>('/api/memory/forget-scope', {
      ...options,
      method: 'POST',
      body: scope,
    }),
    'result',
    'a result',
  );
}

export async function fetchMemoryHistory(
  memoryId?: string,
  options: Options = {},
): Promise<readonly MemoryEventView[]> {
  const suffix = memoryId === undefined ? '' : `?memoryId=${encodeURIComponent(memoryId)}`;
  return listOf<MemoryEventView>(
    await apiRequest<unknown>(`/api/memory/history${suffix}`, options),
    'events',
    'history',
  );
}
