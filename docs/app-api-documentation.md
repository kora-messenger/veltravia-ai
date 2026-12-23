# App API documentation (Step 70)

A reference for the API this repository actually serves, at `/api/docs`, with its
machine-readable specification at `/api/docs/openapi.json`.

## Architecture

The documentation is **derived, not written**. When the server boots, a Fastify
`onRoute` hook records every route as it is registered - method, path and the
schema the route declared. The document is built from that inventory on request,
so:

- a route added tomorrow appears in the reference without anyone editing a list;
- a route removed tomorrow disappears;
- a documented endpoint that the server does not serve is impossible, and a test
  fails if the two ever disagree.

Three pieces:

| Piece                      | Where                             | What it does                                                                              |
| -------------------------- | --------------------------------- | ----------------------------------------------------------------------------------------- |
| `@veltravia/api-docs-core` | `api-docs/core`                   | Builds the OpenAPI 3.1 document from route records; renders the standalone reference page |
| Route inventory            | `apps/api/src/route-inventory.ts` | Records registrations through `onRoute`; observes, never changes a request                |
| Routes                     | `apps/api/src/routes/api-docs.ts` | Serves `/api/docs` and `/api/docs/openapi.json`                                           |

`CATEGORIES` and `CLOSED_FEATURES` in `api-docs/core/src/catalog.ts` are
**presentation only**: a title, a description, path prefixes, and which mutating
routes are closed here. They cannot add an endpoint. A route no category claims
lands in `other`, and a test fails while that list is non-empty - so the
catalogue cannot silently rot.

## URLs

| URL                          | Content                                                                                                                                                                                                                |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/docs`              | Interactive reference: search, method and category filters, expandable operations, response detail, copy-specification button. Self-contained HTML with inline styles and script; it needs nothing from the web build. |
| `GET /api/docs/openapi.json` | OpenAPI 3.1.0 document, `no-store`.                                                                                                                                                                                    |

Both are read-only and public: a developer reading the API has no account yet.
They expose no secrets, no account data and no database detail - only paths,
methods, declared schemas and each endpoint's honest availability. They are also
not writable: `POST`/`PUT`/`PATCH`/`DELETE` on `/api/docs` answer 404.

The specification's `servers` entry is `"/"`, relative by design, so no
development or production host is baked into the document.

## Coverage

The document covers every registered route - 566 paths and 594 operations at
Step 70, including `/health`, `/ready` and every `/api` family: projects and
workspaces, files and source, exports, AI gateway and agents, coding and
execution, app generation and builders, testing and verification, integrations
and GitHub sync, lifecycle and metadata, trash and recovery, ownership
transfers, sharing and workspace groups, access requests and collaborators,
usage and credits, subscriptions and payments, account, media and document
intelligence, tasks and workers, reasoning, and this reference itself.

Each operation carries:

- one category tag with a description;
- a summary, and a description that always states the identity boundary;
- path parameters, plus query parameters where the route declared a querystring schema;
- a request body where the route declared one;
- responses: the route's declared statuses, or `2XX` saying plainly that no
  response schema is declared;
- `x-veltravia-availability`: `operational`, `unavailable` or `simulated`;
- `x-veltravia-schema`: `declared` or `undeclared`.

### What is not covered

Most routes declare no JSON schema in the implementation. For those the document
gives the exact path and method, says the body and response fields are
undeclared, and invents nothing. This is a real coverage gap and it is visible in
the reference rather than hidden: every operation reports its own schema state.

## Availability, stated honestly

The document separates four things:

1. **Operational** - answers in this deployment, scoped to the caller the
   development header names.
2. **Unavailable** - implemented, and closed because trusted identity is missing.
   The mutating ownership-transfer, sharing/group and access-request routes are
   marked this way, and each 409 description names the code it really returns:
   `TRANSFER_IDENTITY_UNAVAILABLE`, `SHARING_IDENTITY_UNAVAILABLE`,
   `ACCESS_IDENTITY_UNAVAILABLE`.
3. **Simulated** - answers from a scripted or in-memory stand-in: the coding
   agent, the sandbox and the app-testing agent. They report what they simulated
   and never claim a real model or operating-system run.
4. **Not implemented** - absent from the document, because it is absent from the
   server.

## Authentication limitations

No authentication is enforced. A caller is identified by the `x-veltravia-owner-ref`
header, which is a development stand-in and not proof of identity. The document
says this in its own description, on every operation, and on the reference page.
It never presents the header as secure authentication, and never suggests a
production client trust or expose it.

Reads are scoped to that caller, and a resource belonging to another account
answers exactly like a resource that does not exist - so an id cannot be used to
probe for private applications. The reference documents that 404 behaviour
rather than implying a distinct 403.

## Error conventions

Errors are `{ "error": { "code": string, "message": string } }`, where `code` is
stable enough to branch on and `message` is a sentence for a person with no
internal detail. `ApiError` is published as a component schema, and each
operation lists 400, 401, 403, 404, 409, 429 and 500 with what each means. A test
asserts the documented envelope matches what the server actually sends for a
real refusal.

## How a contributor documents a new endpoint

1. Register the route as usual. It appears in the reference immediately, marked
   `undeclared`.
2. Add a `schema` to the route: `summary`, `body`, `querystring`, `response`.
   The generator converts it and flips `x-veltravia-schema` to `declared`.
3. If the route opens a new area, add a `CategorySpec` in `catalog.ts` with its
   prefixes. Otherwise the `other` category test fails, which is the intended
   prompt.
4. If the route is closed in this deployment, add it to `CLOSED_FEATURES` with
   the real refusal code. Never mark a closed route operational.
5. Run `npx vitest run apps/api/src/api-docs.test.ts`. The parity test compares
   the document against the live route table in both directions.

## Tests

- `api-docs/core/src/openapi.test.ts` (12): OpenAPI 3.1 metadata and relative
  server; exact route set with path-parameter conversion; HEAD and OPTIONS
  excluded; declared versus undeclared bodies and responses; a closed feature
  marked unavailable with its real code while its read stays operational;
  simulated counts; uncategorised routes reported; no credential, auth-header
  requirement or host in the document; limitations published; the reference page
  is self-contained, offers search/filters/copy, and says when the specification
  could not be loaded.
- `apps/api/src/api-docs.test.ts` (8): the served document validates with
  `@apidevtools/swagger-parser` as OpenAPI 3.1; **documented paths equal
  registered routes in both directions** (566 paths, no missing, no invented);
  every operation has a tag, summary and response; the three closed features are
  marked unavailable with their codes and a live `POST /api/access-requests`
  really answers `409 ACCESS_IDENTITY_UNAVAILABLE` with the documented envelope;
  the documentation routes are public, read-only and free of credentials, hosts
  and connection strings; the reference page needs no application build;
  published counts match the document.
- `apps/web/src/pages/ApiDocsPage.test.tsx` (4): the screen reads the published
  specification and counts open and closed endpoints; search filters it and an
  empty result says so; an unreachable API is reported honestly instead of an
  empty catalogue; a payload that is not OpenAPI 3.1 is refused rather than
  half-rendered.

## Known limitations

- Most routes declare no schema, so their fields are not documented. Adding
  schemas is incremental and does not change behaviour.
- No authentication, therefore no security scheme is published and the closed
  features stay closed. The reference documents that rather than hiding it.
- The API is not hosted in this deployment, so `/api/docs` is reachable only
  where the API runs. The Pages build serves the static web application only, and
  its API documentation screen reports an unreachable host honestly.
- The specification is generated per request; there is no persisted document and
  no database table, by design.
