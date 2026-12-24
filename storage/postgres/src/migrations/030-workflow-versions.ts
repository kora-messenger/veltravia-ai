/**
 * Step 74: workflow versions.
 *
 * One table, and the constraints are the history model:
 *
 *  1. **A version number is written once.** `unique (workflow_id, version)` means a
 *     snapshot cannot be overwritten or re-created under the same number.
 *  2. **A snapshot cannot be edited.** A `before update` trigger raises, so history
 *     is append-only in the database and not only by convention. Deletion happens
 *     only through the workflow itself (the cascade below), which is what removing
 *     an application's automation means.
 *  3. **A restore says what it came from.** A `restore` row must carry
 *     `restored_from`, and any other row must not, so history cannot be tidied into
 *     looking as if a restore was an ordinary save.
 *  4. **The fingerprint is a fingerprint.** `checksum` is 16 hex characters and is
 *     used only to answer "did anything change"; nothing is trusted because of it.
 *     It is deliberately not unique: restoring version 1 after version 2 is
 *     legitimate and produces a snapshot whose content matches version 1 again.
 *  5. **Ownership travels with the row.** `owner_ref` and `project_id` are copied
 *     onto every version, so a version can never be read as belonging to another
 *     account even if a query forgets to join the workflow.
 */
export const migration030 = {
  version: '030',
  name: 'workflow-versions',
  sql: `
create table if not exists workflow_versions (
  id text primary key,
  workflow_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  project_id text not null,
  version integer not null check (version > 0),
  revision integer not null check (revision > 0),
  name text not null check (name <> '' and char_length(name) <= 80),
  description text not null default '' check (char_length(description) <= 500),
  definition jsonb not null,
  checksum text not null check (checksum ~ '^[0-9a-f]{16}$'),
  source text not null check (source in ('save', 'restore', 'recovered')),
  restored_from integer check (restored_from is null or restored_from > 0),
  created_by text,
  created_at timestamptz not null,
  constraint workflow_versions_number_unique unique (workflow_id, version),
  constraint workflow_versions_restore_shape check (
    (source = 'restore' and restored_from is not null)
    or (source <> 'restore' and restored_from is null)
  ),
  constraint workflow_versions_workflow_fkey
    foreign key (workflow_id) references workflows (id) on delete cascade
);

create index if not exists workflow_versions_history_idx
  on workflow_versions (workflow_id, version desc);

create or replace function workflow_versions_immutable() returns trigger as $$
begin
  raise exception 'workflow_versions rows are immutable';
end;
$$ language plpgsql;

drop trigger if exists workflow_versions_no_update on workflow_versions;
create trigger workflow_versions_no_update
  before update on workflow_versions
  for each row execute function workflow_versions_immutable();
`,
} as const;
