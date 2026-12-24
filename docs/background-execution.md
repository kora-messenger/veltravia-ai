# Background agent execution (Step 77)

A background job is a durable envelope around work the product already knows how to do.
It records who asked, what they asked for, which stage the work reached, the lease that
stops two workers running it, the approval it is waiting on and what it cost. It does
not execute anything itself: the worker hands the work to the existing task engine and
records what happens.

## What a job is

| Field                                        | Meaning                                                                            |
| -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `id`                                         | `bgjob_…`, unique per job                                                          |
| `ownerRef`                                   | The verified account that submitted it. Never taken from a request header.         |
| `projectId`, `workspaceId`                   | The scope the work belongs to. The project must belong to the owner and be active. |
| `title`, `instruction`                       | What to do, validated on the server and refused if credential-shaped.              |
| `status`, `stage`                            | The lifecycle position and the finer stage inside it.                              |
| `attempts`, `maxAttempts`                    | How many times a worker has claimed it, and the ceiling.                           |
| `claimOwner`, `claimToken`, `leaseExpiresAt` | The lease: who holds the job, and the token that proves it.                        |
| `progress`                                   | Stage, stages completed, stages total, percent, note.                              |
| `usage`                                      | Reserved, settled and released credits, and tokens.                                |
| `result`, `errorCode`, `errorMessage`        | What it produced, or why it stopped.                                               |
| `approvalId`, `blockedReason`                | What it is waiting for, when it is blocked.                                        |

## Lifecycle

```
queued → planning → assigned → running → awaiting_review → completed
              ↘         ↘        ↘  ↗ (approval granted)
               blocked ← blocked  partially_completed
any non-terminal → cancelled        any non-terminal → queued (retry)
```

`blocked` is not a failure and not a pause: it is a job that cannot proceed until
something outside it changes, and the only ways out are a granted approval, a retry or a
cancellation. `awaiting_review` is work that was handed in; only an accepted review makes
it `completed`, and a rejected review fails it with `BACKGROUND_JOB_REVIEW_REFUSED`.
The table lives in `background-jobs/core/src/jobs.ts` and every manager write goes
through it.

## Claiming and leases

`claim` is one statement:

```sql
update background_jobs set status = 'planning', attempts = attempts + 1, claim_owner = $1, …
where id = (
  select id from background_jobs
  where status = 'queued' and (next_attempt_at is null or next_attempt_at <= $4)
  order by priority desc, created_at asc
  limit 1
  for update skip locked
)
returning *
```

`for update skip locked` is what makes several workers safe: each is given a different
row, or nothing. A lease lasts two minutes and is renewed by every worker write
(`heartbeat`, `recordProgress`). The claim token changes on every claim, and every
worker write is checked against it, so a worker that was replaced after a crash cannot
come back and overwrite the record: its late `complete` fails with
`BACKGROUND_JOB_LEASE_LOST`.

## Recovery and retries

Each pass does three things, in this order:

1. **Fail what is out of attempts.** Leased jobs whose lease has expired and whose
   `attempts >= max_attempts` become `failed` with `BACKGROUND_JOB_ATTEMPTS_EXHAUSTED`.
2. **Return abandoned work to the queue.** Leased jobs whose lease has expired and which
   still have attempts left become `queued` with `next_attempt_at = now + backoff`. The
   attempt count is not reset, so the ceiling still holds across restarts.
3. **Claim what is due.**

Both recovery statements are single statements driven by the lease, not by who is
asking, so running them twice is harmless. Backoff doubles from 60 seconds, and
`max_attempts` is bounded at three by a check constraint: no row can ask to be retried
for ever.

An interrupted operation is never reported as completed. A job whose worker died stays
`running` until the lease expires, then returns to the queue and is attempted again; the
record shows both attempts.

## Cancellation

- **Queued or blocked work** has nobody to tell, so it is cancelled immediately: the
  status becomes `cancelled`, the task is cancelled, and any credit hold is released.
- **Running work** is asked to stop: `cancelRequestedAt` is set, and the worker's next
  write (`recordProgress`, `complete`, `fail`) is refused with
  `BACKGROUND_JOB_CANCELLED`. The owner can then cancel again once the lease has gone,
  which finalises the record.

Cancellation never marks unfinished work as done, and never deletes the record.

## Approvals

A worker that needs permission calls `requestApproval`, which persists the approval
through the existing approval framework and moves the job to `blocked` with
`blockedReason: 'approval'`. A blocked job holds no lease, because nobody is working.

`resumeAfterApproval` re-reads the approval through the framework before acting on it.
The job's own record of an approval is never treated as evidence that it is still valid,
an approval from another job is refused (`BACKGROUND_JOB_APPROVAL_MISMATCH`), and a
pending or refused approval cannot resume work (`BACKGROUND_JOB_APPROVAL_REQUIRED`,
`BACKGROUND_JOB_APPROVAL_REFUSED`). Retries and recovery do not skip this: they re-enter
the same path.

## Credits

- A hold is taken **before** chargeable work starts, through the existing reservation
  seam, with the key `bgjob:<jobId>:attempt:<n>`. The same key reserves once, however
  many times a retry, a recovery or a second worker asks.
- A job that cannot pay does not start: `BACKGROUND_JOB_CREDITS_EXHAUSTED` (or the
  metering code) fails it before dispatch, and nothing is charged.
- Completion settles the hold with the tokens the worker reported. A retry that ends
  without completing releases it. The audit records `usage_reserved`, `usage_settled`
  and `usage_released`, so a job's cost is readable from its own history.
- No prices are invented here, and no subscription limit is changed: the numbers come
  from the existing wallet and usage services.

## Security boundaries

- Every owner operation resolves the caller through the identity port **first**, and
  fails closed with `WORKFLOW_IDENTITY_UNAVAILABLE` when this deployment cannot prove who
  is calling. No owner id, workspace or project is ever read from a request body.
- Another owner's job is reported as `BACKGROUND_JOB_NOT_FOUND`, not `403`: its existence
  is not something this caller is entitled to learn.
- A project must belong to the caller and be active before a job can be created.
- Instructions and notes are scanned for credential-shaped content
  (`BACKGROUND_JOB_SECRET_REJECTED`) and every recorded detail is redacted: keys are
  matched by name, values by shape, and the walk covers nested objects and arrays.
- The audit table is append-only by trigger and has no foreign key, so the record of what
  happened outlives the job it describes.
- The worker door (`POST /api/background-jobs/tick`) takes no caller identity because it
  drains a queue rather than acting for a person, and it needs the operator token.

## API

| Method | Path                                  | Who      | What                                                     |
| ------ | ------------------------------------- | -------- | -------------------------------------------------------- |
| GET    | `/api/background-jobs/capabilities`   | open     | Whether background execution is enabled, plus the limits |
| POST   | `/api/background-jobs`                | owner    | Submit a job (201)                                       |
| GET    | `/api/background-jobs`                | owner    | List jobs, optionally by `status` or `projectId`         |
| GET    | `/api/background-jobs/:jobId`         | owner    | One job                                                  |
| GET    | `/api/background-jobs/:jobId/history` | owner    | The append-only audit, newest first                      |
| POST   | `/api/background-jobs/:jobId/cancel`  | owner    | Cancel, or ask running work to stop                      |
| POST   | `/api/background-jobs/:jobId/review`  | owner    | `accept` or `reject` handed-in work                      |
| POST   | `/api/background-jobs/:jobId/resume`  | owner    | Resume after an approval was granted                     |
| POST   | `/api/background-jobs/tick`           | operator | One worker pass                                          |

Every owner route answers `409 WORKFLOW_IDENTITY_UNAVAILABLE` in this deployment.

## Deployment configuration

| Variable                                  | Effect                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------- |
| `VELTRAVIA_BACKGROUND_WORKER_INTERVAL_MS` | How often the worker passes. Unset or below 1000 means no worker runs. |
| `VELTRAVIA_WALLET_ADMIN_TOKEN`            | The operator token that opens `/tick`. Unset means the door is shut.   |
| `VELTRAVIA_TEST_DATABASE_URL`             | Used by the real-database tests, including the claim race.             |

## UI

`#/jobs` is the dashboard: submit a job, see its status, stage, attempts, credits and
result, cancel it, accept or reject handed-in work, and read its history. It is linked
from the Automations page; the locked single-menu navigation is unchanged.

The screen never invents progress. A job that has not declared its stages shows
`Stage: executing (no stage count reported)`, and a percentage is only shown when the
work reported both a completed and a total count. A job no worker has claimed reads
`Queued`, not "running".

## Known limitations

- **No job can be created, claimed or run through the deployed site while identity is
  unavailable.** Every owner route answers 409, and the worker does not start unless the
  interval is configured. What is verified is the engine: creation, claiming, leases,
  recovery, cancellation, approvals, credits and audit, against memory and against real
  PostgreSQL.
- The worker drives the job's lifecycle and hands the work to the task engine; it does
  not itself run model turns. The stage reports come from whatever is executing the task.
- No priority queue beyond an integer per job and ordering by priority then age.
- No per-owner concurrency limit beyond `maxOpenJobs`, and no fairness across projects.
- No push notification transport: in-app status is the record, and a notification that
  fails never changes an outcome.
- A rejected review does not refund the settled credits: the work was done and charged.
