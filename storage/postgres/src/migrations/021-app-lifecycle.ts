export const migration021 = {
  version: '021',
  name: 'app-lifecycle',
  sql: `
-- Step 63: the lifecycle dimension of an application (which is a project).
--
-- Kept in its own table rather than as columns on projects: the project row is
-- read by a dozen existing queries, and adding a state to it would change what
-- "status" means for all of them. Here it is additive - a project without a row
-- simply has not been touched by the lifecycle system yet, and is derived from
-- its own status the first time it is read.

create table if not exists app_lifecycles (
  project_id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  state text not null check (state in (
    'draft', 'creating', 'active', 'development', 'preview', 'published',
    'deployment_pending', 'deploying', 'deployment_failed', 'suspended',
    'archived', 'deletion_pending', 'deleted'
  )),
  settings jsonb not null default '{}'::jsonb,
  revision integer not null default 1 check (revision > 0),
  state_changed_at timestamptz not null,
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint app_lifecycles_project_fk
    foreign key (project_id, owner_ref) references projects (id, owner_ref) on delete cascade
);

create index if not exists app_lifecycles_owner_state_idx
  on app_lifecycles (owner_ref, state);

create table if not exists app_deployments (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  environment text not null check (environment in ('development', 'preview', 'production')),
  status text not null check (status in ('pending', 'running', 'succeeded', 'failed')),
  version text,
  failure_code text,
  failure_message text,
  requested_by text not null,
  started_at timestamptz not null,
  finished_at timestamptz,
  idempotency_key text,
  constraint app_deployments_project_fk
    foreign key (project_id, owner_ref) references projects (id, owner_ref) on delete cascade
);

create index if not exists app_deployments_project_idx
  on app_deployments (project_id, started_at desc);

-- One deployment per idempotency key per application: a retried request finds
-- the original instead of deploying twice.
create unique index if not exists app_deployments_idempotency_idx
  on app_deployments (project_id, idempotency_key)
  where idempotency_key is not null;

-- What a deployment can never be: a success for an application with nothing
-- serving production. The application state rule is enforced above this table;
-- this index only keeps the lookup that proves it fast.
create index if not exists app_deployments_serving_idx
  on app_deployments (project_id)
  where environment = 'production' and status = 'succeeded';

create table if not exists app_lifecycle_events (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  actor text not null check (actor <> ''),
  operation text not null check (operation in (
    'lifecycle.transition', 'settings.update', 'deployment.request', 'deployment.result'
  )),
  from_state text,
  to_state text,
  result text not null check (result in ('applied', 'refused', 'failed')),
  failure_code text,
  detail jsonb not null default '{}'::jsonb,
  idempotency_key text,
  occurred_at timestamptz not null,
  constraint app_lifecycle_events_project_fk
    foreign key (project_id, owner_ref) references projects (id, owner_ref) on delete cascade
);

create index if not exists app_lifecycle_events_project_idx
  on app_lifecycle_events (project_id, occurred_at desc);

create index if not exists app_lifecycle_events_owner_idx
  on app_lifecycle_events (owner_ref, occurred_at desc);

create unique index if not exists app_lifecycle_events_idempotency_idx
  on app_lifecycle_events (project_id, idempotency_key)
  where idempotency_key is not null;
`,
} as const;
