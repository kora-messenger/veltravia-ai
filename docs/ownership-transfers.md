# Ownership transfers (Step 67)

An application owner can hand an application over to another Veltravia account: one application,
its id, its source, its versions, its metadata and its history, moved once, with the former owner
out of it afterwards.

**This deployment does not offer the transfer, and the reason is not a bug.** It needs two facts
this build cannot establish: that the caller is the account they claim to be, and that the
receiving account exists and has been verified. Today a caller is whoever
`x-veltravia-owner-ref` says, which is a development stand-in for authentication, not proof of
anything. Handing an application over on that basis would let anyone who can set a header take
someone else's application.

So the endpoints exist and refuse: `POST /api/projects/:id/transfers` and the accept, decline and
cancel routes answer `409 TRANSFER_IDENTITY_UNAVAILABLE`, and the settings page shows the reason
instead of a form that could only fail. Everything behind that gate is built and proven by tests
that inject a trusted identity, so connecting real authentication is a wiring change, not a
rewrite.

## What is built

- **`@veltravia/ownership-transfer-core`.** The lifecycle (`pending`, `accepted`, `declined`,
  `cancelled`, `expired`), the rules that decide whether an application may be handed over, the
  recipient rules, the expiry, and a manager whose every public method re-resolves the caller
  through an identity port before it does anything.
- **Migration 025.** `app_transfers` (one row per request, its own revision, a partial unique index
  that allows one pending request per application) and `app_transfer_events` (append-only: created,
  accepted, declined, cancelled, expired, ownership changed; identifiers, field names and counts,
  never a secret).
- **`ON UPDATE CASCADE` on the composite keys.** The migration recreates every foreign key that
  references `projects (id, owner_ref)` with `ON UPDATE CASCADE`. That is what makes the move
  atomic: one `UPDATE projects SET owner_ref` carries all seventeen dependent tables with it inside
  one transaction.
- **`PostgresAppTransferStore`.** The only code that changes ownership. It locks the transfer row
  and the project row, re-checks status, revision and expiry, disconnects the former owner's
  connections, changes the owner once, moves the project-scoped tables the cascade cannot reach,
  answers the transfer and writes both events. Any failure rolls all of it back.
- **HTTP surface.** `GET /api/ownership/capabilities`, `GET|POST /api/projects/:id/transfers`,
  `GET /api/transfers?direction=incoming|outgoing`, `GET /api/transfers/:id`, and
  `POST /api/transfers/:id/{accept,decline,cancel}`.
- **Settings panel.** `#/projects/<id>/settings` gains an Ownership section: current owner,
  application state, the blocked reason when transfers are unavailable, the recipient field and a
  confirmation step when they are, the pending request with its expiry and a Cancel, and separate
  lines for a conflict, an expiry and a failure.

## What moves, and what does not

Moved with the application: the project row and its id, workspaces, files in the source tree,
revisions and their snapshots, checkpoints, branches, active branches, project context and config,
memories, tasks, app lifecycles and deployments and their events, metadata and its audit trail,
trash entries and their events, template instantiations and template events, change sets and
integrations and approvals and the project lock, executions, run records, verification runs,
recovery cases, export jobs, and sync plans and history.

Stays with the former account, deliberately: uploaded files (the file service's tree, including the
application's icon and cover - their references are cleared on transfer, because they name another
owner's private files), usage records and reservations, message and integration charges, spending
limit policies and their audit, wallets and credit allocations, subscriptions, invoices and payment
records, and published templates.

Removed rather than handed over: `sync_connections` and `integration_refs`. A connection row is a
binding to a repository or service reached with the former owner's credentials. Carrying it over
would either fail silently or act on the wrong account, so the transfer deletes it and records how
many were disconnected; the new owner reconnects.

## Eligibility

Transferable states: `draft`, `active`, `development`, `preview`, `published`, `deployment_failed`.
Refused, each with its own reason: `creating`, `deployment_pending`, `deploying` (a move between two
writers), `suspended`, `archived` (restore it first), `deletion_pending` and `deleted` (an
application in the trash cannot be handed over).

## What is proven

`ownership/core/src/transfer.test.ts` (16 tests) covers the lifecycle and the identity boundary:
a refusal while identity is unavailable, a caller whose proof does not match the owner they claim,
another account's application answering like a missing one, unknown, unverified and self recipients,
unsafe lifecycle states, one open request per application, acceptance only by the intended
recipient, single-use acceptance, a failed move changing nothing, expiry, decline, cancel by the
initiator only, and visibility.

`storage/postgres/src/ownership-transfer-store.test.ts` (7 tests, real PostgreSQL) covers the move:
the whole application moving with its id and history, account-scoped rows staying behind,
connections being disconnected, branding references being cleared, a mid-transaction failure rolling
everything back, two racing acceptances producing exactly one move, an expired request moving
nothing, the schema refusing a second open request, and a second process reading the accepted
transfer and its trail.

`apps/api/src/ownership-transfers.test.ts` (7 tests) covers the deployment as it stands: the
capability answer, every mutating route refusing with `TRANSFER_IDENTITY_UNAVAILABLE`, nothing being
recorded, another account's application answering exactly like a missing one, an owner named in the
body being ignored, and empty listings for a caller with no transfers.

`apps/web/src/pages/apps/OwnershipTransferPanel.test.tsx` (3 tests) covers the panel: the closed
state with no form, a pending request with its expiry and actions, and the confirmation step that
never sends without a recipient.

## Known limitations

- **No real authentication, so no working cross-account transfer.** This is the one that matters:
  until the platform can prove who is calling and verify the recipient, the feature stays closed.
  The identity port (`TransferIdentityPort`) is where that plugs in.
- **Recipient verification is a port, not an implementation.** A trusted identity must say whether
  the account exists and has verified its email; nothing in this repository does that yet.
- **Files do not follow the application.** The application's source moves; pictures and documents
  the former owner uploaded do not, and the icon and cover are cleared on transfer.
- **Billing history is not split.** Usage and charges incurred before the transfer stay with the
  former account; the new owner starts a clean meter. There is no pro-rata or invoice transfer.
- **No notifications.** Neither side is emailed or messaged when a request is created or answered;
  the recipient sees it on the application's settings page when they open it.
- **Expiry is lazy.** A lapsed request is marked expired when someone reads or answers it; there is
  no timer sweeping the table.
- **No bulk or partial transfer.** One application at a time, whole, with no workspace or file
  subset.
