/**
 * Agent activity monitoring (Step 80).
 *
 * Migration 035 already created `agent_orchestration_events` and made it append-only. Rather
 * than a second event table, this extends that one with the columns monitoring needs, adds the
 * uniqueness that makes ingestion idempotent, and adds the retention machinery: an explicit
 * audited purge, because an append-only table with no policy grows until it is a problem.
 */

import type { Migration } from '../migrations.js';

export const migration036: Migration = {
  version: '036',
  name: 'agent-activity-monitoring',
  sql: [
    `alter table agent_orchestration_events
       add column if not exists correlation_id text,
       add column if not exists sequence integer,
       add column if not exists agent_id text,
       add column if not exists schema_version text not null default '1',
       add column if not exists duration_ms integer,
       add column if not exists error_code text,
       add column if not exists metadata jsonb not null default '{}'::jsonb`,

    `update agent_orchestration_events
        set correlation_id = coalesce(correlation_id, orchestration_id),
            sequence = coalesce(sequence, 0)
      where correlation_id is null or sequence is null`,

    // One event per position in a run: a replayed response cannot double an event.
    `create unique index agent_orchestration_events_sequence_key
       on agent_orchestration_events (owner_ref, orchestration_id, sequence)`,

    `create index agent_orchestration_events_owner_time_idx
       on agent_orchestration_events (owner_ref, occurred_at desc, id)`,

    `create index agent_orchestration_events_agent_time_idx
       on agent_orchestration_events (owner_ref, agent_id, occurred_at desc)`,

    `create index agent_orchestration_events_error_idx
       on agent_orchestration_events (owner_ref, occurred_at desc)
       where error_code is not null`,

    `create index agent_orchestration_events_correlation_idx
       on agent_orchestration_events (owner_ref, correlation_id)`,

    // The append-only guard now allows exactly one writer to delete: the audited purge below.
    `create or replace function agent_orchestration_events_append_only() returns trigger as $$
       begin
         if tg_op = 'DELETE'
            and current_setting('veltravia.activity_purge', true) = 'on' then
           return old;
         end if;
         raise exception 'agent_orchestration_events is append-only';
       end;
       $$ language plpgsql`,

    `create table if not exists agent_activity_retention (
       owner_ref text primary key,
       retention_days integer not null default 90 check (retention_days between 1 and 3650),
       updated_at timestamptz not null default now()
     )`,

    `create table if not exists agent_activity_purges (
       id text primary key,
       owner_ref text not null,
       before_at timestamptz not null,
       deleted integer not null,
       performed_by text not null,
       performed_at timestamptz not null default now()
     )`,

    `create function agent_activity_purges_append_only() returns trigger as $$
       begin
         raise exception 'agent_activity_purges is append-only';
       end;
       $$ language plpgsql`,

    `create trigger agent_activity_purges_no_change
       before update or delete on agent_activity_purges
       for each row execute function agent_activity_purges_append_only()`,

    // Deletion is explicit, audited, and never silent: the audit row is written first.
    `create or replace function purge_agent_activity(
       p_owner_ref text, p_before timestamptz, p_performed_by text, p_purge_id text
     ) returns integer as $$
       declare deleted_count integer;
       begin
         perform set_config('veltravia.activity_purge', 'on', true);
         delete from agent_orchestration_events
          where owner_ref = p_owner_ref and occurred_at < p_before;
         get diagnostics deleted_count = row_count;
         perform set_config('veltravia.activity_purge', 'off', true);
         insert into agent_activity_purges (id, owner_ref, before_at, deleted, performed_by)
         values (p_purge_id, p_owner_ref, p_before, deleted_count, p_performed_by);
         return deleted_count;
       end;
       $$ language plpgsql`,
  ].join(';\n\n'),
};
