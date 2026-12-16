/**
 * Step 65: App remixing and templates.
 *
 * Four tables, and the shape of each one is a decision:
 *
 *  - `app_templates` is the catalogue row: what a template is called, who owns
 *    it, who may see it, and which revision is current. It holds no file content,
 *    so a listing never touches a blob.
 *  - `app_template_revisions` is the content, and it is APPEND-ONLY. A revision is
 *    what a template handed out; editing it later would rewrite history for every
 *    application already built from it, so there is no update path in the store.
 *    The manifest is one JSON document plus the checksum that identifies it.
 *  - `app_instantiations` is provenance AND idempotency. One row per copy: which
 *    template revision (or which source application) it came from, which
 *    application it produced, and the key that makes a retry safe. It has NO
 *    foreign key to `projects`, for the same reason `app_trash_entries` has none:
 *    the record has to outlive the application it describes, and a cascade would
 *    delete the only evidence that a remix ever happened.
 *  - `app_template_events` is the audit trail. `detail` carries counts and codes
 *    only - never file content, never a credential value.
 *
 * No column here stores a secret, an environment value or a deployment
 * credential, because none of those may cross from one application into another.
 */
export const migration023 = {
  version: '023',
  name: 'app-templates',
  sql: `
create table if not exists app_templates (
  id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  name text not null check (name <> ''),
  description text not null default '',
  category text not null default 'other' check (category in (
    'starter', 'web-app', 'mobile-app', 'backend-api', 'dashboard',
    'store', 'content', 'automation', 'other'
  )),
  tags jsonb not null default '[]'::jsonb check (jsonb_typeof(tags) = 'array'),
  visibility text not null default 'private' check (visibility in ('private', 'public', 'official')),
  status text not null default 'draft' check (status in ('draft', 'published', 'archived')),
  source_project_id text,
  author_name text not null default '',
  latest_revision integer check (latest_revision is null or latest_revision > 0),
  revision integer not null default 1 check (revision > 0),
  compatibility jsonb not null default '{}'::jsonb,
  use_count integer not null default 0 check (use_count >= 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  -- A published template must point at content: a listing that offers a copy of
  -- nothing is worse than no listing.
  constraint app_templates_published_has_revision
    check (status <> 'published' or latest_revision is not null)
);

-- One name per account, case-insensitively: two "Store front" templates are a
-- listing problem the owner cannot untangle afterwards.
create unique index if not exists app_templates_owner_name_key
  on app_templates (owner_ref, lower(name));

create index if not exists app_templates_catalogue_idx
  on app_templates (status, visibility, updated_at desc);

create index if not exists app_templates_owner_idx
  on app_templates (owner_ref, updated_at desc);

create table if not exists app_template_revisions (
  id text primary key,
  template_id text not null references app_templates (id) on delete cascade,
  revision integer not null check (revision > 0),
  manifest jsonb not null,
  checksum text not null check (checksum like 'sha256:%'),
  file_count integer not null check (file_count >= 0),
  total_bytes integer not null check (total_bytes >= 0),
  created_by text not null check (created_by <> ''),
  created_at timestamptz not null,
  unique (template_id, revision)
);

create index if not exists app_template_revisions_template_idx
  on app_template_revisions (template_id, revision desc);

create table if not exists app_instantiations (
  id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  kind text not null check (kind in ('template', 'remix')),
  template_id text,
  template_revision integer,
  source_project_id text,
  project_id text,
  workspace_id text,
  idempotency_key text not null check (idempotency_key <> ''),
  status text not null check (status in ('completed', 'failed')),
  failure_code text,
  file_count integer not null default 0 check (file_count >= 0),
  created_at timestamptz not null,
  completed_at timestamptz,
  -- One key produces one answer per account. The database enforces it so a retry
  -- that races its own first attempt cannot build a second application.
  unique (owner_ref, idempotency_key)
);

create index if not exists app_instantiations_owner_idx
  on app_instantiations (owner_ref, created_at desc);

create index if not exists app_instantiations_project_idx
  on app_instantiations (project_id);

create table if not exists app_template_events (
  id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  template_id text,
  project_id text,
  action text not null check (action in (
    'template.created', 'template.updated', 'template.published',
    'template.unpublished', 'template.archived', 'template.revision.added',
    'application.from_template', 'application.remixed', 'remix.failed',
    'authorization.denied'
  )),
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null
);

create index if not exists app_template_events_owner_idx
  on app_template_events (owner_ref, occurred_at desc);

create index if not exists app_template_events_template_idx
  on app_template_events (template_id, occurred_at desc);
`,
};
