/**
 * Multi-agent orchestration (Step 79).
 *
 * Three tables and one rule. The rule: this platform owns the record, because the Python
 * engine is stateless and may be replaced, restarted or run twice. A plan that exists only in
 * a process is a plan that disappears with the process, and a delegated task with no row is
 * work the owner cannot see.
 *
 *  - `agent_orchestrations` is the run: instruction, status, plan, limits, usage and outcome.
 *    `(owner_ref, idempotency_key)` is unique, so a retried submission resumes the first run
 *    rather than paying for a second.
 *  - `agent_orchestration_tasks` is each delegated task, one row per agent task, with its
 *    dependency list, attempt count and verification.
 *  - `agent_orchestration_events` is append-only by trigger, and carries no foreign key so the
 *    audit outlives the run it describes.
 */

import type { Migration } from '../migrations.js';

export const migration035: Migration = {
  version: '035',
  name: 'multi-agent-orchestration',
  sql: [
    `create table agent_orchestrations (
       id text primary key,
       owner_ref text not null,
       project_id text,
       workspace_id text,
       instruction text not null,
       status text not null check (
         status in ('queued', 'running', 'completed', 'partially_completed', 'failed',
                    'cancelled', 'budget_exhausted', 'engine_unavailable')
       ),
       limits jsonb not null,
       plan jsonb,
       usage jsonb not null default '{}'::jsonb,
       engine_version text,
       contract_version text,
       incomplete_reason text,
       error jsonb,
       idempotency_key text,
       revision integer not null default 1 check (revision > 0),
       created_at timestamptz not null,
       updated_at timestamptz not null,
       started_at timestamptz,
       finished_at timestamptz
     )`,
    `create unique index agent_orchestrations_idempotency_idx
       on agent_orchestrations (owner_ref, idempotency_key)
       where idempotency_key is not null`,
    `create index agent_orchestrations_owner_idx
       on agent_orchestrations (owner_ref, created_at desc)`,
    `create index agent_orchestrations_project_idx
       on agent_orchestrations (owner_ref, project_id, created_at desc)`,
    `create index agent_orchestrations_status_idx
       on agent_orchestrations (owner_ref, status)`,
    `create table agent_orchestration_tasks (
       id text primary key,
       orchestration_id text not null,
       owner_ref text not null,
       task_id text not null,
       agent_id text not null,
       task_type text not null,
       title text not null,
       depends_on text[] not null default '{}',
       status text not null check (
         status in ('pending', 'running', 'completed', 'partial', 'failed', 'cancelled', 'skipped')
       ),
       attempt integer not null default 0 check (attempt >= 0),
       summary text not null default '',
       error text,
       usage jsonb not null default '{}'::jsonb,
       verification jsonb not null default '{}'::jsonb,
       updated_at timestamptz not null,
       unique (owner_ref, orchestration_id, task_id)
     )`,
    `create index agent_orchestration_tasks_run_idx
       on agent_orchestration_tasks (owner_ref, orchestration_id)`,
    `create table agent_orchestration_events (
       id text primary key,
       owner_ref text not null,
       orchestration_id text not null,
       kind text not null,
       detail jsonb not null,
       occurred_at timestamptz not null
     )`,
    `create index agent_orchestration_events_idx
       on agent_orchestration_events (owner_ref, orchestration_id, occurred_at)`,
    `create function agent_orchestration_events_append_only() returns trigger as $$
       begin
         raise exception 'agent_orchestration_events is append-only';
       end;
       $$ language plpgsql`,
    `create trigger agent_orchestration_events_no_update
       before update or delete on agent_orchestration_events
       for each row execute function agent_orchestration_events_append_only()`,
  ].join(';\n\n'),
};
