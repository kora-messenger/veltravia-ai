# Workflow automation engine (Step 72)

A workflow is a saved definition an owner can run: a named list of steps, each one
a registered action with validated input, executed in order and recorded. This step
builds the **engine**. It does not build the visual builder (Step 73), workflow
versions (Step 74), event triggers (Step 75), schedules (Step 76), background agent
execution (Step 77) or memory (Step 78).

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

| Method | Path                                            | Who   | What                                                     |
| ------ | ----------------------------------------------- | ----- | -------------------------------------------------------- |
| GET    | `/api/workflows/capabilities`                   | open  | What this deployment can do, including why not           |
| GET    | `/api/workflows/actions`                        | open  | The action catalogue, with availability                  |
| POST   | `/api/workflows`                                | owner | Create a draft (201)                                     |
| GET    | `/api/workflows?projectId=`                     | owner | List the caller's workflows                              |
| GET    | `/api/workflows/:workflowId`                    | owner | One workflow                                             |
| PATCH  | `/api/workflows/:workflowId`                    | owner | Name, description or definition, with `expectedRevision` |
| POST   | `/api/workflows/:workflowId/status`             | owner | `activate`, `pause`, `disable`, `archive`                |
| POST   | `/api/workflows/:workflowId/runs`               | owner | Request a run (202)                                      |
| GET    | `/api/workflows/:workflowId/runs`               | owner | Run history (50 most recent)                             |
| GET    | `/api/workflows/:workflowId/runs/:runId`        | owner | One run, reconciled if stale                             |
| POST   | `/api/workflows/:workflowId/runs/:runId/cancel` | owner | Cancel a live run                                        |
| POST   | `/api/workflows/:workflowId/runs/:runId/retry`  | owner | Retry a failed run (202)                                 |
| GET    | `/api/workflows/:workflowId/history`            | owner | The audit trail                                          |

Errors carry a code and a sentence. The full table is in the API reference at
`/api/docs`, where the owner routes are marked **unavailable in this deployment**
with `WORKFLOW_IDENTITY_UNAVAILABLE`, and the two catalogue routes are marked
operational.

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
applied, 0 skipped, three `workflow*` tables and their indexes present.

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

## What is not here

- No workflow versions or rollback (Step 74): the builder edits the current
  definition, and history is the audit trail, not a restore point.
- No templates, no copy, no import/export of a canvas.
- No event triggers (Step 75) and no schedules (Step 76).
- No background agent execution (Step 77): a step runs inside the request, bounded
  by its budget.
- No multi-agent or sub-agent execution (Step 79), no persistent memory (Step 78),
  no activity monitoring (Step 80).
- No collaborator-run workflows. A workflow is owned by the application owner in
  this step; running one as a collaborator needs the Step 68 sharing identity, which
  is unavailable.
- No `postMessage`, no webhook and no outbound call of any kind.
