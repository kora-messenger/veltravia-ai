# App metadata and branding (Step 66)

An application can describe itself and look like itself. This document says what is real, what is
stored where, and what is not built.

## Where the document lives

The metadata document is `projects.metadata.app`, in the row the application already had:

```
projects
  name                 <- the column a listing reads
  description          <- the column a listing reads
  metadata.remix       <- provenance, Step 65
  metadata.app         <- this step
    name, shortDescription, fullDescription,
    category, tags[], visibility, custom{},
    branding { brandColor, accentColor, icon, cover },
    updatedAt, updatedBy
```

There is no `app_metadata` table. A second table keyed to the same application would be a second
place where a name can disagree with itself, and it would need its own compare-and-set to stay
honest. The project row already carries `revision`, and the engine's compare-and-set on that
revision is what makes two simultaneous edits safe.

The one thing that IS a table is the audit trail: `app_metadata_events` (migration 024). It is
append-only, it stores field names rather than values, and its foreign key cascades, because a history
of an application that no longer exists is nothing.

## Reading and writing

| Route                                            | What it does                                             |
| ------------------------------------------------ | -------------------------------------------------------- |
| `GET /api/projects/:id/metadata`                 | The document, the revision, and where the pictures are   |
| `PATCH /api/projects/:id/metadata`               | Change any subset of the fields, with `expectedRevision` |
| `POST /api/projects/:id/metadata/icon`           | Upload an icon (base64 body, 2 MiB)                      |
| `POST /api/projects/:id/metadata/cover`          | Upload a cover (base64 body, 5 MiB)                      |
| `GET /api/projects/:id/metadata/icon\|cover`     | The picture bytes, owner-authorized                      |
| `DELETE /api/projects/:id/metadata/icon\|cover`  | Clear the reference (the file is not deleted)            |
| `POST /api/projects/:id/metadata/reset-branding` | Colours back to default, pictures removed                |
| `GET /api/projects/:id/metadata/history`         | The audit rows, newest first                             |

Every write takes `expectedRevision`. A stale one answers 409 `METADATA_REVISION_CONFLICT` and changes
nothing. The owner is resolved from the request, never from the body, and the platform's project guard
answers 404 for an application the caller does not own, before the route runs.

## What is validated

| Field                       | Rule                                                                                        |
| --------------------------- | ------------------------------------------------------------------------------------------- |
| `name`                      | 1-80 characters, trimmed                                                                    |
| `shortDescription`          | at most 160                                                                                 |
| `fullDescription`           | at most 4000                                                                                |
| `category`                  | one of web-app, mobile-app, backend-api, dashboard, store, content, automation, tool, other |
| `tags`                      | at most 8, each at most 24, deduplicated case-insensitively                                 |
| `visibility`                | `private` or `public`                                                                       |
| `custom`                    | at most 8 keys, lowercase identifiers, values at most 200                                   |
| `brandColor`, `accentColor` | `#RRGGBB`, refused if lighter than 95% or darker than 4% luminance                          |
| `icon`                      | PNG/JPEG/WebP, at most 2 MiB                                                                |
| `cover`                     | PNG/JPEG/WebP, at most 5 MiB                                                                |

Text is refused, not escaped, when it contains markup (`<` followed by a letter, `/`, `!` or `?`), a
`javascript:`/`data:`/`vbscript:` scheme, control or bidi characters, or something shaped like a
credential. The project engine's own check is anchored per whole value, which is right for a settings
value and wrong for a description, so this feature also scans inside a sentence.

A rejection names the field and the rule. It never echoes the value: an error message is a response
body and a log line, and the value is the owner's text.

## Pictures

An icon or cover is uploaded through the file service, which sniffs the bytes and refuses a file that
claims to be an image and is not. SVG is refused: it is a document that can carry script, and it would
be served from our own origin.

The metadata stores the file id and the detected type. The bytes are served by the metadata route, not
by handing the browser a file URL, so one rule decides who may look at a picture instead of two rules
that can disagree. Responses carry `cache-control: private, no-store`,
`x-content-type-options: nosniff` and a `default-src 'none'; sandbox` policy.

Removing an icon clears the reference. The file stays where it was; deleting files is the file
service's job, not this feature's.

## Templates and remixing

A template manifest now carries an optional `branding` block: the two colours, the category and the
tags. A remix applies that block to the new application.

The icon and the cover are deliberately absent. They name files the source owner uploaded; a copy that
pointed at them would render another owner's asset under a new owner's name, and would break the moment
the original was cleaned up. A manifest written before Step 66 has no block and is still copyable, and
a block that does not read as colours, a category and tags is refused when the manifest is checked.

The copy is named after itself, not the source, and changing its look does not touch the original
(asserted in both directions in `apps/api/src/templates.test.ts`).

## What is not built

- No image cropping, resizing or thumbnail generation. The uploaded file is served as it is.
- No public application directory. `visibility` is stored, validated and shown, and nothing lists
  another account's applications yet.
- No per-surface theming beyond the card strip, the detail header and the settings preview.
- No ownership transfer, sharing, collaborators or workspace groups (Steps 67-69).
- No organisation-wide branding or themes.
- Ownership is still the `x-veltravia-owner-ref` stand-in rather than authentication.

## Tests

| Suite                                              | What it covers                                                                                |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `metadata/core/src/metadata.test.ts`               | Reading a bad row, every limit, unsafe text, colours, assets, merging, inheritance            |
| `apps/api/src/app-metadata.test.ts`                | The HTTP surface, cross-owner refusals on every route, stale revisions, uploads, reset, audit |
| `apps/api/src/templates.test.ts`                   | The look crossing into a copy, the pictures not crossing, independence both ways              |
| `storage/postgres/src/app-metadata-store.test.ts`  | The owner predicate in SQL, unscoped refusal, append-only, ordering, cascade                  |
| `apps/web/src/pages/apps/AppSettingsPage.test.tsx` | Load, save only what changed, conflict, field errors, uploads, reset, preview, cancel         |
