# Application sharing and workspace groups (Step 68)

Two ways to give another account access to an application: **share it with that account directly**,
or **put accounts in a group and give the group access**. Both are built. **Neither is switched on
in this deployment, and the reason is not a bug.**

## Why it is closed

Sharing needs three facts this build cannot establish:

1. that the caller is the account they claim to be,
2. that the invited account exists, and
3. that it has verified its address.

Today a caller is whoever `x-veltravia-owner-ref` says, which is a development stand-in for
authentication and proof of nothing. Granting access on that basis would let anyone who can set a
header read and edit someone else's work. So every mutating route answers
`409 SHARING_IDENTITY_UNAVAILABLE` before it reads a row, the reads that need a verified caller
answer `403 SHARING_ACTOR_UNVERIFIED`, and both screens show the reason instead of a control that
could only fail.

The identity boundary is one port (`SharingIdentityPort`, in `sharing/core/src/types.ts`). Connecting
real authentication is a wiring change in `apps/api/src/sharing-service.ts`, not a rewrite.

## The permission model

| Role   | view | edit | manage_members | manage_sharing | delete_application | transfer_ownership |
| ------ | ---- | ---- | -------------- | -------------- | ------------------ | ------------------ |
| owner  | yes  | yes  | yes            | yes            | yes                | yes                |
| admin  | yes  | yes  | yes            | yes            | no                 | no                 |
| editor | yes  | yes  | no             | no             | no                 | no                 |
| viewer | yes  | no   | no             | no             | no                 | no                 |

Three rules hold this together:

- **Ownership is never a grant.** `owner` is not an assignable role: `normaliseRole` refuses it, the
  API never offers it, and the two powers that matter (delete, transfer) are granted by the role
  table to `owner` only. A shared member cannot hand the application on or destroy it.
- **A role is a ceiling.** The manager asks `permissionsFor(role)` rather than testing roles inline,
  so a new permission cannot be granted by accident.
- **The strongest source wins, and it can never exceed the grant.** An editor directly and a viewer
  through a group is an editor. Nobody reaches `owner` by being in enough groups.

The owner is protected in code and by the schema: `app_shares` refuses a row whose member is the
owner (`app_shares_not_owner`), the manager refuses to change or remove the owner's standing
(`SHARING_OWNER_PROTECTED`), and a group's owner cannot be removed or demoted.

## Access is computed, never stored

There is no "permission" table. `accessFor` reads the project's owner, the share rows, the grants and
the live group membership, and takes the strongest role. That is the whole defence against stale
access:

- removing someone from a group removes their access in the same statement, because the next read
  finds no membership row;
- revoking a group's grant does the same;
- deleting a group skips its grants entirely (only an `active` group confers anything), so deletion
  revokes access immediately without destroying the record of who had it.

Nothing caches the answer, so there is nothing to invalidate and nothing to go stale.

## What is built

- **`@veltravia/sharing-core`** - roles and permissions, the invitation lifecycle
  (`pending`/`accepted`/`declined`/`revoked`/`expired`), group and membership rules, effective-access
  computation, and a manager whose every public method re-resolves the caller through the identity
  port before it does anything.
- **Migration 026** - `app_shares`, `workspace_groups`, `workspace_group_members`,
  `workspace_group_grants`, `share_invitations`, `share_events`. The constraints are the security
  model: one share per person, owner cannot be a member, one pending invitation per target and
  invitee (two partial unique indexes), a target that is either an application or a group and never
  both, and `expires_at > created_at`.
- **`PostgresSharingStore`** - compare-and-set on every role change and group edit; answering an
  invitation writes the membership, moves the invitation and appends the audit events inside one
  transaction; a failure anywhere leaves the invitation pending and the account without access.
- **HTTP surface** - `GET /api/sharing/capabilities`, `GET /api/projects/:id/sharing` (+`/history`,
  `/access`), `POST /api/projects/:id/sharing/invitations`, `PATCH|DELETE
/api/projects/:id/sharing/members/:memberRef`, `GET /api/sharing/invitations`,
  `POST /api/sharing/invitations/:id/{accept,decline,revoke}`, `GET /api/sharing/shared-with-me`, and
  `/api/groups` with members, invitations, application grants, delete/restore and history.
- **Screens** - Application settings → Sharing (`apps/web/src/pages/apps/SharingPanel.tsx`) and
  Workspace groups at `#/groups` (`apps/web/src/pages/GroupsPage.tsx`), both rendering the server's
  answer and both showing the closed reason where an action would otherwise be.

## What is proven

- `sharing/core/src/sharing.test.ts` (25 tests): the closed deployment; an unresolvable caller; a
  project the caller cannot see answering exactly like a missing one; a role or owner named in the
  body being ignored; unknown and unverified recipients; inviting the owner, yourself, or `owner` as
  a role; one pending invitation per invitee; acceptance only by the invitee; acceptance exactly
  once; a stale revision refused; expiry; withdrawal; viewer/editor/admin limits; the owner protected
  from removal and demotion; strongest-role resolution; a group grant and a direct share disagreeing;
  a shared member unable to widen access; a group owner kept in place; a deleted group granting
  nothing; an application in the trash refused.
- `storage/postgres/src/sharing-store.test.ts` (12 tests, real PostgreSQL): a share written and read
  back; the unique and check constraints refusing what the service refuses; one pending invitation
  enforced by the index; expiry; two racing acceptances producing exactly one membership and one
  audit event; a failing write rolling the whole answer back; a stale revision refused; group access
  removed the moment a membership or a grant goes; a deleted group granting nothing and restored;
  two active groups of the same name refused; the audit trail read by a second process with the
  expected columns; a shared member unable to reach the owner's other applications.
- `apps/api/src/sharing.test.ts` (6 tests): the capability answer; every mutating route refusing with
  the closed code; another account's application answering like a missing one through the existing
  project guard (not weakened); nothing recorded when it refuses; a role, owner or project named in
  the body ignored.
- `apps/web/src/pages/apps/SharingPanel.test.tsx` (5) and `apps/web/src/pages/GroupsPage.test.tsx`
  (5): the closed state with no form, members with their roles and sources, a pending invitation with
  its expiry, the invitation form sending only with a recipient, a denied state that is not an empty
  list, a deleted group stating it grants nothing.

## Known limitations

- **No real authentication, so no working sharing.** This is the one that matters. Until the platform
  can prove who is calling and verify the recipient, the feature stays closed.
- **Recipient verification is a port, not an implementation.** Nothing in this repository can answer
  "does this account exist and is it verified".
- **No email or in-app notification.** An invitation is visible on the invitee's own screen
  (`GET /api/sharing/invitations`), and nowhere else.
- **Expiry is lazy.** A lapsed invitation stays `pending` in its row until someone reads or answers
  it; there is no timer sweeping the table. The schema refuses to rewrite `expires_at`, so expiry is
  decided by the clock, not by editing a row.
- **Groups grant access to applications only.** There is no shared workspace, no shared file library
  and no group-level role that reaches a member's own account resources.
- **No transfer of access on ownership change.** A Step 67 transfer moves the application and leaves
  the share rows behind; the new owner sees them and decides. Reconciling shares during a transfer is
  not implemented.
- **No rate limiting on invitation creation.** A verified owner could invite many accounts; the
  limit that exists is one pending invitation per account per application.
