/**
 * Step 64: App Trash & Recovery.
 *
 * Two tables, and the reason each one has no foreign key to `projects` is the
 * whole point of the step:
 *
 *  - `app_trash_entries` is the recovery record. While an application sits in
 *    Trash its project row still exists, so a cascade would be harmless - but the
 *    entry also has to SURVIVE a permanent deletion, and it is then the only thing
 *    left that says the application ever existed. A cascade would erase the
 *    tombstone at exactly the moment it becomes the record.
 *  - `app_trash_events` is the audit trail of entering, restoring and purging.
 *    Same reasoning: a purge that deleted its own audit trail would be
 *    unauditable.
 *
 * Nothing here stores a file's contents, a credential or an environment value.
 * The entry keeps the application's name and type so a Trash screen can render it
 * after the application itself is gone.
 */
export const migration022 = {
  version: '022',
  name: 'app-trash',
  sql: `
create table if not exists app_trash_entries (
  project_id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  app_name text not null check (app_name <> ''),
  app_description text not null default '',
  project_type text not null,
  workspace_id text,
  state_before_deletion text not null,
  lifecycle_revision_at_deletion integer not null check (lifecycle_revision_at_deletion > 0),
  project_revision_at_deletion integer not null check (project_revision_at_deletion > 0),
  deleted_at timestamptz not null,
  deleted_by text not null check (deleted_by <> ''),
  purge_after timestamptz not null,
  status text not null check (status in (
    'in_trash', 'restoring', 'restored', 'purge_failed', 'purged'
  )),
  purge_attempts integer not null default 0 check (purge_attempts >= 0),
  last_purge_attempt_at timestamptz,
  last_failure_code text,
  restored_at timestamptz,
  restored_by text,
  purged_at timestamptz,
  purged_by text,
  revision integer not null default 1 check (revision > 0),
  updated_at timestamptz not null,
  -- The deadline is always after the deletion: a row that says otherwise would
  -- be an application that was never recoverable, which is not what Trash means.
  constraint app_trash_entries_deadline_check check (purge_after > deleted_at)
);

-- The listing is always "this account's Trash, newest first".
create index if not exists app_trash_entries_owner_idx
  on app_trash_entries (owner_ref, deleted_at desc);

-- The sweep asks one question: which entries are due and still eligible.
create index if not exists app_trash_entries_due_idx
  on app_trash_entries (purge_after)
  where status in ('in_trash', 'purge_failed');

create table if not exists app_trash_events (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  actor text not null check (actor <> ''),
  operation text not null check (operation in (
    'trash.enter', 'trash.restore', 'trash.purge', 'trash.purge_attempt', 'trash.denied'
  )),
  result text not null check (result in ('applied', 'refused', 'failed')),
  failure_code text,
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null
);

create index if not exists app_trash_events_project_idx
  on app_trash_events (project_id, occurred_at desc);

create index if not exists app_trash_events_owner_idx
  on app_trash_events (owner_ref, occurred_at desc);
`,
} as const;
