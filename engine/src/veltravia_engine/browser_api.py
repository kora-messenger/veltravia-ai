"""The browser runtime's HTTP surface (Step 81, slice 2).

This module adds routes, not policy. Everything that decides whether an action may happen --
scheme and domain rules, address checks, risk classification, approval binding, session limits --
already lives in `browser.py`, and these routes call it rather than re-implementing it. A second
copy of a security rule is how two answers to the same question start disagreeing.

Two identities are involved and they are not the same thing:

* the **engine token** proves the caller is the Veltravia platform, because only the platform
  holds `VELTRAVIA_ENGINE_TOKEN`. Without it, and when no token is configured, every route here
  refuses.
* the **owner scope** narrows a platform call to one owner. It arrives in
  `x-veltravia-owner-scope`, which the platform sets after it has authenticated the person. The
  engine cannot authenticate an end user and does not pretend to: an owner reference in a request
  body is refused outright, because accepting it would let the caller choose whose sessions it
  sees.

Sessions are keyed by (owner scope, session id), so a second owner asking for a session id that
exists gets a 404 rather than a description of somebody else's browsing.
"""

from __future__ import annotations

import os
import uuid
from collections.abc import Callable
from dataclasses import asdict
from datetime import UTC, datetime, timedelta
from typing import Any

from fastapi import FastAPI, File, Header, HTTPException, Query, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse

from .browser import (
    EXPECTATION_KEYS,
    ActionName,
    ApprovalRegistry,
    BrowserAction,
    BrowserActionResult,
    BrowserError,
    BrowserPolicy,
    BrowserRuntime,
    action_fingerprint,
    classify_risk,
)
from .browser_files import MEDIA_TYPES, SCREENSHOT_MEDIA_TYPE, FilePolicy, FileStore

BROWSER_API_VERSION = "1.0"
OWNER_HEADER = "x-veltravia-owner-scope"

#: Actions a caller may name. Kept here as data so an unknown action is a validation error
#: rather than a traceback from deeper in the runtime.
ACTION_NAMES: tuple[str, ...] = (
    "browser.navigate",
    "browser.page.inspect",
    "browser.element.click",
    "browser.element.type",
    "browser.form.fill",
    "browser.page.scroll",
    "browser.screenshot.capture",
    "browser.action.verify",
    # File transfer (Slice 4A). Staging a file is a separate route; these two act on the page.
    "browser.download",
    "browser.upload",
)

APPROVAL_TTL_SECONDS = 300


def _error(code: str, message: str, status: int) -> HTTPException:
    return HTTPException(status_code=status, detail={"code": code, "message": message})


def _status_for(error: BrowserError) -> int:
    """A stable mapping, so a caller can tell 'not yours' from 'not allowed' from 'bad input'."""
    if error.code in {
        "BROWSER_SESSION_NOT_FOUND",
        # A capture that is not there is a missing resource, not a malformed request.
        "BROWSER_SCREENSHOT_NOT_FOUND",
    }:
        return 404
    if error.code.startswith("BROWSER_APPROVAL"):
        return 409
    if error.code in {"BROWSER_ACTION_LIMIT", "BROWSER_SESSION_PAUSED", "BROWSER_SESSION_CLOSED"}:
        return 409
    return 400


def _result_payload(result: BrowserActionResult) -> dict[str, Any]:
    payload = asdict(result)
    # The runtime speaks snake_case; the platform's contract is camelCase. Renaming here keeps the
    # wire shape stable without a second model of the same result.
    payload["correlationId"] = payload.pop("correlation_id")
    payload["errorCode"] = payload.pop("error_code")
    payload["durationMs"] = payload.pop("duration_ms")
    return payload


def _action_from(body: dict[str, Any], session_id: str) -> BrowserAction:
    action = body.get("action")
    if not isinstance(action, str) or action not in ACTION_NAMES:
        raise _error(
            "BROWSER_ACTION_UNKNOWN",
            f"action must be one of: {', '.join(ACTION_NAMES)}",
            422,
        )
    fields = body.get("fields") or {}
    if not isinstance(fields, dict) or any(
        not isinstance(key, str) or not isinstance(value, str) for key, value in fields.items()
    ):
        raise _error("BROWSER_ACTION_INVALID", "fields must be a map of strings", 422)
    expect = body.get("expect") or {}
    if not isinstance(expect, dict) or any(
        not isinstance(key, str) or not isinstance(value, str) for key, value in expect.items()
    ):
        raise _error("BROWSER_ACTION_INVALID", "expect must be a map of strings", 422)
    unsupported = sorted(set(expect) - EXPECTATION_KEYS)
    if unsupported:
        raise _error(
            "BROWSER_EXPECT_UNSUPPORTED",
            "these expectations are not supported: "
            + ", ".join(unsupported)
            + "; supported: "
            + ", ".join(sorted(EXPECTATION_KEYS)),
            422,
        )
    if any(value.strip() == "" for value in expect.values()):
        raise _error("BROWSER_EXPECT_INVALID", "an expectation cannot be empty", 422)
    correlation_id = body.get("correlationId")
    return BrowserAction(
        action=action,  # type: ignore[arg-type]
        correlation_id=correlation_id
        if isinstance(correlation_id, str) and correlation_id
        else str(uuid.uuid4()),
        session_id=session_id,
        target=body.get("target") if isinstance(body.get("target"), str) else None,
        text=body.get("text") if isinstance(body.get("text"), str) else None,
        url=body.get("url") if isinstance(body.get("url"), str) else None,
        fields={str(key): str(value) for key, value in fields.items()},
        selector=body.get("selector") if isinstance(body.get("selector"), str) else None,
        file_id=body.get("fileId") if isinstance(body.get("fileId"), str) else None,
        submits=body.get("submits") is True,
        personal_data=body.get("personalData") is True,
        expect={str(key): str(value) for key, value in expect.items()},
    )


def _policy_from(body: dict[str, Any]) -> BrowserPolicy:
    domains = body.get("allowedDomains")
    if not isinstance(domains, list) or not domains or any(not isinstance(d, str) for d in domains):
        raise _error(
            "BROWSER_POLICY_INVALID",
            "allowedDomains must be a non-empty list of host names; a session with no allowlist "
            "would be a browser with no rules",
            422,
        )
    denied = body.get("deniedDomains") or []
    if not isinstance(denied, list) or any(not isinstance(d, str) for d in denied):
        raise _error("BROWSER_POLICY_INVALID", "deniedDomains must be a list of host names", 422)
    return BrowserPolicy(
        allowed_domains=tuple(domains),
        denied_domains=tuple(denied),
        allow_private_network=body.get("allowPrivateNetwork") is True,
    )


class BrowserApi:
    """Holds the runtime and the approvals for the life of the process.

    The runtime starts on first use, because launching a browser at import time would make an
    engine that has never been asked to browse carry the cost of one.
    """

    def __init__(
        self, *, executable_path: str | None = None, files: FileStore | None = None
    ) -> None:
        self._runtime = BrowserRuntime(executable_path=executable_path, files=files)
        self._started = False
        self._approvals = ApprovalRegistry(ttl_seconds=APPROVAL_TTL_SECONDS)
        #: Pending requests, so the owner can see what is waiting before deciding. The approval
        #: registry only holds granted bindings, which is the right place for the decision and the
        #: wrong place for the question.
        self._pending: dict[str, dict[str, Any]] = {}

    async def runtime(self) -> BrowserRuntime:
        if not self._started:
            await self._runtime.start()
            self._started = True
        return self._runtime

    async def stop(self) -> None:
        if self._started:
            await self._runtime.stop()
            self._started = False

    def request_approval(
        self, *, owner_ref: str, session_id: str, action: BrowserAction
    ) -> dict[str, Any]:
        risk = classify_risk(
            action.action, submits=action.submits, personal_data=action.personal_data
        )
        if risk not in {"high", "critical"}:
            raise _error(
                "BROWSER_APPROVAL_NOT_REQUIRED",
                f"{action.action} is {risk} risk and needs no approval",
                422,
            )
        approval_id = f"apr_{uuid.uuid4().hex[:16]}"
        expires_at = datetime.now(UTC) + timedelta(seconds=APPROVAL_TTL_SECONDS)
        self._pending[approval_id] = {
            "approvalId": approval_id,
            "ownerRef": owner_ref,
            "sessionId": session_id,
            "action": action.action,
            "fingerprint": action_fingerprint(action),
            "risk": risk,
            "status": "pending",
            "requestedAt": datetime.now(UTC).isoformat(),
            # The whole action is kept, so the grant binds the same fingerprint the caller will
            # present. A binding made from a stripped-down copy would never match.
            "actionPayload": asdict(action),
            "expiresAt": expires_at.isoformat(),
        }
        return self._pending[approval_id]

    def decide(
        self, *, owner_ref: str, approval_id: str, decision: str, actor: str
    ) -> dict[str, Any]:
        pending = self._pending.get(approval_id)
        if pending is None or pending["ownerRef"] != owner_ref:
            raise _error("BROWSER_APPROVAL_NOT_FOUND", "no such approval for this owner", 404)
        if pending["status"] != "pending":
            raise _error("BROWSER_APPROVAL_SPENT", "this approval has already been decided", 409)
        if datetime.fromisoformat(pending["expiresAt"]) <= datetime.now(UTC):
            pending["status"] = "expired"
            raise _error("BROWSER_APPROVAL_EXPIRED", "this approval has expired", 409)
        if decision == "reject":
            pending["status"] = "rejected"
            return pending
        if decision != "approve":
            raise _error("BROWSER_APPROVAL_INVALID", "decision must be approve or reject", 422)
        # The binding is created by the registry, which is also what refuses a non-owner actor.
        stored = pending["actionPayload"]
        action = BrowserAction(
            action=stored["action"],
            correlation_id=approval_id,
            session_id=stored["session_id"],
            target=stored["target"],
            text=stored["text"],
            url=stored["url"],
            fields=dict(stored["fields"]),
            selector=stored["selector"],
            bytes_path=stored["bytes_path"],
            file_id=stored["file_id"],
            submits=stored["submits"],
            personal_data=stored["personal_data"],
            expect=dict(stored["expect"]),
        )
        try:
            binding = self._approvals.grant(
                approval_id=approval_id,
                owner_ref=owner_ref,
                action=action,
                risk=pending["risk"],
                actor=actor,
            )
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error
        pending["status"] = "approved"
        pending["expiresAt"] = binding.expires_at.isoformat()
        return pending

    def pending(self, *, owner_ref: str, session_id: str | None = None) -> list[dict[str, Any]]:
        return [
            entry
            for entry in self._pending.values()
            if entry["ownerRef"] == owner_ref
            and (session_id is None or entry["sessionId"] == session_id)
        ]

    @property
    def approvals(self) -> ApprovalRegistry:
        return self._approvals


def register_browser_routes(
    app: FastAPI,
    *,
    require_token: Callable[..., None],
    api: BrowserApi | None = None,
) -> BrowserApi:
    """Attach the browser routes to an existing app, reusing its token gate."""
    browser_api = api or BrowserApi(
        executable_path=os.environ.get("VELTRAVIA_BROWSER_CHROME"),
        files=FileStore(
            os.environ.get("VELTRAVIA_BROWSER_FILES_DIR")
            or os.path.join(os.path.dirname(os.path.abspath(__file__)), ".browser-files"),
            FilePolicy(
                max_bytes=int(os.environ.get("VELTRAVIA_BROWSER_MAX_FILE_BYTES") or 8 * 1024 * 1024)
            ),
        ),
    )
    app.state.browser = browser_api

    def owner_scope(owner_scope_header: str | None, body: dict[str, Any] | None = None) -> str:
        if body is not None and ("ownerRef" in body or "owner_ref" in body):
            raise _error(
                "BROWSER_OWNER_FROM_BODY",
                "the owner is taken from the authenticated platform scope, never from the body",
                400,
            )
        if not owner_scope_header or not owner_scope_header.strip():
            raise _error(
                "BROWSER_OWNER_SCOPE_REQUIRED",
                "this route needs the platform's owner scope header; the engine cannot identify "
                "an end user on its own",
                403,
            )
        return owner_scope_header.strip()

    async def body_of(request: Request) -> dict[str, Any]:
        try:
            payload = await request.json()
        except Exception as error:  # noqa: BLE001 - a body that is not JSON is a client mistake
            raise _error("BROWSER_BODY_INVALID", "the body must be JSON", 422) from error
        if not isinstance(payload, dict):
            raise _error("BROWSER_BODY_INVALID", "the body must be a JSON object", 422)
        return payload

    def session_of(payload: dict[str, Any]) -> dict[str, Any]:
        """The public shape of a session. Deliberately narrow: no cookies, no storage state."""
        return {
            "sessionId": payload.get("session_id"),
            "status": payload.get("status"),
            "url": payload.get("url"),
            "title": payload.get("title"),
            "actions": payload.get("actions"),
            "maxActions": payload.get("max_actions"),
            "paused": payload.get("paused", False),
            "closed": payload.get("closed", False),
            "createdAt": payload.get("created_at"),
            "allowedDomains": payload.get("allowed_domains", []),
        }

    @app.get("/v1/browser/contract")
    async def browser_contract() -> JSONResponse:
        return JSONResponse(
            {
                "version": BROWSER_API_VERSION,
                "actions": list(ACTION_NAMES),
                "approvalTtlSeconds": APPROVAL_TTL_SECONDS,
                "ownerScopeHeader": OWNER_HEADER,
            }
        )

    @app.post("/v1/browser/sessions")
    async def create_session(
        request: Request,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        body = await body_of(request)
        owner_ref = owner_scope(owner_scope_header, body)
        policy = _policy_from(body)
        runtime = await browser_api.runtime()
        try:
            described = await runtime.create_session(
                owner_ref=owner_ref,
                session_id=f"brs_{uuid.uuid4().hex[:16]}",
                policy=policy,
            )
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error
        return JSONResponse({"session": session_of(described)})

    @app.get("/v1/browser/sessions")
    async def list_sessions(
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header)
        runtime = await browser_api.runtime()
        return JSONResponse({"sessions": [session_of(entry) for entry in runtime.list(owner_ref)]})

    @app.get("/v1/browser/sessions/{session_id}")
    async def describe_session(
        session_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header)
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            return JSONResponse({"session": session_of(runtime.describe(owner_ref, session_id))})
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    @app.post("/v1/browser/sessions/{session_id}/actions")
    async def run_action(
        session_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        body = await body_of(request)
        owner_ref = owner_scope(owner_scope_header, body)
        action = _action_from(body, session_id)
        approval_id = body.get("approvalId")
        runtime = await owned_runtime(owner_ref, session_id)
        result = await runtime.execute(
            owner_ref=owner_ref,
            action=action,
            approvals=browser_api.approvals,
            approval_id=approval_id if isinstance(approval_id, str) else None,
        )
        return JSONResponse({"result": _result_payload(result)})

    @app.post("/v1/browser/sessions/{session_id}/approvals")
    async def request_approval(
        session_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        body = await body_of(request)
        owner_ref = owner_scope(owner_scope_header, body)
        await owned_runtime(owner_ref, session_id)
        action = _action_from(body, session_id)
        pending = browser_api.request_approval(
            owner_ref=owner_ref, session_id=session_id, action=action
        )
        return JSONResponse({"approval": pending})

    @app.get("/v1/browser/sessions/{session_id}/approvals")
    async def list_approvals(
        session_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header)
        return JSONResponse(
            {"approvals": browser_api.pending(owner_ref=owner_ref, session_id=session_id)}
        )

    @app.post("/v1/browser/sessions/{session_id}/approvals/{approval_id}")
    async def decide_approval(
        session_id: str,
        approval_id: str,
        request: Request,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        body = await body_of(request)
        owner_ref = owner_scope(owner_scope_header, body)
        decision = body.get("decision")
        if decision not in {"approve", "reject"}:
            raise _error("BROWSER_APPROVAL_INVALID", "decision must be approve or reject", 422)
        actor = body.get("actor")
        # Only an owner decision grants an action. A page or a sub-agent has no way to claim this.
        return JSONResponse(
            {
                "approval": browser_api.decide(
                    owner_ref=owner_ref,
                    approval_id=approval_id,
                    decision=str(decision),
                    actor=actor if isinstance(actor, str) else "agent",
                )
            }
        )

    @app.post("/v1/browser/sessions/{session_id}/pause")
    async def pause_session(
        session_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header)
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            return JSONResponse({"session": session_of(runtime.pause(owner_ref, session_id))})
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    @app.post("/v1/browser/sessions/{session_id}/resume")
    async def resume_session(
        session_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header)
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            return JSONResponse({"session": session_of(runtime.resume(owner_ref, session_id))})
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    @app.delete("/v1/browser/sessions/{session_id}")
    async def close_session(
        session_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header)
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            closed = session_of(await runtime.close(owner_ref, session_id))
            # The runtime reports the session it just closed; the API states the outcome.
            return JSONResponse({"session": {**closed, "closed": True, "status": "closed"}})
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    # --- file transfer -------------------------------------------------------------------

    async def owned_runtime(owner_ref: str, session_id: str) -> BrowserRuntime:
        """The runtime, only after proving this owner owns this session."""
        runtime = await browser_api.runtime()
        try:
            runtime.describe(owner_ref, session_id)
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error
        return runtime

    @app.get("/v1/browser/sessions/{session_id}/files")
    async def list_files(
        session_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header, {})
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            store = runtime.files()
            return JSONResponse(
                {"files": store.list_files(owner_ref=owner_ref, session_id=session_id)}
            )
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    def file_metadata(
        store: FileStore, owner_ref: str, session_id: str, file_id: str
    ) -> dict[str, Any]:
        path, direction = store.resolve(owner_ref=owner_ref, session_id=session_id, file_id=file_id)
        extension = path.suffix.lstrip(".").lower()
        return {
            "fileId": file_id,
            "direction": direction,
            "bytes": path.stat().st_size,
            "extension": extension,
            "mediaType": MEDIA_TYPES.get(extension, "application/octet-stream"),
            "name": f"{file_id}.{extension}",
        }

    @app.get("/v1/browser/sessions/{session_id}/files/{file_id}/metadata")
    async def file_metadata_route(
        session_id: str,
        file_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header, {})
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            return JSONResponse(
                {"file": file_metadata(runtime.files(), owner_ref, session_id, file_id)}
            )
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    @app.get("/v1/browser/sessions/{session_id}/files/{file_id}")
    async def download_file(
        session_id: str,
        file_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> FileResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header, {})
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            store = runtime.files()
            metadata = file_metadata(store, owner_ref, session_id, file_id)
            path, _ = store.resolve(owner_ref=owner_ref, session_id=session_id, file_id=file_id)
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error
        # The media type is the server's, taken from the stored extension; the filename is the
        # server's id. Neither is influenced by the page that produced the bytes.
        return FileResponse(
            path,
            media_type=metadata["mediaType"],
            filename=metadata["name"],
            headers={"x-veltravia-file-id": file_id, "cache-control": "no-store"},
        )

    @app.get("/v1/browser/sessions/{session_id}/screenshots/{screenshot_id}")
    async def download_screenshot(
        session_id: str,
        screenshot_id: str,
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> FileResponse:
        """The captured image itself, for the owner of this session and nobody else."""
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header, {})
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            path = runtime.files().resolve_screenshot(
                owner_ref=owner_ref, session_id=session_id, screenshot_id=screenshot_id
            )
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error
        return FileResponse(
            path,
            media_type=SCREENSHOT_MEDIA_TYPE,
            filename=f"{screenshot_id}.png",
            headers={
                "x-veltravia-screenshot-id": screenshot_id,
                "cache-control": "private, no-store",
                "x-content-type-options": "nosniff",
            },
        )

    @app.post("/v1/browser/sessions/{session_id}/files")
    async def upload_file(
        session_id: str,
        file: UploadFile = File(...),
        authorization: str | None = Header(default=None),
        owner_scope_header: str | None = Header(default=None, alias=OWNER_HEADER),
    ) -> JSONResponse:
        require_token(authorization)
        owner_ref = owner_scope(owner_scope_header, {})
        runtime = await owned_runtime(owner_ref, session_id)
        try:
            store = runtime.files()
            # Read one byte past the limit so an oversized file is refused before it is stored.
            limit = store.policy.max_bytes
            data = await file.read(limit + 1)
            if len(data) > limit:
                raise BrowserError(
                    "BROWSER_FILE_TOO_LARGE",
                    f"the file is larger than the {limit} byte limit",
                )
            stored = store.store_upload(
                owner_ref=owner_ref,
                session_id=session_id,
                filename=file.filename or "upload.bin",
                data=data,
            )
            return JSONResponse({"file": {**stored, "direction": "upload"}})
        except BrowserError as error:
            raise _error(error.code, error.message, _status_for(error)) from error

    return browser_api


__all__ = [
    "ACTION_NAMES",
    "APPROVAL_TTL_SECONDS",
    "BROWSER_API_VERSION",
    "OWNER_HEADER",
    "BrowserApi",
    "register_browser_routes",
]

#: Unused import guard: `ActionName` and `Query` are re-exported for the typing of helpers above.
_ = (ActionName, Query)
