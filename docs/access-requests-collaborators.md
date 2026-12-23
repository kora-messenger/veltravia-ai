# Access requests and collaborators (Step 69)

An **invitation** is the owner reaching out. An **access request** is the other
direction: an account asks to be let in, and the owner or an admin decides. Both
end in the same place - a row in Step 68's `app_shares` table - because there is
exactly one way to hold access in this product and this step does not add a
second.

## Architecture

| Piece  | Where                                                                                         | What it owns                                                                               |
| ------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| Domain | `access-requests/core` (`@veltravia/access-request-core`)                                     | States, validation, who may ask, who may decide, expiry, revision rules, the manager       |
| Schema | `storage/postgres/src/migrations/027-access-requests.ts`                                      | `app_access_requests`, `app_access_request_links`, append-only `app_access_request_events` |
| Store  | `storage/postgres/src/repositories/access-requests.ts`                                        | Transactional approval, compare-and-set decisions, audit append                            |
| HTTP   | `apps/api/src/access-request-service.ts`, `apps/api/src/routes/access-requests.ts`            | Identity-first routes, rate limiting, structured errors                                    |
| Web    | `apps/web/src/pages/apps/CollaboratorsPanel.tsx`, `apps/web/src/pages/AccessRequestsPage.tsx` | The owner's collaborator screen and the applicant's screen                                 |

The domain **reuses** `@veltravia/sharing-core` for roles (`owner`, `admin`,
`editor`, `viewer`), for the permission table (`can(role, 'manage_members')`) and
for the share rows themselves. A role granted by an approval is an ordinary
direct share: `SharingManager.accessFor` reports it with source `share`, group
inheritance still wins when it is stronger, and nothing in this step can produce
an access source the sharing model does not already understand.

## Lifecycle

`pending` → `approved` | `declined` | `withdrawn` | `cancelled` | `expired`.

- **approved** writes a share in the same transaction. The reviewer names the
  final role explicitly; the requested role is recorded and never promoted.
- **declined** grants nothing and keeps the note.
- **withdrawn** is the applicant's own act, and only theirs.
- **cancelled** is the reviewer withdrawing the question.
- **expired** is decided lazily: a lapsed pending request is marked expired the
  moment somebody tries to decide it, and the decision is refused with `410`.
  There is no sweeping timer, so a lapsed request can sit in `pending` until it is
  touched. That is stated rather than hidden.

A request is decided exactly once. The database enforces it twice: the update
carries `where status = 'pending' and revision = $n`, and a partial unique index
allows one pending request per application and applicant.

## Permissions

| Action                       | Who                                                                                                                   |
| ---------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Ask for access               | Any verified account that does not own the application and has no access to it, holding an unexpired access link code |
| Create or revoke the link    | Owner, or a collaborator with `manage_members`                                                                        |
| See the collaborator list    | Owner, or a collaborator with `manage_members`                                                                        |
| Approve / decline / cancel   | Owner, or a collaborator with `manage_members`, never the applicant                                                   |
| Withdraw                     | The applicant only                                                                                                    |
| Change a role                | Owner/admin; only the owner may create another admin (a role that carries `manage_sharing`)                           |
| Remove a direct collaborator | Owner/admin                                                                                                           |

Nothing here grants ownership, deletion or the ability to transfer the
application: those permissions live on the project row, not on a share.

## API

| Method | Path                                                   | Purpose                                                                       |
| ------ | ------------------------------------------------------ | ----------------------------------------------------------------------------- |
| GET    | `/api/access/capabilities`                             | Whether asking works here, the reason, requestable roles, notification status |
| POST   | `/api/access-requests`                                 | Ask for access with `{ code, role, explanation? }` (rate limited)             |
| GET    | `/api/access-requests?direction=incoming[&projectId=]` | Requests the caller may review                                                |
| GET    | `/api/access-requests?direction=outgoing`              | The caller's own requests                                                     |
| GET    | `/api/access-requests/:requestId`                      | One request, applicant or reviewer                                            |
| POST   | `/api/access-requests/:requestId/approve`              | `{ role, revision, note? }`                                                   |
| POST   | `/api/access-requests/:requestId/decline`              | `{ revision, note? }`                                                         |
| POST   | `/api/access-requests/:requestId/withdraw`             | `{ revision }`                                                                |
| POST   | `/api/access-requests/:requestId/cancel`               | `{ revision, note? }`                                                         |
| POST   | `/api/projects/:projectId/access-requests/link`        | Issue an access link code                                                     |
| DELETE | `/api/projects/:projectId/access-requests/link`        | Revoke it                                                                     |
| GET    | `/api/projects/:projectId/collaborators`               | Collaborators, pending requests, link, activity                               |
| GET    | `/api/projects/:projectId/access-requests`             | Every request for one application                                             |
| PATCH  | `/api/projects/:projectId/collaborators/:memberRef`    | `{ role, revision }`                                                          |
| DELETE | `/api/projects/:projectId/collaborators/:memberRef`    | `{ revision }`                                                                |

Reviewer routes that name `:projectId` sit behind the same central guard as every
other project route, so a caller who does not own the application is answered
exactly like one who named a missing application. Applicant routes cannot use
that guard (the caller is by definition not the owner), so they are guarded by the
manager: identity first, then the request's own applicant, then the reviewer role.

## Discovery and privacy

An application id is **not** a permission to ask. A request arrives with a code
the owner generated, and an unknown, revoked or expired code answers exactly like
a missing application (`404 ACCESS_LINK_NOT_FOUND`). That keeps a private
application's existence out of reach of a client that guesses ids, and means this
step adds no discovery surface. There is no marketplace and no public directory.

## Identity boundary

This deployment identifies a caller by `x-veltravia-owner-ref`. That is a
development stand-in, **not authentication**. Access requests need three facts it
cannot provide:

1. proof that the caller is the account they claim;
2. verification that the applicant is a real, verified account;
3. a trusted way to decide that the reviewer really holds `manage_members`.

So the service is wired with **no identity provider**. Every route answers
`409 ACCESS_IDENTITY_UNAVAILABLE` and writes nothing. The exact integration point
is `AccessRequestServiceOptions.identity` in
`apps/api/src/access-request-service.ts`: an implementation must derive the
account from a server-side session or a verified token, never from a header, and
must answer `resolveCaller` and `resolveAccount` from that source. The domain,
the migration, the atomic approval and the permission rules are already proven
against a trusted identity in the tests below, so connecting one is a wiring
change.

## Notifications

`AccessNotificationPort` exists and is called on create, approve, decline and
withdraw. There is no mail or push provider in this deployment, so the default
implementation returns `unavailable`, the capabilities response reports
`notifications: 'unavailable'`, and both screens say no notification will be sent.
Nothing records a delivery that did not happen, and there is no background worker
pretending otherwise.

## Audit trail

`app_access_request_events` is append-only and carries `id`, `request_id`,
`project_id`, `kind`, `actor`, `occurred_at` and a `detail` object of identifiers
and roles. It has no foreign key to `projects`, so the record survives an
application being purged. It never stores an access code, a token, a password or
an explanation body.

Kinds: `access_request.created`, `.approved`, `.declined`, `.withdrawn`,
`.cancelled`, `.expired`, `access_link.created`, `access_link.revoked`.
Role changes and removals are recorded in Step 68's `share_events` as
`member.role_changed` and `member.removed` - the same audit trail the sharing
screen reads, not a duplicate one.

## Tests and evidence

- `access-requests/core/src/access-requests.test.ts` - 32 tests: identity
  boundary, self-request, duplicate pending, existing access (direct and through a
  group), invalid roles, unauthorised reviewer, applicant cannot decide, owner and
  admin permissions, withdrawal, cancellation, expiry, stale revision, single
  decision, rollback, group inheritance, owner protection.
- `storage/postgres/src/access-request-store.test.ts` - 11 tests against real
  PostgreSQL: one pending per applicant (manager and database), owner cannot be
  the applicant, approval writes the share and the audit in one transaction,
  failure leaves the request pending, two approvals race to one grant, two
  requests race to one pending row, expiry refused and recorded, decline and
  withdrawal grant nothing, append-only audit readable from a second connection,
  group-derived access preserved, revoked link unusable.
- `apps/api/src/access-requests.test.ts` - 9 tests: capabilities, every route
  closed, body-supplied identities ignored, another account's application answered
  like a missing one, nothing written on refusal, rate limiting.
- `apps/web/src/pages/apps/CollaboratorsPanel.test.tsx` and
  `apps/web/src/pages/AccessRequestsPage.test.tsx` - 10 tests: closed state, role
  and source display, inherited-from-group, approval sends the chosen role and the
  revision, denied, conflict, applicant list, withdrawal, error state.

## What is operational

- The domain model, the lifecycle and the permission rules.
- Migration 027, applied in order from an empty database with all 26 earlier ones.
- Transactional approval and decision, with compare-and-set and a single-decision
  guarantee.
- Append-only audit.
- The two screens, rendering the server's answer honestly, including the closed
  state.
- The access-link mechanism, proven in tests with a trusted identity.

## What remains unavailable, and why

- **Real multi-account access requests.** No trusted authentication, so every
  mutation is refused with `409`. Nothing is faked open.
- **Notifications.** No provider; intents are not delivered and the UI says so.
- **Discovery of applications to ask about.** Deliberate: an id is not a
  permission. An owner must hand over a link code out of band.
- **A sweeping expiry timer.** Expiry is lazy, as in Steps 67 and 68.
- **Per-file or per-workspace scoping of a grant.** A grant is per application.
- **An applicant-visible application name.** The applicant's screen shows the
  application id it already knows, never a name it was not given.
