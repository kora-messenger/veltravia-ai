"""Structured agent activity events (Step 80).

The orchestrator already records a coarse `OrchestrationEvent`. Monitoring needs more than a
sentence: which agent, which task, how long, which error code, and a correlation id that ties a
whole run together. This module is the event model, the emit helper, and the redaction that runs
before anything leaves the process.

Two rules are enforced here rather than trusted to callers:

* **No secrets and no prompts.** Metadata is a flat map of scalars, keys are allow-listed by
  shape, and every value passes a scrubber. A prompt never enters an event: the orchestrator
  passes lengths and hashes, not text.
* **Monotonic sequence.** Each event carries the sequence number of its position in the run, so
  a consumer can order events without trusting wall clock ties.
"""

from __future__ import annotations

import re
import time
from typing import Any, Final, Literal

from pydantic import BaseModel, ConfigDict, Field, field_validator

ACTIVITY_SCHEMA_VERSION: Final = "1"

#: The closed vocabulary. An event type outside this list is a bug, not a new feature.
ACTIVITY_EVENT_TYPES: Final = (
    "orchestration.created",
    "orchestration.completed",
    "orchestration.failed",
    "orchestration.cancelled",
    "primary.started",
    "planning.started",
    "planning.completed",
    "task.created",
    "agent.selected",
    "delegation.dispatched",
    "agent.started",
    "agent.completed",
    "agent.failed",
    "agent.retried",
    "dependency.waiting",
    "approval.requested",
    "approval.granted",
    "approval.rejected",
    "tool.started",
    "tool.completed",
    "provider.started",
    "provider.completed",
    "verification.started",
    "verification.completed",
    "result.unverified",
    "credits.reserved",
    "credits.committed",
    "credits.released",
    # Browser automation (Step 81). Same vocabulary, not a second stream: a browser run is
    # recorded where an orchestration is, so one activity view can show both.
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

ActivityEventType = Literal[
    "orchestration.created",
    "orchestration.completed",
    "orchestration.failed",
    "orchestration.cancelled",
    "primary.started",
    "planning.started",
    "planning.completed",
    "task.created",
    "agent.selected",
    "delegation.dispatched",
    "agent.started",
    "agent.completed",
    "agent.failed",
    "agent.retried",
    "dependency.waiting",
    "approval.requested",
    "approval.granted",
    "approval.rejected",
    "tool.started",
    "tool.completed",
    "provider.started",
    "provider.completed",
    "verification.started",
    "verification.completed",
    "result.unverified",
    "credits.reserved",
    "credits.committed",
    "credits.released",
    # Browser automation (Step 81). Same vocabulary, not a second stream: a browser run is
    # recorded where an orchestration is, so one activity view can show both.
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
]

#: The browser subset. Kept for the parity test and for callers that need to filter.
BROWSER_EVENT_TYPES: Final = frozenset(
    name for name in ACTIVITY_EVENT_TYPES if name.startswith("browser.")
)

#: Keys that may carry a value. Anything else is dropped, so a caller cannot smuggle a prompt,
#: a token or a document body into an event by inventing a key.
SAFE_METADATA_KEYS: Final = frozenset(
    {
        "agent_id",
        "task_id",
        "task_type",
        "status",
        "attempt",
        "max_attempts",
        "tokens_input",
        "tokens_output",
        "credits",
        "provider",
        "model",
        "operation",
        "tool",
        "duration_ms",
        "error_code",
        "error_category",
        "verified",
        "confidence",
        "task_count",
        "agent_count",
        "concurrency",
        "depth",
        "approval_id",
        "reason",
        "instruction_length",
        "instruction_sha256",
        "queue_wait_ms",
        "source",
        "engine_version",
        "contract_version",
        # Browser metadata (Step 81). A host is not a URL: the path and query are dropped,
        # because a query string is where a token or a search term usually hides.
        "session_id",
        "action",
        "risk",
        "host",
        "scheme",
        "path_length",
        "query_present",
        "http_status",
        "element_role",
        "selector_present",
        "field_count",
        "bytes",
        "content_type",
        "file_extension",
        "viewport_width",
        "viewport_height",
    }
)

#: Values that look like credentials are replaced, whatever key they sit under.
_SECRET_SHAPED: Final = re.compile(
    r"(sk-[A-Za-z0-9]{8,}|gh[pousr]_[A-Za-z0-9]{8,}|Bearer\s+[A-Za-z0-9._-]{8,}"
    r"|api[_-]?key\s*[:=]|password\s*[:=]|-----BEGIN [A-Z ]+-----)",
    re.IGNORECASE,
)

REDACTED: Final = "[redacted]"
_MAX_VALUE_CHARS: Final = 200


class ActivityEvent(BaseModel):
    """One thing that happened during a run. Immutable, ordered, and safe to store."""

    model_config = ConfigDict(frozen=True, extra="forbid")

    schema_version: str = ACTIVITY_SCHEMA_VERSION
    event_id: str = Field(min_length=1, max_length=120)
    orchestration_id: str = Field(min_length=1, max_length=120)
    correlation_id: str = Field(min_length=1, max_length=120)
    sequence: int = Field(ge=1)
    type: ActivityEventType
    at: str
    task_id: str | None = Field(default=None, max_length=120)
    agent_id: str | None = Field(default=None, max_length=120)
    duration_ms: int | None = Field(default=None, ge=0)
    error_code: str | None = Field(default=None, max_length=80)
    metadata: dict[str, Any] = Field(default_factory=dict)

    @field_validator("metadata", mode="before")
    @classmethod
    def _only_safe_metadata(cls, value: Any) -> dict[str, Any]:
        """Redact at construction, not only at the recorder.

        The recorder already filters, but an event built directly (a test, a new caller) must
        not be able to carry page HTML, a form value, a cookie or a header into storage.
        """
        return safe_metadata(value if isinstance(value, dict) else None)


def redact_value(value: Any) -> Any:
    """Reduce one metadata value to something safe: short, scalar, never credential-shaped."""
    if isinstance(value, (bool, int, float)):
        return value
    if value is None:
        return None
    text = str(value)
    if _SECRET_SHAPED.search(text):
        return REDACTED
    return text[:_MAX_VALUE_CHARS]


def safe_metadata(metadata: dict[str, Any] | None) -> dict[str, Any]:
    """Keep allow-listed keys with redacted values. Everything else is dropped."""
    if not metadata:
        return {}
    clean: dict[str, Any] = {}
    for key, value in metadata.items():
        if key not in SAFE_METADATA_KEYS:
            continue
        redacted = redact_value(value)
        if redacted is not None:
            clean[key] = redacted
    return clean


class ActivityRecorder:
    """Collects events for one run and numbers them."""

    def __init__(self, orchestration_id: str, correlation_id: str | None = None) -> None:
        self._orchestration_id = orchestration_id
        self._correlation_id = correlation_id or orchestration_id
        self._events: list[ActivityEvent] = []
        self._started: dict[str, float] = {}

    @property
    def correlation_id(self) -> str:
        return self._correlation_id

    def emit(
        self,
        event_type: ActivityEventType,
        *,
        task_id: str | None = None,
        agent_id: str | None = None,
        duration_ms: int | None = None,
        error_code: str | None = None,
        metadata: dict[str, Any] | None = None,
    ) -> ActivityEvent:
        sequence = len(self._events) + 1
        event = ActivityEvent(
            event_id=f"evt_{self._orchestration_id}_{sequence}",
            orchestration_id=self._orchestration_id,
            correlation_id=self._correlation_id,
            sequence=sequence,
            type=event_type,
            at=_now(),
            task_id=task_id,
            agent_id=agent_id,
            duration_ms=duration_ms,
            error_code=error_code,
            metadata=safe_metadata(metadata),
        )
        self._events.append(event)
        return event

    def start_timer(self, key: str) -> None:
        """Remember when a step began, so its duration is measured rather than estimated."""
        self._started[key] = time.perf_counter()

    def stop_timer(self, key: str) -> int | None:
        started = self._started.pop(key, None)
        if started is None:
            return None
        return int((time.perf_counter() - started) * 1000)

    def events(self) -> tuple[ActivityEvent, ...]:
        return tuple(self._events)


def _now() -> str:
    return (
        time.strftime("%Y-%m-%dT%H:%M:%S", time.gmtime())
        + f".{int(time.time() * 1000) % 1000:03d}Z"
    )
