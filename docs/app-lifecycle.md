# Application lifecycle (Step 63)

An **application is a project**. Nothing in this step creates a second project concept: the project
keeps its files, its workspaces and its history, and this system adds three things beside it — the
state it is in, the settings it carries, and a record of every change.

The roadmap number for this product step is 63. The engineering step of the same number in this
repository was "messages that keep their shape", so this work is also referred to as **Step 63 —
advanced app lifecycle management** in the commit history and the code comments.

> **Step 64 note.** `deleted` is no longer terminal. It means _in Trash_: an application that reaches
> it keeps everything and can be restored to `archived` until its retention deadline, or purged
> permanently. The trash record, the retention policy, restore and permanent deletion are documented in
> [`docs/app-trash.md`](./app-trash.md); this document still describes the states, the transition table
> and the deployment rules exactly as they are, with that one addition to the table.

## Where the pieces live

| Piece                                                 | Location                                                               |
| ----------------------------------------------------- | ---------------------------------------------------------------------- |
| States, transition table, guards, settings validation | `app-lifecycle/core/src` (`@veltravia/app-lifecycle-core`)             |
| Server wiring, caller identity, application ceiling   | `apps/api/src/app-lifecycle-service.ts`                                |
| HTTP surface                                          | `apps/api/src/routes/app-lifecycle.ts`                                 |
| Tables                                                | `storage/postgres/src/migrations/021-app-lifecycle.ts`                 |
| Postgres store                                        | `storage/postgres/src/repositories/app-lifecycles.ts`                  |
| Dashboard                                             | `apps/web/src/pages/ProjectsPage.tsx`, `pages/apps/AppCard.tsx`        |
| Settings and history                                  | `apps/web/src/pages/AppLifecyclePage.tsx` (`#/projects/:id/lifecycle`) |

## The states

```
draft ──► creating ──► active ◄──► development ◄──► preview
                        │                              │
                        ├──► deployment_pending ──► deploying ──► published
                        │            │                  │
                        │            └──► deployment_failed ◄─┘
                        ├──► suspended ──► active | published
                        └──► archived ──► active | published
                                          │
                        any live state ──► deletion_pending ──► deleted (terminal)
```

`deleted` is terminal. Restoring a deleted application is Product Step 64 and is **not** built here.

Transitions are declared once, in `APP_LIFECYCLE_TRANSITIONS`, with the roles allowed to perform
each one. Nothing in the system can set a state directly: the manager reads the current state,
looks the move up, checks the actor's role against the same entry, applies the guard, and only then
writes — with a revision compare-and-set, so two callers cannot both win.

### Rules that are more than a table

- **Publishing follows a deployment.** `published` is reachable only when a successful production
  deployment is on record. Asking to publish an application that has never deployed is refused
  (`LIFECYCLE_DEPLOYMENT_STATE_INVALID`).
- **A failed deployment does not take down a working application.** If something is already serving
  production, a failed attempt leaves the application `published` and records the failure against
  the deployment. Only an application with nothing serving moves to `deployment_failed`.
- **Deletion is two steps and refuses a live application.** A `published` application cannot move to
  `deletion_pending`; suspend or archive it first. The files are never touched by a state change.
- **Destructive moves need an explicit confirmation.** `confirmed: true` in the request, or the
  server refuses with the field named. The frontend asks first as a courtesy; the server is the
  guard.
- **System-only moves.** `creating`, `deploying` and the deployment results belong to the platform.
  No caller is ever handed the `system` role.

## Settings

`PATCH /api/apps/:projectId/settings` validates on the server:

| Field                | Rule                                                   |
| -------------------- | ------------------------------------------------------ |
| `name`               | 1–128 characters, trimmed                              |
| `description`        | ≤ 2000 characters                                      |
| `icon`               | `{kind: 'glyph'                                        | 'url', value}`; a URL must be http(s) with no credentials |
| `branding`           | `accent` is `#rrggbb`; `logoUrl` is http(s)            |
| `visibility`         | `private`, `unlisted`, `public`                        |
| `defaultEnvironment` | `development`, `preview`, `production`                 |
| `deployment`         | booleans; `productionRequiresApproval` defaults **on** |
| `customDomain`       | a hostname, or `null`                                  |
| `metadata`           | a plain object; **credential-shaped keys are refused** |

Unknown fields are refused rather than dropped: silently ignoring a field a client believes it saved
is how a UI ends up lying about state. A refused credential names the key and never echoes the value.

`name` and `description` are written to the project as well, because that is what the rest of the
product reads. If the project write loses its own revision check, the lifecycle record is left
untouched and the caller is told to reload — a half-applied rename is worse than a refused one.

## Deployment: what is real and what is not

This deployment has **no hosting provider connected**. `POST /api/apps/:projectId/deployments`
therefore answers `409 LIFECYCLE_DEPLOYMENT_UNAVAILABLE` with that sentence, records the refusal in
the audit trail, and does not move the application. The dashboard says the same thing in words, and
the settings screen shows the server's refusal rather than a progress bar.

The state machine and the manager support a provider: `AppDeploymentPort` has `start`, and
`recordDeploymentResult` publishes on success and applies the failure rule above. Tests exercise
that path with a stand-in provider. **No provider is shipped.**

## Ownership and authorization

- Every route is under `/api/apps/:projectId/…`, so the existing `project-access.ts` guard covers it:
  a project that belongs to someone else answers exactly like one that does not exist (404, same
  body).
- The acting account is `x-veltravia-owner-ref` (or the development default), resolved on the server.
  A body cannot name the actor.
- A role is never accepted from the client. The service derives it: the owning account is `owner`,
  anyone else is `member` and is refused by the guard before reaching a handler.
- **Workspace membership is not implemented.** No caller is ever granted `admin` or `member`
  privileges, and nothing in this step pretends otherwise. Chat runs do not receive workspace scope
  either (see Step 62).

## Billing and limits

- No credit is deducted and no wallet is touched by any lifecycle operation.
- A failed deployment, a refused transition or a reached limit **never** deletes or suspends an
  application.
- One ceiling exists, `VELTRAVIA_MAX_APPS_PER_OWNER`, enforced by `POST /api/projects` through the
  lifecycle service's `assertCanCreateApp`. Unset means no ceiling, and `GET /api/apps` reports
  `limits: null` rather than implying one.

## Audit trail

`app_lifecycle_events` records, per operation: the application, the owner, the acting account, the
operation, the previous and new state, the result (`applied` / `refused` / `failed`), a failure code,
field **names** for a settings change, a timestamp, and the idempotency key when one was supplied.

No credential, token or environment value can appear: settings validation refuses them before the
record exists, and the detail column carries names, not values.

## Data safety

- Lifecycle rows cascade with the project (`on delete cascade` on the composite key), so no state can
  outlive the application.
- A state change never deletes files, workspaces or history. `deletion_pending` is a state, not a
  delete.
- Every write is a compare-and-set on the lifecycle revision, so a retry after a lost response cannot
  apply twice. A supplied `Idempotency-Key` is enforced by a unique index, not by a check that could
  race.
- A deployment attempt and the application's state move in separate statements; the state is only
  moved after the deployment row exists.

## API

| Method  | Path                               | Purpose                                                                     |
| ------- | ---------------------------------- | --------------------------------------------------------------------------- |
| `GET`   | `/api/apps`                        | list, `?search=`, `?state=`, `?sort=created\|activity\|name`, `?direction=` |
| `GET`   | `/api/apps/:projectId`             | state, settings, deployments summary, allowed actions                       |
| `PATCH` | `/api/apps/:projectId/settings`    | validated settings write (`expectedRevision`)                               |
| `POST`  | `/api/apps/:projectId/lifecycle`   | one transition (`to`, `expectedRevision`, `confirmed`)                      |
| `GET`   | `/api/apps/:projectId/history`     | audit trail (`?limit=`)                                                     |
| `GET`   | `/api/apps/:projectId/deployments` | deployment attempts                                                         |
| `POST`  | `/api/apps/:projectId/deployments` | request a deployment (refused: no provider)                                 |

Error codes map to: 400 (`INVALID_REQUEST`, `SETTINGS_INVALID`), 403 (`FORBIDDEN_ROLE`), 404
(`NOT_FOUND`), 409 (`INVALID_TRANSITION`, `REVISION_CONFLICT`, `DEPLOYMENT_STATE_INVALID`,
`DEPLOYMENT_UNAVAILABLE`), 422 (`SECRET_REJECTED`), 429 (`LIMIT_REACHED`).

## Not delivered

- No hosting provider, so nothing can actually be published.
- No application icon upload (an icon is a glyph or an http(s) URL).
- No custom-domain verification or DNS check; the field is stored, nothing is provisioned.
- No trash, restore or purge of a deleted application (Product Step 64).
- No workspace membership, so no `admin`/`member` roles in practice.
- No health data: `health` is `null` because nothing measures it, and the UI says so rather than
  showing a green dot.
