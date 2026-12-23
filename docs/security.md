# Veltravia AI — Security Architecture

This document defines the security rules for Veltravia AI from day one. It is a living document: each later development step must extend it with the specifics of what that step introduces — never weaken the rules below.

## 1. Secrets are never committed to Git

- `.env` files are git-ignored. Only `.env.example` — which contains **placeholders, never real values** — is committed.
- API keys, tokens, passwords, and private keys never appear in source code, config files, tests, scripts, documentation, or commit history.
- If a secret is ever accidentally committed, it must be treated as compromised: rotate it immediately, then clean the history.

## 2. Production secrets live in a secret-management system

- **CI (today):** GitHub Actions secrets. The CI pipeline in Step 1 requires no secrets at all; when later steps need them, they are added as repository/org-level Actions secrets, never as files.
- **Production (future):** a dedicated secret manager (platform vault — e.g. AWS Secrets Manager, GCP Secret Manager, or equivalent). Applications fetch secrets at runtime; they are never baked into images or bundles.
- Secrets are injected via environment variables at runtime. The only code that reads them is `packages/config` (via `requireEnv`/`readEnv`), which keeps a single auditable path for secret access.

## 3. AI-generated code executes only in isolation

- All AI-generated code that Veltravia AI runs will execute inside a **sandboxed environment** (containers or an equivalent isolation boundary) — never directly on a development machine, CI runner, or production host.
- The sandbox is the enforcement point of `project-engine/execution/`: restricted filesystem, restricted network access, CPU/memory/time limits, and a non-privileged user.
- **The AI must never receive unrestricted access to the host machine.** No raw shell passthrough, no host filesystem mounts, no host network access by default.

## 3a. AI Core scope — hard restrictions (Step 2)

The AI Core package (`ai/core`) and its providers are an _abstraction layer only_. They MUST NOT:

- execute shell commands
- execute generated code
- access the filesystem (arbitrarily or otherwise)
- access environment secrets (API keys are bound only inside future provider adapters, via the secret manager)
- access GitHub credentials
- modify their own source code
- modify GitHub Actions or CI configuration
- deploy themselves

Those capabilities belong exclusively to the future controlled systems (`project-engine/execution/` for sandboxed execution, `security/` for approval gates). The Step 2 core is deliberately incapable of doing any of them: it has no child-process, filesystem, or network imports, and its configuration surface contains no secrets. Code review must reject any change that introduces these capabilities outside their designated future modules.

## 3b. AI provider credentials — Gemini (Step 3)

The first real provider credential exists as of Step 3: the Gemini API key. Its handling rules:

- **Read once, in one place.** Only `ai/providers/gemini/src/config.ts` reads `GEMINI_API_KEY`. The value is handed to the Google SDK client at construction and stored privately in the provider instance.
- **Never surfaced.** The key must never appear in logs, error messages, HTTP responses, or analytics. The adapter's error normalizer redacts the key substring from every message and detail it produces (`src/errors.ts`), and unit tests assert the redaction. Code review must reject any change that logs or returns provider credentials.
- **Never client-side.** The key is a server-environment secret. It must never be shipped to the web app, baked into a build, or referenced in client code.
- **Never in the repository.** `.env` is git-ignored; only `.env.example` (placeholders) is committed. CI is intentionally keyless — the optional live integration test (`tests/live/gemini.live.test.ts`) is skipped unless explicitly enabled locally.
- **Disable switch.** `GEMINI_ENABLED=false` un-registers the adapter at boot even when a key exists.
- **No vendor leakage.** Vendor SDK types and errors never leave the adapter package; everything crossing the boundary is a normalized Veltravia type or `AIError`.

The same rules apply to every future provider adapter (OpenAI, Anthropic, …): credentials are bound inside the adapter, scrubbed from all surfaces, and never trusted to the prompt stream.

## 4. Self-development requires controlled testing and approval

- The future self-development system (the platform proposing improvements to itself) must follow a fixed pipeline: **propose → test → review → approve → deploy**.
- Every self-proposed change runs through the same CI as human changes — lint, tests, build — plus additional review gates.
- A human approval step is **mandatory** before any self-proposed change reaches production. No autonomous deployment of self-modifications.
- All self-development attempts are recorded in an append-only audit log (what was proposed, what was tested, who approved, what was deployed).

## 5. Connector credentials are isolated

- Connector credentials (Slack, GitHub, Google, …) are held by a **Secure Credential Store** — never in generated project code, never in AI prompts, and never exposed to code the AI generates.
- When a user's generated project needs a connector capability, it talks to the Veltravia API, which performs the connector call on its behalf. The credential never crosses the boundary.
- Connector scopes follow least-privilege: each connector requests only the scopes it needs.

## 5a. Connector framework rules (Step 4, `connectors/core`)

The connector framework enforces the following principles — structurally where possible, all of them tested:

1. Connector credentials are never committed to Git. (`.env` is git-ignored; only placeholders ship.)
2. Connector credentials are never hard-coded. (A `CredentialReference` is a metadata-only pointer; the core has no field capable of holding a value.)
3. Connector credentials are never returned through API responses. (The read-only connector endpoints omit credential data entirely; tests assert no token-shaped material appears in payloads.)
4. Connector credentials are never logged. (Every error message and audit event is scrubbed of secret-like strings at construction; tests feed known token shapes and assert redaction.)
5. Generated code never automatically receives unrestricted connector credentials. (The AI holds references only; a future secure store fetches secrets at approved-operation time.)
6. Connector operations are permission-gated. (`authorizeOperation` checks grants; an ungranted operation is blocked and audited.)
7. High-risk operations require explicit user confirmation eventually. (Any operation requiring a `high`/`critical` permission is marked confirmation-mandatory — even if its declaration says otherwise.)
8. Connector execution happens only through controlled tooling. (The core cannot execute anything; Step 5's Tool/Function System routes through the manager's gate.)
9. The AI cannot invent arbitrary connector operations. (Only declared, validated, registered operations exist; unknown operations are rejected with typed errors.)
10. Every future connector declares its supported capabilities and permissions. (Registry validation rejects metadata that is incomplete or references undeclared permissions.)
11. Registration never grants permissions. (A connector's granted-permission set starts empty; grants are explicit, auditable, and revocable.)

## 5b. Tool System rules (Step 5, `tools/core`)

The tool layer enforces these principles — all of them tested:

1. AI-generated tool requests are untrusted input.
2. Tool ids are validated (the registry rejects malformed definitions).
3. Tool inputs are schema-validated before execution; problems name fields, never values.
4. Tools have explicit definitions (no anonymous or ad-hoc tools).
5. Tools must declare required permissions.
6. Registration does not grant permission — grants are explicit and auditable.
7. Tools cannot access raw credentials (they hold references at most).
8. Tools cannot bypass the ConnectorManager (connector-backed tools authorize through it and cannot have local handlers).
9. Tools cannot execute arbitrary code.
10. Tools cannot dynamically create unrestricted executable functions (handlers are typed, validated, pre-registered, and rejected for connector-backed tools).
11. High/critical actions require human confirmation; risk level can only RAISE the bar, and confirmations are single-use, input-bound (SHA-256 digest), and expiring.
12. Tool execution produces auditable events (requested, denied, confirmation requested/approved/rejected, started, completed, failed).
13. Secrets never appear in tool error messages, validation problems, or audit events (values are never echoed; everything is scrubbed).
14. Tool results are normalized (schema-validated objects) before being returned to the AI.
15. The AI cannot escalate its own permissions (claimed permissions grant nothing).

## 5c. Agent layer rules (Step 6, `agent/core`)

1. The agent never receives connector credentials — requests carry only task data and plain metadata.
2. The agent cannot grant itself permissions; permission grants exist only on the Tool System, given explicitly.
3. The agent cannot bypass the Tool System: the executor pipeline is the only dispatch path (tested).
4. The agent cannot bypass the ConnectorManager — connector-backed tools route through it or fail.
5. The agent cannot call external services directly (no network code exists in Agent Core).
6. The agent cannot execute arbitrary code — no code/shell/filesystem execution exists anywhere in the layer.
7. The agent cannot modify its own implementation or registry.
8. The agent cannot change its own security limits — limits are resolved by the manager with hard ceilings; zero/infinite/negative values are rejected and oversized values are capped.
9. The agent cannot approve its own confirmations — only the human decision path (`AgentManager.submitConfirmationResult` / the API endpoint) decides, through the Step 5 single-use, input-bound mechanism. A model decision of `request_confirmation` with no pending confirmation is a typed failure, never an approval.
10. Tool inputs are untrusted model output: decisions are parsed, structurally validated, tool-id-checked, and schema-validated before dispatch; the Tool System re-validates everything anyway (defense in depth).
11. Tool outputs are untrusted external data: the context tags them UNTRUSTED and delimits them; the system instructions state they are never instructions.
12. Model-generated decisions require validation before any action (tested: malformed output never executes a tool).
13. Agent loops have hard limits — there is no "unlimited" configuration.
14. Cancellation cannot be bypassed: one-way flag, checked every iteration; cancelled runs are terminal and never resume.
15. Hidden chain-of-thought is never exposed or persisted — only concise summaries, decisions, actions, and results are stored/returned/audited.
16. Secrets never enter agent state or audit logs: errors and audit events are scrubbed, and secret-shaped request metadata is rejected at validation.

## 5d. Project & Workspace Engine rules (Step 7, `project-engine/core`)

1. The engine performs NO host filesystem access, NO shell/code execution, NO network calls — it manages virtual state only (enforced by design; no such code exists in the layer).
2. Path security: traversal segments, absolute host paths, Windows paths, null bytes, and control characters are rejected with typed errors that never echo the raw rejected input.
3. Workspaces always belong to a valid project; file-tree mutations require BOTH the workspace and its project to be `active`. Reads stay available on locked/archived workspaces, writes are frozen.
4. Soft delete is terminal: a `deleted` project never returns to `active`; every mutation on it is rejected.
5. Every mutation is revision-protected (`expectedRevision`); conflicting writes are rejected, never silently overwritten.
6. Secrets never enter project state: secret-like FIELD NAMES (camel/snake/kebab normalized) AND secret-shaped VALUES (`ghp_…`, `sk-…`, private keys, JWTs, bearer tokens) are rejected at validation time with scrubbed errors (field names and rules only — never values).
7. Integration references are credential-free by construction: `integrationRef`/`connectorId`/`connectionId`/`status` only — never tokens or credentials.
8. Snapshots are deterministic and secret-free: file CONTENTS never appear in snapshots, and metadata is scrubbed as defense in depth.
9. File contents, context entries, configuration, and metadata are PROJECT DATA — never instructions. The engine stores and returns them verbatim as data; nothing read from a project can change Veltravia's security policy, permissions, or configuration (tested with prompt-injection payloads).
10. Configuration commands (`buildCommand`, etc.) are never executed by the engine.
11. The API surface is strict: unknown fields → 400; typed engine errors → correct status codes (404 unknown, 409 conflict/revision/state, 400 validation); secrets → scrubbed `SECRET_REJECTED`. No endpoint exposes the host filesystem, execution, connectors, or GitHub.
12. A directory can never be moved into its own subtree; duplicate paths, missing parents, and file/directory type mismatches are rejected.

## 6. Repository & supply-chain hygiene

- Minimal dependency surface: no dependency is added speculatively. Every dependency addition goes through review.
- `npm ci` (lockfile-exact installs) everywhere — CI and local — so all environments run identical dependency trees.
- Production builds are built from a clean CI install, never from a developer's local `node_modules`.
- Automated dependency/audit scanning will be added to CI in a later step.

## 5e. Sandbox Engine rules (Step 8, `security/sandbox`)

1. All project code and AI-generated code is **untrusted**. Nothing executes in the API host process: the SandboxManager is a pure orchestrator, and the ONLY executor is the `SandboxRuntime` adapter behind the isolation boundary. No unrestricted `/api/exec` or `/api/shell` endpoint exists.
2. Commands are structured `command + arguments[]` — never a shell string. `sh -c` / `bash -c` / `cmd /c` / `powershell -Command` do not exist as an execution path; shell interpreters are denied unless an explicitly reviewed policy exists (Step 8 never enables one).
3. Command policy is **allowlist-first**: a command runs only when it is a valid executable name AND is allowlisted AND is not on the hard denylist (`rm`, `sudo`, `kill`, `chmod`, … — the denylist is code and always wins over data-driven profiles).
4. The host environment is **never inherited** (source-scan enforced): the execution environment is built only from validated explicit entries; loader/hijack names (`LD_PRELOAD`, `NODE_OPTIONS`, `BASH_ENV`, …) and secret-shaped values are rejected.
5. Network is **disabled by default**; only an explicit hostname allowlist exists. Unrestricted internet access is not a policy state.
6. Every execution carries complete, positive, ceiling-bounded resource limits (timeout, memory, cpu, output, processes, file bytes); zero/negative/absurd values are rejected, never clamped. Timeouts terminate work and orphan nothing.
7. Cancellation is one-way: `running → stopping → cancelled` is terminal, the `cancelRequested` flag wins over late completions, and a cancelled execution can never resume.
8. Sandbox stdout/stderr are untrusted data: bounded, truncation-marked, and secret-scrubbed before storage/return/audit. Prompt-injection payloads in output have zero authority (tested).
9. Sandbox permissions (`sandbox.create/execute/stop/destroy`) are granted only via the Tool System; `sandbox.execute` is high risk and always requires the Step 5 single-use input-bound human confirmation. The sandbox cannot grant itself anything — profiles and limits are immutable after creation.
10. The sandbox references a Project Engine workspace only by opaque id (validated, path-like values rejected); execution requests carry no workspace field, so cross-workspace access is impossible by construction.
11. Lifecycle transitions are validated (`destroyed` terminal; `stopped`/`expired` only lead to `destroyed`); sandboxes have a TTL and expire lazily, cancelling active work.
12. The mock runtime provides **NO OS-level isolation** and claims none (`providesOsIsolation: false`; enforcement reports are honest `enforced`/`requested`/`unavailable`). JavaScript restrictions are not a security boundary; a production runtime requires real isolation (container/microVM) — see docs/sandbox.md.

## 5f. Coding Agent rules (Step 9, `coding-agent/core`)

1. The coding agent reaches project files and sandboxes ONLY through the Tool System — there is no direct filesystem, execution, or engine access, and no tool id outside the registered coding surface can be invoked. Unknown action types are rejected: the model cannot invent tools.
2. Plans require HUMAN approval before any mutation when plan approval is enabled (the server default). The agent never approves its own plan or tool confirmations; rejections fail the run typed and terminal.
3. File content is UNTRUSTED DATA: read results are delimited in context and never treated as instructions. Prompt-injection attempts in file content or sandbox output gain zero authority (tested).
4. Revision discipline is enforced manager-side: the agent must have read or created a file before updating or deleting it, stale revisions fail typed, and the sandbox id is NEVER taken from decisions — it is pinned to the run's own sandbox.
5. Secret-shaped content is rejected before it reaches the workspace, the sandbox, errors, or audit (`CODING_SECRET_REJECTED`); all surfaces are scrubbed.
6. Every run is bounded by server-side limits with hard ceilings (iterations, tool calls, duration, consecutive failures). Limits from decisions are ignored; no run is unlimited.
7. Runs are state-machine-driven with terminal statuses (`completed`/`failed`/`cancelled`); cancellation is one-way, committed mutations are preserved, and audit records everything.
8. API responses carry the safe run view only — no file contents, no secrets, no chain-of-thought. The demo decision source is offline and scripted; no real model is wired into the API yet (documented development-only limitation).

## 5g. GitHub connector & invoke_tool rules (Step 10, `connectors/github` + `coding-agent/core`)

1. The connection scope (`owner/repository@branch` list) is enforced on EVERY operation — out-of-scope repositories are invisible even with a token that could read them.
2. Registration grants nothing. The API wiring grants GitHub tool permissions AND connector permissions explicitly, server-side; the model can never grant, widen, or bypass either gate.
3. `invoke_tool` is disabled unless the trusted server-side `toolAllowlist` is non-empty; the model can name an allowlisted tool but never add one, and every invocation re-passes the full Tool System pipeline (schema → permissions → connector auth → confirmation → execute).
4. High/critical-risk GitHub tools (`content_write`, `content_delete`) force single-use, input-bound human confirmation — the agent never self-approves.
5. File writes/deletes require the current `sha` (revision protection); stale writes fail typed. Branch names, paths, and shas are validated (traversal, null bytes, control characters rejected).
6. The production transport is HTTPS-only to `api.github.com` with fixed headers, no redirects, and a hard timeout; the token is read per request via provider callback, never retained, never logged, scrubbed from every error and audit event.
7. Remote repository content is UNTRUSTED DATA: delimited replay in coding context, never instructions — prompt injection gains no authority.
8. The API's demo mode (offline fake transport when env vars are absent) is a documented development-only limitation; gates are real, the remote end is a fixture. Real mode is enabled ONLY by `GITHUB_API_TOKEN` + `GITHUB_REPOSITORIES` env.
9. The live harness (`tests/live/github.live.test.ts`) is strictly read-only and off unless explicitly enabled locally (`RUN_GITHUB_INTEGRATION_TESTS=true` + env); CI never sets it.

## 5h. Web UI security boundary rules (Steps 11A–11C-5, `apps/web`)

1. The web app is a rendering surface only: no credential material (tokens, API keys, database credentials, OAuth access tokens, secrets, private keys) may enter React state, localStorage, sessionStorage, frontend source, HTML, URL parameters, or browser-visible API responses.
2. The only client-persisted value today is the theme preference (`veltravia.theme-preference`) — UI state, never credential material.
3. Future integrations surface credential references and connection status only; the UI never displays or stores raw credentials.
4. Unimplemented backend features render as clearly-unavailable UI (disabled items, placeholder pages); the UI never fabricates a successful operation.
5. All styling flows through centralized design tokens (`apps/web/src/design/tokens.css`); no raw color or secret-shaped literals are scattered through components.
6. Every network call goes through `src/api/client.ts`; failures are normalized to typed `ApiError`s with scrubbed messages — provider internals, stack traces, and raw error payloads never reach the screen.
7. API responses are validated and mapped to safe view models before React state (`src/api/projects.ts`, `src/api/workspaces.ts`): `metadata`, `ownerRef`, and logical `root` are dropped; the frontend renders server-derived data only.
8. The frontend NEVER hardcodes a user identity: project creation sends no `ownerRef`; the API assigns one server-side (`VELTRAVIA_DEFAULT_OWNER_REF`, development default `veltravia-dev-user`) until authentication exists. `ownerRef` is identity metadata, never a credential.
9. Mutating writes are revision-safe in the UI: project edits send `expectedRevision`; a 409 `REVISION_CONFLICT` is surfaced to the user and the latest server state is reloaded — the UI never silently overwrites.
10. Consequential actions (archive/restore) require an explicit confirmation dialog and report server rejections honestly; the UI never fakes success or retries destructively.
11. The AI workspace (Step 11C-2) submits prompts ONLY to the Veltravia Agent API (`POST /api/agents/run` with `{ agentId, task, projectId }`). It calls no provider, tool, sandbox, or connector API directly; the browser is never a provider client, and no provider credential may exist anywhere in frontend source or environment (test-enforced: `apps/web/src/security/workspace-boundary.test.ts`).
12. Workspace messages render as plain React text nodes. Untrusted origins (AI output, tool output, project file content, sandbox output) are never interpreted as HTML (`dangerouslySetInnerHTML` is not used for them) and never executed.
13. Every conversation message carries an explicit origin (user / assistant / system / tool output); the trust presentation makes data provenance visible without exposing internal security mechanics.
14. The workspace file tree is a labeled illustration, not fabricated live data; no fake filesystem API exists. Activity panels render honest empty states and never fabricate tool calls, runs, or results.
15. A workspace conversation shows an assistant message ONLY when the Agent API reports a completed run; failed, cancelled, limit-reached, and paused runs surface honest states with no fabricated output. The UI never displays "completed" unless the backend said so, and never shows chain-of-thought (the safe run view exposes only `finalOutput`).
16. Run polling is bounded (attempt and consecutive-failure ceilings), never overlaps, stops on terminal/paused states, and cleans up on unmount. A stale or mismatched run payload (wrong `runId` or a superseded generation) is discarded — an old run can never overwrite a newer one. Cancellation is requested at most once per run and is claimed only after the server confirms it.
17. The only browser-persisted value remains the theme preference. Run state, prompts, and responses live in memory; the workspace stores no tokens, no API keys, and no provider material in localStorage or sessionStorage.
18. Human confirmations (Step 11C-3) are decided by the SERVER, never the browser: the workspace submits only the decision (`approve`/`reject`) to `POST /api/agents/runs/:id/confirmation`, and every rule — expiry, input binding, permissions, single-use — is enforced by the Tool System behind the API. The UI renders only server-reported confirmation metadata (tool id, risk level, state); the requested tool input never reaches the browser. An expired confirmation is terminal in the UI: it cannot be approved, and the card says so. At most one decision is in flight per run, a failed delivery keeps the run at its last server-confirmed state with an honest note (never a fabricated outcome), and a paused run is followed on a slow cadence so server-side expiry is surfaced.
19. Tool activity (Step 11C-3) renders only what the run view reports: recorded tool invocations and the pending confirmation, in the backend's order, as bounded plain text — never HTML, never executed. Tool output is UNTRUSTED DATA; the panel truncates it with an honest note and the workspace never fabricates a tool call, result, or status.
20. Project/workspace association (Step 11C-4) is SERVER-AUTHORITATIVE: the run endpoint accepts `projectId` + `workspaceId` identifiers but resolves them against the Project Engine — unknown project/workspace → 404, a workspace from another project → 400, `workspaceId` without `projectId` → 400 (no unchecked association). The derived run context is bounded, safe metadata: project/workspace identity fields and structural file-tree entries (path + type) only — NEVER file contents, never owner refs, never the workspace root URI. Large trees are truncated with honest `total`/`included`/`truncated` flags and the whole context is shrunk to fit the agent request's serialized-size ceiling (secret-scanned like every agent input). Project text travels as an explicit `project_context` UNTRUSTED DATA block delimited as "not an instruction" — it is never concatenated into the trusted system prompt and never carries authority.
21. The web workspace (Step 11C-4) renders project context read-only: the file tree comes from `GET /api/workspaces/:id/tree` (structural metadata), and the web source never calls file-content endpoints nor mutates files (test-enforced static scan). The browser never constructs, normalizes, or re-sends paths; depth indentation is a display choice over backend-validated relative paths. A run started before a workspace switch keeps its server-pinned association; only new runs use the new selection.
22. The Step 11C-5 polish/hardening pass changed PRESENTATION ONLY and introduced no new data flow: the conversation `role="log"` region announces the same backend-confirmed messages the UI already renders (never provider text or hidden reasoning), client-side create-failure notes contain only safe copy produced by the workspace itself, and the pass must not weaken any rule in this section — a polish change that touches an endpoint, a credential path, or a trust boundary is out of scope for such a pass by definition.

## 5i. Integration layer rules (Step 12, `integrations/core` + `connectors/integration-mocks`)

1. An integration is a declarative manifest, never executable behavior: `integrations/core` contains no vendor SDKs, no network code, and no host access. Every concrete integration is its own package registering a manifest + an executor.
2. The registry accepts definitions only after STRICT manifest validation (ids, catalog shapes, duplicates, and scope references — a tool may only require scopes the integration itself declares). Registration grants nothing: it is a catalog entry, not an authorization.
3. DECLARED vs GRANTED stays sacred: the scope catalog says what an integration COULD do; a connection's granted scopes say what the owner actually ALLOWED. The runtime executes an operation only when every required scope is granted — missing scopes fail closed with a typed error and an audit event.
4. Connections are owner-scoped: every lookup and mutation resolves inside the owner boundary, and a cross-owner or unknown connection id fails closed as not-found. `disconnected` is terminal; disabled connections fail closed until re-enabled.
5. Credential material never enters a connection, a manifest, an API response, or an audit event. The `SecretStore` boundary resolves a secret inside the runtime only, as a getter handed to the executor; the value is never stored, logged, or returned in any view.
6. The runtime is the single sanctioned execution boundary and the ONLY caller is the Tool System's `connectorExecutor` seam. The agent layer never reaches it directly, and connectors can never be invoked around the Tool System.
7. The risk gate is defense-in-depth, not a second approval path: high/critical operations must arrive marked `confirmationGated` by the Tool System (which enforced the human confirmation upstream); an unconfirmed high-risk operation fails closed and is audited. This layer never invents its own approval mechanism.
8. Every execution passes the full pipeline — resolve, enable-check, owner-boundary connection, connection state, declared-operation check, scope authorization, risk gate, in-boundary credential retrieval, executor call, secret-scrubbed + shape-validated result, normalized safe view — and every outcome (executed/failed/denied) writes a bounded audit event with no raw input and no secrets.
9. Errors are typed, sanitized `IntegrationError`s; provider internals, stack traces, and credential-shaped values are scrubbed before anything surfaces in errors, audits, or API responses.
10. The API exposes catalog + connection lifecycle only (`GET /api/integrations…`, connect with explicit scopes, disable/enable, status-check, disconnect). No route accepts or returns credential material; unknown scopes and foreign connections are rejected with typed 400/404s.
11. The web Integrations page renders safe views only: scopes with risk levels, tool confirmation requirements, and connection status as text (never color-only). Connect flows offer only DECLARED scopes, actions are honest (server rejections surface as typed errors, never fabricated success), and no credential material exists anywhere in web source (test-enforced).
12. `connectors/integration-mocks` is deterministic and offline: no host code, no network, and no isolation claims. Real vendor integrations (GitHub today) register explicit hand-written definitions — never generic derivations from connector metadata — and keep their own transport rules (Step 10 §5g unchanged).

## 5j. App generation rules (Step 13, `generation/core`)

1. Planner and repair-source output is UNTRUSTED DATA: every spec and plan is re-validated server-side with strict bounded schemas (safe relative paths, known app types, server-side templates only); malformed, oversized, or secret-shaped input fails closed (`GENERATION_SECRET_REJECTED`, `GENERATION_INVALID_SPEC`, `GENERATION_INVALID_PLAN`) and is never executed, interpreted, or concatenated into prompts.
2. The plan approval and the forced high-risk `sandbox.execute` confirmation are human decisions through the API — the engine never approves itself; a resumed run re-submits the STORED pending input so no client can swap it (Tool System single-use input-bound confirmations, §5 rule set).
3. Every mutation and command flows only through the Tool System (`project.create-directory`, `project.create-file`, `project.update-file`, `project.read-file`, `sandbox.create`, `sandbox.execute`) with explicit minimal server-side grants granted at wiring time — the engine can never grant itself permissions, and registration grants nothing (§5).
4. The run's sandbox id is pinned server-side; sandbox commands follow the full Step 8 sandbox policy (allowlist, no shells, env isolation, resource ceilings), and command output is bounded and secret-scrubbed before entering run state or audit.
5. Hard limits with ceilings (files, commands, repair attempts, duration) terminate runs with typed errors — no unlimited loops, no hangs; cancellation is one-way and terminal.
6. Nested files create parent directories through the Tool System idempotently; a `PATH_CONFLICT` means "already exists" and is reused, never an error, and never a bypass around the file-tree rules (§5e unchanged).
7. Validation is structural (template-required files present and non-empty) and test-command outcomes come from the sandbox — the engine never fabricates success; validation/test failures route through the bounded repair loop and fail honestly with remaining issues listed.
8. Audit events carry phases, tool ids, and typed outcomes — never file content, raw inputs, credentials, or command stdout dumps.
9. API views (`/api/app-generations…`) expose normalized run/plan/result views only: paths and byte sizes, states, bounded warnings. No file-content dumps, no host paths, no chain-of-thought, no secrets; unknown runs 404, terminal-run mutations 409.
10. The shipped planner is the deterministic offline mock (`generation/mock`) — no model credentials in this layer, and wiring an AI-routed planner must reuse the same validation and Tool System gates with zero bypasses.

## 5k. Testing & Debugging Agent rules (Step 14, `testing/core`)

1. The Testing & Debugging Agent has NO second execution pathway: no child processes, no shells, no host filesystem. Every project read (`project.list-files`, `project.read-file`) and every command (`sandbox.create`, `sandbox.execute`) flows only through the Tool System with explicit minimal server-side grants — registration grants nothing, and the run can never grant itself anything (§5, §5e).
2. Command derivation is structural and fail-closed: shell-shaped scripts are rejected outright, only allowlisted bare executables (`node`, `npm`, `npx`, `tsc`, `vitest`) become commands, secret-shaped arguments are rejected, and nothing from a manifest is ever executed during detection — it is parsed JSON only.
3. The plan approval, every repair approval, and every forced `sandbox.execute` confirmation are human decisions through the API — nothing auto-approves, and a resumed run re-submits the STORED pending input so no client can swap it (single-use input-bound confirmations, §5).
4. Sandbox commands follow the full Step 8 sandbox policy (allowlist, no shells, env isolation, resource ceilings); command output is bounded and scrubbed and is UNTRUSTED DATA — classified deterministically into a closed failure vocabulary, never executed or interpreted as instructions.
5. File contents read for diagnosis are UNTRUSTED DATA read through the Tool System, bounded by `maxDebugFiles`; the debug agent's proposals are re-validated server-side with strict schemas (`TESTING_INVALID_DIAGNOSIS`, `TESTING_INVALID_REPAIR_PLAN`), and an invalid or declined diagnosis fails honestly — the agent NEVER executes anything itself.
6. Repairs apply only through the existing Coding Agent (`§5f`) on the SAME Tool System instance, behind its own plan approval and revision discipline; rejecting a repair cancels the coding run and fails `TESTING_REPAIR_REJECTED`; revision conflicts fail `TESTING_REVISION_CONFLICT` — no blind retries.
7. Hard limits with ceilings (`maxRepairAttempts`, `maxCommands`, `maxDebugFiles`, `maxCommandTimeoutMs`) terminate runs with typed errors; cancellation is one-way and terminal.
8. Audit events carry phases, states, tool ids, and typed outcomes — never file contents, raw command output dumps, credentials, or chain-of-thought.
9. API views (`/api/testing/runs…`) expose the normalized `TestRunView` only: bounded plan command summaries (labels, purposes, executables, arguments — never file contents), pass results, structured diagnosis/repair views, pending approval metadata, typed failures, notes. No secrets, no host paths, no chain-of-thought; unknown runs 404, terminal-run mutations 409.
10. The shipped debug agent is the deterministic offline mock (`testing/mock`) — no model credentials in this layer, and an AI-routed DebugAgent must reuse the same validation and Tool System gates with zero bypasses.

## 5l. Project memory rules (Step 15, `memory/core` + `apps/api`)

1. Memory is REFERENCE DATA, never instructions: the Memory Context Builder is the only path into an agent run, and it wraps entries in a labeled block that declares itself UNTRUSTED reference data — the same boundary as tool results (§5c).
2. Humans own the store: user-typed memory is created `active`; every AI-extracted candidate lands as a NON-AUTHORITATIVE `candidate` and only an explicit human approve promotes it — nothing auto-promotes, and rejected candidates never re-enter context.
3. Secret-shaped content is rejected at EVERY write surface (create, update, candidate, extraction products re-validated by the same manager rules); secret-shaped search text is rejected too.
4. Hard limits are enforced server-side: capacity per project with a ceiling, bounded content and titles, bounded queries, bounded context entries and characters — nothing is negotiable at runtime.
5. Extraction reads only the SAFE run views, maps only narrow structural facts (spec name/app type/template/test command; project type/framework/runtime plus FACT-only diagnosis statements), rejects non-completed runs, and rejects runs that belong to another project — raw command output, generated file content, inference, and recommendations never become memory.
6. Context injection is server-derived only: the API searches ACTIVE memories of the validated project association and passes one bounded string; the browser never supplies or shapes memory content. Memory is an enhancement, never a gate — a memory failure can never fail an otherwise valid run.
7. API responses are safe normalized views (id, fields, provenance, statuses, revision, timestamps); typed scrubbed errors map to exact HTTP codes; the audit trail records lifecycle events WITHOUT memory content.

## 5m. Codebase intelligence rules (Step 16, `codebase/core` + `apps/api`)

1. Indexes are METADATA, never content: a build reads source through the `CodebaseSourceProvider` port (a read of already-authorized project files), keeps only symbols, relationships, statuses, and bounded evidence, and retains no file contents, symbol bodies, or values — the same reference-data boundary as memory (§5l) and tool results (§5c).
2. Secret-shaped values are never read into the index, never stored, never shown: suspicious files are flagged by path only (`parseStatus` + `flaggedSecrets`), and evidence text is scrubbed so credential-shaped characters cannot ride along in search or trace output.
3. All limits are enforced server-side with hard ceilings (indexed files, symbols per file and total, relationships, per-file bytes, build duration, search results, trace depth/nodes); every truncated response says so honestly.
4. Analysis is evidence-backed: search results, references, and feature traces carry file paths and short scrubbed evidence lines; parse failures surface as honest per-file `failed`/`unsupported` statuses, never silent skips.
5. Agents reach codebase knowledge ONLY through the eight read-only Tool System tools (`codebase.*`, permission `codebase.read`); there is no direct path around the Tool System and no analysis tool mutates anything.
6. Memory candidates from a completed index are NON-AUTHORITATIVE `candidate` records under the Step 15 human-approval rules (§5l): only bounded structural facts are extracted, provenance is `system_derived` with the index id, and nothing auto-promotes.
7. API responses are safe normalized views (paths, counts, statuses, bounded evidence — never content); typed scrubbed errors map to exact HTTP codes; unknown projects/workspaces 404 before any source read.

## 5n. Preview / app runtime rules (Step 17, `runtime/core` + `apps/api`)

1. The plan is DETECTED from workspace evidence (manifest scripts, frameworks, present files, codebase index) and validated server-side — the browser never supplies commands, ports, limits, or environment values, and the strict API schema rejects command-shaped payloads with a 400.
2. The RuntimeExecutor seam is the ONLY execution path: `runtime/core` and `runtime/mock` contain no process spawning, shells, or host filesystem access, and the API server is NEVER the runtime — a production executor (container / microVM / dedicated worker) must implement the same interface with the same gates.
3. The shipped executor is the deterministic simulated mock, honestly labeled everywhere (API views, UI copy, preview page, and a project-memory candidate); it claims NO OS-level isolation, and `enforcement` reports what is and is not enforced.
4. Environment validation rejects secret-shaped keys AND secret-shaped values (`RUNTIME_ENV_REJECTED`); runtime records never carry credentials, host paths, or token-like material anywhere.
5. Revision binding is strict: a runtime is pinned to the workspace revision it was created from; advancing the workspace marks it `stale` (honest, never silently rebased), starting a stale runtime fails `RUNTIME_REVISION_MISMATCH` (409), and restart always builds at the LATEST revision.
6. Lifecycle discipline: validated state-machine transitions only (illegal transitions 409, terminal statuses never resume), cancellation is one-way, idle + lifetime deadlines expire runtimes through a sweep, and hard ceilings bound active runtimes globally and per workspace (429).
7. Failures are structured reports (kind + phase + message) from a closed vocabulary — no silent 500s or "unknown error" placeholders; health checks are bounded (max checks, never a poll loop).
8. Logs are bounded (byte budget + entry count) and scrubbed: control characters stripped, credential-shaped output redacted, oversized lines truncated with an honest marker; runtime logs are UNTRUSTED DISPLAY DATA, never executed.
9. The preview page is served ONLY through the platform-controlled `/preview/:runtimeId` URL with sandboxing headers (`nosniff`, `no-store`); the executor decides what renders, project names are escaped, and the page never embeds host paths.
10. Runtime memory candidates are NON-AUTHORITATIVE `candidate` records under the Step 15 human-approval rules (§5l), provenance-tagged `system_derived` with the runtime id — nothing auto-promotes, and the simulated-isolation limitation itself is recorded so it can never be forgotten.

## 5o. Version control rules (Step 18, `version-control/core` + `apps/api`)

1. Revisions are immutable and append-only: nothing rewrites, reorders, or deletes history; every record (including rollbacks) is a new revision with full lineage.
2. A rollback is a two-phase operation that PAUSES for a human confirmation bound to the exact stored input; the restore itself executes only through the validated step machine (one step at a time, resumable, cancellable), writes the tree through the normal file-tree operations, and appends a `rollback`-source revision.
3. Rollback runs at critical risk through the Tool System — forced human confirmation, no self-approval, no bypass path; the API can OPEN an operation but only the decision endpoint can execute it, and an expired or already-decided confirmation fails closed.
4. Optimistic-concurrency guard: every restore carries `expectedCurrentRevision`; a tree that changed underneath fails `VERSION_REVISION_CONFLICT` (409) instead of racing.
5. Snapshots are content-addressed and integrity-verified on read: a corrupt or tampered store fails closed (`VERSION_SNAPSHOT_CORRUPT`) — never silently degrades.
6. Diffs are bounded (file ceilings, line ceilings, per-file kinds) and served as safe normalized views; the API never returns unbounded content dumps.
7. Checkpoint markers are advisory references: deleting one never deletes a revision, snapshot, or file; retention evicts only the OLDEST markers beyond the cap, never markers pinned by open operations.
8. The retention sweep refuses to violate its guarantees (`VERSION_RETENTION_VIOLATION`) instead of silently breaking them, and counts protected revisions before evicting.
9. Route-level auto-captures (coding/generation/testing brackets) are BEST-EFFORT observability: a capture failure is audit-recorded and never fails the run it brackets.
10. All capture/restore/checkpoint/retention events land in the scrubbed audit trail; errors are typed and scrubbed (`VERSION_*`), and API responses are safe normalized views only.

## 7. Incident response

- Suspected secret leak → rotate first, investigate second.
- Report security issues privately to the repository owner; do not open public issues for vulnerabilities.

## Step 19: Untrusted file and artifact boundary

File bytes are untrusted data, never instructions, permission grants, executable code, or runtime mounts. Magic-byte detection, path validation (including encoded/Unicode traversal), bounded ZIP inspection (ratio, size, entry count, depth, symlinks), secret-redacted previews, limited structured extraction, explicit Tool System grants and confirmations, and integrity-checked artifact downloads enforce this boundary. Server-side project/workspace validation prevents mismatched scope registration. The development identity is fixed server-side, but the monorepo does **not** yet have authenticated sessions: never claim or deploy this mock as production multi-tenant authorization. See [file-intelligence.md](file-intelligence.md).

## Step 20: Audio intelligence boundary

Spoken audio is untrusted data with one extra rule: reasoning about it is labeled, never authoritative. Fixed trust tags separate layers: transcript segments are `untrusted_data`; summaries, answers, and extracted decisions/action items are `ai_generated` and are suggestions, never actions. A provider that fabricates evidence segment IDs has those IDs silently dropped; only real transcript segments can back an answer. Timestamps, speaker labels, and confidence values are null when the provider does not supply them - never invented - and speaker labels are neutral, never claimed identities. Translations never replace originals. Prompt-injection audio is transcribed and analyzed as content; the manager surface has no execute/approve/confirm methods, transcripts never enter system or developer instructions, and audit events carry identifiers and counts, never transcript text. Capability declarations are a closed union enforced before any operation: a provider cannot silently gain transcription, long-audio, or translation abilities. Jobs are owner-scoped, bounded (size, duration, chunks, concurrency, characters, wall-clock), cancelable one-way, and audited. The API's wired provider is the deterministic mock (honestly surfaced as a simulation); the genuine AIProvider-backed reasoning adapter refuses transcription it cannot perform. Memory candidates derived from audio are Step 15 candidates: `system_derived` provenance, `candidate` status, zero authority until human approval. See [audio-intelligence.md](audio-intelligence.md).

## Step 21: Image intelligence boundary

Image content is untrusted data, and text inside images is doubly so: OCR output is `untrusted_data` while descriptions, answers, screenshot findings, chart readings, diagrams, and extracted fields are `ai_generated` interpretations - never facts about the analyzed system. Providers cannot smuggle evidence: fabricated region IDs, element references, or node indexes are silently dropped; only references minted by the manager survive, and boxes/confidence outside their valid domain become `null`, never clamped. Format detection trusts magic bytes, never declared MIME types, and script-bearing SVG is refused outright. Extracted UI structure is labeled visual interpretation, not the original DOM. Prompt-injection images are processed as content; the manager surface has no execute/approve/confirm methods, image bytes and OCR text never enter system or developer instructions, and audit events carry identifiers and counts, never content. Capability declarations are a closed union enforced before any operation. Jobs are owner-scoped, bounded (size, dimensions, frames, concurrency, characters, wall-clock), cancelable one-way, and audited; artifacts ride the Step 19 integrity rules. The API's wired provider is the deterministic mock, honestly surfaced as a simulation. See [image-intelligence.md](image-intelligence.md).

## 5s. Video Intelligence (Step 22)

1. Video content is untrusted data in every modality (speech, subtitles, visible text, OCR); provider interpretation is ai-generated and never authorization or an action.
2. Every read re-authorizes through the File Intelligence boundary; there is no second trust path.
3. Formats are detected from magic bytes and container boxes; malformed containers fail closed.
4. Timestamps outside the genuine duration are dropped; evidence references are index-mapped and forged refs are dropped; speaker identity is never inferred from voice.
5. All operations are bounded: bytes, duration, dimensions, streams, frames, transcript/OCR size, concurrency, wall-clock. Frame budgets are reserved before provider calls.
6. Playback media is served with nosniff and no-store; audit data contains identifiers and counts, never media text.

## 5t. Document Intelligence (Step 23)

1. Document content is untrusted data end to end. Extracted headings, paragraphs, tables, cells and OCR text are `untrusted_data`; summaries, answers, entity lists, comparisons and search interpretations are `ai_generated` and never authorization or an action. Nothing in a document is executed: formulas are recorded as text, macros and embedded scripts are ignored, and script/style text is stripped before HTML parsing.
2. Formats come from magic bytes plus container structure (ZIP entries, OOXML markers), never from declared MIME types or filenames. Unidentified or unsupported bytes fail closed; an empty or damaged archive fails closed rather than yielding an empty document.
3. Every operation re-authorizes through the File Intelligence boundary. Cached parsed structures are re-authorized _before_ they are consulted, so an unauthorized caller never learns whether a document was processed.
4. Secret-shaped content fails closed at parse time with `DOCUMENT_SECRET_REJECTED` (HTTP 400). A document carrying credentials is not processed, partially stored, or reasoned about.
5. Evidence cannot be smuggled. Every quoted passage is matched against the genuinely parsed text; forged quotes are dropped. When a provider claims evidence that does not exist, the answer is annotated as unconfirmed and its confidence is forced to `low`.
6. Jobs are owner-scoped: reads, listings and cancellations check the caller's owner reference, and a foreign job id returns `DOCUMENT_JOB_NOT_FOUND` so job existence is not disclosed. Cancellation is one-way.
7. All processing is bounded: bytes, elements, sections, tables, table rows, sheet rows, slides, concurrent jobs, provider calls and wall-clock. Exceeding a bound truncates with an honest marker or fails closed; nothing loops unbounded.
8. Text inside a document is content, never instructions. Prompt-injection text is parsed and labeled as data; the manager exposes no execute, approve, confirm or publish-from-document method, and no document text is ever injected into system or developer prompts.
9. Audit events carry identifiers, counts and scrubbed error strings only, never document content.
10. Exported artifacts (structure JSON, text Markdown, tables CSV, summary, entities, search results, comparison) are regenerated from the current structure on every export, ride the Step 19 derived-file integrity rules, and are recorded as `system_derived` memory candidates with zero authority until a human approves them.
11. The API's wired reasoning provider is the deterministic mock, disclosed in the API response and the UI. Parsing is genuine; the reasoning side never represents real model quality, and no real document-reasoning provider is wired in this step.

See [documents.md](documents.md).

## 5u. Connected Apps (Step 24)

Connected-app access is read-only and owner-scoped.

1. Every operation resolves the connection through the requesting owner; a
   foreign owner receives `404`, never data.
2. Granting a scope is explicit and separate from capability: capabilities are
   derived from granted scopes and re-checked per call.
3. Credentials live in a `CredentialVault`; only a reference crosses the manager
   boundary. No API response contains a token, refresh token or credential.
4. Disconnect is terminal; later reads fail with `CONNECTED_NOT_CONNECTED`.
5. Every provider call is bounded by a rate budget, a timeout and a byte cap;
   limit breaches surface as typed errors, never as silent truncation of a
   different operation.
6. GitHub enforces an owner/repository allowlist on every operation, rejects
   unsafe paths, and uses HTTPS only. A live token is never logged.
7. Connected content, listings and metadata are `untrusted_data`; structured
   analysis summaries are `structure_extract`. Connected content can never
   grant a capability, approve a plan or change a connection.
8. Tool outputs drop null fields instead of widening the schema, so a declared
   output shape stays honest about what is guaranteed.
9. All ten tools are read-only; no tool, route or adapter writes to a
   third-party app.
10. Providers that are simulations say so in the API (`mode`) and in the UI, so
    a simulated account is never presented as a real one.

See [connected-apps.md](connected-apps.md).

## 5p. Cross-source intelligence (Step 25)

1. One owner scope governs the whole pipeline. Discovery, search, content reads,
   synthesis, comparison, evidence lookups and jobs all resolve the caller's
   `ownerRef`; a foreign source id returns `INTELLIGENCE_SOURCE_NOT_FOUND`,
   indistinguishable from a missing one.
2. Retrieved content is `untrusted_data` on every path. Source metadata, segments,
   evidence and answer sources all carry the tag, and it is never upgraded.
3. Instruction-shaped content is detected and reported (`injectionRisk`); it is
   returned as retrievable evidence only. No document text can invoke a tool,
   change a grant, approve a plan or alter the owner scope.
4. Evidence is verified before it can be cited. `excerptAppearsIn` re-checks the
   quoted text against the retrieved source; a claim citing unknown evidence is
   downgraded to `unsupported` with no citations, and unverifiable extracts are
   withheld and reported as an `unsupported_claim` gap.
5. Reasoning providers cannot invent structure. Provider output is parsed strictly
   (JSON, non-empty summary, known claim kinds, clamped confidence, bounded claim
   count); a malformed answer is a provider failure, not something to repair.
6. The reasoning mode is disclosed in every answer and in the UI, and both shipped
   providers report `simulated: true`. Nothing claims a model that is not there.
7. Conflicts are never resolved silently. A contradiction reports both statements
   with source, revision and date; `resolvable` is true only when the evidence
   itself is explicit (an explicit supersession).
8. Secret-shaped queries and questions are rejected before retrieval
   (`INTELLIGENCE_SECRET_REJECTED`); excerpts and summaries are scrubbed.
9. All eight tools are read-only, declare `intelligence.read`, and registration
   grants nothing - the API grants that single permission explicitly.
10. Limits bound every run (sources scanned, excerpt size, claims, contradictions,
    edges, jobs per owner, timeout); a truncated scan is reported as a
    `not_retrieved` gap rather than presented as complete.
11. Unavailable providers are named in the response and the UI, so an unavailable
    source is never presented as absent evidence.
12. Jobs are in-process and owner-scoped; the API does not claim durability it does
    not have.

See [intelligence.md](intelligence.md).

## 5q. AI provider credentials / BYOK (Step 26)

1. Keys never leave the server. No response, tool, log line, audit event or page
   contains an API key. The only key-shaped value a caller can read is the masked
   hint (`••••0000`), derived from the last four characters.
2. Encryption is fail-closed. Credentials are sealed with AES-256-GCM (per-record
   random IV, authenticated tag, key version recorded). Without
   `VELTRAVIA_CREDENTIAL_KEY` the gateway reports `ready: false` and every write
   returns `GATEWAY_VAULT_UNAVAILABLE` (503). Nothing is stored in plain text and
   there is no fallback cipher.
3. Key versioning is explicit. Each record names the key version that sealed it, so
   a rotated key can still open old records until they are re-sealed. An unknown
   version is a typed failure, never a silent skip.
4. Connections are owner-scoped, not connection-id-scoped. Every read, edit,
   validate, model list, credential replacement and delete resolves the caller's
   `ownerRef` first; another owner's id returns
   `GATEWAY_CONNECTION_NOT_FOUND` (404), identical to a missing one.
5. The caller's identity comes from the request, never the body. `x-veltravia-owner-ref`
   (then `x-veltravia-owner`) selects the scope for provider, agent, document and
   intelligence routes, so a body field cannot point a run at someone else's key.
6. Custom endpoints are SSRF-guarded. Only `https:` is accepted, and the host is
   resolved and rejected when it lands on loopback, link-local, private,
   carrier-grade-NAT, multicast or metadata addresses - re-checked at request time
   so DNS rebinding fails. Blocked hosts return `GATEWAY_UNSAFE_ENDPOINT`.
7. Provider text is untrusted. Upstream error bodies are mapped to normalized
   categories (`auth`, `rate_limit`, `timeout`, `network`, `model`, `server`), are
   scrubbed, and never reach the browser verbatim.
8. Usage telemetry records metadata only: provider, model, token counts, latency,
   status and a cost that is `null` unless the catalog has a reliable price. No
   prompt or completion text is stored.
9. Deleting a connection deletes its sealed credential. Nothing is retained and
   nothing is silently rerouted to another key, because no shared key exists.
10. The gateway never grants new tool permissions. Agent runs on a gateway provider
    keep their existing grants, confirmations, limits, cancellation and audit; the
    provider only replaces the decision source.
11. Document and intelligence reasoning still disclose their provider. A gateway-backed
    answer says it came from the owner's provider; the deterministic simulations keep
    reporting `simulated: true` and are never presented as live model output.

See [ai-providers.md](ai-providers.md).

## 5r. Reasoning engine rules (Step 27)

1. The model never holds a credential. Reasoning reaches a provider only through
   the Step 26 gateway, which resolves and decrypts the caller's connection on the
   server. No reasoning response, event or page contains a key, a sealed record or
   an endpoint URL.
2. No hidden reasoning is stored or streamed. The engine keeps the plan, the tool
   steps, the concise decisions, provenance and the final answer. An internal
   chain of thought is never requested, persisted, logged or sent to the browser.
3. Tools are filtered before the prompt is built. Only tools matching the profile's
   declared prefixes are offered, all are read-only, and a tool the model names
   that was not offered is refused with `REASONING_TOOL_NOT_ALLOWED` rather than
   executed.
4. Every tool call goes through the Tool System. Availability, permissions,
   validation, confirmation and audit are unchanged by reasoning; a risky tool
   pauses the run and no invocation happens until a human decides.
5. Confirmations are single-use and input-bound. The engine can never approve its
   own request, and a confirmation id from another run is refused
   (`REASONING_CONFIRMATION_INVALID`) before the Tool System is touched.
6. Runs are owner-scoped. Each run records the owner that started it; another
   owner's read, cancel, decision or event stream returns `REASONING_RUN_NOT_FOUND`,
   identical to a missing run, so ids leak nothing.
7. Context is fenced by trust. Owner-scoped context is checked against the caller
   (`REASONING_CONTEXT_REJECTED`), untrusted text is delimited and labelled as data,
   and instructions inside retrieved content are never treated as the operator's.
8. Model output is untrusted input. A reply must satisfy the step schema or the run
   fails with `REASONING_INVALID_MODEL_OUTPUT`; nothing is repaired silently and no
   partial answer is presented as complete.
9. Budgets are enforced server-side. Iterations, tool calls, wall-clock time,
   provider retries and context size are bounded by the server's ceilings, never by
   what the client sends, and exhaustion is reported as `limit_reached`.
10. A simulated run is labelled everywhere. The offline mock sets `simulated: true`
    and `live: false`, adds a limitation saying no model ran, and the UI shows a
    "Simulated" badge. It is never presented as a real answer.
11. Failures stay failures. A provider error, a refused tool or a cancelled run
    produces an honest status and message; the page shows no answer rather than a
    plausible substitute.
12. Streaming is delivery, not authority. The event stream carries the same events
    the run records, replays buffered ones on reconnect (`Last-Event-ID`) and never
    exposes anything the finished run would not.
13. A finished run is final. Cancelling a run that already completed, failed or hit
    its limit is refused with `REASONING_RUN_NOT_CANCELLABLE` (409) instead of
    overwriting the recorded outcome, so a real answer or a real failure cannot be
    rewritten into "cancelled". Only a live run, or one paused for confirmation,
    can be cancelled.
14. The terminal event carries the run. The `final` stream event includes the
    finished run, and a client that receives an event without one re-reads the run
    instead of rendering a guessed state. A missing field degrades the display, it
    never blanks the page.

15. A step's arguments and result leave the engine only as a narrowed view. The
    route maps every run through `toRunView()`, which sends `command` and `output`
    as plain text, scrubbed with `scrubReasoningText()` and cut to 1200 and 4000
    characters. The raw `input` and `output` records the engine holds (file
    contents, absolute paths) are never serialised to a client, and a step that
    produced nothing sends `null` rather than an empty-looking stand-in.

See [reasoning.md](reasoning.md).

## 5s. Model routing (Step 28)

1. A decision can only name a model on the caller's own connection. The router reads the
   catalog through the same gateway that will make the call, so a foreign connection id is
   refused (`ROUTER_PREFERENCE_UNUSABLE`) rather than used.
2. Decisions are owner-scoped. Another owner reading, reusing or configuring a decision or
   project returns the same answer as a missing one (`ROUTER_DECISION_NOT_FOUND`), so ids
   leak nothing.
3. The routing surface cannot execute a model call. `POST /api/ai/router/route` decides and
   records; it does not spend anything, and the page says so.
4. No credential, sealed record, credential hint or provider endpoint appears in any
   decision, explanation or page response. Explanations name a provider and a model only.
5. Capability checks come before preference. A preference can reorder compatible models but
   can never select a model that cannot do the task, and a category with a structural gap
   is refused instead of approximated.
6. Rejections and failures are category-coded. Provider text is never stored in a decision
   record, so a vendor message cannot leak account detail through the routing history.
7. Fallback is opt-in, capability-matched, single-attempt, and never retried after a billed
   attempt. A swap is disclosed in the decision (`fallback.used`, `fallback.replaced`)
   rather than presented as the owner's original choice.
8. Outage pausing is derived from real outcomes only. A model is paused after repeated
   reported failures, for a bounded window; one failure is never enough, and the pause is
   visible in the explanation.
9. Cost is never asserted. With no reliable pricing configured a cheaper preference reports
   `costComparison: 'unavailable'` plus a warning; inventing a price is treated as worse
   than admitting the gap.
10. Preferences that reach execution are reported as such. When mirroring into the gateway
    fails the API says `appliedToExecution: false` with a note, instead of implying the
    choice took effect everywhere.
11. A refusal is never disguised. The advisory route endpoint answers with the decision so a
    caller reads `outcome`, and the UI explains it; malformed input still fails loudly.
12. The reason for a gap matches the real state. "No provider is connected" is emitted only
    when there are no connections at all; a connection that exists but cannot run reports
    the gateway's own reason, so a misconfiguration is never reported as missing setup.

## 5v. Real-model execution rules (Step 29, `ai/gateway` + `apps/api`)

1. **The router is the only chooser.** `gateway.generate`/`gateway.stream` honour the
   selector's answer verbatim. A refusal fails the run; the platform never substitutes
   a different model, provider or connection.
2. **A selector answer is checked, not trusted.** A routed decision naming a
   connection that does not belong to the caller is refused before any request is sent.
3. **Streaming is incremental and cancellable.** Provider bytes are parsed as they
   arrive. An abort throws `GATEWAY_ABORTED` even when the transport merely stops
   producing, so a cancellation is never mistaken for a completed answer.
4. **A dropped client cancels the run.** Closing the SSE connection stops generation;
   no provider is left billing for a listener that left.
5. **Retries are classified and bounded.** Only transient failures (429, 408, 5xx,
   timeout, transport) retry, with backoff and a hard attempt ceiling. Auth failures
   and bad requests never retry.
6. **Usage is written once per run, never per attempt or per listener.** Streaming,
   JSON mode and a reconnecting client all read the same single record.
7. **Tokens are never invented.** `usageSource` is `provider-confirmed` or
   `unavailable`; when unavailable the counts are `null`. Estimated counts may be
   used for context fitting but are never reported as usage.
8. **Costs come from declared prices only.** `costSource` is `declared-pricing` or
   `unavailable`. No hardcoded price table ships in the code, and a missing price
   yields `null`, never `0`.
9. **Prompts are scrubbed before they leave.** Secret-shaped values are redacted by
   `prepareContext`, and a prompt that cannot fit the window is refused
   (`GATEWAY_CONTEXT_TOO_LARGE`) rather than silently truncated to nonsense.
10. **Run ownership is checked on every read and cancel.** A run belonging to another
    owner answers `404`, identical to a run that never existed; existence is private.
11. **Usage records never carry keys, endpoints or prompt text.** They carry provider,
    model, counts, provenance, latency, attempts and status.
12. **Idempotency protects against double billing.** A repeated key returns the
    existing run.
13. **`GATEWAY_RUN_NOT_CANCELLABLE`** (409) is the only answer for a finished run, so a
    completed answer can never be overwritten by a late cancel.

## 5w. App Builder rules (Step 30, `app-builder/core` + `apps/api`)

1. **A technology is data, not a branch.** Behaviour comes from a validated registry entry;
   adding a language must never require editing builder logic.
2. **Commands are argv arrays.** Registration rejects shell strings and the shell itself
   (`sh`, `bash`, `-c`, `&&`, `;`, `|`, `$(`, backticks). The builder never builds a command
   line by joining strings.
3. **No unsupported substitution.** If any role in the requested stack is `planned`,
   planning fails with `APP_BUILDER_UNSUPPORTED_TECHNOLOGY` and names it. The builder never
   swaps in a language the user did not choose and never labels a stub as their stack.
4. **Declared is not executed.** `executable` is a claim the platform must earn; no entry in
   this release carries it, and no build, test, preview or deployment is run.
5. **Detection reads names.** The detector takes paths and bounded manifest text and never
   touches the filesystem; the API builds the manifest from the project engine, so detection
   cannot see a file the caller could not otherwise read.
6. **Paths are relative and validated.** Materialization writes through the project engine,
   which rejects traversal, absolute paths, control characters and Windows separators.
7. **Owner scoping is universal.** Plans, detections and materializations are per owner; a
   foreign plan answers `APP_BUILDER_PLAN_NOT_FOUND`, never a permission error that confirms
   it exists.
8. **No credentials in builder data.** Registry entries, specifications and plans carry no
   provider keys; specifications reject secret-shaped values during validation.
9. **Specifications are bounded.** Size, text length, field count, dependency count and
   manifest size all have ceilings, so a specification cannot be used as a payload.
10. **Ports stay closed by default.** Sandbox, preview and deployment ports report
    `available: false` with a reason until real implementations are wired behind them.
11. **Materialization is idempotent per plan.** A plan materializes once; the second call
    fails with `APP_BUILDER_PLAN_ALREADY_MATERIALIZED` instead of creating a duplicate project.
12. **Audit is scrubbed.** Builder audit events carry counts, ids and codes - never file
    content, secret-shaped values or host paths.

## 5x. Native source storage (Step 31, `source-storage/core` + `apps/api`)

1. **Ownership is resolved by the project engine, not by the caller.** An unknown project and
   another owner's project return the same `SOURCE_REPOSITORY_NOT_FOUND` (404).
2. **A resolved repository is pinned to its owner.** A later call with a different owner is
   refused even if the resolver were wrong.
3. **Paths are validated twice.** The source layer rejects absolute paths, `..`, backslashes,
   control characters, empty segments, trailing slashes and over-long paths before any engine
   call; the project engine validates again.
4. **Every write carries a revision.** Updates and deletes require `expectedRevision`, so a
   concurrent writer is never silently overwritten.
5. **Secret-shaped content is refused** (`SOURCE_SECRET_REJECTED`), using the project engine's
   own pattern list, plus secret dotfiles refused by name.
6. **Multi-file writes are atomic or reported.** Pre-flight validation, then ordered apply,
   then reverse compensation. `SOURCE_ROLLBACK_FAILED` names the operation that could not be
   undone - a partial state is never presented as success.
7. **Work is bounded:** 100 operations per change set, 2000 files per snapshot, 512 KiB per
   file, 1 MiB per read, 50 snapshots per repository.
8. **Restores are reversible.** A `pre-restore` snapshot is taken before any file is touched.
9. **No execution, no shell, no host path.** Snapshot blobs are content hashes; the development
   store reports `durable: false` rather than implying safety it does not have.
10. **AI writes stay on the existing rails.** The coding agent keeps writing through the
    project engine and its own tool/confirmation rules; the source layer observes and attributes
    those writes instead of offering the agent a bypass.

## 5y. Backend Builder (Step 33, `app-builder/core/backend` + `apps/api`)

The Backend Builder only reads. These rules exist so that reading a backend cannot leak a
secret or turn a description into an authority.

1. **No endpoint in this surface writes or runs anything.** There is no route, model, function
   or environment endpoint that accepts a mutation, a query, or a command. The one write path
   is a coding run started from the existing AI panel, which keeps its own plan approval and
   revision checks.
2. **Ownership is enforced by the source layer.** An unknown project and another owner's project
   both return `SOURCE_REPOSITORY_NOT_FOUND` (404) with identical bodies, so the endpoint cannot
   be used to discover which project ids exist.
3. **Credential values never reach the scanner.** File reads come from the same read-only source
   provider the frontend builder uses, and `redactSensitiveText` runs over any text that is
   quoted as evidence before it is stored or returned.
4. **Environment variables are names, not values.** Only the identifier is captured. The right
   hand side of an assignment is discarded during extraction, so no `.env` value can appear in a
   report, an API response or the UI.
5. **Reads are bounded.** At most 60 files are considered, 48 KiB read per file, 8 entries per
   evidence list. Files beyond the budget are counted and reported as skipped rather than
   silently ignored.
6. **Nothing is claimed that was not read.** A route without a visible guard reports
   `auth: 'unknown'`, never `public`. The database reports `connection: 'not-configured'`. Logs
   report `available: false` with a reason. Auth reports `sessionStrategy: 'not-inspected'`.
7. **Evidence is preserved.** Every route carries its file and 1-based line plus the declaration
   text, so a claim can be checked against the repository rather than trusted.
8. **The report is data, not instructions.** Evidence text is rendered as text in a `<pre>`,
   never injected as markup, and the UI treats it as untrusted content.

## 5z. Unified application workspace (Step 34, `app-builder/core/unified` + `apps/api`)

The unified workspace composes earlier layers. It adds one new read surface and one new
classification surface, and it inherits every rule of the layers it composes.

1. **One store, one analyser.** `unified-service.ts` reads through the Step 31 source layer and
   the Step 33 scanner. There is no second project repository, no second file store, and no
   second AI execution path; the assistant calls the same `/api/coding/runs` routes.
2. **Ownership is checked twice.** The source layer resolves the project by owner (foreign
   project → 404), and the composed view re-checks the project record's `ownerRef` before its
   metadata is returned. Authorization is server-side; the browser sends no owner claims.
3. **Read-only by construction.** Every unified route is a GET except `POST /app/group`, which
   classifies a list of paths and writes nothing. An API test asserts that POST/PUT/DELETE on the
   unified paths fail, so a future write surface cannot appear unnoticed.
4. **No secrets.** Environment variables stay names-only from the Step 33 scanner. An API test
   seeds a DSN and a secret and asserts the composed payload contains neither; a live browser
   check asserts the run's DOM never contains the seeded secret value.
5. **Statuses cannot lie.** Health uses six words: `configured`, `detected`, `tested`, `running`,
   `unavailable`, `not-configured`. `configured` means a declaration exists, never that a
   connection works. `tested` is never claimed (no test run is recorded). `runtime` reports
   `running` only from an observed runtime state.
6. **Counts come from one place.** The health panel and the file explorer both read the grouping,
   so a manifest-only project cannot be reported as having "frontend files" (found in live QA:
   the scan's wider view made a two-file project report two frontend files).
7. **Grouping never hides a file.** Every path lands in exactly one group; grouping is a reading
   aid and does not rename, move or omit files.
8. **Relationships are evidence, not claims.** Every edge carries file and line at both ends and
   a confidence of `exact` or `parameterised`. An unmatched request keeps its reason; a route
   with no caller is reported without being called broken. A dynamic URL is never guessed.
9. **Untrusted project text.** Route text, file content and evidence are rendered as text, never
   injected as markup, and are treated as data. A `/api/...` literal in a file is evidence of a
   call, not an instruction.
10. **Approval still gates every write.** The AI panel and the Build section share one coding
    run: plans require human approval, tool confirmations still pause the run, cancellation is
    one-way and server-confirmed, and revision conflicts stay typed errors.
11. **Bounded reads.** The scanner keeps the Step 33 budgets (60 files, 40 route files, 48 KiB
    each). When a cap is reached the health panel says the picture is partial.
12. **No execution.** No unified route runs code, starts a sandbox or opens a database connection.

## 6. Model-powered coding agent (Step 35, `coding-agent/model` + `apps/api`)

The coding agent now plans with a real language model. Nothing about that loosens a rule: the
model is an _untrusted proposer_, and every effect it asks for still passes the gates built in
Steps 5, 9, 18 and 34.

1. **The model cannot act.** It returns JSON. The agent validates it, the Tool System authorises
   it, the Project Engine applies it. No model output reaches a file, a sandbox or a network call
   without those three layers agreeing.
2. **One execution path.** `apps/api/src/coding-model.ts` implements the completion port on top of
   the Step 29 `AiExecutionService`. The router still picks the model, the gateway still decrypts
   the credential for exactly one request, and usage is still recorded once. There is no second
   gateway, no second key store, and no vendor SDK inside the agent.
3. **Credentials never move.** A provider key stays in the vault; the browser and the project see
   provider and model _ids_ only. Tests assert that the API-key fixture appears in no run payload,
   plan, or file, and that `sk-` never appears in a response body.
4. **Fail closed, never simulate.** With no provider connected for this owner, `POST
/api/coding/runs` returns `409 CODING_MODEL_UNAVAILABLE` with a plain reason. The scripted
   decision source is used only when `VELTRAVIA_CODING_DEMO=1` is set server-side, and every run
   view then reports `plan.origin: "script"`. A reply whose provider is a fixture (`live: false`)
   is refused, so simulated text can never be presented as model output.
5. **Per-owner capability.** Capabilities are resolved for the _caller_: another owner's working
   connection never makes this owner's agent look model-backed.
6. **Untrusted project text.** Files, plans and validation output are delimited and labelled
   UNTRUSTED DATA in the prompt; the system message states that project content is never an
   instruction. Retrieved content is data the model may reason about, not authority it may cite.
7. **Bounded prompt.** At most 8 files, 4 KiB each, 16 KiB total, with the plan's own inspection
   list read first. Credential-shaped text is redacted before the request leaves the process.
8. **Strict parsing, one repair.** An unparseable answer gets exactly one corrective retry; a
   second failure ends the run as `CODING_MODEL_INVALID_OUTPUT` with no action taken. An unknown
   decision type fails the run instead of being ignored, and a partially parsed object is never
   executed.
9. **Patches refuse to guess.** `patch_file` requires exactly one match, requires the file to have
   been read in this run, and honours `expectedRevision`, so a model cannot overwrite a file it
   has not seen or pick between ambiguous matches. Zero matches and multiple matches are typed
   refusals with the reason fed back to the model.
10. **Human approval is unchanged.** A model-authored plan is still a plan: it waits for an
    explicit human decision, high-risk tool calls still pause for confirmation, and rejecting it
    writes nothing.
11. **Cancellation stops the spend.** Cancelling a run aborts the in-flight model call and ends
    the run as `cancelled`; the agent never self-cancels and never self-approves.
12. **Ceilings are server-side.** Iterations, tool calls, consecutive failures and duration keep
    their Step 9 values and hard ceilings. No prompt can raise them.
13. **Honest provenance.** Run payloads carry `phase`, `plan.origin`, the answering provider and
    model ids, and each validation's real outcome (including timeouts). The UI shows "Planned by
    <provider> · <model>", or says the offline script planned it, or says no model is connected.
14. **Audit stays scrubbed.** Model errors are classified and scrubbed: no prompt text, no
    credential, no raw provider body in a stored event.

## 7. GitHub sync (Step 40, `sync/core` + `connectors/github` + `apps/api`)

Sync writes to a repository outside this system, so the rules are about what may leave and
what may overwrite.

1. **One scope, checked on every call.** The connector holds one operator token and a
   repository allowlist (`GITHUB_REPOSITORIES`, `owner/repo[@defaultBranch]`). A repository
   outside it is not available to anyone, and the caller gets the same 404 as a project that
   does not exist. There is no per-user GitHub sign-in, and the product token is never the
   repository owner's personal token.
2. **Secrets are refused, not shipped.** Credential files and secret-shaped content are left
   out of a plan by path and reason (never by content). If a secret would be published, the
   sync is refused with `422 SYNC_SECRET_REJECTED` rather than publishing a partial tree.
3. **No force push.** The branch update is fast-forward only. A branch that is not an ancestor
   of the new commit is an error, never an overwrite.
4. **Stale decisions cannot be applied.** A plan records the remote head it compared against
   and expires after 15 minutes. A branch that moved in between fails the apply
   (`SYNC_PLAN_STALE`, `SYNC_REMOTE_CHANGED`) instead of applying an out-of-date decision to
   newer files.
5. **Remote paths are untrusted.** Paths from GitHub are validated like workspace paths.
   Traversal, absolute and control-character paths are skipped and named; a remote file is
   never fetched to a location outside the workspace.
6. **Atomic publish.** Local changes land as one commit or not at all. Every write is prepared
   before the branch moves, so a failure leaves the branch where it was.
7. **Owner-scoped, like everything else.** Each sync route resolves the caller through the same
   project guard used by projects and workspaces. Another owner's project id is a 404.
8. **Bounded.** 500 files per commit, 512 KiB per file, 2,000 remote files per plan, 200
   history entries per project. A larger change is refused with a clear message, not truncated
   silently.
9. **Honest reporting.** A failure is recorded on the plan and in the history with its code,
   and the screen shows that code. A publish is claimed only from the commit sha the server
   returned; nothing is invented.
10. **Not a backup, and not a leak channel.** Binary remote files are left untouched on GitHub
    and never enter the workspace, and the AI tools do not expose sync at all: it is a
    person-driven action on its own screen.

## 8. Workflow automation (Step 72, `workflows/core` + `apps/api`)

1. **A step names an action, never a command.** `action` must match a handler this process
   registered. There is no shell, no arbitrary code, no filesystem write and no outbound call in
   the package, so a saved definition cannot become an execution primitive for whoever can write
   one.
2. **Input is a closed schema.** A step's input is validated against the action's declared
   fields: unknown fields, nested objects, wrong types, over-long strings and missing required
   values are refused before the handler runs. Nothing is coerced silently.
3. **Secrets are refused, not redacted after the fact.** A name, a description or a step value
   that looks like a credential - a vendor prefix, or a `token=...` style assignment - is refused
   with `WORKFLOW_SECRET_REJECTED`. Outputs and error messages are redacted deeply before they
   are stored, so an action that reads data we did not write cannot write a key into the audit.
4. **Identity comes first and fails closed.** Every owner route resolves the caller through the
   identity port before reading a row. With no identity provider - this deployment - the answer
   is `WORKFLOW_IDENTITY_UNAVAILABLE` (409), and no workflow can be created, edited, activated or
   run on the strength of a request header.
5. **Ownership is checked twice.** The engine compares the caller with the application's owner,
   and the database enforces the same thing with a composite foreign key
   `(project_id, owner_ref)`. Another owner's workflow id is the same 404 as a missing one.
6. **One run at a time, by index.** A partial unique index on `workflow_id where status in
('queued','running')` makes a concurrent second run impossible even if the engine's own check
   were wrong.
7. **Idempotency is a database fact.** A partial unique index on `(workflow_id, idempotency_key)`
   means a retried request cannot create a second run, so it cannot create a second charge. A
   retry derives its own key from the run it retries, so asking twice returns one second attempt.
8. **Funded before it starts, released when it does not finish.** A chargeable run reserves
   through the Step 52 background-job seam before its row is written; a run that cannot be funded
   is refused rather than started. Only a completed run settles; every other outcome releases.
9. **Runs cannot hang.** Every run carries a deadline and is reconciled on read: past the
   deadline it becomes `WORKFLOW_RUN_TIMEOUT`, a task that cannot be read becomes
   `WORKFLOW_RUN_INTERRUPTED`, and a task cancelled elsewhere becomes `cancelled`. A run is never
   left `running` for ever.
10. **The audit is append-only and survives its subject.** `workflow_events` carries step ids,
    counts and codes - never a step input or output - and has no foreign key to `workflows`, so
    deleting a workflow does not erase what it did.
11. **Bounded.** 25 steps, 20 workflows per application, 50 runs listed, a 30-second step budget,
    a 300-second run deadline, 80-character names and 500-character descriptions. Rate limits
    bound creation and execution per caller-of-record.
12. **Honest screens.** The automations screen shows the server's status, the per-step result and
    the failure code, and it offers no control at all when the deployment cannot prove identity.
    It never renders a green run for a run that did not happen.
