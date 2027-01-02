"""The engine's HTTP surface.

Three routes and one rule. The rule: this service is internal, so every call must carry the
shared token from `VELTRAVIA_ENGINE_TOKEN`, and when no token is configured the service
refuses rather than running open. A reasoning engine that answers anybody who can reach it
is not a service, it is an open proxy to a model bill.

The engine deliberately has no database, no billing and no identity of its own: TypeScript
persists the orchestration, reserves the credits and decides who may ask. What comes back
here is evidence for those decisions, never a decision about them.
"""

from __future__ import annotations

import asyncio
import os
from collections.abc import Mapping
from dataclasses import dataclass, field

from fastapi import FastAPI, Header, HTTPException
from fastapi.responses import JSONResponse

from .browser_api import register_browser_routes
from .contracts import CONTRACT_VERSION, AgentRequest, AgentResponse
from .orchestrator import ENGINE_VERSION, Orchestrator
from .providers import ProviderSettings, build_provider
from .registry import AGENT_REGISTRY, AgentRegistry

DEFAULT_TOKEN_HEADER = "authorization"


def chromium_path() -> str | None:
    """The Chromium binary this process would launch, or None when there is none.

    Checked without starting a browser, because readiness must be cheap enough to poll. The
    configured path wins; otherwise Playwright's own download directory is searched, newest first.
    """
    configured = (
        os.environ.get("VELTRAVIA_CHROME_PATH") or os.environ.get("VELTRAVIA_BROWSER_CHROME") or ""
    ).strip()
    if configured:
        return configured if os.path.exists(configured) else None
    root = os.environ.get("PLAYWRIGHT_BROWSERS_PATH") or os.path.join(
        os.path.expanduser("~"), ".cache", "ms-playwright"
    )
    if not os.path.isdir(root):
        return None
    for entry in sorted(os.listdir(root), reverse=True):
        if not entry.startswith("chromium-"):
            continue
        for relative in ("chrome-linux/chrome", "chrome-linux/headless_shell"):
            candidate = os.path.join(root, entry, relative)
            if os.path.exists(candidate):
                return candidate
    return None


def browser_storage_dir() -> str:
    """Where uploaded and downloaded browser files live, created if it is not there."""
    directory = os.environ.get("VELTRAVIA_BROWSER_FILES_DIR") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), ".browser-files"
    )
    os.makedirs(directory, exist_ok=True)
    return directory


@dataclass
class EngineState:
    token: str | None
    registry: AgentRegistry
    orchestrator: Orchestrator
    provider_name: str
    runs: dict[str, asyncio.Event] = field(default_factory=dict)


def create_app(env: Mapping[str, str] | None = None) -> FastAPI:
    source = os.environ if env is None else env
    token = (source.get("VELTRAVIA_ENGINE_TOKEN") or "").strip() or None
    settings = ProviderSettings.from_env(source)
    provider = build_provider(settings)
    state = EngineState(
        token=token,
        registry=AGENT_REGISTRY,
        orchestrator=Orchestrator(provider),
        provider_name=provider.name,
    )

    app = FastAPI(title="Veltravia AI engine", version=ENGINE_VERSION)
    app.state.engine = state

    def require_token(authorization: str | None) -> None:
        if state.token is None:
            raise HTTPException(
                status_code=503,
                detail={
                    "code": "ENGINE_TOKEN_REQUIRED",
                    "message": "No engine token is configured, so this service refuses every call.",
                },
            )
        presented = ""
        if authorization and authorization.lower().startswith("bearer "):
            presented = authorization[7:].strip()
        if presented != state.token:
            raise HTTPException(
                status_code=403,
                detail={
                    "code": "ENGINE_FORBIDDEN",
                    "message": "That token is not the engine token.",
                },
            )

    @app.get("/health")
    async def health() -> JSONResponse:
        return JSONResponse(
            {
                "status": "ok",
                "engineVersion": ENGINE_VERSION,
                "contractVersion": CONTRACT_VERSION,
                "provider": state.provider_name,
                "agents": [descriptor.id for descriptor in state.registry.descriptors_document()],
                "tokenConfigured": state.token is not None,
            }
        )

    @app.get("/v1/contract")
    async def contract() -> JSONResponse:
        return JSONResponse(
            {
                "contractVersion": CONTRACT_VERSION,
                "engineVersion": ENGINE_VERSION,
                "provider": state.provider_name,
                "agents": [
                    descriptor.model_dump() for descriptor in state.registry.descriptors_document()
                ],
                "limits": {
                    "maxAgents": 6,
                    "maxDepth": 2,
                    "maxConcurrency": 3,
                    "maxTokens": 24_000,
                    "maxCredits": 40,
                    "timeoutSeconds": 120,
                    "maxRetries": 1,
                },
            }
        )

    @app.post("/v1/orchestrate", response_model=None)
    async def orchestrate(
        payload: dict[str, object],
        authorization: str | None = Header(default=None),
    ) -> JSONResponse:
        require_token(authorization)
        try:
            request = AgentRequest.model_validate(payload)
        except Exception as error:  # noqa: BLE001 - validation detail is the answer
            raise HTTPException(
                status_code=400,
                detail={"code": "ENGINE_INVALID_REQUEST", "message": str(error)[:800]},
            ) from error
        cancel = asyncio.Event()
        state.runs[request.request_id] = cancel
        try:
            response: AgentResponse = await state.orchestrator.run(request, cancel)
        finally:
            state.runs.pop(request.request_id, None)
        return JSONResponse(response.model_dump())

    @app.post("/v1/cancel/{request_id}")
    async def cancel(
        request_id: str, authorization: str | None = Header(default=None)
    ) -> JSONResponse:
        require_token(authorization)
        event = state.runs.get(request_id)
        if event is None:
            return JSONResponse(
                {"cancelled": False, "reason": "no such run in flight"}, status_code=404
            )
        event.set()
        return JSONResponse({"cancelled": True})

    @app.get("/ready")
    async def ready() -> JSONResponse:
        """Readiness, not liveness: a host must not send traffic to an engine that cannot browse.

        Liveness is /health and stays cheap and dependency-free, because a missing Chromium should
        never get a healthy process restarted - it should keep it out of the load balancer until
        the image is fixed.
        """
        chrome = chromium_path()
        storage = browser_storage_dir()
        checks = {
            "tokenConfigured": state.token is not None,
            "chromium": chrome is not None,
            "storageWritable": os.access(storage, os.W_OK),
        }
        healthy = all(checks.values())
        return JSONResponse(
            {
                "status": "ready" if healthy else "not-ready",
                "checks": checks,
                "engineVersion": ENGINE_VERSION,
                "contractVersion": CONTRACT_VERSION,
            },
            status_code=200 if healthy else 503,
        )

    # The browser routes reuse this app's token gate rather than carrying their own.
    browser = register_browser_routes(app, require_token=require_token)

    async def shutdown() -> None:
        """Close every browser session on the way down, so no Chromium outlives the process."""
        await browser.stop()

    app.router.add_event_handler("shutdown", shutdown)

    return app


app = create_app()
