"""Structured activity events (Step 80).

The tests that matter are the refusals: a prompt must not appear in an event, a credential must
be redacted whatever key it sits under, and an event outside the closed vocabulary must not be
constructible. Ordering is asserted because a timeline that cannot be ordered is a log.
"""

from __future__ import annotations

import asyncio
import json

import pytest
from pydantic import ValidationError

from veltravia_engine.activity import (
    ACTIVITY_EVENT_TYPES,
    REDACTED,
    ActivityEvent,
    ActivityRecorder,
    redact_value,
    safe_metadata,
)
from veltravia_engine.contracts import AgentRequest
from veltravia_engine.orchestrator import Orchestrator
from veltravia_engine.providers import OfflineProvider, ProviderUnavailable

MULTI = "research the api, implement it then test it and write the documentation"


def request(**overrides) -> AgentRequest:
    base = {
        "contract_version": "1.0",
        "request_id": "req_activity",
        "owner_ref": "acct_activity",
        "instruction": MULTI,
        "allowed_tools": ("project.read",),
    }
    base.update(overrides)
    return AgentRequest(**base)


def run(instruction: str = MULTI, provider=None) -> object:
    orchestrator = Orchestrator(provider or OfflineProvider())
    return asyncio.run(
        orchestrator.run(
            AgentRequest(
                contract_version="1.0",
                request_id="req_activity",
                owner_ref="acct_activity",
                instruction=instruction,
                allowed_tools=("project.read",),
            )
        )
    )


def test_the_vocabulary_is_closed_and_has_no_duplicates() -> None:
    assert len(ACTIVITY_EVENT_TYPES) == len(set(ACTIVITY_EVENT_TYPES))
    assert "agent.started" in ACTIVITY_EVENT_TYPES
    assert "orchestration.completed" in ACTIVITY_EVENT_TYPES


def test_an_event_outside_the_vocabulary_is_refused() -> None:
    with pytest.raises(ValidationError):
        ActivityEvent(
            event_id="evt_1",
            orchestration_id="orch_1",
            correlation_id="orch_1",
            sequence=1,
            type="agent.did_something_else",
            at="2026-12-25T00:00:00.000Z",
        )


def test_sequence_numbers_are_consecutive_from_one() -> None:
    recorder = ActivityRecorder("orch_seq")
    for _ in range(5):
        recorder.emit("agent.started", task_id="task_1", agent_id="research")
    assert [event.sequence for event in recorder.events()] == [1, 2, 3, 4, 5]


def test_event_ids_are_unique_within_a_run() -> None:
    recorder = ActivityRecorder("orch_ids")
    recorder.emit("agent.started")
    recorder.emit("agent.completed")
    ids = [event.event_id for event in recorder.events()]
    assert len(ids) == len(set(ids))


def test_an_unknown_metadata_key_is_dropped() -> None:
    clean = safe_metadata({"prompt": "the whole user instruction", "agent_id": "research"})
    assert clean == {"agent_id": "research"}


def test_a_credential_is_redacted_whatever_key_it_sits_under() -> None:
    clean = safe_metadata({"model": "sk-abcdefghijklmnop", "provider": "Bearer abcdefghijkl"})
    assert clean == {"model": REDACTED, "provider": REDACTED}


def test_a_long_value_is_truncated_rather_than_stored() -> None:
    assert len(redact_value("x" * 500)) == 200


def test_scalars_survive_redaction_unchanged() -> None:
    assert redact_value(12) == 12
    assert redact_value(True) is True
    assert redact_value(1.5) == 1.5
    assert redact_value(None) is None


def test_a_run_emits_the_lifecycle_in_order() -> None:
    response = run()
    kinds = [event.type for event in response.activity]
    assert kinds[0] == "orchestration.created"
    assert "planning.completed" in kinds
    assert kinds.index("planning.completed") < kinds.index("agent.started")
    # The terminal event is the outcome; unverified results follow it as their own notices.
    assert kinds[-1] in {"orchestration.completed", "orchestration.failed", "result.unverified"}
    assert any(
        kind.startswith("orchestration.") and kind != "orchestration.created" for kind in kinds
    )


def test_every_delegated_task_is_announced_and_started() -> None:
    response = run()
    created = [e.task_id for e in response.activity if e.type == "task.created"]
    started = [e.task_id for e in response.activity if e.type == "agent.started"]
    assert created
    assert set(started) == set(created)


def test_no_prompt_text_reaches_an_event() -> None:
    response = run()
    payload = json.dumps([event.model_dump() for event in response.activity])
    # The instruction is the one string a careless emitter would leak.
    assert MULTI not in payload
    assert "Gather the facts" not in payload


def test_a_provider_failure_is_reported_as_a_code_not_a_message() -> None:
    class Failing(OfflineProvider):
        async def complete(self, request):  # noqa: ANN001, ANN201
            raise ProviderUnavailable("secret internal detail")

    response = run(provider=Failing())
    failures = [e for e in response.activity if e.type == "agent.failed"]
    assert failures
    payload = json.dumps([event.model_dump() for event in failures])
    assert "secret internal detail" not in payload
    assert failures[0].error_code == "PROVIDER_UNAVAILABLE"


def test_a_simple_request_still_records_its_activity() -> None:
    response = run("say hello")
    kinds = [event.type for event in response.activity]
    assert kinds[0] == "orchestration.created"
    assert "planning.completed" in kinds


def test_timers_measure_instead_of_guessing() -> None:
    recorder = ActivityRecorder("orch_timer")
    recorder.start_timer("task_1")
    elapsed = recorder.stop_timer("task_1")
    assert elapsed is not None and elapsed >= 0
    assert recorder.stop_timer("task_1") is None


def test_the_response_carries_activity_alongside_the_old_events() -> None:
    response = run()
    assert response.activity
    assert response.events
