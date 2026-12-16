# App remixing and templates (Step 65)

An application can be copied into a separate application, and a copy can be kept as a template so it
can be used again. Both paths run through one rule set in `@veltravia/templates-core`; the API service
in `apps/api/src/template-service.ts` owns the project engine and performs the copy.

## What a template is

A template is a **frozen snapshot** of an application's reusable parts: its source files, its
directories, its project type and a short description. It is not a link to the application.

`app_template_revisions` is append-only. There is no `updateRevision` in the store port and no
`UPDATE` against that table anywhere in the storage layer, so a later edit to the application cannot
change what a template already handed out. Adding a revision creates a new row and moves
`app_templates.latest_revision` to it; every earlier revision keeps its own content and its own
checksum.

## Visibility

| Status      | Listed to                                                            | Usable |
| ----------- | -------------------------------------------------------------------- | ------ |
| `draft`     | its owner only, and only when the listing asks for drafts            | no     |
| `published` | its owner, plus everyone when `visibility` is `public` or `official` | yes    |
| `archived`  | its owner only                                                       | no     |

A template that is not the caller's answers **exactly like one that does not exist** (404), by list
and by id. A 403 would confirm that the id belongs to somebody.

There is one cross-owner read in the whole package, and it is narrow on purpose: `listCatalogue` and
`getCatalogueEntry` hard-code `status = 'published'` and `visibility in ('public','official')` in
their SQL, so a mistake in a caller cannot widen them into "give me any row".

## What is copied

Copied: source files (text), directories, the project type, the description, and provenance.

Never copied, and listed in the copy's `skipped` array with a reason:

- `.env` and `.env.*` (credentials)
- `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*` (key material)
- `.npmrc`, `.netrc` (registry and stored credentials)
- `node_modules/`, `dist/`, `build/`, `out/`, `coverage/`, `.next/`, `.turbo/` (regenerated)
- `secrets/`, `credentials/`, `*.log`, `*.sqlite`, `*.db`, `*.dump`
- `.git/`, `.DS_Store`

A file that _looks_ like it contains a credential (a GitHub token, an `sk-` key, a Google key, a Slack
token, a private key header, a bearer token or a JWT) stops the whole operation with
`TEMPLATE_SECRET_DETECTED` (422). The response names the **path**, never the value. Refusing is
deliberate: silently dropping a source file would produce a template that looks complete and is broken
in a way the user cannot see.

No deployment state, integration reference, connection token, environment value or production secret
is copied, because none of those are part of a manifest.

## Which applications may be copied

Legal sources: `draft`, `active`, `development`, `preview`, `published`, `deployment_failed`,
`archived`, and an application with no lifecycle row at all (which is as fresh as `active`).

Refused, with the reason: `creating`, `deployment_pending`, `deploying`, `suspended`,
`deletion_pending`, `deleted`.

`GET /api/projects/:projectId/remix` answers the question for a screen. The copy itself is
`POST /api/remixes` with `sourceProjectId` in the body, so a trashed application can be refused with
"it is in Trash" instead of the central ownership guard's "not found". That guard is not weakened for
anything else.

## What a copy produces

A new project, a new workspace named `main`, the manifest's directories (shallowest first, because the
project engine refuses a child before its parent), then its files. The new application gets:

- a lifecycle record derived from its own status, which is `active` - never `published`;
- `metadata.remix` recording the kind, the template id and revision, and the source project id. This
  records provenance; it grants no access to the original.

A copy that fails is purged. If the purge itself fails, the project is archived with a note so it is
visibly incomplete rather than apparently finished.

## Idempotency

Every copy needs an `Idempotency-Key` header or an `idempotencyKey` body field. One key produces one
application: repeating it returns the first answer (`201` with the same `projectId`) instead of
building a second. The database backs this with `unique (owner_ref, idempotency_key)`, so two racing
requests cannot both win. A key whose copy **failed** is refused with `TEMPLATE_IDEMPOTENCY_REUSED`:
the caller must decide to retry, with a new key.

A per-account ceiling (`TEMPLATE_LIMITS.maxDailyCopies`, 50 in 24 hours) bounds a loop of copies.

## Limits

`TEMPLATE_LIMITS`: 400 files, 256 KiB per file, 4 MiB per manifest, 32 path segments, 512 characters
per path, 12 tags, 50 revisions per template, 60 entries per page. The same numbers are enforced when a
manifest is built **and** when a stored one is used, because a row written under looser limits is
still a row somebody can ask to copy.

## API

```
GET    /api/templates                       the catalogue, scoped to the caller
GET    /api/templates/capabilities          categories, sorts, limits
GET    /api/templates/history               copies this account has started
GET    /api/templates/:id                   one template, with the caller's `actions`
GET    /api/templates/:id/revisions         its frozen revisions
POST   /api/templates                       take a template from an application
PATCH  /api/templates/:id                   rename, retag, re-describe (needs expectedRevision)
POST   /api/templates/:id/revisions         add a revision from the source application
POST   /api/templates/:id/publish           make it usable by others
POST   /api/templates/:id/unpublish         back to a draft
POST   /api/templates/:id/archive           withdraw it
POST   /api/templates/:id/use               start a new application from it
POST   /api/remixes                         copy one of the caller's applications
GET    /api/projects/:id/remix              whether it may be copied right now
```

Error codes and their statuses: `TEMPLATE_INVALID_REQUEST` 400, `TEMPLATE_NOT_FOUND` 404,
`TEMPLATE_FORBIDDEN` 403, `TEMPLATE_SOURCE_NOT_FOUND` 404, `TEMPLATE_SOURCE_INELIGIBLE` 409,
`TEMPLATE_SOURCE_EMPTY` 409, `TEMPLATE_NOT_PUBLISHED` 409, `TEMPLATE_ARCHIVED` 409,
`TEMPLATE_REVISION_CONFLICT` 409, `TEMPLATE_NAME_TAKEN` 409, `TEMPLATE_IDEMPOTENCY_REUSED` 409,
`TEMPLATE_PUBLISH_REFUSED` 409, `TEMPLATE_SECRET_DETECTED` 422, `TEMPLATE_MANIFEST_INVALID` 422,
`TEMPLATE_TOO_LARGE` 413, `TEMPLATE_COPY_FAILED` 500.

## Screen

`#/templates`: a gallery of cards (name, status, category, description, revision, uses, tags), search,
category filter with counts, sort by recent, name or most used, a "include my drafts" toggle, a detail
panel that says why a template cannot be used, "Start with this template" with the new application's
name, "Save an application as a template", and a per-application Remix list. Loading, empty, error and
refused-copy states are all shown, and every control is drawn from the server's `actions`.

## What is not real

- **No thumbnails.** A template carries a name, a description, tags and a category. There is no image
  upload, no generated preview and no stored artwork, so the gallery shows words rather than pictures.
- **No public marketplace.** "Public" means another account on the same deployment can see and use it.
  There is no review, no ranking, no featured list and no moderation.
- **No template sharing within a team.** There is no workspace membership in this product yet, so
  there is nobody to share with beyond the account itself and the public flag.
- **No scheduled refresh.** A template is updated by asking for a new revision; nothing polls the
  source application.
- **No authentication.** The caller is `x-veltravia-owner-ref`, the same development stand-in the rest
  of the product uses. Ownership checks are real and server-side, but the identity is not proved.
- **No image or binary assets.** A manifest holds text. A file whose content is not UTF-8 text is not
  part of this step's copy.

## Database

Migration 023:

- `app_templates` - the catalogue row. `unique (owner_ref, lower(name))`; a check constraint refuses a
  published template with no revision.
- `app_template_revisions` - content, append-only, `unique (template_id, revision)`.
- `app_instantiations` - provenance and idempotency, `unique (owner_ref, idempotency_key)`, **no**
  foreign key to `projects` so the record outlives the application.
- `app_template_events` - the audit trail, counts and codes only.

## Audit

`template.created`, `template.updated`, `template.published`, `template.unpublished`,
`template.archived`, `template.revision.added`, `application.from_template`, `application.remixed`,
`remix.failed`, `authorization.denied`. `detail` carries revisions, counts and codes; it never carries
file content or a credential value.
