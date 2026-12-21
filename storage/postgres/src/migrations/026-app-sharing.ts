/**
 * Step 68: application sharing and workspace groups.
 *
 * Six tables, and the constraints are the security model rather than decoration:
 *
 *  - `app_shares` is the only way one account is given access to another's
 *    application. `member_ref <> owner_ref` makes "the owner is also a member"
 *    impossible, so there is never a share row that could be edited to mean
 *    something else. A unique key on (project_id, member_ref) means one row per
 *    person, not a pile of rows that disagree about their role.
 *  - `workspace_groups` holds a group and its revision. A partial unique index on
 *    (owner_ref, lower(name)) where the group is active stops two groups called
 *    "Design" and "design" from being the place a member ends up by mistake.
 *  - `workspace_group_members` is who is in a group. Unique per (group_id,
 *    member_ref); the owner's row is written with the group and cannot be
 *    deleted by a rule enforced in the service, not by luck.
 *  - `workspace_group_grants` is an application made available to a group.
 *    Unique per (group_id, project_id). Access is computed by joining this to
 *    live membership, so deleting a membership or a grant removes access in the
 *    same statement that removes the row.
 *  - `share_invitations` carries one lifecycle for both targets. Two partial
 *    unique indexes (one per target) allow at most one *pending* invitation per
 *    invitee, which is what stops a stale copy being accepted after a newer one.
 *  - `share_events` is append-only and deliberately has NO foreign key: the
 *    record that access was granted and revoked must survive the application
 *    being purged, exactly as the trash record does.
 */
export const migration026 = {
  version: '026',
  name: 'app-sharing',
  sql: `
create table if not exists app_shares (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  member_ref text not null check (member_ref <> ''),
  role text not null check (role in ('admin', 'editor', 'viewer')),
  revision integer not null default 1 check (revision > 0),
  granted_by text not null check (granted_by <> ''),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint app_shares_not_owner check (member_ref <> owner_ref),
  constraint app_shares_unique_member unique (project_id, member_ref),
  constraint app_shares_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create index if not exists app_shares_member_idx
  on app_shares (member_ref, created_at desc);

create table if not exists workspace_groups (
  id text primary key,
  owner_ref text not null check (owner_ref <> ''),
  name text not null check (name <> ''),
  description text not null default '',
  revision integer not null default 1 check (revision > 0),
  status text not null default 'active' check (status in ('active', 'deleted')),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  deleted_at timestamptz null
);

create index if not exists workspace_groups_owner_idx
  on workspace_groups (owner_ref, status, name);
create unique index if not exists workspace_groups_one_active_name
  on workspace_groups (owner_ref, lower(name)) where status = 'active';

create table if not exists workspace_group_members (
  id text primary key,
  group_id text not null,
  member_ref text not null check (member_ref <> ''),
  role text not null check (role in ('owner', 'admin', 'member')),
  revision integer not null default 1 check (revision > 0),
  added_by text not null check (added_by <> ''),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  constraint workspace_group_members_unique unique (group_id, member_ref),
  constraint workspace_group_members_group_fkey
    foreign key (group_id) references workspace_groups (id) on delete cascade
);

create index if not exists workspace_group_members_member_idx
  on workspace_group_members (member_ref, group_id);

create table if not exists workspace_group_grants (
  id text primary key,
  group_id text not null,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  role text not null check (role in ('admin', 'editor', 'viewer')),
  granted_by text not null check (granted_by <> ''),
  created_at timestamptz not null,
  constraint workspace_group_grants_unique unique (group_id, project_id),
  constraint workspace_group_grants_group_fkey
    foreign key (group_id) references workspace_groups (id) on delete cascade,
  constraint workspace_group_grants_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create index if not exists workspace_group_grants_project_idx
  on workspace_group_grants (project_id);

create table if not exists share_invitations (
  id text primary key,
  target_kind text not null check (target_kind in ('application', 'group')),
  /*
   * Exactly one of these is set, and the other is NULL rather than ''. A NULL is
   * what lets the project foreign key below apply to applications only: with ''
   * a group invitation would name a project that does not exist and be refused.
   */
  project_id text null,
  group_id text null,
  invited_by text not null check (invited_by <> ''),
  invitee_ref text not null check (invitee_ref <> ''),
  role text not null check (role in ('admin', 'editor', 'viewer')),
  status text not null check (status in ('pending', 'accepted', 'declined', 'revoked', 'expired')),
  revision integer not null default 1 check (revision > 0),
  message text null,
  created_at timestamptz not null,
  expires_at timestamptz not null,
  decided_at timestamptz null,
  decided_by text null,
  constraint share_invitations_target_shape check (
    (target_kind = 'application' and project_id is not null and group_id is null)
    or (target_kind = 'group' and group_id is not null and project_id is null)
  ),
  constraint share_invitations_not_self check (invitee_ref <> invited_by),
  constraint share_invitations_expiry_after_creation check (expires_at > created_at),
  constraint share_invitations_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create index if not exists share_invitations_invitee_idx
  on share_invitations (invitee_ref, status, created_at desc);
create index if not exists share_invitations_inviter_idx
  on share_invitations (invited_by, created_at desc);
create index if not exists share_invitations_project_idx
  on share_invitations (project_id, created_at desc);
create index if not exists share_invitations_group_idx
  on share_invitations (group_id, created_at desc);
create unique index if not exists share_invitations_one_pending_application
  on share_invitations (project_id, invitee_ref)
  where status = 'pending' and target_kind = 'application';
create unique index if not exists share_invitations_one_pending_group
  on share_invitations (group_id, invitee_ref)
  where status = 'pending' and target_kind = 'group';

create table if not exists share_events (
  id text primary key,
  target_kind text not null check (target_kind in ('application', 'group')),
  project_id text not null default '',
  group_id text not null default '',
  kind text not null,
  actor text not null check (actor <> ''),
  occurred_at timestamptz not null,
  detail jsonb not null default '{}'::jsonb
);

create index if not exists share_events_project_idx
  on share_events (project_id, occurred_at desc);
create index if not exists share_events_group_idx
  on share_events (group_id, occurred_at desc);
`,
} as const;
