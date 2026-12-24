/**
 * The memory service (Step 78).
 *
 * This is the boundary the assistant uses today and a Python engine will use later:
 * typed requests in, typed responses out, with every business rule and every
 * authorization decision on this side of it. A caller cannot ask for another owner's
 * memory because it cannot name an owner at all: the caller is resolved from the
 * identity port, and in this deployment that port refuses.
 *
 * The rules that hold everywhere in here:
 *
 *  - Identity first, before any read or write, so an unavailable deployment answers
 *    the same way whatever the request contained.
 *  - Automatic extraction only proposes `candidate` records, and only when the owner
 *    has switched automatic memory on. A candidate is not retrieved for answers.
 *  - An explicit "remember" is stored active, because the owner asked for it.
 *  - A correction supersedes the old record rather than editing history away.
 *  - Deletion clears the content and leaves a tombstone; retrieval can never see it.
 *  - Every mutation appends an audit event whose detail carries ids, never content.
 */
import {
  automaticMemoryAllowed,
  fingerprintOf,
  isExpired,
  optionalKey,
  prepareCandidate,
  requireText,
  resolveRetention,
  screenContent,
  classify,
  assertSensitiveAllowed,
  requireCategory,
} from './policy.js';
import { MemoryError, notFound } from './errors.js';
import { retrieveMemories } from './retrieval.js';
import { InMemoryMemoryStore, type MemoryStore } from './store.js';
import {
  MEMORY_CATEGORIES,
  MEMORY_LIMITS,
  type AssistantMemory,
  type CorrectInput,
  type MemoryCandidateInput,
  type MemoryCategory,
  type MemoryEvent,
  type MemoryEventKind,
  type MemoryQuery,
  type MemoryRetrieval,
  type MemorySettings,
  type MemoryStats,
  type RememberInput,
  type UpdateMemoryInput,
} from './types.js';

/** Identity: the one thing this service will not take from a request. */
export interface MemoryIdentityPort {
  readonly verification: 'unavailable' | 'trusted';
  /** Returns the verified owner, or throws. Never returns a caller-supplied value. */
  resolveOwner(callerProof: unknown): Promise<string>;
  readonly reason: string | null;
}

export function unavailableMemoryIdentity(reason: string): MemoryIdentityPort {
  return {
    verification: 'unavailable',
    reason,
    async resolveOwner() {
      throw new MemoryError('MEMORY_IDENTITY_UNAVAILABLE', reason);
    },
  };
}

/** Test and local-development identity: an explicit allowlist, never a header. */
export function trustedMemoryIdentity(owners: readonly string[]): MemoryIdentityPort {
  const allowed = new Set(owners);
  return {
    verification: 'trusted',
    reason: null,
    async resolveOwner(callerProof: unknown) {
      if (typeof callerProof !== 'string' || !allowed.has(callerProof)) {
        throw new MemoryError(
          'MEMORY_FORBIDDEN',
          'That caller is not a verified owner this service accepts.',
        );
      }
      return callerProof;
    },
  };
}

export interface MemoryCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly categories: typeof MEMORY_CATEGORIES;
  readonly persistent: boolean;
  readonly limits: typeof MEMORY_LIMITS;
}

export interface MemoryService {
  readonly identity: MemoryIdentityPort;
  readonly persistent: boolean;
  capabilities(): Promise<MemoryCapabilities>;
  /** Settings, creating the safe defaults the first time they are asked for. */
  settings(callerProof: unknown): Promise<MemorySettings>;
  updateSettings(
    callerProof: unknown,
    input: Partial<Omit<MemorySettings, 'ownerRef' | 'updatedAt'>>,
  ): Promise<MemorySettings>;
  remember(callerProof: unknown, input: RememberInput): Promise<AssistantMemory>;
  propose(callerProof: unknown, input: MemoryCandidateInput): Promise<AssistantMemory>;
  accept(
    callerProof: unknown,
    memoryId: string,
    expectedRevision: number,
  ): Promise<AssistantMemory>;
  reject(
    callerProof: unknown,
    memoryId: string,
    expectedRevision: number,
  ): Promise<AssistantMemory>;
  update(callerProof: unknown, input: UpdateMemoryInput): Promise<AssistantMemory>;
  correct(callerProof: unknown, input: CorrectInput): Promise<AssistantMemory>;
  archive(
    callerProof: unknown,
    memoryId: string,
    expectedRevision: number,
  ): Promise<AssistantMemory>;
  forget(callerProof: unknown, memoryId: string): Promise<AssistantMemory>;
  /** Forget by scope: a project, or everything derived from conversations. */
  forgetScope(
    callerProof: unknown,
    scope: { readonly projectId?: string | null; readonly category?: MemoryCategory },
  ): Promise<{ readonly deleted: number }>;
  retrieve(callerProof: unknown, query: Omit<MemoryQuery, 'ownerRef'>): Promise<MemoryRetrieval>;
  search(
    callerProof: unknown,
    query: Omit<MemoryQuery, 'ownerRef'>,
  ): Promise<readonly AssistantMemory[]>;
  get(callerProof: unknown, memoryId: string): Promise<AssistantMemory>;
  sources(
    callerProof: unknown,
    memoryId: string,
  ): Promise<{
    readonly memoryId: string;
    readonly source: AssistantMemory['source'];
    readonly versions: readonly {
      readonly revision: number;
      readonly title: string;
      readonly content: string;
      readonly at: string;
    }[];
  }>;
  stats(callerProof: unknown): Promise<MemoryStats>;
  history(callerProof: unknown, memoryId?: string | null): Promise<readonly MemoryEvent[]>;
  export(callerProof: unknown): Promise<{
    readonly version: 1;
    readonly exportedAt: string;
    readonly settings: MemorySettings;
    readonly memories: readonly AssistantMemory[];
  }>;
  /** Expiry pass: expires what retention has run out on. Safe to run repeatedly. */
  expire(nowIso?: string): Promise<{ readonly expired: number }>;
}

export interface CreateMemoryServiceOptions {
  readonly store?: MemoryStore;
  readonly identity?: MemoryIdentityPort;
  readonly now?: () => string;
  readonly newId?: (prefix: string) => string;
}

const DEFAULT_SETTINGS = (ownerRef: string, at: string): MemorySettings => ({
  ownerRef,
  automaticMemoryEnabled: false,
  autoAcceptCandidates: false,
  conversationRetentionDays: null,
  disabledCategories: [],
  sensitiveConsent: false,
  updatedAt: at,
});

export function createMemoryService(options: CreateMemoryServiceOptions = {}): MemoryService {
  const store = options.store ?? new InMemoryMemoryStore();
  const now = options.now ?? (() => new Date().toISOString());
  let counter = 0;
  const newId = options.newId ?? ((prefix: string) => `${prefix}_${++counter}_${Date.now()}`);
  const identity =
    options.identity ??
    unavailableMemoryIdentity(
      'Memory needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.',
    );

  const owner = async (callerProof: unknown): Promise<string> => identity.resolveOwner(callerProof);

  async function record(
    ownerRef: string,
    memoryId: string | null,
    kind: MemoryEventKind,
    detail: Readonly<Record<string, unknown>>,
  ): Promise<void> {
    await store.appendEvent({
      id: newId('mevent'),
      ownerRef,
      memoryId,
      kind,
      detail,
      actor: ownerRef,
      occurredAt: now(),
    });
  }

  async function settingsFor(ownerRef: string): Promise<MemorySettings> {
    const existing = await store.settings(ownerRef);
    if (existing !== null) return existing;
    const created = DEFAULT_SETTINGS(ownerRef, now());
    return store.saveSettings(created);
  }

  async function owned(ownerRef: string, memoryId: string): Promise<AssistantMemory> {
    const found = await store.get(ownerRef, memoryId);
    // A record that is not this owner's is reported as absent, not as forbidden.
    if (found === null || found.status === 'deleted') throw notFound();
    return found;
  }

  async function activeCount(ownerRef: string): Promise<number> {
    const stats = await store.stats(ownerRef, now());
    return stats.active + stats.candidates;
  }

  /** Writes a record and returns it, refusing when the owner is at their ceiling. */
  async function storeRecord(memory: AssistantMemory, ownerRef: string): Promise<AssistantMemory> {
    if ((await activeCount(ownerRef)) >= MEMORY_LIMITS.maxActivePerOwner) {
      throw new MemoryError(
        'MEMORY_LIMIT_REACHED',
        `This account already holds ${MEMORY_LIMITS.maxActivePerOwner} memories. Delete some before adding more.`,
      );
    }
    return store.insert(memory);
  }

  return {
    identity,
    persistent: options.store !== undefined,

    async capabilities() {
      return {
        enabled: identity.verification === 'trusted',
        reason: identity.reason,
        verification: identity.verification,
        categories: MEMORY_CATEGORIES,
        persistent: options.store !== undefined,
        limits: MEMORY_LIMITS,
      };
    },

    async settings(callerProof) {
      return settingsFor(await owner(callerProof));
    },

    async updateSettings(callerProof, input) {
      const ownerRef = await owner(callerProof);
      const current = await settingsFor(ownerRef);
      const next: MemorySettings = {
        ...current,
        ...(input.automaticMemoryEnabled === undefined
          ? {}
          : { automaticMemoryEnabled: input.automaticMemoryEnabled === true }),
        ...(input.autoAcceptCandidates === undefined
          ? {}
          : { autoAcceptCandidates: input.autoAcceptCandidates === true }),
        ...(input.sensitiveConsent === undefined
          ? {}
          : { sensitiveConsent: input.sensitiveConsent === true }),
        ...(input.conversationRetentionDays === undefined
          ? {}
          : {
              conversationRetentionDays:
                input.conversationRetentionDays === null
                  ? null
                  : requireRetentionDays(input.conversationRetentionDays),
            }),
        ...(input.disabledCategories === undefined
          ? {}
          : {
              disabledCategories: input.disabledCategories.map((value) => requireCategory(value)),
            }),
        updatedAt: now(),
      };
      const saved = await store.saveSettings(next);
      await record(ownerRef, null, 'settings_changed', {
        automaticMemoryEnabled: saved.automaticMemoryEnabled,
        autoAcceptCandidates: saved.autoAcceptCandidates,
        sensitiveConsent: saved.sensitiveConsent,
        disabledCategories: saved.disabledCategories,
      });
      return saved;
    },

    async remember(callerProof, input) {
      const ownerRef = await owner(callerProof);
      const settings = await settingsFor(ownerRef);
      const category = requireCategory(input.category);
      if (settings.disabledCategories.includes(category)) {
        throw new MemoryError(
          'MEMORY_TRANSITION_REFUSED',
          `${category} memory is switched off in your settings.`,
        );
      }
      const at = now();
      const prepared = prepareCandidate(
        {
          category,
          title: input.title,
          content: input.content,
          key: input.key ?? null,
          source: {
            origin: 'user_explicit',
            referenceId: input.conversationId ?? null,
            label: 'You asked me to remember this',
            conversationId: input.conversationId ?? null,
          },
          ...(input.sensitivity === undefined ? {} : { sensitivity: input.sensitivity }),
          ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
          ...(input.projectId === undefined ? {} : { projectId: input.projectId }),
          ...(input.workspaceId === undefined ? {} : { workspaceId: input.workspaceId }),
        },
        {
          now: at,
          sensitiveConsent: settings.sensitiveConsent && input.consentToSensitive === true,
        },
      );

      const memory = buildRecord({
        ownerRef,
        prepared,
        at,
        id: newId('mem'),
        status: 'active',
        workspaceId: input.workspaceId ?? null,
        projectId: input.projectId ?? null,
        conversationId: input.conversationId ?? null,
        supersedesId: null,
      });
      const saved = await storeRecord(memory, ownerRef);
      await record(ownerRef, saved.id, 'remembered', {
        category: saved.category,
        confidence: saved.confidence,
        sensitivity: saved.sensitivity,
        retention: saved.retention.kind,
      });
      return saved;
    },

    async propose(callerProof, input) {
      const ownerRef = await owner(callerProof);
      const settings = await settingsFor(ownerRef);
      const category = requireCategory(input.category);
      if (!automaticMemoryAllowed(settings, category)) {
        throw new MemoryError(
          'MEMORY_TRANSITION_REFUSED',
          'Automatic memory is switched off, so nothing was proposed.',
        );
      }
      const at = now();
      const prepared = prepareCandidate(input, {
        now: at,
        sensitiveConsent: settings.sensitiveConsent,
      });
      const memory = buildRecord({
        ownerRef,
        prepared,
        at,
        id: newId('mem'),
        status: settings.autoAcceptCandidates ? 'active' : 'candidate',
        workspaceId: input.workspaceId ?? null,
        projectId: input.projectId ?? null,
        conversationId: input.conversationId ?? input.source.conversationId ?? null,
        supersedesId: null,
      });
      const saved = await storeRecord(memory, ownerRef);
      await record(
        ownerRef,
        saved.id,
        saved.status === 'active' ? 'remembered' : 'candidate_proposed',
        {
          category: saved.category,
          confidence: saved.confidence,
          autoAccepted: saved.status === 'active',
        },
      );
      return saved;
    },

    async accept(callerProof, memoryId, expectedRevision) {
      const ownerRef = await owner(callerProof);
      const memory = await owned(ownerRef, memoryId);
      if (memory.status !== 'candidate') {
        throw new MemoryError(
          'MEMORY_TRANSITION_REFUSED',
          'Only a proposed memory can be accepted.',
        );
      }
      const updated = await store.update(ownerRef, memoryId, expectedRevision, {
        status: 'active',
        updatedAt: now(),
      });
      if (updated === null) throw revisionConflict();
      await record(ownerRef, memoryId, 'candidate_accepted', { revision: updated.revision });
      return updated;
    },

    async reject(callerProof, memoryId, expectedRevision) {
      const ownerRef = await owner(callerProof);
      const memory = await owned(ownerRef, memoryId);
      if (memory.status !== 'candidate') {
        throw new MemoryError(
          'MEMORY_TRANSITION_REFUSED',
          'Only a proposed memory can be rejected.',
        );
      }
      const updated = await store.update(ownerRef, memoryId, expectedRevision, {
        status: 'archived',
        updatedAt: now(),
      });
      if (updated === null) throw revisionConflict();
      await record(ownerRef, memoryId, 'candidate_rejected', { revision: updated.revision });
      return updated;
    },

    async update(callerProof, input) {
      const ownerRef = await owner(callerProof);
      const memory = await owned(ownerRef, input.memoryId);
      const at = now();
      const patch: Record<string, unknown> = { updatedAt: at };

      if (input.title !== undefined || input.content !== undefined) {
        const title =
          input.title === undefined
            ? memory.title
            : requireText(input.title, 'title', MEMORY_LIMITS.maxTitleChars);
        const content =
          input.content === undefined
            ? memory.content
            : requireText(input.content, 'content', MEMORY_LIMITS.maxContentChars);
        patch['title'] = title;
        patch['content'] = content;
        patch['fingerprint'] = fingerprintOf(title, content);
        // An edit is a new statement, so it is no longer "verified" as it was.
        patch['verification'] = 'unverified';
      }
      if (input.key !== undefined) patch['key'] = optionalKey(input.key);
      if (input.confidence !== undefined) patch['confidence'] = input.confidence;
      if (input.verification !== undefined) patch['verification'] = input.verification;
      if (input.pinned !== undefined) {
        patch['pinned'] = input.pinned === true;
        patch['retention'] =
          input.pinned === true
            ? { kind: 'permanent', expiresAt: null }
            : resolveRetention({ category: memory.category, now: at });
      }
      if (input.retentionDays !== undefined) {
        patch['retention'] = resolveRetention({
          category: memory.category,
          retentionDays: input.retentionDays,
          now: at,
          pinned: memory.pinned,
        });
      }

      const updated = await store.update(
        ownerRef,
        input.memoryId,
        input.expectedRevision,
        patch as never,
      );
      if (updated === null) throw revisionConflict();
      await record(ownerRef, input.memoryId, 'updated', {
        revision: updated.revision,
        fields: Object.keys(patch).filter((field) => field !== 'updatedAt'),
      });
      return updated;
    },

    async correct(callerProof, input) {
      const ownerRef = await owner(callerProof);
      const memory = await owned(ownerRef, input.memoryId);
      const at = now();
      const title =
        input.title === undefined
          ? memory.title
          : requireText(input.title, 'title', MEMORY_LIMITS.maxTitleChars);
      const content =
        input.content === undefined
          ? memory.content
          : requireText(input.content, 'content', MEMORY_LIMITS.maxContentChars);

      // The old record is superseded, not edited: what the assistant used to believe
      // stays readable in its history, and the correction carries the provenance.
      const superseded = await store.update(ownerRef, input.memoryId, input.expectedRevision, {
        status: 'superseded',
        updatedAt: at,
      });
      if (superseded === null) throw revisionConflict();

      const prepared = prepareCandidate(
        {
          category: memory.category,
          key: memory.key,
          title,
          content,
          source: {
            origin: 'user_correction',
            referenceId: memory.id,
            label: 'You corrected this',
            conversationId: memory.source.conversationId,
          },
        },
        { now: at, sensitiveConsent: (await settingsFor(ownerRef)).sensitiveConsent },
      );
      const replacement = await store.insert(
        buildRecord({
          ownerRef,
          prepared,
          at,
          id: newId('mem'),
          status: 'active',
          workspaceId: memory.workspaceId,
          projectId: memory.projectId,
          conversationId: memory.source.conversationId,
          supersedesId: memory.id,
        }),
      );
      await record(ownerRef, memory.id, 'superseded', { by: replacement.id });
      await record(ownerRef, replacement.id, 'corrected', { replaces: memory.id });
      return replacement;
    },

    async archive(callerProof, memoryId, expectedRevision) {
      const ownerRef = await owner(callerProof);
      await owned(ownerRef, memoryId);
      const updated = await store.update(ownerRef, memoryId, expectedRevision, {
        status: 'archived',
        updatedAt: now(),
      });
      if (updated === null) throw revisionConflict();
      await record(ownerRef, memoryId, 'archived', { revision: updated.revision });
      return updated;
    },

    async forget(callerProof, memoryId) {
      const ownerRef = await owner(callerProof);
      const found = await store.get(ownerRef, memoryId);
      if (found === null) throw notFound();
      const deleted = await store.tombstone(ownerRef, memoryId, now());
      if (deleted === null) throw notFound();
      // Content is gone from the row, so nothing derived from it can be rebuilt.
      await record(ownerRef, memoryId, 'deleted', { was: found.category });
      return deleted;
    },

    async forgetScope(callerProof, scope) {
      const ownerRef = await owner(callerProof);
      const category = scope.category === undefined ? undefined : requireCategory(scope.category);
      const candidates = await store.list({
        ownerRef,
        ...(scope.projectId === undefined || scope.projectId === null
          ? {}
          : { projectId: scope.projectId }),
        ...(category === undefined ? {} : { categories: [category] }),
        status: ['active', 'candidate', 'archived'],
        limit: MEMORY_LIMITS.maxActivePerOwner,
      });
      let deleted = 0;
      for (const memory of candidates) {
        const result = await store.tombstone(ownerRef, memory.id, now());
        if (result !== null) deleted += 1;
      }
      await record(ownerRef, null, 'deleted', {
        scope: scope.projectId ?? 'all',
        category: category ?? 'all',
        deleted,
      });
      return { deleted };
    },

    async retrieve(callerProof, query) {
      const ownerRef = await owner(callerProof);
      const at = now();
      // The store filters by scope and category only. Relevance is the ranker's job:
      // a substring pre-filter would drop records that match on a different word form.
      const { text: _text, ...filters } = query;
      const rows = await store.list({
        ...filters,
        ownerRef,
        status: ['active'],
        limit: MEMORY_LIMITS.maxSearchResults,
        includeExpired: false,
      });
      // Expiry is enforced on read as well as by the sweep: a stale row is never quoted.
      const live = rows.filter((memory) => !isExpired(memory, at));
      const result = retrieveMemories({
        memories: live,
        query: { ...query, ownerRef },
        now: at,
      });
      if (result.memories.length > 0) {
        await store.recordRetrieval(
          ownerRef,
          result.memories.map((memory) => memory.id),
          at,
        );
        await record(ownerRef, null, 'retrieved', {
          count: result.memories.length,
          considered: result.considered,
        });
      }
      return result;
    },

    async search(callerProof, query) {
      const ownerRef = await owner(callerProof);
      return store.list({ ...query, ownerRef });
    },

    async get(callerProof, memoryId) {
      return owned(await owner(callerProof), memoryId);
    },

    async sources(callerProof, memoryId) {
      const ownerRef = await owner(callerProof);
      const memory = await owned(ownerRef, memoryId);
      const events = await store.listEvents(ownerRef, memoryId, 50);
      return {
        memoryId: memory.id,
        source: memory.source,
        versions: events
          .filter((event) => event.kind === 'updated' || event.kind === 'corrected')
          .map((event) => ({
            revision: Number(event.detail['revision'] ?? 0),
            title: memory.title,
            content: memory.content,
            at: event.occurredAt,
          })),
      };
    },

    async stats(callerProof) {
      return store.stats(await owner(callerProof), now());
    },

    async history(callerProof, memoryId) {
      const ownerRef = await owner(callerProof);
      return store.listEvents(ownerRef, memoryId ?? null, 100);
    },

    async export(callerProof) {
      const ownerRef = await owner(callerProof);
      const memories = await store.list({
        ownerRef,
        status: ['active', 'candidate', 'archived'],
        limit: MEMORY_LIMITS.maxActivePerOwner,
      });
      const settings = await settingsFor(ownerRef);
      await record(ownerRef, null, 'exported', { count: memories.length });
      return { version: 1, exportedAt: now(), settings, memories };
    },

    async expire(nowIso) {
      const at = nowIso ?? now();
      const due = await store.expired(at, 200);
      let expired = 0;
      for (const memory of due) {
        const updated = await store.update(memory.ownerRef, memory.id, memory.revision, {
          status: 'archived',
          updatedAt: at,
        });
        if (updated === null) continue;
        expired += 1;
        await record(memory.ownerRef, memory.id, 'expired', { retention: memory.retention.kind });
      }
      return { expired };
    },
  };
}

function buildRecord(input: {
  readonly ownerRef: string;
  readonly prepared: ReturnType<typeof prepareCandidate>;
  readonly at: string;
  readonly id: string;
  readonly status: AssistantMemory['status'];
  readonly workspaceId: string | null;
  readonly projectId: string | null;
  readonly conversationId: string | null;
  readonly supersedesId: string | null;
}): AssistantMemory {
  return {
    id: input.id,
    ownerRef: input.ownerRef,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    category: input.prepared.category,
    key: input.prepared.key,
    title: input.prepared.title,
    content: input.prepared.content,
    source: {
      ...input.prepared.source,
      conversationId: input.prepared.source.conversationId ?? input.conversationId,
    },
    confidence: input.prepared.confidence,
    verification: input.prepared.source.origin === 'user_explicit' ? 'verified' : 'unverified',
    sensitivity: input.prepared.sensitivity,
    status: input.status,
    retention: input.prepared.retention,
    pinned: false,
    fingerprint: input.prepared.fingerprint,
    supersedesId: input.supersedesId,
    revision: 1,
    createdAt: input.at,
    updatedAt: input.at,
    lastRetrievedAt: null,
    retrievalCount: 0,
  };
}

function revisionConflict(): MemoryError {
  return new MemoryError(
    'MEMORY_REVISION_CONFLICT',
    'This memory changed since you opened it. Reload it and try again.',
  );
}

function requireRetentionDays(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new MemoryError(
      'MEMORY_RETENTION_INVALID',
      'Retention must be a positive number of days.',
    );
  }
  if (value > MEMORY_LIMITS.maxRetentionDays) {
    throw new MemoryError(
      'MEMORY_RETENTION_INVALID',
      `Retention may not exceed ${MEMORY_LIMITS.maxRetentionDays} days.`,
    );
  }
  return Math.floor(value);
}

/** Re-exported so a caller can classify without importing the policy module. */
export { classify, assertSensitiveAllowed, screenContent };
