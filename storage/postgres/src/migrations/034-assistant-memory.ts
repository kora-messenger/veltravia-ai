/**
 * Assistant memory (Step 78).
 *
 * Six tables, each with one job:
 *
 *  - `assistant_memories` is the record. The generated `search_vector` and its GIN
 *    index are the search: PostgreSQL full-text, in the database that already holds
 *    the data, rather than a second index that could drift.
 *  - `assistant_memory_versions` keeps what a record used to say, so a correction is
 *    readable rather than a silent overwrite.
 *  - `assistant_memory_sources` keeps provenance as rows, so a source can be listed
 *    and counted without parsing JSON.
 *  - `assistant_memory_retrievals` records what was actually used and when.
 *  - `assistant_memory_events` is the audit, append-only by trigger and with no foreign
 *    key, so it outlives the record it describes.
 *  - `assistant_memory_settings` holds the owner's switches, one row per owner.
 *
 * Deletion clears content in place and removes the versions and retrievals derived from
 * it, so deleted text has nowhere left to live; the audit keeps ids and kinds only.
 */

import type { Migration } from '../migrations.js';

export const migration034: Migration = {
  version: '034',
  name: 'assistant-memory',
  sql: [
    `create table assistant_memories (
       id text primary key,
       owner_ref text not null,
       workspace_id text,
       project_id text,
       category text not null check (
         category in ('user', 'project', 'conversation', 'task', 'knowledge', 'temporary')
       ),
       memory_key text,
       title text not null,
       content text not null,
       source jsonb not null,
       confidence text not null check (confidence in ('high', 'medium', 'low')),
       verification text not null check (verification in ('verified', 'unverified', 'stale')),
       sensitivity text not null check (sensitivity in ('public', 'internal', 'private', 'sensitive')),
       status text not null check (
         status in ('candidate', 'active', 'archived', 'superseded', 'deleted')
       ),
       retention jsonb not null,
       pinned boolean not null default false,
       fingerprint text not null,
       supersedes_id text,
       revision integer not null check (revision > 0),
       created_at timestamptz not null,
       updated_at timestamptz not null,
       last_retrieved_at timestamptz,
       retrieval_count integer not null default 0 check (retrieval_count >= 0),
       search_vector tsvector generated always as (
         setweight(to_tsvector('simple', coalesce(title, '')), 'A') ||
         setweight(to_tsvector('simple', coalesce(content, '')), 'B') ||
         setweight(to_tsvector('simple', coalesce(memory_key, '')), 'A')
       ) stored
     )`,
    `create index assistant_memories_owner_idx
       on assistant_memories (owner_ref, status, updated_at desc)`,
    `create index assistant_memories_scope_idx
       on assistant_memories (owner_ref, project_id, workspace_id)`,
    `create index assistant_memories_category_idx
       on assistant_memories (owner_ref, category)`,
    `create index assistant_memories_search_idx on assistant_memories using gin (search_vector)`,
    /* Duplicate lookups, not a uniqueness rule: the same statement may legitimately
       exist in two projects, so the service decides, not the schema. */
    `create index assistant_memories_fingerprint_idx
       on assistant_memories (owner_ref, fingerprint)`,
    `create index assistant_memories_expiry_idx
       on assistant_memories ((retention->>'expiresAt'))
       where status = 'active'`,
    `create table assistant_memory_versions (
       id text primary key,
       memory_id text not null,
       owner_ref text not null,
       revision integer not null,
       title text not null,
       content text not null,
       snapshot jsonb not null,
       recorded_at timestamptz not null
     )`,
    `create index assistant_memory_versions_idx
       on assistant_memory_versions (owner_ref, memory_id, revision desc)`,
    `create table assistant_memory_sources (
       id text primary key,
       memory_id text not null,
       owner_ref text not null,
       origin text not null,
       reference_id text,
       label text,
       conversation_id text,
       captured_at timestamptz not null
     )`,
    `create index assistant_memory_sources_idx
       on assistant_memory_sources (owner_ref, memory_id)`,
    `create table assistant_memory_retrievals (
       id text primary key,
       memory_id text not null,
       owner_ref text not null,
       score double precision not null,
       query_hash text,
       retrieved_at timestamptz not null
     )`,
    `create index assistant_memory_retrievals_idx
       on assistant_memory_retrievals (owner_ref, memory_id, retrieved_at desc)`,
    `create table assistant_memory_events (
       id text primary key,
       owner_ref text not null,
       memory_id text,
       kind text not null,
       detail jsonb not null,
       actor text,
       occurred_at timestamptz not null
     )`,
    `create index assistant_memory_events_idx
       on assistant_memory_events (owner_ref, occurred_at desc)`,
    `create index assistant_memory_events_memory_idx
       on assistant_memory_events (owner_ref, memory_id, occurred_at desc)`,
    `create function assistant_memory_events_append_only() returns trigger as $$
       begin
         raise exception 'assistant_memory_events is append-only';
       end;
       $$ language plpgsql`,
    `create trigger assistant_memory_events_no_update
       before update or delete on assistant_memory_events
       for each row execute function assistant_memory_events_append_only()`,
    `create table assistant_memory_settings (
       owner_ref text primary key,
       automatic_memory_enabled boolean not null default false,
       auto_accept_candidates boolean not null default false,
       conversation_retention_days integer check (
         conversation_retention_days is null or conversation_retention_days between 1 and 3650
       ),
       disabled_categories text[] not null default '{}',
       sensitive_consent boolean not null default false,
       updated_at timestamptz not null
     )`,
  ].join(';\n\n'),
};
