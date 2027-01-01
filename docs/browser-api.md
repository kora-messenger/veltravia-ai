# Browser API (`/api/browser`)

What this deployment can do with a browser, and what it refuses. Every owner route below fails
closed: `ownerOf` returns nothing until a trusted identity provider exists, so each answers
`409 AGENT_IDENTITY_UNAVAILABLE` rather than guessing who is asking. The capability route is open
because it describes the deployment, not any owner's activity.

The platform owns no browser. Sessions, policy, risk and approvals live in the Python engine, which
this API reaches over the authenticated service-to-service connection; the engine token stays
server-side and is never echoed to a caller.

## Routes

| Method | Path                                               | Purpose                                                                  |
| ------ | -------------------------------------------------- | ------------------------------------------------------------------------ |
| GET    | `/api/browser/capabilities`                        | What this deployment supports, including whether an engine is configured |
| POST   | `/api/browser/sessions`                            | Create a session with a domain allowlist and limits                      |
| GET    | `/api/browser/sessions`                            | List this owner's sessions                                               |
| GET    | `/api/browser/sessions/:id`                        | Describe one session                                                     |
| POST   | `/api/browser/sessions/:id/actions`                | Navigate, inspect, click, type, fill, scroll, screenshot, verify         |
| GET    | `/api/browser/sessions/:id/approvals`              | Approvals waiting on this owner                                          |
| POST   | `/api/browser/sessions/:id/approvals`              | Request an approval for one action                                       |
| POST   | `/api/browser/sessions/:id/approvals/:approvalId`  | Approve or reject                                                        |
| POST   | `/api/browser/sessions/:id/pause`                  | Pause                                                                    |
| POST   | `/api/browser/sessions/:id/resume`                 | Resume                                                                   |
| DELETE | `/api/browser/sessions/:id`                        | Close                                                                    |
| GET    | `/api/browser/sessions/:id/files`                  | List files belonging to the session                                      |
| GET    | `/api/browser/sessions/:id/files/:fileId/metadata` | Safe metadata for one file                                               |
| GET    | `/api/browser/sessions/:id/files/:fileId`          | Download a completed file                                                |
| POST   | `/api/browser/sessions/:id/files`                  | Stage a file for upload                                                  |

## File transfer

A file is identified by a server-issued id of the form `file_` plus 32 hex characters. Anything else
is refused with `422 BROWSER_FILE_ID_INVALID` before the engine is called, so a path or a traversal
attempt never reaches storage.

**Download** streams the engine's response straight through to the client. The body is never
buffered, the content type comes from the engine, the disposition is always
`attachment; filename="<server name>"`, and `x-content-type-options: nosniff` is set. If the upstream
stream breaks, the response is aborted rather than completed with a partial file; if the client
disconnects, the upstream request is cancelled so the engine is not left writing into a dead socket.
No response carries a storage path, an engine credential or a cookie.

**Upload** accepts one multipart field named `file`, limited to
`VELTRAVIA_BROWSER_MAX_UPLOAD_BYTES` (default 8 MiB) by the parser and again by the route. The
platform forwards the bytes and the declared filename to the engine, which applies its own extension
and magic-byte policy; the reply is `201` with the staged `fileId` and `submitted: false`.

Staging is not permission to upload. Sending the file to a page is a separate
`browser.upload` action, classified by the engine and refused until the owner approves it at the
risk level the engine assigns. Nothing submits a form on its own.

## Limits and errors

Read routes are limited to 120 requests a minute per owner, uploads to 20. Errors are stable codes
in `{ error: { code, message } }`: `AGENT_IDENTITY_UNAVAILABLE` (409), `BROWSER_SESSION_NOT_FOUND`
(404), `BROWSER_FILE_ID_INVALID` (422), `BROWSER_UPLOAD_TOO_LARGE` (413),
`BROWSER_ENGINE_NOT_CONFIGURED` (503), `BROWSER_FILE_UNAVAILABLE` (502) and the engine's own codes
relayed unchanged.

## What is not here

No workspace UI, no integration-credit reservation and no browser specialist registration. Uploads
are buffered up to the configured ceiling because the engine endpoint takes a whole file; that is
bounded by configuration, not by memory available. The platform's tests for these routes use an
injected engine port; the real-engine transfer paths are covered by the Python suite, not by these
tests.

## Delegation to the browser specialist

The multi-agent registry declares a `browser` specialist for the `browser` task type with the tools
`browser.read`, `browser.act`, `browser.screenshot`, `browser.download` and `browser.upload`. It
reaches the browser only through the routes in this document, using owner-scoped sessions, the
existing domain allowlist, the engine's risk classification and the owner's approval flow. See
`docs/multi-agent-orchestration.md` for the descriptor, the grant ceiling and the approval rules.

## Screenshots

`browser.screenshot.capture` captures the viewport with Playwright and **keeps the PNG**: the
engine stores it in the session's private store beside downloads and uploads, under a server-chosen
`shot_<32 hex>.png` name, in a directory derived from the owner and the session. The action response
reports the reference in `observed` as `screenshotId` and `mediaType` alongside `bytes`, `width` and
`height`; the platform surfaces it as `screenshot` on the action view.

`GET /api/browser/sessions/:id/screenshots/:screenshotId` returns the image to its owner, through
the same trusted-identity resolution as every other browser route. The path is the only place the
id may appear: no public URL exists, and no filesystem path is ever returned. The response is
streamed from the engine with `content-type: image/png`, `content-disposition: inline`,
`cache-control: private, no-store`, `x-content-type-options: nosniff` and
`x-veltravia-screenshot-id`. A client that disconnects cancels the engine request.

Refusals are honest: `BROWSER_SCREENSHOT_ID_INVALID` (422) when the id is not a screenshot id,
`BROWSER_SCREENSHOT_NOT_FOUND` (404) for a capture that does not exist, belongs to another session
or another owner, and `BROWSER_SCREENSHOT_TYPE_REFUSED` (502) when the engine sends something that
is not an image.

Storage rules: bytes must start with the PNG signature, must fit the store's `max_bytes` (8 MiB by
default) and are refused otherwise with nothing written. Closing a session removes its captures, and
the retention sweep removes session directories older than the store's window.

Credits: capture is priced as `browser.screenshot.capture` through the existing Integration Credits
path. Retrieval reserves nothing and charges nothing, so previewing a capture never bills twice.

## Production identity

Every owner-facing browser route resolves the owner through one seam,
`createOwnerIdentityResolver` in `apps/api/src/trusted-identity.ts`. With no identity verifier
configured the resolver answers `null` for every request, and the routes refuse with
`409 AGENT_IDENTITY_UNAVAILABLE`. That is not a browser bug: it is the browser surface telling the
truth about a deployment that cannot prove who is asking.

The rest of the backend identifies a caller by `x-veltravia-owner-ref`, or `VELTRAVIA_DEFAULT_OWNER_REF`
when the header is absent. Both are set by the caller, so neither is proof, and the browser routes
refuse rather than inherit that assumption.

The dependency, precisely: an `IdentityVerifier` whose `verify(request)` returns
`{ ownerRef, expiresAt }` derived from something the caller cannot forge - a signed session cookie, a
platform-issued token verified against the issuer's keys, or an mTLS principal. It must not read an
owner from the body, the query or a caller-set header. Once such a verifier exists, wiring it at the
single `browserIdentityVerifier` binding in `server.ts` gives owner identity to every browser route;
no other change is needed, and an expired or malformed proof is refused inside the resolver rather
than downstream.

What the seam already guarantees, with tests: no verifier means refusal, a proved and unexpired
subject is accepted, an expired proof is refused, a verifier that returns nothing or throws is
refused, a blank or non-string subject is refused, and a spoofed `x-veltravia-owner-ref` header is
ignored even when a verifier is present. Billing continues to file against the resolved owner, so
credits follow the authenticated account rather than a header.
