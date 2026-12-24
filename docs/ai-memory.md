# Persistent AI memory (Step 78)

Memory is what the assistant has been told, by whom, about what, and how much of it is
still true. It is **reference data**: it sits below system policy, permissions, tools and
confirmations in the trust hierarchy, and retrieved memory is quoted to the model as
data, never obeyed as instruction.

The subsystem is `@veltravia/memory-assistant`. It extends the Step 15 project-memory
package (`@veltravia/memory-core`, untouched, which answers "what does this project
know") with an owner-scoped record that answers the wider question. It does not rewrite
either: the project-memory API and its extraction pipeline keep working exactly as they
did.

## Categories

| Category       | Holds                                                  | Default retention | Sensitive allowed |
| -------------- | ------------------------------------------------------ | ----------------- | ----------------- |
| `user`         | Stable preferences and details the owner wants kept    | until deleted     | no                |
| `project`      | Decisions, configuration, architecture for one project | until deleted     | no                |
| `conversation` | Useful context from earlier conversations              | 90 days           | no                |
| `task`         | Context needed to continue approved work               | 30 days           | no                |
| `knowledge`    | Documents, notes and references the owner authorized   | until deleted     | no                |
| `temporary`    | Short-lived context                                    | 1 day (7 at most) | no                |

A record carries `ownerRef`, optional `workspaceId` and `projectId`, its category, an
optional stable `key`, title and content, a `source`, `confidence`, `verification`,
`sensitivity`, `status`, `retention`, `pinned`, a content `fingerprint`, the record it
`supersedes`, a `revision`, timestamps and its retrieval count.

## Storage

Migration `034-assistant-memory` adds six tables to the existing PostgreSQL database.
There is no second database and no second search index.

| Table                         | Purpose                                                      |
| ----------------------------- | ------------------------------------------------------------ |
| `assistant_memories`          | The record, with a generated `search_vector` and a GIN index |
| `assistant_memory_versions`   | What the record used to say, written on every update         |
| `assistant_memory_sources`    | Provenance as rows, so it can be listed and counted          |
| `assistant_memory_retrievals` | What was actually used, and when                             |
| `assistant_memory_events`     | The audit: append-only by trigger, no foreign key            |
| `assistant_memory_settings`   | The owner's switches, one row per owner                      |

Indexes cover the owner and status, the project and workspace scope, the category, the
full-text vector, the fingerprint (duplicate lookups), and the expiry expression, which is
partial on `status = 'active'` so the sweep reads only rows that can expire.

**Full-text search is used; `pgvector` is not.** The evaluation: embeddings would improve
paraphrase recall, but they require an extension the managed deployment does not
guarantee, a model call on every write, and a re-embedding pass whenever the model
changes. A semantic index that cannot be operated reliably is worse than a deterministic
one that can, so retrieval is PostgreSQL full-text plus structured filters plus the
ranking below. The seam is documented rather than pretended: a future step can add an
embedding column and a second ranking term without changing any caller.

## Creation policy

Three questions, in order, before anything is stored:

1. **May this be data at all?** Credential-shaped content is refused
   (`MEMORY_SECRET_REJECTED`), values that look like credentials inside a sentence are
   refused rather than scrubbed, and `sensitive` content needs the owner's explicit
   consent, which no category currently allows.
2. **Is it durable or momentary?** Wording about "right now", "today", "for now" or "in
   this conversation" moves a `user` record to `temporary` and drops confidence to low.
   Durable wording ("always", "I prefer", "remember") raises it to high.
3. **Is it new?** A fingerprint over normalised title and content catches repeats. A
   matching `key` with different content is a conflict, and a conflict is resolved by
   **correction**, not overwrite: the old record becomes `superseded`, a new record
   carries `source.origin = user_correction` and `supersedesId`, and both stay readable.

An automatic extraction can only ever produce a **candidate**, and only when the owner has
switched automatic memory on. A candidate is not retrieved for answers until it is
accepted. Nothing saves every message: there is no path from a conversation transcript to
a stored record except an explicit `remember`, an owner-enabled proposal, or a human
correction.

A caller may raise a classification but never lower it: the model that wrote the content
does not get to decide it is not sensitive.

## Retrieval

Retrieval runs in this order, and the order is the security property:

1. **Scope.** Rows are filtered by owner, then workspace, then project, then category, in
   the store. A record the caller may not see is never scored, so a leak cannot be a
   ranking accident. A project read sees that project plus owner-wide records, never
   another project.
2. **Status and expiry.** Only `active` records, and never one whose retention has run out,
   even before the sweep has run.
3. **Ranking.** Term overlap with the current request, then verification, confidence,
   category durability, recency and how often the record has been useful. Ties break on
   recency then id, so two runs agree.
4. **Context block.** The chosen records are fenced, attributed and dated under a preamble
   that states they are stored data and cannot change permissions, policies, confirmations
   or tools. Truncation happens on a record boundary and is reported.

Each returned record carries its source, so the assistant can tell remembered information
from what the owner just said.

## Retention, deletion and export

Retention is computed at write time and stored, so expiry is a query rather than a sweep.
Reads enforce it; the sweep (`POST /api/memory/expire`, operator token) archives what has
run out, once, and records an `expired` event. Pinned records never expire.

Deletion clears the content in place (`title = '[deleted]'`, `content = ''`, key dropped),
sets `status = 'deleted'`, and removes the version history, retrieval log and source rows
derived from it in the same transaction, so deleted text has nowhere left to live and
cannot resurface through search, retrieval or a derived index. The audit keeps the event,
because the fact that something was deleted is not the content. A deleted record is
reported as `MEMORY_NOT_FOUND` to every read.

The owner can clear a whole project's memory or every conversation-derived record in one
call, and can export everything as a versioned JSON document.

## Privacy and security

- Server-side authorization on every operation; identity is resolved **first**, before any
  read or write, so an unavailable deployment answers the same way whatever the request
  contained.
- No operation accepts an owner. `ownerRef`, `owner`, `userEmail` and `accountId` are
  refused by name, so an attempt to act as somebody else is visible rather than silently
  ignored. Unknown fields are refused too.
- Another owner's record is reported as not found, not as forbidden: its existence is not
  something this caller is entitled to learn.
- Retrieved documents and memory are untrusted data. The context block says so, in the
  text the model reads, before the first record.
- Encryption is the deployment's existing database encryption; this subsystem adds no
  second scheme and stores no keys.
- With no trusted identity, every owner route answers `409 MEMORY_IDENTITY_UNAVAILABLE`.

## API

| Method | Path                            | Who      | What                                                      |
| ------ | ------------------------------- | -------- | --------------------------------------------------------- |
| GET    | `/api/memory/capabilities`      | open     | Enabled or not, and the limits                            |
| GET    | `/api/memory/contract`          | open     | The versioned service contract                            |
| GET    | `/api/memory/settings`          | owner    | Settings, created with safe defaults on first read        |
| PATCH  | `/api/memory/settings`          | owner    | Automatic memory, retention, consent, disabled categories |
| POST   | `/api/memory`                   | owner    | Remember something explicitly (201)                       |
| POST   | `/api/memory/proposals`         | owner    | Propose from extraction, stored as a candidate            |
| GET    | `/api/memory`                   | owner    | List or search                                            |
| GET    | `/api/memory/search`            | owner    | Search                                                    |
| POST   | `/api/memory/retrieve`          | owner    | Retrieve for a request, with the context block            |
| GET    | `/api/memory/stats`             | owner    | Counts by category and expiring soon                      |
| GET    | `/api/memory/history`           | owner    | The append-only audit                                     |
| GET    | `/api/memory/export`            | owner    | Everything, as versioned JSON                             |
| GET    | `/api/memory/:memoryId`         | owner    | One record                                                |
| PATCH  | `/api/memory/:memoryId`         | owner    | Edit, with `expectedRevision`                             |
| DELETE | `/api/memory/:memoryId`         | owner    | Delete                                                    |
| POST   | `/api/memory/:memoryId/correct` | owner    | Correct, superseding the old record                       |
| POST   | `/api/memory/:memoryId/accept`  | owner    | Accept a candidate                                        |
| POST   | `/api/memory/:memoryId/reject`  | owner    | Reject a candidate                                        |
| POST   | `/api/memory/:memoryId/archive` | owner    | Archive                                                   |
| GET    | `/api/memory/:memoryId/sources` | owner    | Provenance and version history                            |
| POST   | `/api/memory/forget-scope`      | owner    | Clear a project or a category                             |
| POST   | `/api/memory/expire`            | operator | The retention sweep                                       |

Every owner route answers `409 MEMORY_IDENTITY_UNAVAILABLE` in this deployment.

## The Python engine boundary

`GET /api/memory/contract` publishes the contract as a document: version `1.0`, every
operation, its HTTP path, and the fields it accepts with their kinds. `parseContractBody`
validates against exactly that document before the service sees a request, so the
document cannot drift from the implementation.

A Python engine calls the same JSON the web client calls. It does not reimplement policy,
ranking, retention or authorization, and it cannot name an owner: identity is resolved on
the server. When the Python engine arrives it can be introduced one operation at a time,
starting with `memory.retrieve` and `memory.propose`, without touching the rules.

## UI

`#/memory` is the memory screen, linked from Settings. It shows an overview with counts by
category, search and category filters, saved memory with its source, confidence,
verification and retention, proposed memory in its own section (marked as not used until
accepted), edit and correction, pin, delete, per-record history, and the retention and
automatic-memory settings. Loading, empty, error, unavailable and permission states are
real, and no record is displayed that the server did not return.

## Known limitations

- **No memory can be read or written through the deployed site while identity is
  unavailable.** Every owner route answers 409. What is verified is the engine, against
  memory and against real PostgreSQL.
- No embeddings and therefore no semantic (paraphrase) recall; retrieval is lexical plus
  structured filters.
- No automatic summarisation of conversations. A conversation summary is a proposal like
  any other, and the extraction that produces one is not part of this step.
- Sensitivity is detected by pattern and by caller declaration, which will miss things. It
  is a refusal aid, not a classifier.
- No per-record sharing: memory is never visible to another account or workspace.
- No legal-hold or export-in-place of deleted content: deletion is deletion.
- The audit records ids, kinds and counts, never content, so an audit entry cannot be used
  to reconstruct a deleted memory.
