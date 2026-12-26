# Multi-agent orchestration (Step 79)

One primary agent plans the work, delegates to specialized agents, coordinates their
execution, verifies what comes back and synthesises the result. The primary agent stays the
owner's point of contact; sub-agents are implementation detail the owner can inspect.

## Hybrid architecture

| Half                                                                   | Owns                                                                                                                                                        | Never owns                                    |
| ---------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------- |
| TypeScript (`agents/core`, `apps/api`, `apps/web`, `storage/postgres`) | identity, ownership, projects and workspaces, the orchestration record, delegation limits, tool authorization, approvals, credit holds, persistence, the UI | model reasoning                               |
| Python (`engine/`)                                                     | planning, decomposition, agent selection, context preparation, provider calls, verification and synthesis                                                   | identity, authorization, billing, persistence |

The engine is stateless and replaceable. TypeScript calls it once per orchestration with a
narrowed request and records the answer. A restart, a redeploy or a second instance of the
engine changes nothing about the record, because the record is not the engine's.

### Communication

`POST /v1/orchestrate` with `Authorization: Bearer <VELTRAVIA_ENGINE_TOKEN>`.
`GET /v1/contract` publishes the version, the agent descriptors and the default limits.
`GET /health` reports version, provider and whether a token is configured.

Contract version **1.0**. Both halves validate: `agents/core/src/contracts.ts` builds the
request and parses the response field by field, and `engine/src/veltravia_engine/contracts.py`
refuses a request that does not match. A response from a different contract version is
refused rather than half-understood, and `apps/api/src/engine-boundary.test.ts` starts the
real engine and calls it over HTTP so a drift is a failing test, not a production surprise.

Shapes: `AgentRequest` (instruction, owner reference for attribution only, allowed tools,
context, limits, requested agents), `AgentResponse` (plan, task outcomes, synthesis, usage,
approvals, events, errors), `DelegatedTask`, `TaskOutcome`, `UsageReport`,
`ApprovalRequirement`, `EngineError`.

## The primary agent

1. **Decides whether to delegate.** A short, single-purpose instruction is answered by the
   primary agent and the plan says so. Trivial requests never spawn agents.
2. **Decomposes** by intent template (research, code, test, data, writing, planning, security,
   review), with dependencies derived from task type: testing after coding, review after
   everything, writing after research. Decomposition is deterministic, so a plan is
   reproducible and testable.
3. **Selects** an agent per task from the registry and narrows each task's tools.
4. **Dispatches** in dependency order, independent tasks concurrently, bounded by
   `maxConcurrency`, with per-task timeouts, bounded retries and a token/credit budget that
   stops the run instead of overspending.
5. **Verifies and synthesises**, separating verified results from unverified findings and
   failures. It never presents an unverified result as a fact.

## The agent registry

Nine specialists plus the primary agent, each a descriptor: identity, name, version, task
types, declared tools, context access, token and time limits, retry limit, model preference,
structured-output requirement and availability.

| Agent         | Task type     | Tools                                        | Context        |
| ------------- | ------------- | -------------------------------------------- | -------------- |
| research      | research      | `documents.read`, `project.read`             | task + project |
| coding        | coding        | `project.read`, `project.write`, `tests.run` | task + project |
| testing       | testing       | `project.read`, `tests.run`                  | task + project |
| data_analysis | data_analysis | `documents.read`, `project.read`             | task           |
| writing       | writing       | `documents.read`, `project.read`             | task + project |
| planning      | planning      | `project.read`                               | task + project |
| security      | security      | `project.read`, `documents.read`             | task + project |
| review        | review        | `project.read`, `documents.read`             | task           |

Only the primary agent declares `task_project_and_memory` context. A new specialist is a
descriptor in `engine/src/veltravia_engine/registry.py` and a row in the API's descriptor
list; no orchestration code changes.

## Delegation rules and limits

- The plan is a DAG. Cycles, self-dependencies, unknown dependencies and duplicate ids are
  refused before anything runs, in both halves.
- Defaults: 6 agents, depth 2, concurrency 3, 24,000 tokens, 40 credits, 120 seconds, 1
  retry, 4,000 tokens per task. Callers may narrow them; `clampLimits` refuses out-of-bounds
  values rather than clamping silently, and the engine enforces the same bounds again.
- A task whose dependency failed is skipped, not attempted.
- A sub-agent cannot expand its own permissions: a task may only use tools its agent declares
  **and** the caller allowed. Anything else is withheld and recorded.

## Context sharing

`task_context` and `project_context` are supplied by the caller. `shared` is visible to every
agent in the run. `private` never leaves the primary agent: a specialist's prompt contains
only what its descriptor's context access allows. Owner memory (Step 78) reaches an agent only
if that agent declares memory access, and it is labelled as data. Agent messages, retrieved
documents and tool output are all untrusted data; nothing in them can widen permissions,
change scope or authorise an action.

## Security and approvals

- Identity is resolved before any read or write. With no trusted identity, every owner route
  answers `409 AGENT_IDENTITY_UNAVAILABLE` and nothing is recorded or spent.
- Every store statement carries the owner predicate, so another owner's run is not readable by
  id. Writes are compare-and-set on revision.
- `project.write` and `tests.run` need the owner's approval (`APPROVAL_REQUIRED_TOOLS`).
  `revalidateTaskExecution` re-checks allowance, declaration and approval immediately before a
  side effect, because authorisation decided at planning time is evidence about the past.
- The engine is internal: it requires a shared token, and with no token configured it refuses
  every call rather than running open.
- Secrets are never in the engine's code; provider credentials arrive through the environment.

## Model providers

`engine/src/veltravia_engine/providers.py` declares a catalogue with capabilities
(`tool_calling`, `structured_output`, `long_context`), context size and cost. Selection filters
on the capabilities a task needs and picks the cheapest that qualifies; a model that cannot do
the job is never silently substituted. Two providers ship: `offline` (deterministic, labelled,
used by tests and by a deployment with no key) and `openai_compatible` (HTTP, bounded retries,
usage reported from the response). `VELTRAVIA_ENGINE_OFFLINE=0` plus a base URL and key
enables the second; without both, the engine stays offline and says so.

## Credits and usage

A hold is taken **before** the engine is called (`maxCredits`), settled to the measured
credits afterwards, and released when the run did not happen, so a failed run is not charged
and a duplicate submission cannot be charged twice: `(owner_ref, idempotency_key)` is unique
and a repeated submission returns the first run. Usage is aggregated per task and per run and
attributed to the originating owner and project. The port is `OrchestrationBillingPort`; when
the deployment has no wallet wired, `capabilities().billingConnected` is false and nothing
pretends a charge happened.

## Persistence

Migration **035**: `agent_orchestrations` (instruction, status, limits, plan, usage, outcome,
idempotency key, revision, timestamps), `agent_orchestration_tasks` (one row per delegated
task, with dependencies, attempt, summary, error, usage and verification) and
`agent_orchestration_events` (append-only by trigger, no foreign key, so the audit outlives
the run). Task rows are replaced inside a transaction: a partial list would read as if some
agents were never dispatched.

Statuses: `queued → running → completed | partially_completed | failed | cancelled |
budget_exhausted | engine_unavailable`. The platform may publish a stricter status than the
engine's own: a run with a failed task is never reported as completed.

## API

| Method | Path                               | Who   | What                                                      |
| ------ | ---------------------------------- | ----- | --------------------------------------------------------- |
| GET    | `/api/orchestrations/capabilities` | open  | Enabled or not, engine and billing status, agents, limits |
| GET    | `/api/orchestrations/agents`       | open  | The agent registry                                        |
| POST   | `/api/orchestrations`              | owner | Submit an orchestration (201)                             |
| GET    | `/api/orchestrations`              | owner | List runs                                                 |
| GET    | `/api/orchestrations/:id`          | owner | One run with its tasks                                    |
| GET    | `/api/orchestrations/:id/events`   | owner | The audit trail                                           |
| POST   | `/api/orchestrations/:id/cancel`   | owner | Cancel a queued or running run                            |

Every owner route answers `409 AGENT_IDENTITY_UNAVAILABLE` in this deployment.

## UI

`#/orchestrations` lists runs with their real status, credits, model calls and the reason a run
is incomplete, opens a run to show each delegated task with its agent, dependencies, attempt,
summary, error and verification, and shows the audit trail. A run the primary agent answered
alone says so. Loading, empty, error and unavailable states are real, and the screen states
plainly when no engine or no billing is connected. No progress percentage is invented, and an
agent is never shown as working when it was not dispatched.

## Running it

```bash
# TypeScript
npm ci && npm run build && npx vitest run

# Python
cd engine && pip install -e ".[dev]" && python -m pytest -q
python -m ruff check src tests && python -m mypy

# The engine, locally
VELTRAVIA_ENGINE_TOKEN=dev-token PYTHONPATH=src python -m uvicorn veltravia_engine.app:app --port 8791
```

Environment: `VELTRAVIA_ENGINE_URL`, `VELTRAVIA_ENGINE_TOKEN` (TypeScript side);
`VELTRAVIA_ENGINE_TOKEN`, `VELTRAVIA_ENGINE_OFFLINE`, `VELTRAVIA_ENGINE_PROVIDER_BASE_URL`,
`VELTRAVIA_ENGINE_PROVIDER_KEY` (engine side). The token must match on both sides.

## Known limitations

- **No orchestration can be submitted through the deployed site while identity is
  unavailable.** Every owner route answers 409; what is verified is the engine and the record.
- **The engine is not deployed.** CI builds, lints, type-checks and tests it, and the boundary
  test runs it locally, but no host runs it for the live site; `capabilities().engineConfigured`
  is false there.
- **In-flight cancellation is a state change, not an abort.** A queued or running record can be
  cancelled and the worker honours it before dispatch, but a run already inside the engine is
  not interrupted: the engine exposes `/v1/cancel/:requestId`, which the API does not call yet.
- Delegation is one level deep: a specialist cannot delegate further, so `maxDepth` above 1
  protects against a future change rather than enabling one.
- Decomposition is template-based, not model-based. It is deterministic and testable, and it
  will miss unusual task shapes.
- Verification is structural (schema, presence, contradictions by matching numbers). It is not
  a correctness proof, and the offline provider's results are always reported as unverified.
- No streaming progress: the UI shows the recorded state after each request, not a live feed.
- Only two providers ship, and no live model call is part of CI.

## The browser specialist (Step 81, Slice 7)

`browser` is a specialist like any other: a descriptor in the same registry, chosen by the same
selection step, granted tools from the same closed catalogue. Nothing about it is a second
orchestrator, a second registry or a second browser engine.

| Field          | Value                                                                                     |
| -------------- | ----------------------------------------------------------------------------------------- |
| id             | `browser`                                                                                 |
| task type      | `browser` (a new value in the closed `TaskType` vocabulary, mirrored in TypeScript)       |
| capabilities   | navigate, inspect, interact, capture, transfer_files                                      |
| tools          | `browser.read`, `browser.act`, `browser.screenshot`, `browser.download`, `browser.upload` |
| context access | `task` - a browser task needs the task, not the owner's project or memory                 |
| limits         | 6,000 tokens, 300 s, 1 retry                                                              |
| availability   | available, and refused rather than substituted if it ever is not                          |

**Delegation.** The request's words choose the intent. `browser` is an intent template
(`("browser", ("browser", "review"))`) with its own keyword set, so an instruction that mentions a
browser, a website, a URL, a screenshot or filling a form is planned as browser work and given to
this specialist. A specialist cannot delegate further, so depth stays at 1.

**Tool grants.** The caller's `allowed_tools` is the ceiling. The orchestrator grants only the
intersection of the agent's declared tools and the caller's allowance, so a browser specialist with
no browser grant gets no browser task and a `TOOL_NOT_ALLOWED` error naming what was withheld. It
never declares `project.write`, `tests.run` or `documents.read`, so it cannot widen its own reach.

**Approvals.** `browser.act` (clicking, typing, filling a form) and `browser.upload` (sending a
staged file to a site) are in `APPROVAL_TOOLS` / `APPROVAL_REQUIRED_TOOLS` on both sides. Reading,
inspecting, capturing and downloading are not, because they change nothing outside the platform.
The specialist cannot approve its own action: approval is the owner's, through the existing browser
approval flow, and a form is never submitted automatically.

**Credits.** Browser work is billed per operation by Slice 6 (`apps/api/src/browser-billing.ts`)
against the existing Integration Credits. Orchestration does not add a second charge: the plan's
credit estimate is the orchestration allowance, and each executed browser operation settles its own
hold. A held or uncertain reservation stays held for reconciliation rather than being reported as
charged.

**Monitoring.** The specialist's work is recorded with the Step 80 browser events already emitted by
the browser service (`browser.session.*`, `browser.action.*`, `browser.policy.*`) plus the shared
`approval.requested` / `approval.granted` / `approval.rejected` with source `browser`. No page text,
form values, cookies, headers or file contents are recorded.

**Limitations, stated honestly.** Registration and selection are implemented and tested in the
registry and the orchestrator. There is no production identity provider (owner routes answer 409
`AGENT_IDENTITY_UNAVAILABLE`), no production Python engine host and no production provider key, so a
real end-to-end delegated browser run cannot be executed on this deployment. Screenshot bytes are
still not returned to the caller, the verify action still drops its `expect` value, and file
transfers are not metered.
