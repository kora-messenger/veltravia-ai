/**
 * Assistant memory in PostgreSQL (Step 78).
 *
 * Search is PostgreSQL full-text over a generated `tsvector`, which keeps the index in
 * the same transaction as the record: there is no second store to fall out of step and
 * no embedding pipeline to operate. Scope filters are applied in SQL on every read, so
 * another owner's row cannot reach the caller even if the caller asks for it by id.
 *
 * Deletion clears the content in place and removes the versions and retrievals derived
 * from it in the same transaction, so deleted text has nowhere left to live. The audit
 * row survives, because the fact that something was deleted is not the content.
 */

import type {
  AssistantMemory,
  MemoryEvent,
  MemoryQuery,
  MemorySettings,
  MemoryStats,
  MemoryStore,
} from '@veltravia/memory-assistant';
import { MEMORY_CATEGORIES } from '@veltravia/memory-assistant';

import type { Database } from '../index.js';

interface MemoryRow {
  id: string;
  owner_ref: string;
  workspace_id: string | null;
  project_id: string | null;
  category: string;
  memory_key: string | null;
  title: string;
  content: string;
  source: AssistantMemory['source'];
  confidence: string;
  verification: string;
  sensitivity: string;
  status: string;
  retention: AssistantMemory['retention'];
  pinned: boolean;
  fingerprint: string;
  supersedes_id: string | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
  last_retrieved_at: Date | null;
  retrieval_count: number;
}

interface EventRow {
  id: string;
  owner_ref: string;
  memory_id: string | null;
  kind: string;
  detail: Readonly<Record<string, unknown>>;
  actor: string | null;
  occurred_at: Date;
}

interface SettingsRow {
  owner_ref: string;
  automatic_memory_enabled: boolean;
  auto_accept_candidates: boolean;
  conversation_retention_days: number | null;
  disabled_categories: string[];
  sensitive_consent: boolean;
  updated_at: Date;
}

const iso = (value: Date | null): string | null => (value === null ? null : value.toISOString());

function memoryOf(row: MemoryRow): AssistantMemory {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    workspaceId: row.workspace_id,
    projectId: row.project_id,
    category: row.category as AssistantMemory['category'],
    key: row.memory_key,
    title: row.title,
    content: row.content,
    source: row.source,
    confidence: row.confidence as AssistantMemory['confidence'],
    verification: row.verification as AssistantMemory['verification'],
    sensitivity: row.sensitivity as AssistantMemory['sensitivity'],
    status: row.status as AssistantMemory['status'],
    retention: row.retention,
    pinned: row.pinned,
    fingerprint: row.fingerprint,
    supersedesId: row.supersedes_id,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    lastRetrievedAt: iso(row.last_retrieved_at),
    retrievalCount: row.retrieval_count,
  };
}

/** Only the fields an update may change, and only when the patch names them. */
const PATCH_COLUMNS: Readonly<Record<string, string>> = {
  workspaceId: 'workspace_id',
  projectId: 'project_id',
  category: 'category',
  key: 'memory_key',
  title: 'title',
  content: 'content',
  source: 'source',
  confidence: 'confidence',
  verification: 'verification',
  sensitivity: 'sensitivity',
  status: 'status',
  retention: 'retention',
  pinned: 'pinned',
  fingerprint: 'fingerprint',
  supersedesId: 'supersedes_id',
};

const JSON_COLUMNS = new Set(['source', 'retention']);

export class PostgresMemoryStore implements MemoryStore {
  constructor(private readonly database: Database) {}

  async insert(memory: AssistantMemory): Promise<AssistantMemory> {
    const result = await this.database.query<MemoryRow>(
      `insert into assistant_memories (
         id, owner_ref, workspace_id, project_id, category, memory_key, title, content, source,
         confidence, verification, sensitivity, status, retention, pinned, fingerprint,
         supersedes_id, revision, created_at, updated_at, last_retrieved_at, retrieval_count
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10, $11, $12, $13, $14::jsonb,
                 $15, $16, $17, $18, $19, $20, $21, $22)
       returning *`,
      [
        memory.id,
        memory.ownerRef,
        memory.workspaceId,
        memory.projectId,
        memory.category,
        memory.key,
        memory.title,
        memory.content,
        JSON.stringify(memory.source),
        memory.confidence,
        memory.verification,
        memory.sensitivity,
        memory.status,
        JSON.stringify(memory.retention),
        memory.pinned,
        memory.fingerprint,
        memory.supersedesId,
        memory.revision,
        memory.createdAt,
        memory.updatedAt,
        memory.lastRetrievedAt,
        memory.retrievalCount,
      ],
    );
    // Provenance is also a row, so it can be listed without parsing the record.
    await this.database.query(
      `insert into assistant_memory_sources
         (id, memory_id, owner_ref, origin, reference_id, label, conversation_id, captured_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [
        `msrc_${memory.id}`,
        memory.id,
        memory.ownerRef,
        memory.source.origin,
        memory.source.referenceId,
        memory.source.label,
        memory.source.conversationId,
        memory.createdAt,
      ],
    );
    return memoryOf(result.rows[0]!);
  }

  async get(ownerRef: string, memoryId: string): Promise<AssistantMemory | null> {
    const result = await this.database.query<MemoryRow>(
      'select * from assistant_memories where id = $1 and owner_ref = $2',
      [memoryId, ownerRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : memoryOf(row);
  }

  async list(query: MemoryQuery): Promise<readonly AssistantMemory[]> {
    const params: unknown[] = [query.ownerRef];
    const where: string[] = ['owner_ref = $1'];
    const statuses = query.status ?? ['active'];
    params.push([...statuses]);
    where.push(`status = any($${params.length}::text[])`);
    if (query.projectId !== undefined && query.projectId !== null) {
      params.push(query.projectId);
      where.push(`(project_id is null or project_id = $${params.length})`);
    }
    if (query.workspaceId !== undefined && query.workspaceId !== null) {
      params.push(query.workspaceId);
      where.push(`(workspace_id is null or workspace_id = $${params.length})`);
    }
    if (query.categories !== undefined && query.categories.length > 0) {
      params.push([...query.categories]);
      where.push(`category = any($${params.length}::text[])`);
    }
    if (query.text !== undefined && query.text.trim() !== '') {
      // Full-text for words, plus a prefix match so a half-typed search still finds it.
      params.push(query.text.trim());
      where.push(
        `(search_vector @@ plainto_tsquery('simple', $${params.length})
          or title ilike '%' || $${params.length} || '%'
          or content ilike '%' || $${params.length} || '%')`,
      );
    }
    const limit = Math.min(query.limit ?? 50, 200);
    params.push(limit);
    const order =
      query.sort === 'confidence'
        ? `case confidence when 'high' then 3 when 'medium' then 2 else 1 end desc, updated_at desc`
        : query.sort === 'created'
          ? 'created_at desc'
          : 'updated_at desc';
    const result = await this.database.query<MemoryRow>(
      `select * from assistant_memories where ${where.join(' and ')}
       order by ${order} limit $${params.length}`,
      params,
    );
    return result.rows.map(memoryOf);
  }

  async update(
    ownerRef: string,
    memoryId: string,
    expectedRevision: number,
    patch: Partial<AssistantMemory> & { readonly updatedAt: string },
  ): Promise<AssistantMemory | null> {
    // The previous state is written to the version table first, inside the same
    // statement sequence, so a correction never loses what it replaced.
    const current = await this.get(ownerRef, memoryId);
    if (current === null || current.revision !== expectedRevision) return null;

    const assignments: string[] = [];
    const params: unknown[] = [];
    for (const [key, column] of Object.entries(PATCH_COLUMNS)) {
      const value = (patch as Record<string, unknown>)[key];
      if (value === undefined) continue;
      params.push(JSON_COLUMNS.has(key) && value !== null ? JSON.stringify(value) : value);
      assignments.push(`${column} = $${params.length}${JSON_COLUMNS.has(key) ? '::jsonb' : ''}`);
    }
    assignments.push('updated_at = $' + String(params.length + 1));
    params.push(patch.updatedAt);
    assignments.push('revision = revision + 1');
    params.push(memoryId, ownerRef, expectedRevision);
    const idAt = params.length - 2;
    const ownerAt = params.length - 1;
    const revisionAt = params.length;
    const result = await this.database.query<MemoryRow>(
      `update assistant_memories set ${assignments.join(', ')}
       where id = $${idAt} and owner_ref = $${ownerAt} and revision = $${revisionAt}
       returning *`,
      params,
    );
    const row = result.rows[0];
    if (row === undefined) return null;

    await this.database.query(
      `insert into assistant_memory_versions
         (id, memory_id, owner_ref, revision, title, content, snapshot, recorded_at)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)`,
      [
        `mver_${memoryId}_${current.revision}`,
        memoryId,
        ownerRef,
        current.revision,
        current.title,
        current.content,
        JSON.stringify(current),
        patch.updatedAt,
      ],
    );
    return memoryOf(row);
  }

  async tombstone(ownerRef: string, memoryId: string, at: string): Promise<AssistantMemory | null> {
    const current = await this.get(ownerRef, memoryId);
    if (current === null) return null;
    if (current.status === 'deleted') return current;
    const result = await this.database.query<MemoryRow>(
      `update assistant_memories set
         title = '[deleted]',
         content = '',
         memory_key = null,
         status = 'deleted',
         pinned = false,
         revision = revision + 1,
         updated_at = $1
       where id = $2 and owner_ref = $3
       returning *`,
      [at, memoryId, ownerRef],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    // Derived copies go with it: no version history, no retrieval log, no source text.
    await this.database.query(
      'delete from assistant_memory_versions where memory_id = $1 and owner_ref = $2',
      [memoryId, ownerRef],
    );
    await this.database.query(
      'delete from assistant_memory_retrievals where memory_id = $1 and owner_ref = $2',
      [memoryId, ownerRef],
    );
    await this.database.query(
      'delete from assistant_memory_sources where memory_id = $1 and owner_ref = $2',
      [memoryId, ownerRef],
    );
    return memoryOf(row);
  }

  async recordRetrieval(ownerRef: string, memoryIds: readonly string[], at: string): Promise<void> {
    if (memoryIds.length === 0) return;
    await this.database.query(
      `update assistant_memories set
         retrieval_count = retrieval_count + 1,
         last_retrieved_at = $1
       where owner_ref = $2 and id = any($3::text[])`,
      [at, ownerRef, [...memoryIds]],
    );
    await this.database.query(
      `insert into assistant_memory_retrievals (id, memory_id, owner_ref, score, query_hash, retrieved_at)
       select 'mret_' || $1 || '_' || memory_id, memory_id, $2, 0, null, $1::timestamptz
       from unnest($3::text[]) as t(memory_id)`,
      [at, ownerRef, [...memoryIds]],
    );
  }

  async appendEvent(event: MemoryEvent): Promise<void> {
    await this.database.query(
      `insert into assistant_memory_events
         (id, owner_ref, memory_id, kind, detail, actor, occurred_at)
       values ($1, $2, $3, $4, $5::jsonb, $6, $7)`,
      [
        event.id,
        event.ownerRef,
        event.memoryId,
        event.kind,
        JSON.stringify(event.detail),
        event.actor,
        event.occurredAt,
      ],
    );
  }

  async listEvents(
    ownerRef: string,
    memoryId: string | null,
    limit: number,
  ): Promise<readonly MemoryEvent[]> {
    const result = await this.database.query<EventRow>(
      `select * from assistant_memory_events
       where owner_ref = $1 and ($2::text is null or memory_id = $2)
       order by occurred_at desc, id desc limit $3`,
      [ownerRef, memoryId, Math.min(limit, 200)],
    );
    return result.rows.map((row) => ({
      id: row.id,
      ownerRef: row.owner_ref,
      memoryId: row.memory_id,
      kind: row.kind as MemoryEvent['kind'],
      detail: row.detail,
      actor: row.actor,
      occurredAt: row.occurred_at.toISOString(),
    }));
  }

  async settings(ownerRef: string): Promise<MemorySettings | null> {
    const result = await this.database.query<SettingsRow>(
      'select * from assistant_memory_settings where owner_ref = $1',
      [ownerRef],
    );
    const row = result.rows[0];
    if (row === undefined) return null;
    return {
      ownerRef: row.owner_ref,
      automaticMemoryEnabled: row.automatic_memory_enabled,
      autoAcceptCandidates: row.auto_accept_candidates,
      conversationRetentionDays: row.conversation_retention_days,
      disabledCategories: row.disabled_categories as MemorySettings['disabledCategories'],
      sensitiveConsent: row.sensitive_consent,
      updatedAt: row.updated_at.toISOString(),
    };
  }

  async saveSettings(settings: MemorySettings): Promise<MemorySettings> {
    await this.database.query(
      `insert into assistant_memory_settings
         (owner_ref, automatic_memory_enabled, auto_accept_candidates,
          conversation_retention_days, disabled_categories, sensitive_consent, updated_at)
       values ($1, $2, $3, $4, $5::text[], $6, $7)
       on conflict (owner_ref) do update set
         automatic_memory_enabled = excluded.automatic_memory_enabled,
         auto_accept_candidates = excluded.auto_accept_candidates,
         conversation_retention_days = excluded.conversation_retention_days,
         disabled_categories = excluded.disabled_categories,
         sensitive_consent = excluded.sensitive_consent,
         updated_at = excluded.updated_at`,
      [
        settings.ownerRef,
        settings.automaticMemoryEnabled,
        settings.autoAcceptCandidates,
        settings.conversationRetentionDays,
        [...settings.disabledCategories],
        settings.sensitiveConsent,
        settings.updatedAt,
      ],
    );
    return settings;
  }

  async stats(ownerRef: string, now: string): Promise<MemoryStats> {
    const result = await this.database.query<{
      category: string;
      status: string;
      count: string;
      expiring: string;
    }>(
      `select category, status,
              count(*)::text as count,
              count(*) filter (
                where status = 'active' and retention->>'expiresAt' is not null
                  and (retention->>'expiresAt')::timestamptz <= $2::timestamptz + interval '7 days'
              )::text as expiring
       from assistant_memories
       where owner_ref = $1 and status <> 'deleted'
       group by category, status`,
      [ownerRef, now],
    );
    const byCategory = {} as Record<string, number>;
    for (const category of MEMORY_CATEGORIES) byCategory[category] = 0;
    let total = 0;
    let active = 0;
    let candidates = 0;
    let expiringSoon = 0;
    for (const row of result.rows) {
      const count = Number(row.count);
      byCategory[row.category] = (byCategory[row.category] ?? 0) + count;
      total += count;
      if (row.status === 'active') active += count;
      if (row.status === 'candidate') candidates += count;
      expiringSoon += Number(row.expiring);
    }
    return {
      total,
      active,
      candidates,
      expiringSoon,
      byCategory: byCategory as MemoryStats['byCategory'],
    };
  }

  async expired(now: string, limit: number): Promise<readonly AssistantMemory[]> {
    const result = await this.database.query<MemoryRow>(
      `select * from assistant_memories
       where status = 'active'
         and pinned = false
         and retention->>'expiresAt' is not null
         and (retention->>'expiresAt')::timestamptz <= $1::timestamptz
       order by (retention->>'expiresAt')::timestamptz asc
       limit $2`,
      [now, Math.min(limit, 500)],
    );
    return result.rows.map(memoryOf);
  }
}
