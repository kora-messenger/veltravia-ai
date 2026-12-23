# Secure app embedding (Step 71)

An owner can configure an application to be framed by named parent websites. The
browser is the enforcement point, the server writes the policy, and the token is
the only thing in the URL.

## What is operational, and what is closed

**Closed in this deployment, on purpose.** `x-veltravia-owner-ref` is a development
stand-in, not authentication. Creating, editing, activating, disabling or revoking
an embed all require proof of who the owner is, so every owner-facing call refuses
with **409 `EMBED_IDENTITY_UNAVAILABLE`** before it reads a row. No embed can be
minted from a header, and the capability route says so in plain words.

**Operational.** The public document `GET /embed/:token` answers from the token
alone. Its frame policy is written from the stored allowlist, so the browser
enforces the parent restriction without trusting `Origin` or `Referer`.

**Not fabricated.** This deployment does not serve the application runtime to
third-party pages. An active embed document says exactly that instead of showing a
preview that is not really the application.

## Architecture

| Piece     | Where                                              | What it owns                                                        |
| --------- | -------------------------------------------------- | ------------------------------------------------------------------- |
| Domain    | `embeds/core` (`@veltravia/embed-core`)            | lifecycle, origin validation, tokens, frame policy, manager         |
| Storage   | `storage/postgres/src/repositories/embeds.ts`      | compare-and-set on `revision`, unique token hash, append-only audit |
| Migration | `028-app-embeds`                                   | `app_embeds`, `app_embed_events` and their constraints              |
| HTTP      | `apps/api/src/routes/embeds.ts`                    | owner routes under `/api`, public document at `/embed/:token`       |
| Wiring    | `apps/api/src/server.ts`, `deployment/security.ts` | no identity provider (closed), and the one frame-policy exception   |

## Lifecycle

`pending` → `active` → `disabled` → `active` → `revoked`, with `expired` derived
from `expires_at` and `unavailable` for an application that is no longer active.

- Creating an embed does **not** make a private application public. A `pending`
  embed resolves to nothing and can be framed by nobody.
- Activation requires at least one validated origin.
- Revocation is permanent: every later transition is refused.
- Expiry is evaluated on every resolution, so an expired embed stops serving
  without a background job.
- Every change is a compare-and-set on `revision`, so two owners editing at once
  cannot overwrite each other's allowlist.

## The generated embed URL

A snippet is only generated from a **configured, validated absolute host**. Two
mistakes this step had to remove:

- A relative source (`src="/embed/<token>"`) is not an embed. Pasted into somebody
  else's page it resolves against _their_ origin, so the frame either 404s or points
  at a host that is not ours. Relative URLs are no longer generated anywhere.
- A guessed host is worse than no snippet. `veltraviaai.com` is the product's
  domain, not a deployment fact, so it is never assumed.

Configuration, in order:

1. `VELTRAVIA_PUBLIC_EMBED_URL` - an absolute base, for a deployment that serves
   embeds from a different public host than the API clients call.
2. `VELTRAVIA_PUBLIC_API_URL` - the API's own public address, reused as the base.
3. Nothing. Then there is no embed base, and creation fails with
   **`EMBED_PUBLIC_URL_UNAVAILABLE`** (HTTP **503**) explaining that the API host
   must be deployed and configured first. No row is written, because an embed that
   could never be framed is not an embed.

Validation: absolute only, `https` required (the manager's `requireHttps` defaults
to true), `http` tolerated only for loopback when TLS is explicitly not required,
and credentials, queries, fragments, wildcards and unparseable values are all
refused as unavailable rather than silently repaired. A path prefix is kept and a
trailing slash is trimmed, so `https://host/api/` yields
`https://host/api/embed/<token>`.

The embed URL is `https://<configured host>/embed/<token>`, the iframe snippet
uses exactly that URL, and `GET /api/embed/capabilities` reports
`publicUrlConfigured` without printing the host.

## Tokens

32 random bytes from the platform CSPRNG, base64url encoded (256 bits), shown
**once** at creation and stored only as a SHA-256 hex digest. The token is not the
project id, not the owner reference, not sequential, and never appears in the audit
trail. Resolution hashes the presented value and looks it up, so an unknown token
costs one indexed query and returns the same answer as a malformed one.

## Origin validation

Exact origins only, and each rule exists because the obvious version is
exploitable:

- `https://example.com` does not authorise `https://evil-example.com`. The
  comparison is equality on the normalised origin, never a suffix test.
- `https://sub.example.com` is a different origin and must be listed.
- `http://example.com` and `https://example.com:8443` are different origins.
- Wildcards, credentials, paths, queries and fragments are refused.
- HTTPS is required when the deployment requires TLS; `localhost` is accepted only
  when it does not.

## Frame security headers

- Ordinary pages and every `/api` response keep `X-Frame-Options: DENY` from
  `deployment/security.ts`. The embed document is a **named exception** in that
  hook, not a relaxation of it.
- The embed document carries `Content-Security-Policy: frame-ancestors <exact
origins>` plus `default-src 'none'`, and **no** `X-Frame-Options`: it cannot
  express a list, and DENY beside a permissive policy would block the embed.
- An unknown, disabled, revoked, expired or pending token gets
  `frame-ancestors 'none'`.
- The policy is server-generated from the stored allowlist. A request header can
  never widen it.

## Cross-origin communication

Not implemented. Nothing in this step needs a parent to talk to the document, and
a `postMessage` channel nobody needs is a channel somebody has to secure. If it is
added later it must validate `event.origin` and `event.source` against the exact
allowlist, never use `*`, and never treat a parent message as authentication.

## API routes

| Method | Path                              | Availability      |
| ------ | --------------------------------- | ----------------- |
| GET    | `/api/embed/capabilities`         | operational       |
| GET    | `/api/projects/:projectId/embeds` | closed (identity) |
| POST   | `/api/projects/:projectId/embeds` | closed (identity) |
| GET    | `/api/embeds/:embedId`            | closed (identity) |
| PATCH  | `/api/embeds/:embedId`            | closed (identity) |
| POST   | `/api/embeds/:embedId/activate`   | closed (identity) |
| POST   | `/api/embeds/:embedId/disable`    | closed (identity) |
| POST   | `/api/embeds/:embedId/enable`     | closed (identity) |
| POST   | `/api/embeds/:embedId/revoke`     | closed (identity) |
| GET    | `/api/embeds/:embedId/history`    | closed (identity) |
| GET    | `/embed/:token`                   | operational       |

Project-scoped routes answer through the existing project guard first, so an
application this caller does not own returns the same **404** as a missing one.

Creation also returns **503 `EMBED_PUBLIC_URL_UNAVAILABLE`** when no public embed
host is configured, and it never returns a relative `embedUrl`.

## Permissions

Owner only. An embed is an owner decision; Step 68 sharing and Step 69
collaborators do not delegate it, and nothing here can grant ownership, deletion
or transfer rights. Embedding never bypasses application visibility: an embed can
only be created by the account that owns the application, and it exposes no
dashboard, settings, files, secrets or management API to the parent.

## Database

`app_embeds` holds the configuration and its SHA-256 token hash; `app_embed_events`
holds the append-only audit. Constraints do the work that a code path could
forget: `token_hash` is unique, `cardinality(origins) between 1 and 10`, a revoked
row must carry `revoked_at` and `revoked_by` (and a non-revoked row must carry
neither), `expires_at > created_at`, and `project_id` references `projects` with
`on delete cascade`.

## Deployment requirements

- Serve the API over TLS and keep `requiresHttps` on, so an `http` origin cannot be
  allowlisted.
- Keep `X-Frame-Options: DENY` on everything except `/embed/`.
- Do not put the embed document behind third-party cookies or an owner session: it
  must render for a visitor who has never signed in.
- Connect a trusted identity provider before any owner-facing embed call can work.

## The web screen

`#/projects/:projectId/embedding` (component `apps/web/src/pages/EmbeddingPage.tsx`,
client `apps/web/src/api/embeds.ts`) shows the configuration, the approved origins,
the generated URL and snippet, the lifecycle controls and the audit trail.

On this deployment it renders one state and stops there: **embedding is closed**,
with the server's own reason, and no create button. That is not a placeholder - it
is the honest rendering of `GET /api/embed/capabilities` returning
`enabled: false`. The rest of the screen is written against the real contract and
becomes reachable when a trusted identity provider is connected.

No preview is offered anywhere in it, because this deployment does not serve the
application runtime; a preview would be a picture of something that is not there.
A `pending` embed is labelled "Pending activation", never "Active", and the badge
only reflects a status the server returned.

## Tests

- `embeds/core/src/embeds.test.ts` (30): token entropy and hashing, origin
  validation including suffix, subdomain, scheme and port confusion, frame policy,
  lifecycle, expiry, revocation, revision conflicts, audit contents, and the
  identity boundary.
- `storage/postgres/src/embed-store.test.ts` (8): migration, unique hash, allowlist
  and revocation constraints, immediate revocation, concurrent edits, append-only
  audit, cross-application isolation.
- `apps/api/src/embeds.test.ts` (7): every owner route refuses with
  `EMBED_IDENTITY_UNAVAILABLE`, the public document's status and headers, DENY
  preserved elsewhere, and discovery by the Step 70 generator.
- `apps/web/src/pages/EmbeddingPage.test.tsx` (7): the closed state replaces the
  controls, an unreachable service is reported instead of an empty list, an
  unreadable payload is refused, a pending embed is never labelled Active and no
  preview is offered, the loading state shows no controls, creation is refused
  while no public host is configured, and the URL shown is the absolute one the API
  returned.
- `embeds/core/src/embeds.test.ts` also proves the public-URL rules: the configured
  host is used, the snippet points at the absolute URL, a path prefix is preserved,
  a relative URL is never produced, an unset or insecure or credentialed or
  query-bearing host fails with `EMBED_PUBLIC_URL_UNAVAILABLE` and writes no row,
  and the token appears in the snippet but never in the audit.

Browser-enforced framing is **not** verified by these tests. The policy string is
asserted; proving the browser applies it needs a real cross-origin browser run,
which this repository does not have yet. That is the honest gap.
