/**
 * Step 76: schedules and their occurrences.
 *
 * Three tables, and the constraints do the reliability work that a comment cannot:
 *
 *  1. `unique (schedule_id, occurrence_at)` on the occurrences table is what makes
 *     a claim atomic. `insert ... on conflict do nothing` either wins the row or
 *     tells the worker, truthfully, that someone else already has it.
 *  2. `idempotency_key` is unique, so one occurrence can never become two runs.
 *  3. The partial indexes on `next_run_at`, `lease_expires_at` and `next_retry_at`
 *     keep the worker's three queries small as history grows.
 *  4. `workflow_schedule_events` is append-only by trigger, and deliberately has
 *     no foreign key: the audit of what happened must outlive the schedule itself.
 */

import type { Migration } from '../migrations.js';

export const migration032: Migration = {
  version: '032',
  name: 'workflow-schedules',
  sql: [
    `create table workflow_schedules (
       id text primary key,
       workflow_id text not null references workflows (id) on delete cascade,
       workflow_revision integer not null check (workflow_revision > 0),
       owner_ref text not null,
       project_id text not null,
       name text not null,
       description text not null default '',
       rule jsonb not null,
       time_zone text not null,
       status text not null check (status in ('active', 'paused', 'completed', 'cancelled')),
       starts_at timestamptz,
       ends_at timestamptz,
       next_run_at timestamptz,
       last_run_at timestamptz,
       retry jsonb not null,
       last_error text,
       revision integer not null check (revision > 0),
       created_by text,
       created_at timestamptz not null,
       updated_at timestamptz not null,
       check (ends_at is null or starts_at is null or ends_at > starts_at)
     )`,
    `create index workflow_schedules_owner_idx
       on workflow_schedules (owner_ref, created_at desc)`,
    `create index workflow_schedules_workflow_idx on workflow_schedules (workflow_id)`,
    `create index workflow_schedules_due_idx
       on workflow_schedules (next_run_at)
       where status = 'active' and next_run_at is not null`,
    `create table workflow_schedule_occurrences (
       id text primary key,
       schedule_id text not null references workflow_schedules (id) on delete cascade,
       workflow_id text not null,
       owner_ref text not null,
       project_id text not null,
       occurrence_at timestamptz not null,
       idempotency_key text not null unique,
       status text not null check (
         status in ('claimed', 'running', 'succeeded', 'failed', 'skipped', 'exhausted')
       ),
       attempt integer not null check (attempt > 0),
       claim_owner text,
       lease_expires_at timestamptz,
       run_id text,
       error_code text,
       error_message text,
       next_retry_at timestamptz,
       claimed_at timestamptz,
       started_at timestamptz,
       finished_at timestamptz,
       revision integer not null check (revision > 0),
       unique (schedule_id, occurrence_at)
     )`,
    `create index workflow_schedule_occurrences_owner_idx
       on workflow_schedule_occurrences (owner_ref, schedule_id, occurrence_at desc)`,
    `create index workflow_schedule_occurrences_lease_idx
       on workflow_schedule_occurrences (lease_expires_at)
       where status in ('claimed', 'running')`,
    `create index workflow_schedule_occurrences_retry_idx
       on workflow_schedule_occurrences (next_retry_at)
       where status = 'failed' and next_retry_at is not null`,
    `create table workflow_schedule_events (
       id text primary key,
       schedule_id text not null,
       workflow_id text not null,
       owner_ref text not null,
       kind text not null,
       detail jsonb not null default '{}'::jsonb,
       occurred_at timestamptz not null
     )`,
    `create index workflow_schedule_events_schedule_idx
       on workflow_schedule_events (owner_ref, schedule_id, occurred_at)`,
    `create function workflow_schedule_events_append_only() returns trigger as $$
     begin
       raise exception 'workflow_schedule_events is append-only';
     end;
     $$ language plpgsql`,
    `create trigger workflow_schedule_events_no_update
       before update or delete on workflow_schedule_events
       for each row execute function workflow_schedule_events_append_only()`,
  ].join(';\n\n'),
};
