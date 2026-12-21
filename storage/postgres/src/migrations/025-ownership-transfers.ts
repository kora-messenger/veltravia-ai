/**
 * Step 67: ownership transfers.
 *
 * Three things happen here.
 *
 * 1. `app_transfers` holds the request itself: one row per hand-over, with its
 *    own revision so a stale answer cannot be replayed. A partial unique index
 *    allows at most one *pending* transfer per application, which is what stops
 *    two recipients being offered the same application at once.
 *
 * 2. `app_transfer_events` is the append-only record: created, accepted,
 *    declined, cancelled, expired, ownership changed. Nothing in this codebase
 *    updates or deletes a row in it, and the columns carry identifiers, field
 *    names and counts - never a token, a secret or a credential.
 *
 * 3. The composite foreign keys that tie project-scoped rows to
 *    `projects (id, owner_ref)` gain `ON UPDATE CASCADE`. That is what makes an
 *    ownership change atomic: a single UPDATE of `projects.owner_ref` moves all
 *    seventeen dependent tables inside one transaction, or moves none of them.
 *    Without it the only way to change an owner is to update each child first,
 *    which no ordering satisfies while the foreign keys are immediate.
 */
export const migration025 = {
  version: '025',
  name: 'ownership-transfers',
  sql: `
create table if not exists app_transfers (
  id text primary key,
  project_id text not null,
  application_name text not null default '',
  from_owner_ref text not null check (from_owner_ref <> ''),
  to_owner_ref text not null check (to_owner_ref <> ''),
  status text not null check (status in ('pending', 'accepted', 'declined', 'cancelled', 'expired')),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  decided_at timestamptz null,
  decided_by text null,
  reason text null,
  created_by text not null,
  constraint app_transfers_distinct_accounts check (from_owner_ref <> to_owner_ref),
  constraint app_transfers_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create index if not exists app_transfers_project_idx
  on app_transfers (project_id, created_at desc);
create index if not exists app_transfers_outgoing_idx
  on app_transfers (from_owner_ref, created_at desc);
create index if not exists app_transfers_incoming_idx
  on app_transfers (to_owner_ref, status, created_at desc);
create unique index if not exists app_transfers_one_pending_per_project
  on app_transfers (project_id) where status = 'pending';

create table if not exists app_transfer_events (
  id text primary key,
  transfer_id text not null,
  project_id text not null,
  kind text not null check (kind in (
    'transfer.created',
    'transfer.accepted',
    'transfer.declined',
    'transfer.cancelled',
    'transfer.expired',
    'ownership.changed'
  )),
  actor text not null,
  occurred_at timestamptz not null,
  detail jsonb not null default '{}'::jsonb,
  constraint app_transfer_events_transfer_fkey
    foreign key (transfer_id) references app_transfers (id) on delete cascade
);

create index if not exists app_transfer_events_transfer_idx
  on app_transfer_events (transfer_id, occurred_at);

/*
 * Make an owner change a single statement.
 *
 * Every project-scoped table carries (project_id, owner_ref) with a composite
 * foreign key to projects (id, owner_ref). Recreating those constraints with
 * ON UPDATE CASCADE lets one UPDATE of the project row carry all of them along,
 * atomically, inside the transaction that performs the transfer. The loop is
 * driven by the catalogue rather than a hard-coded list so a table added by a
 * later migration is covered too.
 */
do $$
declare
  target regclass := to_regclass('projects');
  r record;
  def text;
begin
  if target is null then
    return;
  end if;
  for r in
    select c.oid, c.conrelid::regclass::text as tbl, c.conname,
           pg_get_constraintdef(c.oid) as def
    from pg_constraint c
    where c.contype = 'f'
      and c.confrelid = target
      and c.confupdtype <> 'c'
  loop
    def := r.def;
    if position(' ON UPDATE' in def) = 0 then
      if position(' ON DELETE' in def) > 0 then
        def := replace(def, ' ON DELETE', ' ON UPDATE CASCADE ON DELETE');
      else
        def := def || ' ON UPDATE CASCADE';
      end if;
    end if;
    execute format('alter table %s drop constraint %I', r.tbl, r.conname);
    execute format('alter table %s add constraint %I %s', r.tbl, r.conname, def);
  end loop;
end $$;
`,
} as const;
