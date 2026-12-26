# Agent activity monitoring (Step 80)

Monitoring answers one question honestly: what did the agents actually do, for this owner, and
what did it cost. Every figure on the screen is a count, a stored timestamp or a stored usage
value. Nothing is estimated to fill a gap, and where a measurement is missing the screen says so.

## Architecture

```
Python engine  --activity events-->  ingestion (redaction, schema check, idempotent append)
                                              |
                                     agent_orchestration_events  (append-only, migration 036)
                                              |
                    +-------------------------+--------------------------+
                    |                                                    |
            monitoring service                                   alert evaluation
        (overview, activity, timeline,                       (thresholds, dedupe, cooldown)
         metrics, errors, usage, health)                              |
                    |                                     agent_monitoring_alerts (037)
                    |                                     agent_monitoring_alert_events (append-only)
             /api/agent-monitoring/*                                   |
                    |                                        in-app, on demand
              #/agent-monitoring
```

TypeScript owns identity, authorization, isolation, queries, persistence and the screen. Python
owns execution telemetry: it emits the events, this platform stores and reads them. The engine is
stateless; durability is the platform's.

## Event schema (v1)

Each event carries `event_id`, `orchestration_id`, `correlation_id`, `sequence`, `type`, `at`,
and optionally `task_id`, `agent_id`, `duration_ms`, `error_code`, `metadata`, plus
`schema_version` (`"1"`). `sequence` is per run, so ordering never depends on the clock.

The vocabulary is closed (`ACTIVITY_EVENT_TYPES` in `agents/core/src/activity.ts`, mirrored by
`engine/src/veltravia_engine/activity.py`). An unknown type is rejected at the route rather than
stored, because a filter that silently matches nothing looks exactly like a quiet system.

The list is maintained in both languages deliberately, and `engine/tests/test_activity_contract.py`
reads the TypeScript source and fails when the two disagree, including order. Adding an event type
therefore means editing both files, and the test is what makes forgetting one a red build instead
of a gap nobody notices. No document repeats the count, because a count in prose is the first
thing to go stale.

Browser automation (Step 81) contributes `browser.*` types to the same stream: session lifecycle,
navigation, inspection, clicks, typing, form fills, scrolling, screenshots, verification, pause and
resume, file operations, and policy refusals, timeouts and failures. A browser run is recorded
where an orchestration is, so one activity view shows both.

**Approvals are not duplicated.** A browser approval is an `approval.requested`,
`approval.granted` or `approval.rejected` event with `source: "browser"` in its metadata. There is
no `browser.approval.*` type, and the contract test rejects one.

## Ingestion

- Redaction happens at the engine's edge: allow-listed metadata keys only, credential-shaped
  values replaced, values truncated. A prompt is never placed in an event, so it cannot leak.
- The allow-list is applied when the event is constructed, not only when it is recorded, so an
  event built by a test or a new caller cannot carry page HTML, page text, form values, cookies,
  authorization headers, file contents or a URL query string into storage either.
- A browser event may name a host, a scheme, a path length, whether a query string existed, a
  status code, an element role, a field count and a byte count. It may not carry the URL itself:
  the query string is where a token or a search term hides.
- `(owner_ref, orchestration_id, sequence)` is unique, so a replayed engine response inserts
  nothing. `append` reports how many rows were actually written.
- A malformed response never reaches the database, and an ingestion failure never touches the
  orchestration result or the billing record: the run keeps its own record either way.

## Storage and retention

Migration 036 extends migration 035's append-only event table with correlation, sequence, agent,
duration, error code, metadata and schema version, plus indexes for owner/time, agent/time, errors
and correlation. Migration 037 adds the two alert tables.

Events cannot be updated or deleted: a trigger refuses it. Retention is explicit and audited:
`purge_agent_activity(owner, before)` writes an audit row and is the only path the trigger allows
to delete, and `agent_activity_purges` is itself append-only.

## Timeline

Lanes are reconstructed per task from the recorded start and finish events. A span with no finish
event has no duration and is reported as running. Overlap is measured, not assumed: a lane is
marked `concurrent` when another lane's span intersects it, so two tasks that ran together are
never drawn as a queue.

## Analytics definitions

| Figure                    | Definition                                                                                                       |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Executions                | tasks recorded for that agent                                                                                    |
| Success rate              | succeeded ÷ finished; published only at three or more finished executions, otherwise flagged `insufficient_data` |
| Average / median duration | measured `duration_ms` values only; a task with no measured duration is excluded and counted in the notes        |
| Retries                   | recorded `agent.retried` events                                                                                  |
| Usage                     | the usage recorded on the run and its tasks; the source is `recorded` or `none`, never estimated                 |

A rate over two executions is a coincidence, so the screen prints "insufficient data" and says why.

## Usage attribution

Usage is read from the orchestration records that the billing layer already wrote. Monitoring
never charges, never re-derives a price, and never sums reserved and committed credits together.
Where no tokens were recorded (no provider configured), the screen says so instead of showing zero.

## Errors and redaction

The errors view lists the error code, the orchestration, the task, the agent and the timestamp.
Diagnostics stay with the error code: no stack traces, no provider payloads, no prompt text. What
the engine never put in an event cannot appear here.

## Health

An agent is `available` when the registry says it is enabled, `unavailable` when it is not, and its
health is judged from executions, never from its existence. Engine reachability is `unknown` until
an event actually shows it answering or failing: absence of evidence is reported as absence of
evidence. Provider configuration is read from the deployment, so a missing provider is stated as a
limitation rather than hidden behind an empty chart.

## Alerts

Conditions: orchestration failure rate, per-agent failure streak, retry exhaustion, slow
orchestration, budget exhaustion, engine unreachable, provider unavailable. Thresholds live in
`DEFAULT_THRESHOLDS`. Each alert has a stable dedupe key, so the same condition updates one row and
increments `occurrences`; a cooldown suppresses a repeat inside the window. Raising and
acknowledging both append to an append-only history, so an acknowledgement cannot be quietly
rewritten. Delivery is in-app only: there is no paid external notification provider and no
outbound message path, and the screen says the alerts are raised from recorded activity.

## Transport

Polling. The screen refreshes every 15 seconds, does not overlap requests, pages activity with a
cursor, and states in its own header that it is periodically refreshed and does not hold an open
stream. There is no SSE or WebSocket endpoint in this build, so none is described.

## API

| Route                                                   | Purpose                                                                          |
| ------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `GET /api/agent-monitoring/capabilities`                | open; what this deployment can do, including transport                           |
| `GET /api/agent-monitoring/overview`                    | counts, measured average duration, recorded usage, failure trend                 |
| `GET /api/agent-monitoring/activity`                    | cursor-paged events; `types`, `agentId`, `since`, `until`, `errorsOnly`, `limit` |
| `GET /api/agent-monitoring/orchestrations/:id/timeline` | lanes with real spans                                                            |
| `GET /api/agent-monitoring/agents`                      | registry health states                                                           |
| `GET /api/agent-monitoring/agents/:id/metrics`          | per-agent analytics or `no_activity`                                             |
| `GET /api/agent-monitoring/errors`                      | error rows with codes                                                            |
| `GET /api/agent-monitoring/usage`                       | recorded usage by run and agent                                                  |
| `GET /api/agent-monitoring/health`                      | engine, provider and agent health                                                |
| `GET /api/agent-monitoring/alerts`                      | alerts and their history                                                         |
| `POST /api/agent-monitoring/alerts/refresh`             | evaluate the conditions now                                                      |
| `POST /api/agent-monitoring/alerts/:id/acknowledge`     | acknowledge one alert                                                            |

Query parameters are validated: an unknown event type or a malformed timestamp is a 400, not an
empty feed. Limits are clamped and pagination is keyset on `(occurred_at, id)`.

## Permissions

Every owner route resolves identity through the platform and refuses with
`409 MONITORING_IDENTITY_UNAVAILABLE` when it cannot, because a request header is not proof.
Isolation is a predicate in the SQL (`owner_ref = $1`), not a filter applied afterwards, so another
owner's run is not readable by id. Operator-only diagnostics stay behind the existing operator
token; nothing here widens it.

## Deployment configuration

- `VELTRAVIA_ENGINE_URL`, `VELTRAVIA_ENGINE_TOKEN`: the engine this platform can dispatch to.
- `VELTRAVIA_WORKER_MODEL`: presence is what makes the deployment report a configured provider.
- PostgreSQL with migrations 001–037 applied.

## Known limitations

- Owner routes are closed in this deployment: there is no trusted identity, so the dashboard shows
  its closed state rather than data.
- No production Python host: the engine runs locally and in CI, so live runs do not happen here.
- No model provider key: results are produced by the deterministic offline provider and marked
  unverified, which is why usage reads `none`.
- Transport is polling only; there is no streaming endpoint.
- Alerts are in-app. There is no email, push or SMS delivery, and no external notification provider.
- Retention purge is on demand behind the operator token; it is not scheduled.
- Timeline spans come from recorded events, so a run whose events were never ingested has no
  timeline rather than a synthesised one.
