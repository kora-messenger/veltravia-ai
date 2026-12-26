"""Activity contract parity between the Python engine and the TypeScript platform (Step 81).

Two vocabularies describe the same event stream: `engine/src/veltravia_engine/activity.py` and
`agents/core/src/activity.ts`. The parity test here reads the TypeScript file and compares, so a
type added to one side and forgotten on the other fails the suite instead of silently diverging.

The privacy tests are the other half: an event may describe what happened without carrying the
page, the form values, the cookies or the headers that made it happen.
"""

from __future__ import annotations

import re
from pathlib import Path
from typing import get_args

import pytest
from pydantic import ValidationError

from veltravia_engine.activity import (
    ACTIVITY_EVENT_TYPES,
    BROWSER_EVENT_TYPES,
    ActivityEvent,
    ActivityEventType,
)

TS_ACTIVITY = Path(__file__).resolve().parents[2] / "agents" / "core" / "src" / "activity.ts"

BROWSER_TYPES = (
    "browser.session.created",
    "browser.session.closed",
    "browser.navigation.started",
    "browser.navigation.completed",
    "browser.page.inspected",
    "browser.element.clicked",
    "browser.element.typed",
    "browser.form.filled",
    "browser.page.scrolled",
    "browser.screenshot.captured",
    "browser.action.verified",
    "browser.session.paused",
    "browser.session.resumed",
    "browser.file.downloaded",
    "browser.file.uploaded",
    "browser.policy.refused",
    "browser.action.timed_out",
    "browser.action.failed",
)

#: The wire shape TypeScript validates. Renaming a field on one side is a contract break.
CONTRACT_FIELDS = {
    "schema_version",
    "event_id",
    "orchestration_id",
    "correlation_id",
    "sequence",
    "type",
    "at",
    "task_id",
    "agent_id",
    "duration_ms",
    "error_code",
    "metadata",
}


def event(**overrides: object) -> ActivityEvent:
    base: dict[str, object] = {
        "event_id": "evt_1",
        "orchestration_id": "session_1",
        "correlation_id": "req_1",
        "sequence": 1,
        "type": "browser.session.created",
        "at": "2026-12-26T00:00:00Z",
    }
    base.update(overrides)
    return ActivityEvent(**base)  # type: ignore[arg-type]


def ts_list(name: str) -> list[str]:
    """Read one event list out of the TypeScript source, in order."""
    source = TS_ACTIVITY.read_text(encoding="utf-8")
    start = source.index(f"export const {name} = [")
    block = source[start : source.index("] as const", start)]
    return re.findall(r"'([a-z0-9_.]+)'", block)


def test_the_vocabulary_is_the_literal() -> None:
    # The tuple and the Literal are two spellings of one list; a mismatch is a typing bug.
    assert set(ACTIVITY_EVENT_TYPES) == set(get_args(ActivityEventType))
    assert len(ACTIVITY_EVENT_TYPES) == len(set(ACTIVITY_EVENT_TYPES))


@pytest.mark.parametrize("event_type", BROWSER_TYPES)
def test_every_browser_type_is_accepted(event_type: str) -> None:
    assert event(type=event_type).type == event_type


def test_an_unknown_type_is_rejected() -> None:
    with pytest.raises(ValidationError):
        event(type="browser.teleport.completed")


def test_a_type_that_sounds_like_approval_is_rejected() -> None:
    # Approvals share one vocabulary; a browser-prefixed approval would be a second one.
    with pytest.raises(ValidationError):
        event(type="browser.approval.requested")


def test_browser_approvals_use_the_shared_types() -> None:
    for shared in ("approval.requested", "approval.granted", "approval.rejected"):
        assert shared in ACTIVITY_EVENT_TYPES
        assert event(type=shared, metadata={"source": "browser"}).type == shared
    assert not [name for name in ACTIVITY_EVENT_TYPES if name.startswith("browser.approval")]


@pytest.mark.parametrize(
    "existing",
    [
        "orchestration.created",
        "orchestration.completed",
        "agent.started",
        "agent.failed",
        "task.created",
        "verification.completed",
        "credits.reserved",
        "credits.committed",
        "credits.released",
    ],
)
def test_existing_types_still_work(existing: str) -> None:
    assert event(type=existing).type == existing


def test_the_browser_subset_is_the_browser_types() -> None:
    assert set(BROWSER_EVENT_TYPES) == set(BROWSER_TYPES)
    assert all(name.startswith("browser.") for name in BROWSER_EVENT_TYPES)


def test_page_contents_and_credentials_never_reach_serialization() -> None:
    stored = event(
        metadata={
            "host": "example.com",
            "page_html": "<html><body>private</body></html>",
            "page_text": "an account number",
            "password": "hunter2",
            "form_values": {"email": "a@b.c"},
            "cookies": "session=abc",
            "authorization": "Bearer abcdefghij",
            "file_contents": "binary",
            "query": "?token=abcdefghij",
        }
    ).model_dump()
    assert stored["metadata"] == {"host": "example.com"}
    serialized = str(stored)
    for secret in ("private", "hunter2", "a@b.c", "session=abc", "Bearer", "binary", "abcdefghij"):
        assert secret not in serialized


def test_a_credential_shaped_value_under_an_allowed_key_is_redacted() -> None:
    stored = event(metadata={"reason": "Bearer sk-abcdefghijklmnop"}).model_dump()
    assert stored["metadata"]["reason"] == "[redacted]"


def test_serialization_matches_the_typescript_contract() -> None:
    assert set(ActivityEvent.model_fields) == CONTRACT_FIELDS
    dumped = event(metadata={"host": "example.com", "risk": "low"}).model_dump()
    assert dumped["schema_version"] == "1"
    assert dumped["metadata"] == {"host": "example.com", "risk": "low"}
    assert dumped["duration_ms"] is None


def test_the_python_vocabulary_matches_the_typescript_vocabulary() -> None:
    """Drift detection: the two lists are compared as written, including order."""
    assert TS_ACTIVITY.exists(), "the TypeScript activity contract is missing"
    assert list(ACTIVITY_EVENT_TYPES) == ts_list("ACTIVITY_EVENT_TYPES")


def test_the_browser_subsets_match() -> None:
    assert set(BROWSER_EVENT_TYPES) == set(ts_list("BROWSER_ACTIVITY_EVENT_TYPES"))
