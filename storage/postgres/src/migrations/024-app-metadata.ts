/**
 * Step 66: app metadata and branding.
 *
 * One table, and the reason it is one table is the point of the step.
 *
 * The metadata document itself does NOT get a table. It lives in
 * `projects.metadata.app`, in the row that already exists, because a second
 * table keyed to the same project would be a second place where an application's
 * name can disagree with itself. The project row already carries `revision`,
 * and the engine's compare-and-set on that revision is what makes two
 * simultaneous edits safe: the loser is told the truth instead of overwriting.
 *
 * What is new is `app_metadata_events`, the audit trail. It is append-only and
 * it stores FIELD NAMES, not values: "brandColor changed at revision 7" is the
 * fact worth keeping, and the value the owner typed is their content, not ours
 * to duplicate into a log that is read by a different surface.
 *
 * The foreign key cascades. Unlike the trash and template records, this audit
 * has no meaning once the application is purged: it names a project id that no
 * longer exists and nothing else.
 */
export const migration024 = {
  version: '024',
  name: 'app-metadata',
  sql: `
create table if not exists app_metadata_events (
  id text primary key,
  project_id text not null,
  owner_ref text not null check (owner_ref <> ''),
  action text not null check (action in (
    'metadata.updated', 'metadata.branding_reset',
    'metadata.icon_set', 'metadata.icon_cleared',
    'metadata.cover_set', 'metadata.cover_cleared'
  )),
  revision integer not null check (revision > 0),
  changed_fields jsonb not null default '[]'::jsonb check (jsonb_typeof(changed_fields) = 'array'),
  actor text null,
  occurred_at timestamptz not null,
  constraint app_metadata_events_project_fkey
    foreign key (project_id) references projects (id) on delete cascade
);

create index if not exists app_metadata_events_project_idx
  on app_metadata_events (project_id, occurred_at desc);

create index if not exists app_metadata_events_owner_idx
  on app_metadata_events (owner_ref, occurred_at desc);
`,
} as const;
