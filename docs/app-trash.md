# App Trash & Recovery

Step 64. A deleted application is not destroyed. It moves into Trash, keeps its
identity, its files and its history, and can be restored until a deadline. This
document says exactly what happens, what is refused, and what is still missing.

## What already existed (audited before writing anything)

Step 63 had already built most of the machinery, and this step extends it rather
than replacing it:

| Piece                                        | Where it lives                                                        | Used by Step 64                                                                                                          |
| -------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| Application = project                        | `projects` table, `@veltravia/project-core`                           | unchanged; the project keeps files, workspaces and history                                                               |
| Thirteen lifecycle states + transition table | `app-lifecycle/core/src/states.ts`                                    | extended: `deleted` now has exactly one way back                                                                         |
| Two-step deletion                            | `→ deletion_pending → deleted`, each with `confirmed: true`           | unchanged; entering `deleted` now also writes the Trash entry                                                            |
| Per-move role enforcement                    | `assertTransition`, `allowedTransitions`                              | unchanged; restore is `owner`/`admin`                                                                                    |
| Ownership guard                              | `apps/api/src/project-access.ts`                                      | unchanged; Trash routes use `:entryId` so the guard's "deleted means missing" rule does not hide an entry from its owner |
| Revisions, checkpoints, source storage       | `revisions`, `checkpoints`, `file_nodes`, all cascade from `projects` | untouched while in Trash; removed with the project on purge                                                              |
| Audit trail                                  | `app_lifecycle_events`                                                | unchanged; Trash has its own `app_trash_events` because that trail must survive a purge                                  |
| Retention / scheduler                        | none existed (Step 56's credit-hold sweep is the only timer)          | new `apps/api/src/trash-sweep.ts`, off unless configured                                                                 |
| Web application dashboard                    | `#/projects`, `#/projects/:id/lifecycle`                              | unchanged; Trash is a new `#/trash` screen                                                                               |

What was missing, and is now built: a recovery record, a retention deadline,
restore, permanent deletion, the tombstone that survives it, and a sweep service.

## The two kinds of deletion

**Ordinary deletion (soft).** Two confirmed moves, exactly as Step 63 built it:
`→ deletion_pending → deleted`. On entering `deleted`:

1. a row is written to `app_trash_entries` with the application's name, type,
   workspace id, the state it held before deletion, both revisions, who deleted it
   and when, and the deadline (`purge_after`);
2. the **project's own status** becomes `deleted`, which is what makes every
   ordinary project route refuse it (`getMutableProject` throws, listings skip it,
   the central access guard answers 404);
3. a `trash.enter` event is written.

Nothing is removed. Workspaces, file nodes, revisions, checkpoints, tasks,
deployments and lifecycle history stay exactly where they were.

**Permanent deletion (hard).** `POST /api/trash/:entryId/purge` with
`confirmed: true` **and** the application's name typed into `confirmationName`.
It deletes the project row in one statement; everything the application owns hangs
off `projects (id, owner_ref)` with `on delete cascade`, so those records go with
it. The Trash entry and its events do **not** cascade: they have no foreign key to
`projects`, which is what makes them a tombstone.

## Retention

- Default **30 days**, configurable with `VELTRAVIA_TRASH_RETENTION_DAYS`
  (clamped to 1–365; an unusable value falls back to 30 rather than to "delete
  now" or "keep forever").
- The deadline is stored on the entry (`purge_after`) and is always after
  `deleted_at` (a check constraint enforces it).
- The screen shows the time left, computed at read time from the deadline.
- Restore is refused once the deadline has passed, even if the purge has not run
  yet: a slow sweep must not become a way to restore past the window.

### Scheduler status

A purge timer exists (`apps/api/src/trash-sweep.ts`) and is **off unless
configured**: `VELTRAVIA_TRASH_SWEEP_INTERVAL_SECONDS` defaults to `0`. When set,
each tick asks the store which entries are past their deadline, enters each
account's owner scope and purges them there. `GET /api/trash` publishes
`purge: { automatic, intervalSeconds }` from the same variable, so a screen never
implies a scheduled deletion that is not running. Nothing sets the variable in
this deployment, so the honest answer is: **the service exists, automatic
scheduling is disabled**, and `POST /api/trash/sweep` runs the same code on demand
for the caller's own account.

## Restore

`POST /api/trash/:entryId/restore` (or `POST /api/apps/:id/lifecycle` with
`to: "archived"`, which routes through the same code):

1. the entry must exist, belong to the caller, and be inside its window;
2. the entry is claimed as `restoring` (compare-and-set on its revision) so a
   concurrent purge cannot start halfway through;
3. the project's status goes back to `archived` and the lifecycle record to
   `archived`; if either write fails the project is put back and the entry returns
   to `in_trash` with the failure recorded;
4. the entry becomes `restored` and a `trash.restore` event is written.

**A restore never publishes or deploys.** It returns `archived`, which is out of
service, and the response says so in words. Reactivating is a separate, visible
step through the ordinary lifecycle.

Deleting a restored application again starts a **new** window: the old entry is
dropped (its events stay in the audit trail) and a fresh entry is written.

## What a purge removes, and what it does not

Removed (confirmed to belong to this application):

- the project row and, through the cascade, its workspaces, file nodes, project
  context and config, integration references, memories, revisions, checkpoints,
  rollback operations, branches, run records, export jobs, tasks, workers, change
  sets, verification runs, executions, deployments and lifecycle rows;
- `stored_objects` rows carrying this project's id (export archives).

**Not** removed, and reported instead of claimed:

- **content-addressed source blobs** — the content store dedupes by hash, so a
  blob can be shared by two applications; removing one application's reference
  must not remove bytes another still uses. Today that store is process-local, so
  there is nothing durable to clean; when it becomes durable it needs its own
  deletion adapter and this list is where it will show up.
- **external hosting** — no provider is connected in this deployment, so the
  response carries `unsupported: ["external_hosting"]` and the screen shows it.
  Nothing claims an external resource was deleted.
- environment configuration references are deleted with the project row; no
  credential value is read, logged or echoed anywhere in the purge path.

## Safety and concurrency

| Situation                    | What happens                                                                                                 |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Two deletes at once          | `app_trash_entries.project_id` is the primary key: one entry, no second window                               |
| Restore while a purge starts | the restore claims `restoring` first; the sweep skips a claimed entry                                        |
| Two restores at once         | the second loses the compare-and-set and is told the entry changed                                           |
| Two purges at once           | the second sees `purged` and reports `alreadyPurged: true`                                                   |
| A failed purge               | the entry becomes `purge_failed` with the failure code; the application stays in Trash and stays recoverable |
| Retry after failure          | allowed after a 5-minute backoff, at most 3 attempts, then it needs a person                                 |
| A stale revision             | `TRASH_CONFLICT` 409, nothing written                                                                        |
| Expired then restored        | refused (`TRASH_RETENTION_EXPIRED`)                                                                          |
| Purged then restored         | refused (`TRASH_ALREADY_PURGED`)                                                                             |
| Another owner's id           | 404, identical to one that does not exist                                                                    |

## API

| Method | Path                          | Notes                                                                                                      |
| ------ | ----------------------------- | ---------------------------------------------------------------------------------------------------------- |
| GET    | `/api/trash`                  | `search`, `status`, `deletedFrom`, `deletedTo`, `sort` (`name`/`deleted`/`deadline`), `direction`, `limit` |
| GET    | `/api/trash/retention`        | the policy in force and whether a timer is armed                                                           |
| GET    | `/api/trash/:entryId`         | entry, application, history, retention                                                                     |
| POST   | `/api/trash/:entryId/restore` | owner/admin, inside the window                                                                             |
| POST   | `/api/trash/:entryId/purge`   | owner, `confirmed: true`, the name typed                                                                   |
| POST   | `/api/trash/sweep`            | purges what is due for the caller's account                                                                |

The parameter is `entryId` on purpose: the central project guard treats a deleted
project as missing, which is right for every ordinary route and wrong for the one
screen that has to show it. The Trash store is owner-scoped from the async context,
so the id can only ever reach the caller's own entry.

## Screen

`#/trash` (linked from Applications as **Trash**): search, status filter, deletion
date range, sort, a card per entry with the deletion date, who deleted it, the
deadline and the time left, Restore, and Delete permanently behind a dialog that
requires the application's name. Loading, empty, error and per-card failure states
are all present, and every outcome is the server's own answer.

The drawer is unchanged: this step adds no navigation row.

## Known limitations

- No purge timer is configured in this deployment; automatic scheduling is
  implemented but off. `POST /api/trash/sweep` is the working path.
- No external hosting or storage deletion adapter: purges report
  `external_hosting` as unsupported.
- Content-addressed blobs are not deleted (shared by hash; the store is currently
  process-local).
- Trash entries are not paginated beyond the `limit` cap (200).
- There is no per-application retention override: the policy is per deployment.
- No real authentication: ownership is the `x-veltravia-owner-ref` stand-in the
  rest of the product uses.
- A purge cannot be undone by design, and no backup of a purged application is
  kept beyond the tombstone (name, type, dates, actor, outcome).
