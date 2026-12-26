"""The specialized agent registry.

Eight agents ship with the engine, and the registry is open: a new agent is a descriptor,
not a new branch in the orchestrator. Each descriptor is the whole of what an agent may be:
its task types, its tools (a closed subset of the platform catalogue), its context access,
its limits and its model preference. The orchestrator can only choose agents from here, and
can only grant a task the tools its agent declares, so "the agent decided to use another
tool" is not expressible.
"""

from __future__ import annotations

from .contracts import AgentDescriptor, TaskType


def _descriptor(**kwargs: object) -> AgentDescriptor:
    return AgentDescriptor(**kwargs)  # type: ignore[arg-type]


BUILTIN_AGENTS: tuple[AgentDescriptor, ...] = (
    _descriptor(
        id="browser",
        name="Browser Agent",
        description=(
            "Drives one owner-scoped browser session: navigates authorized sites, inspects pages, "
            "acts on permitted elements without submitting forms, and reports only what the "
            "engine actually observed."
        ),
        version="1.0.0",
        task_types=("browser",),
        capabilities=("navigate", "inspect", "interact", "capture", "transfer_files"),
        tools=(
            "browser.read",
            "browser.act",
            "browser.screenshot",
            "browser.download",
            "browser.upload",
        ),
        # A browser task needs the task itself, not the project's files.
        context_access="task",
        max_tokens=6_000,
        timeout_seconds=300,
        max_retries=1,
        model_preference="general",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="research",
        name="Research Agent",
        description="Gathers and summarises information from authorized documents and the project.",
        version="1.0.0",
        task_types=("research",),
        capabilities=("summarise", "gather", "cite"),
        tools=("documents.read", "project.read"),
        context_access="task_and_project",
        max_tokens=6_000,
        timeout_seconds=120,
        max_retries=1,
        model_preference="general",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="coding",
        name="Coding Agent",
        description="Analyses and changes source code inside the task scope.",
        version="1.0.0",
        task_types=("coding",),
        capabilities=("implement", "refactor", "debug"),
        tools=("project.read", "project.write", "tests.run"),
        context_access="task_and_project",
        max_tokens=8_000,
        timeout_seconds=240,
        max_retries=1,
        model_preference="coding",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="testing",
        name="Testing Agent",
        description=(
            "Plans, runs and reports tests, and refuses to claim a result it did not observe."
        ),
        version="1.0.0",
        task_types=("testing",),
        capabilities=("plan_tests", "run_tests", "report_evidence"),
        tools=("project.read", "tests.run"),
        context_access="task_and_project",
        max_tokens=6_000,
        timeout_seconds=300,
        max_retries=1,
        model_preference="coding",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="data_analysis",
        name="Data Analysis Agent",
        description="Analyses structured data and performs calculations that must be reproducible.",
        version="1.0.0",
        task_types=("data_analysis",),
        capabilities=("analyse", "calculate", "summarise"),
        tools=("documents.read", "project.read"),
        context_access="task",
        max_tokens=6_000,
        timeout_seconds=120,
        max_retries=1,
        model_preference="reasoning",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="writing",
        name="Writing Agent",
        description="Drafts and edits prose and documentation.",
        version="1.0.0",
        task_types=("writing",),
        capabilities=("draft", "edit", "document"),
        tools=("documents.read", "project.read"),
        context_access="task_and_project",
        max_tokens=6_000,
        timeout_seconds=120,
        max_retries=1,
        model_preference="general",
        requires_structured_output=False,
        available=True,
    ),
    _descriptor(
        id="planning",
        name="Planning Agent",
        description="Decomposes an outcome into ordered work and names the risks.",
        version="1.0.0",
        task_types=("planning",),
        capabilities=("decompose", "sequence", "assess_risk"),
        tools=("project.read",),
        context_access="task_and_project",
        max_tokens=4_000,
        timeout_seconds=90,
        max_retries=1,
        model_preference="reasoning",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="security",
        name="Security Agent",
        description="Reviews for security and privacy risk and names what it cannot verify.",
        version="1.0.0",
        task_types=("security",),
        capabilities=("review_risk", "classify_data", "check_secrets"),
        tools=("project.read", "documents.read"),
        context_access="task_and_project",
        max_tokens=5_000,
        timeout_seconds=150,
        max_retries=1,
        model_preference="reasoning",
        requires_structured_output=True,
        available=True,
    ),
    _descriptor(
        id="review",
        name="Review Agent",
        description="Independently reviews other agents' results and reports contradictions.",
        version="1.0.0",
        task_types=("review",),
        capabilities=("verify", "detect_contradiction", "assess_confidence"),
        tools=("project.read", "documents.read"),
        context_access="task",
        max_tokens=5_000,
        timeout_seconds=120,
        max_retries=1,
        model_preference="reasoning",
        requires_structured_output=True,
        available=True,
    ),
)

PRIMARY_AGENT_ID = "primary"

PRIMARY_DESCRIPTOR = _descriptor(
    id=PRIMARY_AGENT_ID,
    name="Primary Agent",
    description="The owner's point of contact: plans, delegates, verifies and synthesises.",
    version="1.0.0",
    task_types=("general",),
    capabilities=("plan", "delegate", "synthesise"),
    tools=("documents.read", "project.read"),
    context_access="task_project_and_memory",
    max_tokens=8_000,
    timeout_seconds=300,
    max_retries=0,
    model_preference="reasoning",
    requires_structured_output=True,
    available=True,
)


class AgentRegistry:
    """A closed set of descriptors, looked up by id or by task type."""

    def __init__(self, descriptors: tuple[AgentDescriptor, ...] = BUILTIN_AGENTS) -> None:
        by_id: dict[str, AgentDescriptor] = {}
        for descriptor in descriptors:
            if descriptor.id in by_id:
                raise ValueError(f"duplicate agent id {descriptor.id!r}")
            by_id[descriptor.id] = descriptor
        self._by_id = by_id

    def register(self, descriptor: AgentDescriptor) -> AgentRegistry:
        """Returns a new registry; the engine never mutates a registry in use."""
        if descriptor.id in self._by_id:
            raise ValueError(f"agent {descriptor.id!r} is already registered")
        return AgentRegistry(tuple(self._by_id.values()) + (descriptor,))

    def with_availability(self, agent_id: str, available: bool) -> AgentRegistry:
        current = self._by_id[agent_id]
        replaced = current.model_copy(update={"available": available})
        return AgentRegistry(
            tuple(replaced if entry.id == agent_id else entry for entry in self._by_id.values())
        )

    def all(self) -> tuple[AgentDescriptor, ...]:
        """The delegable specialists. The primary agent is not one of them."""
        return tuple(sorted(self._by_id.values(), key=lambda entry: entry.id))

    def get(self, agent_id: str) -> AgentDescriptor:
        # The primary agent is not a delegable specialist, so it is not in the id map; it is
        # still resolvable, because the orchestrator runs tasks under it.
        if agent_id == PRIMARY_AGENT_ID:
            return PRIMARY_DESCRIPTOR
        try:
            return self._by_id[agent_id]
        except KeyError as error:
            raise KeyError(f"unknown agent {agent_id!r}") from error

    def primary(self) -> AgentDescriptor:
        return PRIMARY_DESCRIPTOR

    def for_task_type(
        self, task_type: TaskType, requested: tuple[str, ...] = ()
    ) -> AgentDescriptor:
        """The best available agent for a task type.

        A requested agent is honoured only when it declares that task type; otherwise the
        first available agent that does. Nothing is selected for an unavailable agent, so
        a task is refused rather than run by a stand-in that cannot do it.
        """
        if requested:
            candidates = [self.get(agent_id) for agent_id in requested]
        else:
            candidates = [
                entry
                for entry in self.all()
                if task_type in entry.task_types and entry.id != PRIMARY_AGENT_ID
            ]
        matching = [entry for entry in candidates if task_type in entry.task_types]
        available = [entry for entry in matching if entry.available]
        if not available:
            raise LookupError(f"no available agent handles {task_type!r}")
        return available[0]

    def descriptors_document(self) -> tuple[AgentDescriptor, ...]:
        return (self.primary(), *self.all())


AGENT_REGISTRY = AgentRegistry()
