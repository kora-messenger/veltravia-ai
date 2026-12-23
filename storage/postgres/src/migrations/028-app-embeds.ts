/**
 * Step 71: secure app embedding.
 *
 * Two tables, and the constraints are the security model:
 *
 *  1. **One live token per hash.** `token_hash` is unique, so a token can never
 *     name two configurations, and the raw token is not stored at all.
 *  2. **Revocation is a state, not a deletion.** A revoked row must carry its
 *     date and actor, and a row that is not revoked must carry neither, so the
 *     record cannot be tidied into looking as if it was never revoked.
 *  3. **An allowlist is never empty.** `cardinality(origins) between 1 and 10`,
 *     so no row can exist that would mean "frameable anywhere".
 *  4. **The audit is append-only by shape.** It carries no token, no hash and no
 *     account data, and no route updates or deletes from it.
 */
export const migration028 = {
  version: '028',
  name: 'app-embeds',
  sql: `
create table if not exists app_embeds (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  name text not null check (name <> '' and char_length(name) <= 80),
  token_hash text not null check (char_length(token_hash) = 64),
  token_hint text not null default '',
  origins text[] not null,
  status text not null check (
    status in ('pending', 'active', 'disabled', 'revoked', 'expired', 'unavailable')
  ),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  expires_at timestamptz,
  activated_at timestamptz,
  revoked_at timestamptz,
  revoked_by text,
  constraint app_embeds_origins_count check (cardinality(origins) between 1 and 10),
  constraint app_embeds_expiry_after_creation check (expires_at is null or expires_at > created_at),
  constraint app_embeds_revocation_complete check (
    (status = 'revoked' and revoked_at is not null and revoked_by is not null)
    or (status <> 'revoked' and revoked_at is null and revoked_by is null)
  ),
  constraint app_embeds_token_unique unique (token_hash),
  constraint app_embeds_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create index if not exists app_embeds_project_idx on app_embeds (project_id, created_at desc);

create table if not exists app_embed_events (
  id text primary key,
  embed_id text not null,
  project_id text not null default '',
  kind text not null,
  actor text not null check (actor <> ''),
  occurred_at timestamptz not null,
  detail jsonb not null default '{}'::jsonb
);

create index if not exists app_embed_events_embed_idx on app_embed_events (embed_id, occurred_at);
`,
};
