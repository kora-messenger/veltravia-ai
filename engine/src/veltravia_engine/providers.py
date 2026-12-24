"""Model providers, behind one small interface.

Three things this module refuses to do, because each is how a provider abstraction
quietly becomes a lie: assume every model supports tool calling, assume a key is present,
or assume a failed call produced something. A provider declares its capabilities, selection
filters on the capabilities a task needs, and a failure raises instead of returning prose.

No key is written here. Configuration arrives from the environment through
`ProviderSettings.from_env`, and a provider with no key reports itself unavailable rather
than being used with an empty one.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Mapping
from dataclasses import dataclass, field
from typing import Literal, Protocol

Capability = Literal["tool_calling", "structured_output", "long_context"]


@dataclass(frozen=True)
class ModelSpec:
    provider: str
    model: str
    capabilities: frozenset[Capability]
    max_context_tokens: int
    input_cost_per_1k: float
    output_cost_per_1k: float


@dataclass(frozen=True)
class ProviderSettings:
    """What this deployment actually has, read from the environment."""

    offline_only: bool = True
    openai_base_url: str | None = None
    openai_key: str | None = None
    timeout_seconds: float = 60.0
    max_attempts: int = 2

    @classmethod
    def from_env(cls, env: Mapping[str, str] | None = None) -> ProviderSettings:
        source = os.environ if env is None else env
        key = source.get("VELTRAVIA_ENGINE_PROVIDER_KEY") or None
        base = source.get("VELTRAVIA_ENGINE_PROVIDER_BASE_URL") or None
        offline = (source.get("VELTRAVIA_ENGINE_OFFLINE", "1") or "1").strip() not in {"0", "false"}
        return cls(
            offline_only=offline or key is None or base is None,
            openai_base_url=base,
            openai_key=key,
            timeout_seconds=float(source.get("VELTRAVIA_ENGINE_PROVIDER_TIMEOUT_SECONDS", "60")),
        )


@dataclass(frozen=True)
class CompletionRequest:
    instruction: str
    system: str
    task_type: str
    required_capabilities: frozenset[Capability] = frozenset()
    max_output_tokens: int = 1_000


@dataclass(frozen=True)
class Completion:
    text: str
    provider: str
    model: str
    input_tokens: int
    output_tokens: int
    credits: int
    structured: dict[str, object] = field(default_factory=dict)


class ProviderUnavailable(RuntimeError):
    """No configured provider can serve this request. Never a silent fallback."""


class Provider(Protocol):
    name: str

    def models(self) -> tuple[ModelSpec, ...]: ...

    async def complete(self, request: CompletionRequest) -> Completion: ...


CATALOGUE: tuple[ModelSpec, ...] = (
    ModelSpec(
        provider="offline",
        model="deterministic-v1",
        capabilities=frozenset({"structured_output"}),
        max_context_tokens=32_000,
        input_cost_per_1k=0.0,
        output_cost_per_1k=0.0,
    ),
    ModelSpec(
        provider="openai_compatible",
        model="gpt-4o-mini",
        capabilities=frozenset({"tool_calling", "structured_output"}),
        max_context_tokens=128_000,
        input_cost_per_1k=0.00015,
        output_cost_per_1k=0.0006,
    ),
)


def select_model(
    catalogue: tuple[ModelSpec, ...],
    required: frozenset[Capability],
    minimum_context: int = 0,
) -> ModelSpec:
    """Capability-aware selection, cheapest first.

    Raises rather than choosing a model that cannot do the job: a silent downgrade is how
    an engine ends up reporting tool calls it never made.
    """
    candidates = [
        spec
        for spec in catalogue
        if required.issubset(spec.capabilities) and spec.max_context_tokens >= minimum_context
    ]
    if not candidates:
        raise ProviderUnavailable(
            f"no model provides {sorted(required)} with {minimum_context} context tokens"
        )
    return min(candidates, key=lambda spec: (spec.output_cost_per_1k, spec.input_cost_per_1k))


class OfflineProvider:
    """A deterministic provider for tests and for a deployment with no key.

    It is not a stand-in that pretends to think: it returns a clearly-labelled structured
    completion derived from the instruction, and it says so in the text so no reader can
    mistake it for a model's answer.
    """

    name = "offline"

    def models(self) -> tuple[ModelSpec, ...]:
        return tuple(spec for spec in CATALOGUE if spec.provider == self.name)

    async def complete(self, request: CompletionRequest) -> Completion:
        text = f"[offline] {request.task_type}: {request.instruction.strip()[:280]}"
        return Completion(
            text=text,
            provider=self.name,
            model="deterministic-v1",
            input_tokens=max(1, len(request.system) // 4 + len(request.instruction) // 4),
            output_tokens=max(1, len(text) // 4),
            credits=0,
            structured={"summary": text, "offline": True},
        )


class HttpProvider:
    """An OpenAI-compatible endpoint, with bounded retries and no invented success."""

    name = "openai_compatible"

    def __init__(self, settings: ProviderSettings) -> None:
        if settings.openai_key is None or settings.openai_base_url is None:
            raise ProviderUnavailable("provider base URL and key are both required")
        self._settings = settings

    def models(self) -> tuple[ModelSpec, ...]:
        return tuple(spec for spec in CATALOGUE if spec.provider == self.name)

    async def complete(self, request: CompletionRequest) -> Completion:
        import httpx

        if self._settings.openai_key is None or self._settings.openai_base_url is None:
            raise ProviderUnavailable("provider base URL and key are both required")
        base_url = self._settings.openai_base_url.rstrip("/")
        spec = select_model(self.models(), request.required_capabilities)
        payload = {
            "model": spec.model,
            "messages": [
                {"role": "system", "content": request.system},
                {"role": "user", "content": request.instruction},
            ],
            "max_tokens": request.max_output_tokens,
        }
        last: Exception | None = None
        for attempt in range(self._settings.max_attempts):
            try:
                async with httpx.AsyncClient(timeout=self._settings.timeout_seconds) as client:
                    response = await client.post(
                        f"{base_url}/chat/completions",
                        json=payload,
                        headers={"authorization": f"Bearer {self._settings.openai_key}"},
                    )
                if response.status_code >= 400:
                    raise ProviderUnavailable(
                        f"provider answered {response.status_code}: {response.text[:200]}"
                    )
                body = response.json()
                text = body["choices"][0]["message"]["content"] or ""
                usage = body.get("usage", {})
                input_tokens = int(usage.get("prompt_tokens", 0))
                output_tokens = int(usage.get("completion_tokens", 0))
                credits = round(
                    (input_tokens / 1000) * spec.input_cost_per_1k
                    + (output_tokens / 1000) * spec.output_cost_per_1k,
                    4,
                )
                return Completion(
                    text=text,
                    provider=spec.provider,
                    model=spec.model,
                    input_tokens=input_tokens,
                    output_tokens=output_tokens,
                    credits=max(0, int(credits * 100)),
                    structured={},
                )
            except Exception as error:  # noqa: BLE001 - every failure is retried once, then raised
                last = error
                if attempt + 1 < self._settings.max_attempts:
                    await asyncio.sleep(0.2 * (attempt + 1))
        raise ProviderUnavailable(str(last) if last is not None else "provider failed")


def build_provider(settings: ProviderSettings) -> Provider:
    if settings.offline_only:
        return OfflineProvider()
    return HttpProvider(settings)
