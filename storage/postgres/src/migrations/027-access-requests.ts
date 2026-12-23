/**
 * Step 69: access requests and collaborator management.
 *
 * Three tables, and every constraint is a decision this feature must not be able
 * to break:
 *
 *  1. `app_access_requests` is a request, never a grant. `approved_role` and
 *     `decided_at` are tied to the status by a check constraint, so a row cannot
 *     claim to be approved without a role, and cannot be pending with a decision
 *     already recorded. `applicant_ref <> owner_ref` means an owner can never
 *     become a collaborator of their own application through this door.
 *     A partial unique index allows one *pending* request per application and
 *     applicant, which is what stops a second request being answered twice.
 *
 *  2. `app_access_request_links` holds the owner-issued code that authorises
 *     asking. The code is what a caller needs; an application id alone is not a
 *     permission to request anything, so a private application cannot be probed.
 *     At most one active link per application, enforced by a partial unique index.
 *
 *  3. `app_access_request_events` is append-only and carries identifiers, roles
 *     and timestamps only - never a token, an explanation body or a credential.
 *     It has no foreign key to `projects` on purpose: the record of what happened
 *     to an application must survive the application being purged, exactly as the
 *     trash tombstone does.
 *
 * Approval writes a row into `app_shares` - the Step 68 table, with its own
 * constraints - inside the same transaction as the request update. There is no
 * second way to hold access.
 */
export const migration027 = {
  version: '027',
  name: 'access-requests',
  sql: `
create table if not exists app_access_requests (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  applicant_ref text not null check (applicant_ref <> ''),
  requested_role text not null check (requested_role in ('viewer', 'editor')),
  approved_role text check (approved_role in ('admin', 'editor', 'viewer')),
  status text not null check (
    status in ('pending', 'approved', 'declined', 'withdrawn', 'cancelled', 'expired')
  ),
  explanation text check (explanation is null or char_length(explanation) <= 500),
  decision_note text check (decision_note is null or char_length(decision_note) <= 500),
  revision integer not null default 1 check (revision > 0),
  created_at timestamptz not null,
  updated_at timestamptz not null,
  expires_at timestamptz not null,
  decided_at timestamptz,
  decided_by text,
  share_id text,
  constraint app_access_requests_not_owner check (applicant_ref <> owner_ref),
  constraint app_access_requests_expiry_after_creation check (expires_at > created_at),
  constraint app_access_requests_pending_undecided check (
    status <> 'pending' or (decided_at is null and decided_by is null and approved_role is null)
  ),
  constraint app_access_requests_decided_has_actor check (
    status = 'pending' or (decided_at is not null and decided_by is not null)
  ),
  constraint app_access_requests_approved_has_role check (
    (status = 'approved' and approved_role is not null and share_id is not null)
    or (status <> 'approved' and approved_role is null and share_id is null)
  ),
  constraint app_access_requests_project_fkey
    foreign key (project_id) references projects (id) on delete cascade,
  constraint app_access_requests_share_fkey
    foreign key (share_id) references app_shares (id) on delete set null
);

create unique index if not exists app_access_requests_one_pending
  on app_access_requests (project_id, applicant_ref)
  where status = 'pending';

create index if not exists app_access_requests_project_idx
  on app_access_requests (project_id, created_at desc);

create index if not exists app_access_requests_applicant_idx
  on app_access_requests (applicant_ref, created_at desc);

create table if not exists app_access_request_links (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  code text not null check (code ~ '^[0-9a-f]{32}$'),
  created_by text not null check (created_by <> ''),
  created_at timestamptz not null,
  expires_at timestamptz not null,
  revoked_at timestamptz,
  constraint app_access_request_links_expiry_after_creation check (expires_at > created_at),
  constraint app_access_request_links_code_unique unique (code),
  constraint app_access_request_links_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create unique index if not exists app_access_request_links_one_active
  on app_access_request_links (project_id)
  where revoked_at is null;

create table if not exists app_access_request_events (
  id text primary key,
  request_id text not null,
  project_id text not null,
  kind text not null,
  actor text not null check (actor <> ''),
  occurred_at timestamptz not null,
  detail jsonb not null default '{}'::jsonb
);

create index if not exists app_access_request_events_project_idx
  on app_access_request_events (project_id, occurred_at desc);

create index if not exists app_access_request_events_request_idx
  on app_access_request_events (request_id, occurred_at);
`,
} as const;
