/**
 * Step 75: event triggers.
 *
 * Three tables, and the constraints carry the reliability model:
 *
 *  1. **One trigger per event per workflow.** `unique (workflow_id, event_type)`
 *     makes a double subscription impossible, so one event cannot run the same
 *     workflow twice.
 *  2. **One delivery per event per trigger.** `unique (trigger_id, event_id)` is
 *     the idempotency guarantee: a replayed event cannot create a second delivery,
 *     and therefore cannot start a second run or take a second reservation.
 *  3. **A delivery belongs to a trigger that exists.** The foreign key cascades, so
 *     removing a trigger removes its delivery history with it.
 *  4. **The audit is append-only.** `workflow_trigger_events` refuses an UPDATE in
 *     the database itself, so a configuration change cannot be quietly rewritten.
 *  5. **Nothing is trusted from a request.** `owner_ref` and `project_id` are
 *     written by the engine from the workflow and the event, never from a body.
 */
export const migration031 = {
  version: '031',
  name: 'workflow-triggers',
  sql: `
create table if not exists workflow_triggers (
  id text primary key,
  workflow_id text not null references workflows (id) on delete cascade,
  owner_ref text not null check (owner_ref <> ''),
  project_id text not null,
  event_type text not null check (event_type <> ''),
  conditions jsonb not null default '[]'::jsonb,
  mapping jsonb not null default '[]'::jsonb,
  status text not null check (status in ('active', 'paused')),
  revision integer not null check (revision > 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  created_by text not null,
  unique (workflow_id, event_type)
);

create index if not exists workflow_triggers_match_idx
  on workflow_triggers (owner_ref, project_id, event_type, status);

create table if not exists workflow_event_deliveries (
  id text primary key,
  trigger_id text not null references workflow_triggers (id) on delete cascade,
  workflow_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  project_id text not null,
  event_id text not null check (event_id <> ''),
  event_type text not null check (event_type <> ''),
  status text not null check (status in ('started', 'skipped', 'rejected', 'failed')),
  reason text not null check (reason <> ''),
  detail text not null default '',
  run_id text,
  attempts integer not null default 1 check (attempts > 0),
  occurred_at timestamptz not null,
  recorded_at timestamptz not null,
  payload jsonb not null default '{}'::jsonb,
  unique (trigger_id, event_id)
);

create index if not exists workflow_event_deliveries_history_idx
  on workflow_event_deliveries (workflow_id, recorded_at desc);

create table if not exists workflow_trigger_events (
  id text primary key,
  trigger_id text not null,
  workflow_id text not null,
  owner_ref text not null,
  kind text not null check (kind in ('created', 'updated', 'armed', 'paused', 'removed')),
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null
);

create index if not exists workflow_trigger_events_idx
  on workflow_trigger_events (workflow_id, occurred_at desc);

create or replace function workflow_trigger_events_append_only()
returns trigger as $$
begin
  raise exception 'workflow_trigger_events is append-only';
end;
$$ language plpgsql;

drop trigger if exists workflow_trigger_events_no_update on workflow_trigger_events;
create trigger workflow_trigger_events_no_update
  before update on workflow_trigger_events
  for each row execute function workflow_trigger_events_append_only();
`,
} as const;
