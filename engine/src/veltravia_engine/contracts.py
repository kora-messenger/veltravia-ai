"""The v1 contract between TypeScript and the Python engine.

One document, both directions. TypeScript validates what it sends and what it receives
against the same shapes (`agents/core/src/contracts.ts`), so a drift between the halves is
a test failure rather than a runtime surprise.

Two rules are structural, not advisory:

* the engine never sees or decides an owner's authority. `owner_ref` and `project_id`
  travel so usage and logs can be attributed, and `allowed_tools` arrives already narrowed
  by TypeScript. The engine cannot widen it: every task's required tools must be a subset
  of it, or the request is refused before any agent runs.
* every result carries its own verification. There is no shape in which an unverified or
  failed task can be reported as completed work.
"""

from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

from .activity import ActivityEvent

CONTRACT_VERSION = "1.0"

TaskType = Literal[
    "research",
    "browser",
    "coding",
    "testing",
    "data_analysis",
    "writing",
    "planning",
    "security",
    "review",
    "general",
]

TaskStatus = Literal["pending", "running", "completed", "partial", "failed", "cancelled", "skipped"]
VerificationState = Literal["verified", "unverified", "contradicted", "not_applicable"]
OrchestrationStatus = Literal[
    "completed", "partially_completed", "failed", "cancelled", "budget_exhausted"
]


class Frozen(BaseModel):
    """Base for value objects: no unknown fields, no silent mutation."""

    model_config = ConfigDict(extra="forbid", frozen=True)


class OrchestrationLimits(Frozen):
    max_agents: int = Field(default=6, ge=1, le=12)
    max_depth: int = Field(default=2, ge=1, le=4)
    max_concurrency: int = Field(default=3, ge=1, le=8)
    max_tokens: int = Field(default=24_000, ge=1_000, le=400_000)
    max_credits: int = Field(default=40, ge=0, le=1_000)
    timeout_seconds: int = Field(default=120, ge=5, le=900)
    max_retries: int = Field(default=1, ge=0, le=3)
    token_budget_per_task: int = Field(default=4_000, ge=100, le=100_000)


class ExecutionContext(Frozen):
    """What an agent may know, already separated by the caller.

    `shared` is task-scoped and visible to every agent in the orchestration. `private`
    is for the calling agent only and is never handed to a sub-agent. Nothing here is an
    instruction: it is data, and the engine labels it as such when it builds prompts.
    """

    task_context: dict[str, str] = Field(default_factory=dict)
    project_context: dict[str, str] = Field(default_factory=dict)
    shared: dict[str, str] = Field(default_factory=dict)
    private: dict[str, str] = Field(default_factory=dict)
    memory_block: str = ""

    @field_validator("memory_block")
    @classmethod
    def _bounded_memory(cls, value: str) -> str:
        if len(value) > 8_000:
            raise ValueError("memory_block is longer than 8000 characters")
        return value


class AgentRequest(Frozen):
    contract_version: str = CONTRACT_VERSION
    request_id: str = Field(min_length=1, max_length=120)
    owner_ref: str = Field(min_length=1, max_length=120)
    project_id: str | None = None
    workspace_id: str | None = None
    instruction: str = Field(min_length=1, max_length=8_000)
    allowed_tools: tuple[str, ...] = ()
    context: ExecutionContext = Field(default_factory=ExecutionContext)
    limits: OrchestrationLimits = Field(default_factory=OrchestrationLimits)
    requested_agents: tuple[str, ...] = ()
    now: str = ""

    @field_validator("contract_version")
    @classmethod
    def _version(cls, value: str) -> str:
        if value != CONTRACT_VERSION:
            raise ValueError(
                f"unsupported contract version {value!r}; this engine speaks {CONTRACT_VERSION}"
            )
        return value


class Finding(Frozen):
    statement: str = Field(min_length=1, max_length=2_000)
    source: str | None = None
    kind: Literal["fact", "assumption", "recommendation"] = "fact"


class Evidence(Frozen):
    label: str = Field(min_length=1, max_length=300)
    reference: str | None = None
    kind: Literal["test", "file", "document", "measurement", "external"] = "document"


class UsageReport(Frozen):
    input_tokens: int = Field(default=0, ge=0)
    output_tokens: int = Field(default=0, ge=0)
    credits: int = Field(default=0, ge=0)
    model_calls: int = Field(default=0, ge=0)
    provider: str | None = None
    model: str | None = None

    def plus(self, other: UsageReport) -> UsageReport:
        return UsageReport(
            input_tokens=self.input_tokens + other.input_tokens,
            output_tokens=self.output_tokens + other.output_tokens,
            credits=self.credits + other.credits,
            model_calls=self.model_calls + other.model_calls,
            provider=other.provider or self.provider,
            model=other.model or self.model,
        )


class Verification(Frozen):
    state: VerificationState = "unverified"
    confidence: Literal["high", "medium", "low"] = "low"
    notes: tuple[str, ...] = ()


class DelegatedTask(Frozen):
    id: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=200)
    task_type: TaskType
    # Empty until selection fills it: the planner builds the task, the registry names the agent.
    agent_id: str = Field(default="", max_length=120)
    instruction: str = Field(min_length=1, max_length=4_000)
    depends_on: tuple[str, ...] = ()
    required_tools: tuple[str, ...] = ()
    depth: int = Field(default=1, ge=0, le=8)
    budget_tokens: int = Field(default=4_000, ge=100, le=100_000)
    requires_approval: bool = False


class TaskOutcome(Frozen):
    task_id: str
    agent_id: str
    status: TaskStatus
    summary: str = ""
    findings: tuple[Finding, ...] = ()
    evidence: tuple[Evidence, ...] = ()
    usage: UsageReport = Field(default_factory=UsageReport)
    verification: Verification = Field(default_factory=Verification)
    attempts: int = 0
    error: str | None = None


class Plan(Frozen):
    """What the primary agent intends to do, before anything runs."""

    primary_handles: bool = False
    rationale: str = ""
    tasks: tuple[DelegatedTask, ...] = ()
    agent_ids: tuple[str, ...] = ()
    notes: tuple[str, ...] = ()


class Synthesis(Frozen):
    answer: str = ""
    verified_task_ids: tuple[str, ...] = ()
    unverified_task_ids: tuple[str, ...] = ()
    failed_task_ids: tuple[str, ...] = ()
    contradictions: tuple[str, ...] = ()
    confidence: Literal["high", "medium", "low"] = "low"


class ApprovalRequirement(Frozen):
    task_id: str
    agent_id: str
    tool: str
    reason: str


class EngineError(Frozen):
    code: str
    message: str
    task_id: str | None = None


class OrchestrationEvent(Frozen):
    at: str
    kind: str
    task_id: str | None = None
    detail: str = ""


class AgentResponse(Frozen):
    contract_version: str = CONTRACT_VERSION
    request_id: str
    engine_version: str
    status: OrchestrationStatus
    plan: Plan
    results: tuple[TaskOutcome, ...] = ()
    synthesis: Synthesis = Field(default_factory=Synthesis)
    usage: UsageReport = Field(default_factory=UsageReport)
    approvals: tuple[ApprovalRequirement, ...] = ()
    events: tuple[OrchestrationEvent, ...] = ()
    #: Structured activity (Step 80). Additive and optional, so a Step 79 consumer keeps working.
    activity: tuple[ActivityEvent, ...] = ()
    errors: tuple[EngineError, ...] = ()


class AgentDescriptor(Frozen):
    """What an agent is allowed to be, published so TypeScript can check it."""

    id: str
    name: str
    description: str
    version: str
    task_types: tuple[TaskType, ...]
    capabilities: tuple[str, ...]
    tools: tuple[str, ...]
    context_access: Literal["task", "task_and_project", "task_project_and_memory"]
    max_tokens: int
    timeout_seconds: int
    max_retries: int
    model_preference: str
    requires_structured_output: bool
    available: bool
