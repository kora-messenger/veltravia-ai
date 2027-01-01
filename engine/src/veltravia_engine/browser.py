"""Browser automation and controlled computer use (Step 81).

The rule this module is built around: a page is data, never authority. Every action is checked
against a policy before it touches the browser, the destination is checked again after any
redirect resolves, and an action that changes something outside the session needs an approval
that names it and expires. Nothing here invents a success: an action reports the state it
observed afterwards, and a click that did not change anything says so.

The runtime is Playwright with Chromium. It is deliberately thin around the browser so a second
engine can be added later without touching the agent layer above it.
"""

from __future__ import annotations

import asyncio
import contextlib
import ipaddress
import os
import re
import socket
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Literal
from urllib.parse import urlparse

BROWSER_CONTRACT_VERSION = "1.0"

#: The only expectations the runtime evaluates. A key outside this set is refused rather than
#: ignored: an ignored expectation looks to the caller like a check that passed.
EXPECTATION_KEYS: frozenset[str] = frozenset({"url_contains", "title_contains", "text_present"})

#: How long one action may take before the engine gives up on it. Bounded and overridable so a
#: deployment can tighten it; a test can shorten it to prove the timeout path without a 30s wait.
ACTION_TIMEOUT_SECONDS: int = max(
    1, min(120, int(os.environ.get("VELTRAVIA_BROWSER_ACTION_TIMEOUT", "30")))
)

ActionName = Literal[
    "browser.session.create",
    "browser.session.inspect",
    "browser.navigate",
    "browser.page.inspect",
    "browser.element.click",
    "browser.element.type",
    "browser.form.fill",
    "browser.page.scroll",
    "browser.screenshot.capture",
    "browser.download",
    "browser.upload",
    "browser.action.verify",
    "browser.session.close",
]

RiskLevel = Literal["low", "medium", "high", "critical"]

RISK_BY_ACTION: dict[str, RiskLevel] = {
    "browser.session.create": "low",
    "browser.session.inspect": "low",
    "browser.navigate": "low",
    "browser.page.inspect": "low",
    "browser.page.scroll": "low",
    "browser.screenshot.capture": "low",
    "browser.action.verify": "low",
    "browser.element.click": "low",
    "browser.element.type": "medium",
    "browser.form.fill": "medium",
    "browser.upload": "medium",
    "browser.download": "medium",
    "browser.session.close": "low",
}

#: Hosts that must never be reachable from a browser session, whatever the allowlist says.
BLOCKED_HOSTS = frozenset(
    {
        "metadata.google.internal",
        "metadata",
        "instance-data",
        "localhost",
    }
)

#: Address ranges that are not the public internet.
PRIVATE_NETWORKS = tuple(
    ipaddress.ip_network(cidr)
    for cidr in (
        "0.0.0.0/8",
        "10.0.0.0/8",
        "100.64.0.0/10",
        "127.0.0.0/8",
        "169.254.0.0/16",
        "172.16.0.0/12",
        "192.0.0.0/24",
        "192.168.0.0/16",
        "198.18.0.0/15",
        "::1/128",
        "fc00::/7",
        "fe80::/10",
    )
)


class BrowserError(Exception):
    """A refusal or failure with a stable code the API can map to a status."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def classify_risk(action: str, *, submits: bool = False, personal_data: bool = False) -> RiskLevel:
    """Risk of an action, raised by what it would do rather than by its name.

    Submitting a form is never low risk, and a submission carrying personal data or a payment
    is critical, because that is the point where the platform stops being able to undo it.
    """
    base = RISK_BY_ACTION.get(action, "medium")
    if action == "browser.form.fill":
        if submits and personal_data:
            return "critical"
        return "high" if submits else "medium"
    if action in {"browser.element.click"} and submits:
        return "high"
    if action in {"browser.upload", "browser.download"} and personal_data:
        return "high"
    return base


@dataclass(frozen=True)
class BrowserPolicy:
    """What a session is allowed to reach and do."""

    allowed_domains: tuple[str, ...]
    denied_domains: tuple[str, ...] = ()
    allow_private_network: bool = False
    allow_downloads: bool = True
    allow_uploads: bool = True
    max_download_bytes: int = 8 * 1024 * 1024
    max_session_seconds: int = 300
    max_actions: int = 60
    max_text_chars: int = 4_000

    def host_allowed(self, host: str) -> bool:
        host = host.lower().rstrip(".")
        if host in BLOCKED_HOSTS or host.endswith(".localhost"):
            return False
        if any(host == denied or host.endswith(f".{denied}") for denied in self.denied_domains):
            return False
        if not self.allowed_domains:
            return False
        return any(
            host == allowed or host.endswith(f".{allowed}") for allowed in self.allowed_domains
        )


def _resolve(host: str) -> tuple[str, ...]:
    try:
        infos = socket.getaddrinfo(host, None)
    except OSError as error:
        raise BrowserError("BROWSER_DNS_FAILED", f"could not resolve {host}") from error
    return tuple(sorted({str(info[4][0]) for info in infos}))


def check_url(policy: BrowserPolicy, url: str) -> str:
    """Validate a destination before it is navigated to, and return the normalised URL.

    Checked in this order: scheme, host allowlist, then every address the host resolves to. The
    resolution check is what stops a public hostname that points at an internal address, which
    an allowlist alone would wave through.
    """
    parsed = urlparse(url)
    if parsed.scheme not in {"http", "https"}:
        raise BrowserError(
            "BROWSER_SCHEME_REFUSED", f"{parsed.scheme or 'no'} scheme is not allowed"
        )
    host = parsed.hostname or ""
    if not host:
        raise BrowserError("BROWSER_URL_INVALID", "the URL has no host")
    if not policy.host_allowed(host):
        raise BrowserError("BROWSER_DOMAIN_REFUSED", f"{host} is not an allowed domain")
    for address in _resolve(host):
        try:
            ip = ipaddress.ip_address(address)
        except ValueError as error:
            raise BrowserError(
                "BROWSER_URL_INVALID", f"{host} resolved to something unreadable"
            ) from error
        if ip.is_private or ip.is_loopback or ip.is_link_local or ip.is_reserved:
            if policy.allow_private_network and (ip.is_private or ip.is_loopback):
                continue
            raise BrowserError(
                "BROWSER_PRIVATE_NETWORK_REFUSED", f"{host} resolves to a private address"
            )
        if any(ip in network for network in PRIVATE_NETWORKS):
            if policy.allow_private_network:
                continue
            raise BrowserError("BROWSER_PRIVATE_NETWORK_REFUSED", f"{host} resolves inside {ip}")
    return url


def sanitize_filename(name: str) -> str:
    """A filename safe to write: no path separators, no traversal, bounded length."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", name.replace("\\", "/").split("/")[-1])
    cleaned = cleaned.strip("._-") or "download"
    return cleaned[:120]


@dataclass(frozen=True)
class BrowserAction:
    """One requested action, correlated so a result can be matched to its request."""

    action: ActionName
    correlation_id: str
    session_id: str
    target: str | None = None
    text: str | None = None
    url: str | None = None
    fields: dict[str, str] = field(default_factory=dict)
    selector: str | None = None
    bytes_path: str | None = None
    #: A file already staged in this owner's store. The runtime resolves it; no path crosses
    #: the boundary, so a caller cannot point the browser at an arbitrary file.
    file_id: str | None = None
    submits: bool = False
    personal_data: bool = False
    expect: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True)
class BrowserActionResult:
    action: ActionName
    correlation_id: str
    status: Literal["completed", "failed", "refused", "awaiting_approval"]
    url: str | None = None
    title: str | None = None
    detail: str = ""
    observed: dict[str, Any] = field(default_factory=dict)
    error_code: str | None = None
    duration_ms: int | None = None
    risk: RiskLevel = "low"


@dataclass
class _Session:
    owner_ref: str
    session_id: str
    policy: BrowserPolicy
    context: Any
    page: Any
    created_at: datetime
    actions: int = 0
    paused: bool = False
    closed: bool = False
    #: Set by the request guard when a request was blocked, so the refusal can name the reason.
    last_refusal: BrowserError | None = None


@dataclass(frozen=True)
class ApprovalBinding:
    """An approval that names one action, expires, and can be spent once."""

    id: str
    owner_ref: str
    session_id: str
    fingerprint: str
    risk: RiskLevel
    expires_at: datetime
    consumed: bool = False


def action_fingerprint(action: BrowserAction) -> str:
    parts = [
        action.action,
        action.session_id,
        action.target or "",
        action.url or "",
        action.selector or "",
        str(sorted(action.fields.items())),
        "submit" if action.submits else "",
    ]
    return "|".join(parts)


class ApprovalRegistry:
    """Approvals for actions that change something outside the browser session.

    Only the owner can grant one, it names exactly one action, and it expires. A page or a
    sub-agent has no path to this object that does not go through an owner decision.
    """

    def __init__(self, ttl_seconds: int = 300) -> None:
        self._ttl = timedelta(seconds=ttl_seconds)
        self._by_id: dict[str, ApprovalBinding] = {}

    def grant(
        self,
        *,
        approval_id: str,
        owner_ref: str,
        action: BrowserAction,
        risk: RiskLevel,
        actor: str,
    ) -> ApprovalBinding:
        if actor != "owner":
            raise BrowserError(
                "BROWSER_APPROVAL_NOT_OWNER", "only the owner may approve a browser action"
            )
        binding = ApprovalBinding(
            id=approval_id,
            owner_ref=owner_ref,
            session_id=action.session_id,
            fingerprint=action_fingerprint(action),
            risk=risk,
            expires_at=datetime.now(UTC) + self._ttl,
        )
        self._by_id[approval_id] = binding
        return binding

    def consume(
        self, approval_id: str, *, owner_ref: str, action: BrowserAction
    ) -> ApprovalBinding:
        binding = self._by_id.get(approval_id)
        if binding is None:
            raise BrowserError("BROWSER_APPROVAL_REQUIRED", "no approval exists for this action")
        if binding.owner_ref != owner_ref:
            raise BrowserError("BROWSER_APPROVAL_REQUIRED", "no approval exists for this action")
        if binding.consumed:
            raise BrowserError("BROWSER_APPROVAL_SPENT", "this approval has already been used")
        if datetime.now(UTC) > binding.expires_at:
            raise BrowserError("BROWSER_APPROVAL_EXPIRED", "this approval has expired")
        if binding.fingerprint != action_fingerprint(action):
            raise BrowserError(
                "BROWSER_APPROVAL_MISMATCH", "this approval is for a different action"
            )
        spent = ApprovalBinding(
            id=binding.id,
            owner_ref=binding.owner_ref,
            session_id=binding.session_id,
            fingerprint=binding.fingerprint,
            risk=binding.risk,
            expires_at=binding.expires_at,
            consumed=True,
        )
        self._by_id[approval_id] = spent
        return spent


class BrowserRuntime:
    """Owns the browser and the sessions, one isolated context per owner session."""

    def __init__(self, *, executable_path: str | None = None, files: Any = None) -> None:
        self._executable = executable_path or os.environ.get("VELTRAVIA_CHROME_PATH")
        self._files = files
        self._playwright: Any = None
        self._browser: Any = None
        self._sessions: dict[tuple[str, str], _Session] = {}
        self._lock = asyncio.Lock()

    async def start(self) -> None:
        if self._browser is not None:
            return
        from playwright.async_api import async_playwright  # imported here so tests can skip cleanly

        self._playwright = await async_playwright().start()
        launch: dict[str, Any] = {
            "headless": True,
            "args": ["--no-sandbox", "--disable-dev-shm-usage"],
        }
        if self._executable:
            launch["executable_path"] = self._executable
        self._browser = await self._playwright.chromium.launch(**launch)

    async def stop(self) -> None:
        for session in list(self._sessions.values()):
            await self._close_session(session)
        if self._browser is not None:
            await self._browser.close()
            self._browser = None
        if self._playwright is not None:
            await self._playwright.stop()
            self._playwright = None

    async def create_session(
        self, *, owner_ref: str, session_id: str, policy: BrowserPolicy
    ) -> dict[str, Any]:
        await self.start()
        async with self._lock:
            if (owner_ref, session_id) in self._sessions:
                raise BrowserError("BROWSER_SESSION_EXISTS", "that session already exists")
            # A fresh context per session: no cookies, storage or cache are shared with any other.
            context = await self._browser.new_context(viewport={"width": 1280, "height": 800})
            session = _Session(
                owner_ref=owner_ref,
                session_id=session_id,
                policy=policy,
                context=context,
                page=await context.new_page(),
                created_at=datetime.now(UTC),
            )
            # Every request is judged, not just the one the agent asked for: this is what stops a
            # redirect, an iframe or a subresource from reaching a blocked destination.
            await context.route("**/*", lambda route, request: self._guard(route, request, session))
            self._sessions[(owner_ref, session_id)] = session
        return self.describe(owner_ref, session_id)

    async def _guard(self, route: Any, request: Any, session: _Session) -> None:
        try:
            check_url(session.policy, request.url)
        except BrowserError as error:
            session.last_refusal = error
            await route.abort("blockedbyclient")
            return
        await route.continue_()

    def _session(self, owner_ref: str, session_id: str) -> _Session:
        session = self._sessions.get((owner_ref, session_id))
        if session is None or session.closed:
            # The same answer for "not yours" and "does not exist": ids are not a probe.
            raise BrowserError("BROWSER_SESSION_NOT_FOUND", "no such session")
        if session.paused:
            raise BrowserError("BROWSER_SESSION_PAUSED", "this session is paused")
        elapsed = (datetime.now(UTC) - session.created_at).total_seconds()
        if elapsed > session.policy.max_session_seconds:
            raise BrowserError("BROWSER_SESSION_EXPIRED", "this session has expired")
        return session

    def list(self, owner_ref: str) -> list[dict[str, Any]]:
        """This owner's sessions, and only this owner's.

        The key is the pair (owner, session id), so filtering by owner here is the same boundary
        every other call uses rather than an extra check bolted on for listing.
        """
        return [
            self._describe(session)
            for (owner, _), session in sorted(self._sessions.items())
            if owner == owner_ref
        ]

    def describe(self, owner_ref: str, session_id: str) -> dict[str, Any]:
        session = self._sessions.get((owner_ref, session_id))
        if session is None or session.closed:
            raise BrowserError("BROWSER_SESSION_NOT_FOUND", "no such session")
        return self._describe(session)

    def _describe(self, session: _Session) -> dict[str, Any]:
        return {
            "session_id": session.session_id,
            "owner_ref": session.owner_ref,
            "status": "closed" if session.closed else "paused" if session.paused else "active",
            "paused": session.paused,
            "closed": session.closed,
            "url": session.page.url,
            "actions": session.actions,
            "max_actions": session.policy.max_session_seconds and session.policy.max_actions,
            "created_at": session.created_at.isoformat(),
            "allowed_domains": list(session.policy.allowed_domains),
            "contract_version": BROWSER_CONTRACT_VERSION,
        }

    def pause(self, owner_ref: str, session_id: str) -> dict[str, Any]:
        session = self._session(owner_ref, session_id)
        session.paused = True
        return self.describe(owner_ref, session_id)

    def resume(self, owner_ref: str, session_id: str) -> dict[str, Any]:
        session = self._sessions.get((owner_ref, session_id))
        if session is None or session.closed:
            raise BrowserError("BROWSER_SESSION_NOT_FOUND", "no such session")
        session.paused = False
        return self.describe(owner_ref, session_id)

    async def _close_session(self, session: _Session) -> None:
        session.closed = True
        # A context that throws while closing is already gone; suppressing keeps the sweep going.
        with contextlib.suppress(Exception):
            await session.context.close()
        self._sessions.pop((session.owner_ref, session.session_id), None)

    async def close(self, owner_ref: str, session_id: str) -> dict[str, Any]:
        session = self._sessions.get((owner_ref, session_id))
        if session is None:
            raise BrowserError("BROWSER_SESSION_NOT_FOUND", "no such session")
        await self._close_session(session)
        return {"session_id": session_id, "status": "closed"}

    async def execute(
        self,
        action: BrowserAction,
        *,
        owner_ref: str,
        approvals: ApprovalRegistry | None = None,
        approval_id: str | None = None,
    ) -> BrowserActionResult:
        """Run one action, checking policy, limits, risk and approvals first."""
        started = datetime.now(UTC)
        risk = classify_risk(
            action.action, submits=action.submits, personal_data=action.personal_data
        )
        try:
            session = self._session(owner_ref, action.session_id)
        except BrowserError as error:
            return self._refused(action, error, risk)
        if session.actions >= session.policy.max_actions:
            return self._refused(
                action,
                BrowserError("BROWSER_ACTION_LIMIT", "this session has used its actions"),
                risk,
            )
        if risk in {"high", "critical"}:
            if approvals is None or approval_id is None:
                return self._result(
                    action,
                    "awaiting_approval",
                    started,
                    risk,
                    error_code="BROWSER_APPROVAL_REQUIRED",
                    detail=f"{action.action} needs the owner's approval at {risk} risk",
                )
            try:
                approvals.consume(approval_id, owner_ref=owner_ref, action=action)
            except BrowserError as error:
                return self._refused(action, error, risk)
        session.actions += 1
        try:
            result = await asyncio.wait_for(
                self._dispatch(session, action),
                timeout=min(ACTION_TIMEOUT_SECONDS, session.policy.max_session_seconds),
            )
        except TimeoutError:
            # A timeout is a failure to finish, not a policy refusal: the action was allowed and
            # attempted. Reporting it as refused would say the engine never tried.
            return self._result(
                action,
                "failed",
                started,
                risk,
                error_code="BROWSER_TIMEOUT",
                detail="the action did not finish in time",
            )
        except BrowserError as error:
            return self._refused(action, error, risk)
        except Exception as error:  # noqa: BLE001 - a browser failure is reported, not raised
            return self._refused(
                action,
                BrowserError("BROWSER_ACTION_FAILED", f"{type(error).__name__}: {error}"[:300]),
                risk,
            )
        # A verification that ran and did not match is a failure, not a success with a sad detail.
        failed = result.get("status") == "failed"
        return self._result(
            action,
            "failed" if failed else "completed",
            started,
            risk,
            url=result.get("url"),
            title=result.get("title"),
            detail=result.get("detail", ""),
            observed=result.get("observed", {}),
            error_code=result.get("error_code") if failed else None,
        )

    def files(self) -> Any:
        """The store, or a refusal. A runtime with no store cannot transfer files."""
        if self._files is None:
            raise BrowserError(
                "BROWSER_FILES_UNAVAILABLE", "this runtime was started without file storage"
            )
        return self._files

    async def _download(self, session: _Session, action: BrowserAction) -> dict[str, Any]:
        """Save a download the server names, then verify it before calling it saved."""
        if not session.policy.allow_downloads:
            raise BrowserError("BROWSER_DOWNLOADS_REFUSED", "this session may not save files")
        store = self.files()
        page = session.page
        selector = action.selector or action.target
        if action.url is None and not selector:
            raise BrowserError(
                "BROWSER_DOWNLOAD_TARGET", "a download needs a URL or a selector to click"
            )
        if action.url is not None:
            check_url(session.policy, action.url)
        try:
            async with page.expect_download(timeout=20_000) as pending:
                try:
                    if action.url is not None:
                        await page.goto(action.url, wait_until="domcontentloaded", timeout=20_000)
                    else:
                        await page.click(selector, timeout=10_000)
                except BrowserError:
                    raise
                except Exception:  # noqa: BLE001 - starting a download aborts the navigation
                    # Chromium reports the navigation as aborted whenever the response is an
                    # attachment. The download event, awaited below, is the real outcome.
                    pass
            download = await pending.value
        except BrowserError:
            raise
        except TimeoutError as error:
            raise BrowserError(
                "BROWSER_DOWNLOAD_TIMEOUT", "the page produced no file in time"
            ) from error
        except Exception as error:  # noqa: BLE001 - the page failed to produce a file
            raise BrowserError(
                "BROWSER_DOWNLOAD_FAILED", f"no file arrived: {type(error).__name__}"
            ) from error
        # The suggested name is only a hint: the extension is taken from it, the name is not.
        file_id, target = store.reserve_download(
            owner_ref=session.owner_ref,
            session_id=session.session_id,
            suggested_name=download.suggested_filename or "download.bin",
        )
        try:
            await download.save_as(str(target))
        except Exception as error:  # noqa: BLE001 - an interrupted write leaves a partial file
            target.unlink(missing_ok=True)
            raise BrowserError(
                "BROWSER_DOWNLOAD_INCOMPLETE", f"the file did not finish writing: {error}"
            ) from error
        metadata = store.verify_written(
            target, root=store.downloads_dir(session.owner_ref, session.session_id)
        )
        return {
            "url": page.url,
            "title": await page.title(),
            "detail": "downloaded and verified",
            "observed": metadata,
        }

    async def _upload(self, session: _Session, action: BrowserAction) -> dict[str, Any]:
        """Attach a staged file to a file input. Never submits the form."""
        if not session.policy.allow_uploads:
            raise BrowserError("BROWSER_UPLOADS_REFUSED", "this session may not send files")
        store = self.files()
        selector = action.selector or action.target
        if not selector:
            raise BrowserError("BROWSER_SELECTOR_INVALID", "an upload needs a file input selector")
        if action.file_id is None:
            raise BrowserError("BROWSER_UPLOAD_NOT_FOUND", "an upload needs a staged file id")
        path, direction = store.resolve(
            owner_ref=session.owner_ref, session_id=session.session_id, file_id=action.file_id
        )
        if direction != "upload":
            raise BrowserError(
                "BROWSER_UPLOAD_PATH_REFUSED", "only a staged upload may be sent to a page"
            )
        try:
            await session.page.set_input_files(selector, str(path), timeout=10_000)
        except Exception as error:  # noqa: BLE001 - a page that refuses the input says so
            raise BrowserError(
                "BROWSER_UPLOAD_FAILED", f"the page did not accept the file: {type(error).__name__}"
            ) from error
        return {
            "url": session.page.url,
            "title": await session.page.title(),
            "detail": "attached to the page; the form was not submitted",
            "observed": {
                "fileId": action.file_id,
                "bytes": path.stat().st_size,
                "extension": path.suffix.lstrip(".").lower(),
                # Explicit, because a caller must not assume an upload submitted anything.
                "submitted": False,
            },
        }

    async def _dispatch(self, session: _Session, action: BrowserAction) -> dict[str, Any]:
        page = session.page
        policy = session.policy
        if action.action == "browser.download":
            return await self._download(session, action)
        if action.action == "browser.upload":
            return await self._upload(session, action)
        if action.action == "browser.navigate":
            if action.url is None:
                raise BrowserError("BROWSER_URL_INVALID", "navigate needs a URL")
            check_url(policy, action.url)
            session.last_refusal = None
            failure: Exception | None = None
            try:
                await page.goto(action.url, wait_until="domcontentloaded", timeout=20_000)
            except Exception as error:  # noqa: BLE001 - the destination still has to be judged
                failure = error
            if session.last_refusal is not None:
                raise session.last_refusal
            # Revalidated whatever happened: a redirect is the usual way around an allowlist.
            check_url(policy, page.url)
            if failure is not None:
                raise BrowserError(
                    "BROWSER_NAVIGATION_FAILED", f"the page did not load: {type(failure).__name__}"
                )
            return {"url": page.url, "title": await page.title(), "detail": "navigated"}
        if action.action == "browser.page.inspect":
            text = await page.inner_text("body") if await page.query_selector("body") else ""
            return {
                "url": page.url,
                "title": await page.title(),
                "detail": text[: policy.max_text_chars],
                "observed": {"chars": len(text)},
            }
        if action.action == "browser.element.click":
            selector = action.selector or action.target
            if not selector:
                raise BrowserError("BROWSER_SELECTOR_INVALID", "click needs a selector")
            before = page.url
            await page.click(selector, timeout=10_000)
            await page.wait_for_load_state("domcontentloaded", timeout=10_000)
            return {
                "url": page.url,
                "title": await page.title(),
                "detail": "clicked",
                # Honest about what happened: a click that changed nothing says so.
                "observed": {"url_changed": page.url != before},
            }
        if action.action in {"browser.element.type", "browser.form.fill"}:
            selector = action.selector or action.target
            if not selector:
                raise BrowserError("BROWSER_SELECTOR_INVALID", "typing needs a selector")
            value = action.text or ""
            await page.fill(selector, value, timeout=10_000)
            stored = await page.input_value(selector)
            return {
                "url": page.url,
                "title": await page.title(),
                "detail": "filled",
                "observed": {"matched": stored == value, "length": len(stored)},
            }
        if action.action == "browser.page.scroll":
            await page.mouse.wheel(0, int(action.text or "600"))
            return {"url": page.url, "title": await page.title(), "detail": "scrolled"}
        if action.action == "browser.screenshot.capture":
            shot = await page.screenshot(full_page=False)
            observed: dict[str, Any] = {"bytes": len(shot), "width": 1280, "height": 800}
            # The bytes are kept in this owner's and session's private store, under an id the
            # server chose. A runtime started without storage still reports the capture's size
            # rather than pretending it kept an image it did not.
            if self._files is not None:
                stored = self._files.store_screenshot(
                    owner_ref=session.owner_ref, session_id=session.session_id, data=shot
                )
                observed["screenshotId"] = stored["screenshotId"]
                observed["mediaType"] = stored["mediaType"]
            return {
                "url": page.url,
                "title": await page.title(),
                "detail": "captured",
                "observed": observed,
            }
        if action.action == "browser.action.verify":
            body = await page.inner_text("body") if await page.query_selector("body") else ""
            title = await page.title()
            seen = {"url_contains": page.url, "title_contains": title, "text_present": body}
            # Only the names and whether each one matched cross back: the page text, the title and
            # the URL can hold personal data, so they are compared here and never recorded.
            checks = [
                {"name": name, "matched": expected in seen[name]}
                for name, expected in action.expect.items()
            ]
            matched = all(check["matched"] for check in checks)
            return {
                "url": page.url,
                "title": title,
                "detail": "verified" if matched else "not verified",
                "observed": {"matched": matched, "checks": checks},
                **(
                    {}
                    if matched
                    else {"status": "failed", "error_code": "BROWSER_VERIFICATION_FAILED"}
                ),
            }
        raise BrowserError(
            "BROWSER_ACTION_UNKNOWN", f"{action.action} is not implemented by this runtime"
        )

    def _refused(
        self, action: BrowserAction, error: BrowserError, risk: RiskLevel
    ) -> BrowserActionResult:
        return self._result(
            action,
            "refused",
            datetime.now(UTC),
            risk,
            error_code=error.code,
            detail=error.message,
        )

    def _result(
        self,
        action: BrowserAction,
        status: Literal["completed", "failed", "refused", "awaiting_approval"],
        started: datetime,
        risk: RiskLevel,
        *,
        url: str | None = None,
        title: str | None = None,
        detail: str = "",
        observed: dict[str, Any] | None = None,
        error_code: str | None = None,
    ) -> BrowserActionResult:
        return BrowserActionResult(
            action=action.action,
            correlation_id=action.correlation_id,
            status=status,
            url=url,
            title=title,
            detail=detail,
            observed=observed or {},
            error_code=error_code,
            duration_ms=int((datetime.now(UTC) - started).total_seconds() * 1000),
            risk=risk,
        )


def upload_path_allowed(root: Path, candidate: str) -> Path:
    """Resolve an upload source inside the owner's upload directory, or refuse.

    Resolving first is the point: `..` and a symlink both stop being special once the real path
    is compared against the real root.
    """
    root_resolved = root.resolve()
    path = Path(candidate).resolve()
    if not str(path).startswith(str(root_resolved) + os.sep):
        raise BrowserError(
            "BROWSER_UPLOAD_PATH_REFUSED", "uploads must come from the owner's files"
        )
    if not path.is_file():
        raise BrowserError("BROWSER_UPLOAD_NOT_FOUND", "that file does not exist")
    return path
