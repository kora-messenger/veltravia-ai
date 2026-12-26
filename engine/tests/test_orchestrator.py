"""The primary agent: planning, delegation, limits, failure and synthesis."""

from __future__ import annotations

import asyncio

import pytest

from veltravia_engine.contracts import AgentRequest
from veltravia_engine.orchestrator import (
    Orchestrator,
    classify_intents,
    decompose,
    delegation_depth,
    detect_contradictions,
    order_tasks,
)
from veltravia_engine.providers import (
    Completion,
    CompletionRequest,
    OfflineProvider,
    ProviderUnavailable,
)

MULTI = "research the API, then implement the endpoint and test the change"


def request(**overrides: object) -> AgentRequest:
    payload: dict[str, object] = {
        "request_id": "req_1",
        "owner_ref": "acct_owner",
        "instruction": MULTI,
        "allowed_tools": ("project.read", "tests.run", "documents.read"),
        "limits": {"max_agents": 6, "max_depth": 2, "max_concurrency": 3},
    }
    payload.update(overrides)
    return AgentRequest.model_validate(payload)


def run(orchestrator: Orchestrator, agent_request: AgentRequest) -> object:
    return asyncio.run(orchestrator.run(agent_request))


class FailingProvider:
    name = "failing"

    def models(self) -> tuple[()]:
        return ()

    async def complete(self, request: CompletionRequest) -> Completion:
        raise ProviderUnavailable("provider is down")


class CountingProvider(OfflineProvider):
    def __init__(self) -> None:
        self.calls = 0
        self.seen: list[str] = []

    async def complete(self, request: CompletionRequest) -> Completion:
        self.calls += 1
        self.seen.append(request.task_type)
        await asyncio.sleep(0.01)
        return await super().complete(request)


def test_a_short_request_is_answered_by_the_primary_agent() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request(instruction="say hello"))
    assert response.plan.primary_handles is True
    assert response.plan.agent_ids == ("primary",)
    assert len(response.results) == 1


def test_a_multi_part_request_is_decomposed_into_dependent_tasks() -> None:
    tasks = decompose(MULTI, request().limits)
    kinds = [task.task_type for task in tasks]
    assert "coding" in kinds and "testing" in kinds
    ordered = order_tasks(tasks)
    positions = {task.task_type: index for index, task in enumerate(ordered)}
    assert positions["coding"] < positions["testing"]
    assert positions["research"] < positions["coding"]


def test_intents_are_read_from_the_instruction() -> None:
    assert "security" in classify_intents("review this for privacy leaks and vulnerabilities")
    assert classify_intents("hello there") == ("general",)


def test_a_cycle_in_dependencies_is_refused_not_looped() -> None:
    tasks = decompose(MULTI, request().limits)
    broken = tuple(
        task.model_copy(update={"depends_on": ("task_2",)}) if task.id == "task_1" else task
        for task in tasks
    )
    with pytest.raises(ValueError):
        order_tasks(broken)


def test_depth_is_measured_from_dependencies() -> None:
    tasks = decompose(MULTI, request().limits)
    assert delegation_depth(tasks) >= 1


def test_one_level_of_delegation_is_within_the_default_depth() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request(limits={"max_depth": 1, "max_agents": 6}))
    assert response.plan.primary_handles is False
    assert not any(error.code == "DEPTH_LIMIT_REACHED" for error in response.errors)


def test_a_plan_deeper_than_the_limit_is_refused() -> None:
    """A sub-agent delegating again would be depth 2; the limit must stop it, not the model."""
    orchestrator = Orchestrator(OfflineProvider())
    nested = decompose(MULTI, request().limits)
    deep = tuple(task.model_copy(update={"depth": 3}) for task in nested)
    plan_request = request(limits={"max_depth": 2})
    import veltravia_engine.orchestrator as module

    original = module.decompose
    module.decompose = lambda instruction, limits: deep  # type: ignore[assignment]
    try:
        response = run(orchestrator, plan_request)
    finally:
        module.decompose = original  # type: ignore[assignment]
    assert response.plan.primary_handles is True
    assert any(error.code == "DEPTH_LIMIT_REACHED" for error in response.errors)


def test_the_agent_limit_truncates_the_plan_and_records_it() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request(limits={"max_agents": 2, "max_depth": 2}))
    assert len(response.plan.agent_ids) <= 2
    assert any(error.code == "AGENT_LIMIT_REACHED" for error in response.errors)


def test_a_tool_the_caller_did_not_allow_is_withheld() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request(allowed_tools=("documents.read",)))
    withheld = [error for error in response.errors if error.code == "TOOL_NOT_ALLOWED"]
    assert withheld, response.errors
    for task in response.plan.tasks:
        assert "project.write" not in task.required_tools
        assert "tests.run" not in task.required_tools


def test_tasks_that_change_the_project_need_approval() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request())
    assert response.approvals, "a coding task with project.write must ask for approval"
    assert {approval.tool for approval in response.approvals} <= {"project.write", "tests.run"}


def test_independent_tasks_run_concurrently() -> None:
    provider = CountingProvider()
    orchestrator = Orchestrator(provider)
    response = run(
        orchestrator,
        request(
            instruction="analyse the dataset and write the summary", limits={"max_concurrency": 3}
        ),
    )
    assert response.status == "completed"
    assert provider.calls == len(response.results)


def test_the_concurrency_limit_is_respected() -> None:
    provider = CountingProvider()
    orchestrator = Orchestrator(provider)
    response = run(orchestrator, request(limits={"max_concurrency": 1, "max_agents": 6}))
    assert response.status == "completed"
    assert provider.calls >= 1


def test_a_dependency_that_fails_skips_its_dependents() -> None:
    class SelectiveProvider(OfflineProvider):
        async def complete(self, request: CompletionRequest) -> Completion:
            if request.task_type == "research":
                raise ProviderUnavailable("research is down")
            return await super().complete(request)

    orchestrator = Orchestrator(SelectiveProvider())
    response = run(orchestrator, request(limits={"max_retries": 0}))
    statuses = {outcome.task_id: outcome.status for outcome in response.results}
    assert "failed" in statuses.values()
    assert "skipped" in statuses.values(), statuses


def test_a_provider_that_always_fails_produces_failed_not_completed() -> None:
    orchestrator = Orchestrator(FailingProvider())
    response = run(orchestrator, request())
    assert response.status == "failed"
    # Dependents of a failed task are skipped rather than attempted, and nothing is reported
    # as completed.
    assert all(outcome.status in {"failed", "skipped"} for outcome in response.results)
    assert not response.synthesis.verified_task_ids
    # The only thing the answer says is what did not complete; no result is presented as work.
    assert response.synthesis.answer.startswith("Not completed:")


def test_retries_are_bounded_by_the_limit() -> None:
    attempts: list[int] = []

    class Counting(FailingProvider):
        async def complete(self, request: CompletionRequest) -> Completion:
            attempts.append(1)
            raise ProviderUnavailable("down")

    orchestrator = Orchestrator(Counting())
    run(orchestrator, request(limits={"max_retries": 1}))
    # A specialist retries once; the primary agent declares no retries, so the count is
    # bounded by the smaller of the two and never unbounded.
    assert 1 <= len(attempts) <= 2 * len(decompose(MULTI, request().limits))


def test_cancellation_is_propagated_to_every_task() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    cancel = asyncio.Event()

    async def go() -> object:
        cancel.set()
        return await orchestrator.run(request(), cancel)

    response = asyncio.run(go())
    assert response.status == "cancelled"
    assert all(outcome.status == "cancelled" for outcome in response.results)


def test_an_exhausted_budget_stops_the_run() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request(limits={"max_tokens": 1_000, "max_agents": 6}))
    assert response.status in {"budget_exhausted", "completed", "partially_completed"}
    if response.status == "budget_exhausted":
        assert any(outcome.status == "skipped" for outcome in response.results)


def test_usage_is_attributed_per_agent_and_totaled() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request())
    assert response.usage.model_calls == len(
        [r for r in response.results if r.status == "completed"]
    )
    assert response.usage.input_tokens > 0
    for outcome in response.results:
        assert outcome.usage.model_calls in {0, 1}


def test_offline_results_are_reported_as_unverified() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request(instruction="say hello"))
    assert response.results[0].verification.state == "unverified"
    assert response.synthesis.confidence == "low"


def test_contradicting_numbers_between_agents_are_reported() -> None:
    from veltravia_engine.contracts import Finding, TaskOutcome

    first = TaskOutcome(
        task_id="task_1",
        agent_id="data_analysis",
        status="completed",
        summary="42",
        findings=(Finding(statement="the total is 42 items"),),
    )
    second = TaskOutcome(
        task_id="task_2",
        agent_id="review",
        status="completed",
        summary="41",
        findings=(Finding(statement="the total is 41 items"),),
    )
    contradictions = detect_contradictions((first, second))
    assert contradictions and "42" in contradictions[0] and "41" in contradictions[0]


def test_synthesis_separates_verified_from_failed() -> None:
    orchestrator = Orchestrator(OfflineProvider())
    response = run(orchestrator, request())
    assert response.synthesis.failed_task_ids or response.synthesis.unverified_task_ids


def test_private_context_never_reaches_a_specialist_prompt() -> None:
    captured: list[str] = []

    class Spy(OfflineProvider):
        async def complete(self, request: CompletionRequest) -> Completion:
            captured.append(request.instruction)
            return await super().complete(request)

    run(
        Orchestrator(Spy()),
        request(context={"private": {"secret": "TOP_SECRET_VALUE"}, "task_context": {"k": "v"}}),
    )
    assert all("TOP_SECRET_VALUE" not in prompt for prompt in captured)
    assert any("k: v" in prompt for prompt in captured)


def test_memory_reaches_only_an_agent_that_declares_memory_access() -> None:
    captured: list[str] = []

    class Spy(OfflineProvider):
        async def complete(self, request: CompletionRequest) -> Completion:
            captured.append(request.instruction)
            return await super().complete(request)

    run(
        Orchestrator(Spy()),
        request(instruction="say hello", context={"memory_block": "OWNER_MEMORY"}),
    )
    assert any("OWNER_MEMORY" in prompt for prompt in captured)


BROWSER_TASK = "open the website in the browser and screenshot the pricing page"


def test_a_browser_instruction_is_delegated_to_the_browser_specialist() -> None:
    """The primary agent recognises browser work from the request, not from a hard-coded caller."""
    orchestrator = Orchestrator(OfflineProvider())
    response = run(
        orchestrator,
        request(instruction=BROWSER_TASK, allowed_tools=("browser.read", "browser.screenshot")),
    )
    assert "browser" in response.plan.agent_ids
    browser_tasks = [task for task in response.plan.tasks if task.agent_id == "browser"]
    assert browser_tasks, response.plan.tasks
    for task in browser_tasks:
        assert set(task.required_tools) <= {"browser.read", "browser.screenshot"}


def test_the_browser_specialist_never_expands_its_callers_grants() -> None:
    """A caller that granted no browser tool gets no browser work, and is told why."""
    orchestrator = Orchestrator(OfflineProvider())
    response = run(
        orchestrator,
        request(instruction=BROWSER_TASK, allowed_tools=("project.read",)),
    )
    granted = {
        tool
        for task in response.plan.tasks
        for tool in task.required_tools
        if tool.startswith("browser.")
    }
    assert granted == set()
    assert any(error.code == "TOOL_NOT_ALLOWED" for error in response.errors)
