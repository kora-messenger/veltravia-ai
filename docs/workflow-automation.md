# Workflow automation engine (Step 72)

A workflow is a saved definition an owner can run: a named list of steps, each one
a registered action with validated input, executed in order and recorded. This step
builds the **engine**. The visual builder is Step 73 and version history is Step 74,
version history is Step 74 and event triggers are Step 75, all documented below.
This step does not build schedules (Step 76), background agent execution (Step 77) or
memory (Step 78).

The engine is complete and tested. In this deployment it is **closed**, because
running an automation on someone's application needs proof of who is asking, and
`x-veltravia-owner-ref` is a development stand-in rather than authentication.

## What a workflow is

```ts
{
  id: 'wf_...',
  ownerRef: '...',            // never taken from a request
  projectId: 'prj_...',       // the application it belongs to
  workspaceId: null,
  name: 'Nightly check',
  description: '...',
  definition: { steps: [ ... ] },
  status: 'draft' | 'active' | 'paused' | 'disabled' | 'archived',
  revision: 1,
  createdAt, updatedAt, lastRunAt,
  runCount: 0,
  activatedAt, archivedAt
}
```

A step:

```ts
{
  id: 'note',                 // lowercase letters, digits, dashes, underscores
  action: 'run.note',         // a registered action id, never a command or a URL
  input: { text: 'hello' },   // literal values, validated against the action
  dependsOn: []               // earlier step ids only
}
```

### Validation, and why dependencies point backwards

`validateDefinition` refuses:

- an empty definition, or more than 25 steps;
- a duplicate step id, or an id that is not a lowercase word;
- an unknown field on a step, and an unknown action id
  (`WORKFLOW_ACTION_UNKNOWN`);
- an action this deployment cannot run (`WORKFLOW_ACTION_UNAVAILABLE`);
- input that does not match the action's declared fields - an unknown field, a
  missing required field, a wrong type, or a string past its limit
  (`WORKFLOW_ACTION_INPUT_INVALID`);
- credential-shaped input or text (`WORKFLOW_SECRET_REJECTED`);
- a dependency on a step that does not appear **earlier**, which removes cycles and
  forward references without a separate graph walk, and makes the stored order the
  execution order.

The definition is validated again at activation, not trusted from creation, so a
workflow whose action became unavailable cannot be activated.

## Lifecycle

| From                            | Transition | To       |
| ------------------------------- | ---------- | -------- |
| draft                           | activate   | active   |
| active                          | pause      | paused   |
| active, paused                  | disable    | disabled |
| paused, disabled                | activate   | active   |
| draft, active, paused, disabled | archive    | archived |

Anything else is refused with `WORKFLOW_TRANSITION_REFUSED`: a draft cannot be
paused, an active workflow cannot be "activated" again, and `archived` is terminal.
Every edit and transition carries `expectedRevision`; a stale revision is
`WORKFLOW_REVISION_CONFLICT` rather than a silent overwrite.

A workflow is created as `draft` and never active on creation. Activation checks,
in order: the stored definition against the registry as it is now, the application
(still owned, not deleted), the credit seam if any step is chargeable, and task
dispatch. A paused, disabled or archived workflow never executes.

## Runs

A run records what happened:

```ts
{
  id: 'wrun_...', workflowId, ownerRef, projectId, workspaceId,
  status: 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'partially_completed',
  stage: 'queued' | 'running' | 'step:<id>' | 'completed' | 'timeout' | 'interrupted' | 'dispatch',
  attempt: 1, retryOf: null, idempotencyKey: 'nightly-2026-12-23',
  taskId: 'task_...',        // the task this run was dispatched as
  input: {}, output: { stepId: WorkflowStepResult },
  error: { code, message } | null,
  usage: { chargeable, units, operationKey, reservationId, settled, released, releaseReason },
  startedAt, completedAt, deadlineAt, revision, createdAt, updatedAt
}
```

Execution order:

1. **Authorise.** Identity, then ownership, then `status === 'active'`.
2. **Idempotency.** A key that already produced a run returns that run: no second
   row, no second reservation. The `Idempotency-Key` header or a body field.
3. **Concurrency.** One non-terminal run per workflow (`WORKFLOW_RUN_CONFLICT`).
4. **Fund.** A chargeable run reserves credits before the run row is written; if it
   cannot be funded the run is refused (`WORKFLOW_CREDITS_EXHAUSTED`) rather than
   started and regretted.
5. **Record, then work.** The run row exists before anything executes.
6. **Dispatch.** The run becomes a real task in the existing task graph through
   `TaskManager`, and the run holds its id.
7. **Execute.** Each step runs through the action registry with a 30-second budget.
   Output is redacted before it is stored.
8. **Finish.** `completed` when every step succeeded; `failed` when the first step
   failed and nothing succeeded; `partially_completed` when some steps succeeded and
   one failed. Steps that depend on a failed step are recorded as `skipped`; steps
   that do not depend on it still run.

Credits settle only on `completed`; every other outcome releases the reservation, so
a failed run is not charged.

## Reliability

- **Idempotency** is a partial unique index on `(workflow_id, idempotency_key)`.
- **Concurrency** is a partial unique index on `workflow_id where status in
('queued','running')`, so the guarantee survives an engine bug.
- **Deadlines.** Every run carries `deadlineAt` (300 seconds). A run past it is
  reconciled to `failed` / `WORKFLOW_RUN_TIMEOUT` when it is read.
- **Interruption.** A run whose task can no longer be read is reconciled to
  `failed` / `WORKFLOW_RUN_INTERRUPTED`; a task cancelled elsewhere reconciles the
  run to `cancelled`. A run is never left in `running` for ever.
- **Retry** is a new run with `attempt + 1` and `retryOf`, and its key is derived
  (`retry:<originalRunId>`), so asking twice returns the same second attempt instead
  of a third one. Only `failed` and `partially_completed` runs can be retried.
- **Cancellation** works on `queued` and `running` runs, cancels the task, and
  releases the reservation.
- **Atomic counts.** `runCount` and `lastRunAt` are incremented in one statement, so
  two runs finishing at once cannot lose a count.
- **Audit.** `workflow_events` is append-only, carries no step input or output, and
  has no foreign key to `workflows` on purpose, so the history of a deleted workflow
  survives.

## The action registry

An action is a handler with a descriptor:

```ts
{
  id: 'project.read',
  title: 'Read application',
  description: '...',
  permissions: ['project:read'],
  fields: [],                       // closed schema; nothing nested
  chargeable: false,
  available: true,
  unavailableReason: null
}
```

Registering validates the id and the field names, and refuses duplicates. Input is
validated against the closed field list before the handler runs, so a step can never
smuggle an extra field, a nested object or a credential.

**What ships in this step:**

| Action         | What it does                                                                      | Chargeable |
| -------------- | --------------------------------------------------------------------------------- | ---------- |
| `project.read` | Returns the application's id, name, status and revision. Read-only, owner-scoped. | no         |
| `run.note`     | Records one line in the run output.                                               | no         |

That is deliberately short. Agent, integration and scheduling actions belong to
Steps 75 to 77, where the infrastructure they need exists; shipping them now would
mean shipping a catalogue of things that refuse to run. The registry reports
`available: false` with a reason when an action's dependency is not wired, and
`GET /api/workflows/actions` publishes exactly that.

There is no shell, no arbitrary code, no filesystem write and no network action in
this package.

## API

| Method | Path                                                   | Who   | What                                                     |
| ------ | ------------------------------------------------------ | ----- | -------------------------------------------------------- |
| GET    | `/api/workflows/capabilities`                          | open  | What this deployment can do, including why not           |
| GET    | `/api/workflows/actions`                               | open  | The action catalogue, with availability                  |
| POST   | `/api/workflows`                                       | owner | Create a draft (201)                                     |
| GET    | `/api/workflows?projectId=`                            | owner | List the caller's workflows                              |
| GET    | `/api/workflows/:workflowId`                           | owner | One workflow                                             |
| PATCH  | `/api/workflows/:workflowId`                           | owner | Name, description or definition, with `expectedRevision` |
| POST   | `/api/workflows/:workflowId/status`                    | owner | `activate`, `pause`, `disable`, `archive`                |
| POST   | `/api/workflows/:workflowId/runs`                      | owner | Request a run (202)                                      |
| GET    | `/api/workflows/:workflowId/runs`                      | owner | Run history (50 most recent)                             |
| GET    | `/api/workflows/:workflowId/runs/:runId`               | owner | One run, reconciled if stale                             |
| POST   | `/api/workflows/:workflowId/runs/:runId/cancel`        | owner | Cancel a live run                                        |
| POST   | `/api/workflows/:workflowId/runs/:runId/retry`         | owner | Retry a failed run (202)                                 |
| GET    | `/api/workflows/:workflowId/history`                   | owner | The audit trail                                          |
| POST   | `/api/workflows/validate`                              | open  | Check a canvas graph or a definition, without saving     |
| GET    | `/api/workflows/:workflowId/versions`                  | owner | Version history, newest first                            |
| GET    | `/api/workflows/:workflowId/versions/:version`         | owner | One version                                              |
| GET    | `/api/workflows/:workflowId/versions/:version/compare` | owner | Compare with another version or the current definition   |
| POST   | `/api/workflows/:workflowId/versions/:version/restore` | owner | Restore as a new revision, with `expectedRevision`       |

Errors carry a code and a sentence. The full table is in the API reference at
`/api/docs`, where the owner routes are marked **unavailable in this deployment**
with `WORKFLOW_IDENTITY_UNAVAILABLE`, and the three catalogue routes
(`capabilities`, `actions`, `validate`) are marked operational.

## Credits

Execution is wired to the existing Step 52 background-job reservation
(`guardBackgroundJob` / `settleJob`), not to a second ledger:

- `reserve` runs before a chargeable run starts;
- `settle` runs on `completed`;
- `release` runs on `failed`, `partially_completed`, `cancelled`, and when a run
  cannot be recorded at all;
- the operation key is `workflow.run:<runId>`, so a duplicate request cannot charge
  twice;
- a chargeable step with no credit seam refuses activation
  (`WORKFLOW_METERING_UNAVAILABLE`) and execution, rather than running unmetered.

No price is invented. Both actions that ship are free, so the engine records
`chargeable: false` and takes no reservation. The seam is exercised by a chargeable
test action, which is how the reserve/settle/release behaviour is proved.

## Database

Migration `029-workflows` adds three tables:

- `workflows` - composite foreign key `(project_id, owner_ref)` to
  `projects (id, owner_ref)`, so the database refuses a workflow on another owner's
  application; `archived_at` is required exactly when the status is `archived`.
- `workflow_runs` - the two partial unique indexes above, plus a check that a
  terminal run carries `completed_at` and a live run does not.
- `workflow_events` - append-only, no foreign key, bounded detail.

Verified in order against a fresh, empty PostgreSQL 18.6 database: 29 migrations
applied, 0 skipped, three `workflow*` tables and their indexes present. Step 74 adds
a fourth, `workflow_versions`; all 30 apply in order on an empty database.

## The builder (Step 73)

`#/workflows/new` and `#/workflows/<id>/edit` open the visual builder, reached from
the automations list. It is a canvas over the same definition format, not a second
one:

- **Nodes** are steps: a registered action, a display name, input values, and a
  position. Positions are stored in `definition.layout`, which the engine never
  reads; a definition without it is still valid and the builder lays it out.
- **Connections** become `dependsOn`. The canvas refuses a self-connection, a
  duplicate line and a line that would close a loop, and `analyseGraph` refuses the
  same things again - plus unreachable nodes, a missing required value, an unknown
  field, a wrong type, a credential-shaped value and an action this deployment
  cannot run - so a hand-made request gets the same answer as a click.
- **Order.** The canvas is a graph; the engine runs a list. The builder linearises
  the graph (topological order, stable by node order) and writes the dependency of
  every step from its incoming lines, so a saved workflow is still the
  backwards-only list Step 72 validates.
- **Validation is the server's.** `POST /api/workflows/validate` runs the workflow
  core's analysis and returns it, and the screen renders that answer instead of
  keeping a second copy of the rules. The route is open like the catalogue: it is a
  pure function of the request and the action registry, it reads no workflow and no
  owner, and it means the canvas can be checked while saving is closed.
- **Saving** goes through the existing create/update path with `expectedRevision`,
  so a stale canvas gets `WORKFLOW_REVISION_CONFLICT` and the screen says the save
  did not happen. No new table, no second lifecycle.
- **Execution** is requested only through the Step 72 engine, and only when the
  workflow is saved, executable and active. The screen names its state: valid and
  saved, invalid and unsaved, ready for execution, execution unavailable, execution
  in progress. With no identity provider it reads "Execution unavailable" and the
  Save and Activate controls are disabled rather than failing on click.

## Versions and recovery (Step 74)

A version is an immutable snapshot of what a workflow was: its name, description and
definition, at the revision that produced it. The workflow row stays the current
state; `workflow_versions` is history. Nothing in the engine reads a version to run a
workflow, and no version can be edited.

**When a version is written.** On creation, and on every save that changes the
content. A save whose name, description and definition match the newest snapshot
records nothing, so clicking save twice does not fill the history with copies. The
comparison is a checksum over exactly those three fields.

**What a version holds.** Its own id, the workflow and owner it belongs to, the
version number (1, 2, 3… per workflow), the revision it came from, the snapshot, the
checksum, `source` (`save`, `restore` or `recovered`), `restoredFrom` for a restore,
who saved it, and when.

**Comparison.** `GET /api/workflows/:id/versions/:version/compare?to=<version|current>`
returns a structural diff: which steps were added or removed, which changed and in
what way (action, input field names, dependencies, display name, position), whether
the same steps now run in a different order, and whether the name or description
changed. Input _values_ are not printed: the diff names the fields that changed.

**Restore appends, it does not rewind.** A restore reads an old snapshot and writes
it as a new revision through the same compare-and-set the editor uses, so the caller
must send `expectedRevision`. A stale canvas gets `WORKFLOW_REVISION_CONFLICT` and
nothing is written. The new state becomes a new version with `source: 'restore'` and
`restoredFrom: <version>`; every earlier version is still there and still readable.

**Recovery.** Version history is written after the workflow row is committed, so a
failure between the two cannot lose the workflow itself. When that happens the
manager appends a `workflow.refused` audit event with `stage: 'version.record'`
rather than swallowing it, and the next read reconciles: if the newest version does
not match the workflow's current revision or content, the current state is recorded
as a version with `source: 'recovered'`, and the response says `recovered: true`.
The screen states that a snapshot was recorded from the current definition.

**Routes.** `GET /api/workflows/:id/versions`, `GET /api/workflows/:id/versions/:version`,
`GET /api/workflows/:id/versions/:version/compare`, `POST /api/workflows/:id/versions/:version/restore`.
All four are owner-scoped through the same identity gate as the rest of the engine,
which means in this deployment every one of them answers
`409 WORKFLOW_IDENTITY_UNAVAILABLE`. Versions are not readable, comparable or
restorable through the deployed site, because there is no trusted identity provider
and no API host. Nothing is faked to make the screen look finished.

**On screen.** Editing a saved workflow shows a history panel: every version newest
first with its number, source and time; pick two to compare; pick one to restore. It
has loading, empty and error states, and with no identity provider the restore
control is disabled with the reason beside it instead of failing on click.

**Limits.** The list returns at most 200 versions per workflow, newest first. There is
no retention policy and no pruning: older rows stay in the table until the workflow
itself is deleted, which cascades. A version is deleted only that way; an `UPDATE` on
`workflow_versions` raises.

## Event triggers (Step 75)

A trigger subscribes one workflow to one registered event type. Everything an event
can do is decided by two closed lists: the registry (which events exist and which
fields they carry) and the operator table (`equals`, `not_equals`, `contains`,
`starts_with`, `in`, `exists`, `not_exists`, `greater_than`, `less_than`). A
condition compares a literal; it is never evaluated as an expression, so a filter
cannot become code.

- **Emitted today:** `workflow.run.completed` and `workflow.run.failed`, written by
  the engine when a run reaches a terminal state. Nothing else is registered, because
  a project or file event would need an emitter where that change happens, and a
  catalogue entry that can never fire is a lie.
- **No cascades:** a run started by an event does not announce one, so a trigger
  cannot feed itself or chain.
- **Idempotency:** `unique (trigger_id, event_id)` plus the run key
  `event:<eventId>:<triggerId>` means a replayed event is answered with the delivery
  and run it already produced.
- **Refusals are recorded, not swallowed:** an event that fails its conditions is
  stored as `skipped` with `no_condition_met`; a workflow that is not active gives
  `workflow_not_active`; a mapping that no longer addresses a step gives
  `mapping_failed`; a refused run gives `run_refused` with the engine's code.
- **Retries are bounded** to three attempts per delivery, through the owner route
  only.
- **Payloads are stored redacted** for the history screen, and a credential-shaped
  value is refused outright at validation.

Internal ingestion is `POST /api/workflows/events/ingest`, operator-gated with
`VELTRAVIA_OPERATOR_TOKEN`, and returns `503 WORKFLOW_EVENT_INGEST_CLOSED` when no
token is configured. It is not a product route: an event is produced inside the
platform, so its owner comes from the thing that happened, never from a request.

## Scheduled tasks (Step 76)

A schedule says _when_ to run a workflow that already exists. It holds no copy of the
definition, so it cannot run something the builder never validated: it names a
workflow, a pinned revision, a rule and a timezone.

### Supported schedules

- **One time**: `{ kind: 'once', at: '<ISO instant>' }`, which must be in the future.
- **Recurring**: `{ kind: 'cron', expression: '<five fields>' }`. Daily, weekly and
  monthly are cron; there is no separate interval syntax, because a second way to say
  "every 15 minutes" is a second thing to get wrong.
- **Bounds**: `startsAt` (inclusive) and `endsAt` (exclusive) are optional, and an
  end must be after its start.

### Cron syntax

Five fields: `minute hour day-of-month month day-of-week`. Each field accepts `*`,
`a`, `a-b`, `*/n`, `a-b/n` and comma lists, with three-letter month and weekday names
and Sunday as `0` or `7`. Refused on purpose: seconds (six fields), `@daily`-style
macros, backwards ranges and out-of-range values. When both day-of-month and
day-of-week are restricted, a day matches if **either** does, which is what cron does.

### Timezones and daylight saving

The IANA zone is stored with the schedule, and the local wall time is what is
preserved: `0 2 * * *` in `Africa/Lagos` stays 02:00 local across a clock change.

- A local time that **does not exist** (the spring-forward gap) is skipped: the
  occurrence does not fire that day, and the next one fires normally.
- A local time that **happens twice** (the autumn fold) fires **once, at the earlier
  instant**. The second 01:30 is not a second run.
- Changing a schedule's timezone re-computes its next run from the new zone. It does
  not retroactively move occurrences already recorded.

### Missed runs, catch-up and downtime

`dueAt` returns a reason, not a bare boolean: `ok`, `paused`, `cancelled`,
`completed`, `before-start`, `after-end` or `not-yet`. An occurrence is only started
if it is due **now** or was missed by less than the grace window (one hour). A
schedule that has never run does not backfill days of history: the worker starts from
the last run, or from the grace window, so a long outage cannot produce an
uncontrolled backlog of runs and charges. Anything older than the window is not
executed; the record of what did happen is the occurrence table, and the audit says
what was skipped and why.

### Worker leases and restart recovery

PostgreSQL is authoritative; the worker is a loop over it. Each pass does three
things in this order:

1. **Recover abandoned leases.** An occurrence claimed by a worker that died keeps its
   row with an expiring lease (five minutes). Once the lease passes, the next pass
   takes it over, if attempts remain.
2. **Run due retries.** A failed occurrence with `next_retry_at` in the past is
   retried.
3. **Claim and run due occurrences.**

A claim is one `insert … on conflict (schedule_id, occurrence_at) do nothing`. The
first worker to commit wins; everyone else is told, truthfully, that someone else has
it. A takeover of an expired lease is a compare-and-set on the row revision, so even
the takeover has exactly one winner. A restart needs no recovery step beyond the next
pass: the queue is the table.

### Idempotency and retries

The idempotency key is `occurrenceKey(scheduleId, occurrenceAt)`, and it is also the
workflow run's idempotency key, so one occurrence cannot become two runs, or two
charges, however many workers try. A **retry** is a new attempt and derives its own key
(`…:attempt:2`), so attempt two is still one run.

Retries are bounded: three attempts by default (configurable 1 to 3), with a delay
that doubles from a configurable base (one minute by default). When the last attempt
fails the occurrence is `exhausted` and the schedule is **paused** with the error kept
on it, rather than retrying for ever.

### Workflow revision policy

A schedule pins the workflow revision it was armed against. Before every occurrence the
workflow is read again, and:

- **revision changed** → the occurrence is `skipped` with `WORKFLOW_REVISION_CHANGED`,
  and nothing runs. The schedule keeps its pin until the owner reviews the change and
  edits the schedule with `repinWorkflow: true`.
- **workflow archived or deleted** → `skipped` with `WORKFLOW_NOT_ACTIVE` or
  `WORKFLOW_NOT_FOUND`.

A later edit therefore never silently changes what a schedule runs. That is the
documented version policy: pins are explicit, and re-pinning is a deliberate act.

### Credits

A scheduled run is a run: it goes through the same `startRun` path, so it reserves
Integration Credits through the same seam and settles or releases on the same rules.
A skipped occurrence starts no run and reserves nothing. A retry is a separate attempt
with its own run and its own reservation, and it cannot duplicate the first because
the keys differ per attempt. No prices are invented here: an action that is free stays
free.

### API

| Method | Path                                     | Who      | What                              |
| ------ | ---------------------------------------- | -------- | --------------------------------- |
| GET    | `/api/workflows/:workflowId/schedules`   | owner    | Schedules for one workflow        |
| POST   | `/api/workflows/:workflowId/schedules`   | owner    | Create a schedule (201)           |
| GET    | `/api/schedules`                         | owner    | Every schedule the caller owns    |
| GET    | `/api/schedules/:scheduleId`             | owner    | One schedule                      |
| PATCH  | `/api/schedules/:scheduleId`             | owner    | Edit, with `expectedRevision`     |
| POST   | `/api/schedules/:scheduleId/pause`       | owner    | Pause                             |
| POST   | `/api/schedules/:scheduleId/resume`      | owner    | Resume                            |
| POST   | `/api/schedules/:scheduleId/cancel`      | owner    | Cancel                            |
| GET    | `/api/schedules/:scheduleId/occurrences` | owner    | Execution history, newest first   |
| GET    | `/api/schedules/:scheduleId/audit`       | owner    | Append-only configuration audit   |
| POST   | `/api/schedules/tick`                    | operator | One scheduler pass                |
| GET    | `/api/schedules/queue`                   | operator | What the worker would pick up now |

Every owner route answers `409 WORKFLOW_IDENTITY_UNAVAILABLE` in this deployment. The
two operator routes take no caller identity because they drain a queue rather than act
for a person, and they are shut with `409 WORKFLOW_SCHEDULE_UNAVAILABLE` when no
operator token is configured.

### Known limitations

- No schedule can be created, armed or fired through the deployed site while identity
  is unavailable; the scheduler is not started either, unless
  `VELTRAVIA_SCHEDULER_INTERVAL_MS` is set.
- No timezone picker beyond the list the screen offers; any IANA name the server knows
  is accepted by the API.
- No notification when a schedule fires or fails: the dashboard and the occurrence
  history are the record.
- No per-schedule concurrency limit beyond the worker's batch size, and no priority.
- No schedule templates, cloning or import/export.

## What is not here

- No templates, no copy, no import/export of a canvas.
- No schedules (Step 76), no cron, no time-based trigger of any kind.
- No background agent execution (Step 77): a step runs inside the request, bounded
  by its budget.
- No multi-agent or sub-agent execution (Step 79), no persistent memory (Step 78),
  no activity monitoring (Step 80).
- No collaborator-run workflows. A workflow is owned by the application owner in
  this step; running one as a collaborator needs the Step 68 sharing identity, which
  is unavailable.
- No `postMessage`, no webhook and no outbound call of any kind.
- No version retention policy and no pruning: history grows with each change and is
  deleted only with the workflow. There is no "delete this version", no tags, no
  branching and no published/live split; a version is a snapshot, not a release.
