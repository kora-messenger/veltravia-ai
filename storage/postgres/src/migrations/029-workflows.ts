/**
 * Step 72: the workflow automation engine.
 *
 * Three tables, and the constraints are the reliability model:
 *
 *  1. **One run in flight per workflow.** A partial unique index on
 *     `workflow_id where status in ('queued','running')` makes a second
 *     concurrent run impossible, not merely discouraged. The engine's own check
 *     is a courtesy; this is the guarantee.
 *  2. **One run per idempotency key.** A partial unique index on
 *     `(workflow_id, idempotency_key)` means a retried request cannot create a
 *     second run, so it cannot create a second charge either.
 *  3. **A terminal run carries its completion time, and a live run does not.**
 *     A row cannot be tidied into looking finished without the timestamp.
 *  4. **Ownership is the composite key.** `(project_id, owner_ref)` references
 *     `projects (id, owner_ref)`, so the database itself refuses a workflow
 *     attached to somebody else's application.
 *  5. **The audit is append-only by shape.** `workflow_events` carries no step
 *     input or output, has no foreign key to `workflows` so it survives a delete,
 *     and no route updates or deletes from it.
 */
export const migration029 = {
  version: '029',
  name: 'workflows',
  sql: `
create table if not exists workflows (
  id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  project_id text not null,
  workspace_id text,
  name text not null check (name <> '' and char_length(name) <= 80),
  description text not null default '' check (char_length(description) <= 500),
  definition jsonb not null,
  status text not null check (status in ('draft', 'active', 'paused', 'disabled', 'archived')),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  last_run_at timestamptz,
  run_count integer not null default 0 check (run_count >= 0),
  activated_at timestamptz,
  archived_at timestamptz,
  constraint workflows_archived_shape check (
    (status = 'archived' and archived_at is not null)
    or (status <> 'archived' and archived_at is null)
  ),
  constraint workflows_project_fkey
    foreign key (project_id, owner_ref) references projects (id, owner_ref) on delete cascade
);

create index if not exists workflows_owner_idx on workflows (owner_ref, updated_at desc);
create index if not exists workflows_project_idx on workflows (project_id, created_at desc);

create table if not exists workflow_runs (
  id text primary key,
  workflow_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  project_id text not null,
  workspace_id text,
  status text not null check (
    status in ('queued', 'running', 'completed', 'failed', 'cancelled', 'partially_completed')
  ),
  stage text not null default 'queued' check (char_length(stage) <= 120),
  attempt integer not null default 1 check (attempt >= 1),
  retry_of text,
  idempotency_key text check (
    idempotency_key is null or char_length(idempotency_key) between 1 and 100
  ),
  task_id text,
  input jsonb not null default '{}'::jsonb,
  output jsonb not null default '{}'::jsonb,
  error jsonb,
  usage jsonb not null,
  started_at timestamptz,
  completed_at timestamptz,
  deadline_at timestamptz not null,
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint workflow_runs_workflow_fkey
    foreign key (workflow_id) references workflows (id) on delete cascade,
  constraint workflow_runs_terminal_shape check (
    (status in ('completed', 'failed', 'cancelled', 'partially_completed') and completed_at is not null)
    or (status in ('queued', 'running') and completed_at is null)
  ),
  constraint workflow_runs_retry_shape check (retry_of is null or retry_of <> id)
);

-- The concurrency guarantee: one live run per workflow.
create unique index if not exists workflow_runs_active_idx
  on workflow_runs (workflow_id) where status in ('queued', 'running');

-- The idempotency guarantee: one run per key per workflow.
create unique index if not exists workflow_runs_idempotency_idx
  on workflow_runs (workflow_id, idempotency_key) where idempotency_key is not null;

create index if not exists workflow_runs_history_idx
  on workflow_runs (workflow_id, created_at desc);

create table if not exists workflow_events (
  id text primary key,
  workflow_id text not null,
  run_id text,
  kind text not null,
  actor text not null check (actor <> ''),
  occurred_at timestamptz not null,
  detail jsonb not null default '{}'::jsonb
);

create index if not exists workflow_events_workflow_idx
  on workflow_events (workflow_id, occurred_at);
`,
};
