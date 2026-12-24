/**
 * Step 77: background agent jobs and their audit trail.
 *
 * The queue is a table, and the constraints are what make it safe:
 *
 *  1. `max_attempts` is bounded by a check, so no row can ask to be retried for ever.
 *  2. The partial index on `(priority desc, created_at)` where `status = 'queued'`
 *     is the queue the worker claims from, and it stays small as history grows.
 *  3. The partial index on `lease_expires_at` is the recovery scan: abandoned work is
 *     found without reading finished rows.
 *  4. `background_job_events` is append-only by trigger and has no foreign key, so
 *     the record of what happened outlives the job it describes.
 */

import type { Migration } from '../migrations.js';

export const migration033: Migration = {
  version: '033',
  name: 'background-jobs',
  sql: [
    `create table background_jobs (
       id text primary key,
       owner_ref text not null,
       workspace_id text,
       project_id text not null,
       title text not null,
       instruction text not null,
       status text not null check (
         status in ('queued', 'planning', 'assigned', 'running', 'blocked',
                    'partially_completed', 'awaiting_review', 'completed', 'failed', 'cancelled')
       ),
       stage text not null check (
         stage in ('queued', 'planning', 'assigning', 'executing', 'verifying',
                   'awaiting_approval', 'awaiting_review', 'finished')
       ),
       priority integer not null default 0 check (priority >= 0 and priority <= 9),
       task_id text,
       attempts integer not null default 0 check (attempts >= 0),
       max_attempts integer not null check (max_attempts between 1 and 3),
       claim_owner text,
       claim_token text,
       lease_expires_at timestamptz,
       heartbeat_at timestamptz,
       next_attempt_at timestamptz,
       cancel_requested_at timestamptz,
       cancel_requested_by text,
       cancel_reason text,
       approval_id text,
       blocked_reason text,
       blocked_detail text,
       progress jsonb not null,
       usage jsonb not null,
       result jsonb,
       error_code text,
       error_message text,
       revision integer not null check (revision > 0),
       created_by text,
       created_at timestamptz not null,
       updated_at timestamptz not null,
       started_at timestamptz,
       finished_at timestamptz
     )`,
    `create index background_jobs_owner_idx
       on background_jobs (owner_ref, created_at desc)`,
    `create index background_jobs_project_idx on background_jobs (owner_ref, project_id)`,
    `create index background_jobs_queue_idx
       on background_jobs (priority desc, created_at)
       where status = 'queued'`,
    `create index background_jobs_lease_idx
       on background_jobs (lease_expires_at)
       where lease_expires_at is not null`,
    `create table background_job_events (
       id text primary key,
       job_id text not null,
       owner_ref text not null,
       kind text not null,
       status text not null,
       stage text not null,
       detail jsonb not null,
       actor text,
       occurred_at timestamptz not null
     )`,
    `create index background_job_events_job_idx
       on background_job_events (job_id, occurred_at desc)`,
    `create function background_job_events_append_only() returns trigger as $$
       begin
         raise exception 'background_job_events is append-only';
       end;
       $$ language plpgsql`,
    `create trigger background_job_events_no_update
       before update or delete on background_job_events
       for each row execute function background_job_events_append_only()`,
  ].join(';\n\n'),
};
