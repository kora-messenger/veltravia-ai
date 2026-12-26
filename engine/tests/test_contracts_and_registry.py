"""The contract and the registry: the two things every other test depends on."""

from __future__ import annotations

import pytest
from pydantic import ValidationError

from veltravia_engine.contracts import CONTRACT_VERSION, AgentRequest, ExecutionContext
from veltravia_engine.orchestrator import APPROVAL_TOOLS
from veltravia_engine.registry import AGENT_REGISTRY, PRIMARY_AGENT_ID, AgentRegistry


def request(**overrides: object) -> AgentRequest:
    payload: dict[str, object] = {
        "request_id": "req_1",
        "owner_ref": "acct_owner",
        "instruction": "do the thing",
    }
    payload.update(overrides)
    return AgentRequest.model_validate(payload)


def test_contract_version_is_one() -> None:
    assert CONTRACT_VERSION == "1.0"


def test_an_unknown_contract_version_is_refused() -> None:
    with pytest.raises(ValidationError):
        request(contract_version="2.0")


def test_an_unknown_field_is_refused_rather_than_ignored() -> None:
    with pytest.raises(ValidationError):
        request(surprise=True)


def test_limits_are_bounded() -> None:
    with pytest.raises(ValidationError):
        request(limits={"max_agents": 99})


def test_a_credential_shaped_instruction_is_not_special_but_is_bounded() -> None:
    with pytest.raises(ValidationError):
        request(instruction="x" * 9_000)


def test_memory_block_is_bounded_and_carried_as_data() -> None:
    context = ExecutionContext(memory_block="the owner prefers dark mode")
    assert "dark mode" in context.memory_block
    with pytest.raises(ValidationError):
        ExecutionContext(memory_block="m" * 9_000)


def test_the_registry_holds_the_nine_specialists_and_a_primary() -> None:
    ids = {descriptor.id for descriptor in AGENT_REGISTRY.descriptors_document()}
    assert ids == {
        PRIMARY_AGENT_ID,
        "research",
        "browser",
        "coding",
        "testing",
        "data_analysis",
        "writing",
        "planning",
        "security",
        "review",
    }


def test_every_agent_declares_tools_context_and_limits() -> None:
    for descriptor in AGENT_REGISTRY.all():
        assert descriptor.tools, descriptor.id
        assert descriptor.task_types, descriptor.id
        assert descriptor.max_tokens >= 1_000
        assert descriptor.timeout_seconds >= 30
        assert descriptor.context_access in {"task", "task_and_project", "task_project_and_memory"}


def test_only_the_primary_agent_may_see_owner_memory() -> None:
    for descriptor in AGENT_REGISTRY.all():
        assert descriptor.context_access != "task_project_and_memory", descriptor.id


def test_no_specialist_gets_write_access_to_the_project() -> None:
    for descriptor in AGENT_REGISTRY.all():
        assert "project.write" not in descriptor.tools or descriptor.id == "coding", descriptor.id


def test_selection_picks_the_agent_that_declares_the_task_type() -> None:
    assert AGENT_REGISTRY.for_task_type("testing").id == "testing"
    assert AGENT_REGISTRY.for_task_type("data_analysis").id == "data_analysis"


def test_selection_refuses_an_unavailable_agent_instead_of_substituting() -> None:
    registry = AGENT_REGISTRY.with_availability("testing", False)
    with pytest.raises(LookupError):
        registry.for_task_type("testing", ("testing",))


def test_a_requested_agent_must_declare_the_task_type() -> None:
    with pytest.raises(LookupError):
        AGENT_REGISTRY.for_task_type("coding", ("writing",))


def test_registering_a_new_agent_does_not_mutate_the_old_registry() -> None:
    extra = AGENT_REGISTRY.get("writing").model_copy(
        update={"id": "translation", "name": "Translation Agent", "task_types": ("writing",)}
    )
    bigger = AGENT_REGISTRY.register(extra)
    assert "translation" in {descriptor.id for descriptor in bigger.all()}
    assert "translation" not in {descriptor.id for descriptor in AGENT_REGISTRY.all()}


def test_a_duplicate_agent_id_is_refused() -> None:
    with pytest.raises(ValueError):
        AgentRegistry((AGENT_REGISTRY.get("coding"), AGENT_REGISTRY.get("coding")))
    with pytest.raises(ValueError):
        AGENT_REGISTRY.register(AGENT_REGISTRY.get("coding"))


def test_the_browser_specialist_declares_the_browser_task_type_and_tools() -> None:
    descriptor = AGENT_REGISTRY.get("browser")
    assert descriptor.task_types == ("browser",)
    assert set(descriptor.tools) == {
        "browser.read",
        "browser.act",
        "browser.screenshot",
        "browser.download",
        "browser.upload",
    }
    # A browser task needs the task, not the owner's project or memory.
    assert descriptor.context_access == "task"
    assert descriptor.available is True


def test_the_browser_specialist_cannot_write_the_project_or_run_tests() -> None:
    tools = set(AGENT_REGISTRY.get("browser").tools)
    assert "project.write" not in tools
    assert "tests.run" not in tools
    assert "documents.read" not in tools


def test_browser_tools_that_change_the_outside_world_require_approval() -> None:
    # Reading a page and capturing it are not the owner's decision; acting on a page and sending a
    # file to a site are.
    assert "browser.act" in APPROVAL_TOOLS
    assert "browser.upload" in APPROVAL_TOOLS
    assert "browser.read" not in APPROVAL_TOOLS
    assert "browser.screenshot" not in APPROVAL_TOOLS
    assert "browser.download" not in APPROVAL_TOOLS
