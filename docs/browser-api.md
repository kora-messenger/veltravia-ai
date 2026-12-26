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
