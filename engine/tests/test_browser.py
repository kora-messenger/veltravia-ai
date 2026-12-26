"""Browser automation and computer use (Step 81).

These tests drive a real Chromium against a local HTTP server. The policy tests are the ones
that matter most: a private address, a metadata endpoint and a redirect to a blocked host must
all be refused before the browser is asked to do anything.
"""

from __future__ import annotations

import asyncio
import http.server
import threading
from pathlib import Path

import pytest

from veltravia_engine.browser import (
    ApprovalRegistry,
    BrowserAction,
    BrowserError,
    BrowserPolicy,
    BrowserRuntime,
    check_url,
    classify_risk,
    sanitize_filename,
    upload_path_allowed,
)

PAGE = """<!doctype html><html><head><title>Test Page</title></head><body>
<h1 id="h">Hello</h1>
<button id="go" onclick="document.getElementById('h').textContent='Clicked'">Go</button>
<input id="name" />
<a id="jump" href="/second">second</a>
</body></html>"""

SECOND = """<!doctype html><html><head><title>Second</title></head><body>
<h1>Second page</h1></body></html>"""


class _Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 - http.server names it this way
        body = SECOND if self.path.startswith("/second") else PAGE
        if self.path.startswith("/redirect-private"):
            self.send_response(302)
            self.send_header("Location", "http://169.254.169.254/latest/meta-data/")
            self.end_headers()
            return
        payload = body.encode()
        self.send_response(200)
        self.send_header("Content-Type", "text/html; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.end_headers()
        self.wfile.write(payload)

    def log_message(self, *args: object) -> None:
        return


@pytest.fixture(scope="module")
def server() -> str:
    httpd = http.server.ThreadingHTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=httpd.serve_forever, daemon=True)
    thread.start()
    try:
        yield f"http://127.0.0.1:{httpd.server_port}"
    finally:
        httpd.shutdown()


def local_policy(**overrides: object) -> BrowserPolicy:
    return BrowserPolicy(
        allowed_domains=("127.0.0.1",),
        allow_private_network=True,
        **overrides,  # type: ignore[arg-type]
    )


# One loop for the whole module: Playwright binds its objects to the loop that created them, so
# a fresh asyncio.run per call closes the browser between the fixture and the test.
_LOOP = asyncio.new_event_loop()


def run(coroutine: object) -> object:
    return _LOOP.run_until_complete(coroutine)  # type: ignore[arg-type]


# --- policy: refusals happen before the browser is touched -------------------------------


def test_a_public_url_is_accepted_when_its_domain_is_allowed() -> None:
    policy = BrowserPolicy(allowed_domains=("example.com",))
    assert check_url(policy, "https://example.com/path") == "https://example.com/path"


def test_an_unknown_domain_is_refused() -> None:
    with pytest.raises(BrowserError) as caught:
        check_url(BrowserPolicy(allowed_domains=("example.com",)), "https://evil.test/")
    assert caught.value.code == "BROWSER_DOMAIN_REFUSED"


def test_localhost_and_the_cloud_metadata_endpoint_are_refused_whatever_the_allowlist_says() -> (
    None
):
    policy = BrowserPolicy(
        allowed_domains=("localhost", "169.254.169.254", "metadata.google.internal")
    )
    for url in (
        "http://localhost/",
        "http://169.254.169.254/latest/meta-data/",
        "http://metadata.google.internal/",
    ):
        with pytest.raises(BrowserError) as caught:
            check_url(policy, url)
        assert caught.value.code in {"BROWSER_DOMAIN_REFUSED", "BROWSER_PRIVATE_NETWORK_REFUSED"}


def test_a_private_address_is_refused_by_default() -> None:
    with pytest.raises(BrowserError) as caught:
        check_url(BrowserPolicy(allowed_domains=("127.0.0.1",)), "http://127.0.0.1/")
    assert caught.value.code == "BROWSER_PRIVATE_NETWORK_REFUSED"


def test_a_denied_domain_wins_over_an_allowed_one() -> None:
    policy = BrowserPolicy(allowed_domains=("example.com",), denied_domains=("secret.example.com",))
    with pytest.raises(BrowserError):
        check_url(policy, "https://secret.example.com/")


def test_only_http_and_https_are_navigable() -> None:
    with pytest.raises(BrowserError) as caught:
        check_url(BrowserPolicy(allowed_domains=("example.com",)), "file:///etc/passwd")
    assert caught.value.code == "BROWSER_SCHEME_REFUSED"


def test_a_subdomain_of_an_allowed_domain_is_allowed() -> None:
    # Host matching is decided by the policy; resolution is checked separately below, so this
    # assertion does not depend on the sandbox's DNS.
    policy = BrowserPolicy(allowed_domains=("example.com",))
    assert policy.host_allowed("docs.example.com")
    assert not policy.host_allowed("example.com.evil.test")


def test_filenames_are_sanitized() -> None:
    assert sanitize_filename("../../etc/passwd") == "passwd"
    assert sanitize_filename("a b:c*d.pdf") == "a_b_c_d.pdf"


def test_an_upload_outside_the_owner_directory_is_refused(tmp_path: Path) -> None:
    root = tmp_path / "uploads"
    root.mkdir()
    outside = tmp_path / "secret.txt"
    outside.write_text("nope")
    with pytest.raises(BrowserError) as caught:
        upload_path_allowed(root, str(outside))
    assert caught.value.code == "BROWSER_UPLOAD_PATH_REFUSED"


def test_an_upload_inside_the_owner_directory_resolves(tmp_path: Path) -> None:
    root = tmp_path / "uploads"
    root.mkdir()
    inside = root / "form.pdf"
    inside.write_text("ok")
    assert upload_path_allowed(root, str(inside)) == inside.resolve()


# --- risk and approvals ------------------------------------------------------------------


def test_risk_rises_with_what_the_action_would_do() -> None:
    assert classify_risk("browser.navigate") == "low"
    assert classify_risk("browser.form.fill") == "medium"
    assert classify_risk("browser.form.fill", submits=True) == "high"
    assert classify_risk("browser.form.fill", submits=True, personal_data=True) == "critical"


def test_an_approval_is_bound_to_one_action_and_expires() -> None:
    registry = ApprovalRegistry(ttl_seconds=60)
    action = BrowserAction(
        action="browser.form.fill",
        correlation_id="c1",
        session_id="s1",
        selector="#name",
        text="Ada",
        submits=True,
    )
    registry.grant(approval_id="a1", owner_ref="acct_a", action=action, risk="high", actor="owner")
    registry.consume("a1", owner_ref="acct_a", action=action)
    with pytest.raises(BrowserError) as spent:
        registry.consume("a1", owner_ref="acct_a", action=action)
    assert spent.value.code == "BROWSER_APPROVAL_SPENT"


def test_an_approval_for_one_action_does_not_cover_another() -> None:
    registry = ApprovalRegistry()
    approved = BrowserAction(
        action="browser.form.fill", correlation_id="c1", session_id="s1", selector="#a"
    )
    other = BrowserAction(
        action="browser.form.fill", correlation_id="c2", session_id="s1", selector="#b"
    )
    registry.grant(
        approval_id="a1", owner_ref="acct_a", action=approved, risk="high", actor="owner"
    )
    with pytest.raises(BrowserError) as mismatch:
        registry.consume("a1", owner_ref="acct_a", action=other)
    assert mismatch.value.code == "BROWSER_APPROVAL_MISMATCH"


def test_only_the_owner_can_approve() -> None:
    registry = ApprovalRegistry()
    action = BrowserAction(
        action="browser.form.fill", correlation_id="c1", session_id="s1", submits=True
    )
    with pytest.raises(BrowserError) as caught:
        registry.grant(
            approval_id="a1", owner_ref="acct_a", action=action, risk="high", actor="sub-agent"
        )
    assert caught.value.code == "BROWSER_APPROVAL_NOT_OWNER"


def test_an_approval_from_another_owner_cannot_be_spent() -> None:
    registry = ApprovalRegistry()
    action = BrowserAction(
        action="browser.form.fill", correlation_id="c1", session_id="s1", submits=True
    )
    registry.grant(approval_id="a1", owner_ref="acct_a", action=action, risk="high", actor="owner")
    with pytest.raises(BrowserError):
        registry.consume("a1", owner_ref="acct_b", action=action)


# --- a real browser ----------------------------------------------------------------------


@pytest.fixture(scope="module")
def runtime() -> BrowserRuntime:
    instance = BrowserRuntime(executable_path="/usr/bin/google-chrome")
    try:
        run(instance.start())
    except Exception as error:  # noqa: BLE001 - no browser here means these tests cannot run
        pytest.skip(f"no usable Chromium: {type(error).__name__}")
    try:
        yield instance
    finally:
        run(instance.stop())


def test_a_session_navigates_and_reads_the_page(runtime: BrowserRuntime, server: str) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s1", policy=local_policy()))
    navigated = run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s1", url=server
            ),
            owner_ref="acct_a",
        )
    )
    assert navigated.status == "completed"
    assert navigated.title == "Test Page"
    inspected = run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c2", session_id="s1"),
            owner_ref="acct_a",
        )
    )
    assert "Hello" in inspected.detail


def test_a_click_is_reported_with_the_state_it_produced(
    runtime: BrowserRuntime, server: str
) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s2", policy=local_policy()))
    run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s2", url=server
            ),
            owner_ref="acct_a",
        )
    )
    clicked = run(
        runtime.execute(
            BrowserAction(
                action="browser.element.click", correlation_id="c2", session_id="s2", selector="#go"
            ),
            owner_ref="acct_a",
        )
    )
    assert clicked.status == "completed"
    verified = run(
        runtime.execute(
            BrowserAction(
                action="browser.action.verify",
                correlation_id="c3",
                session_id="s2",
                expect={"text_present": "Clicked"},
            ),
            owner_ref="acct_a",
        )
    )
    assert verified.observed["matched"] is True


def test_typing_reports_whether_the_field_holds_the_text(
    runtime: BrowserRuntime, server: str
) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s3", policy=local_policy()))
    run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s3", url=server
            ),
            owner_ref="acct_a",
        )
    )
    typed = run(
        runtime.execute(
            BrowserAction(
                action="browser.element.type",
                correlation_id="c2",
                session_id="s3",
                selector="#name",
                text="Ada",
            ),
            owner_ref="acct_a",
        )
    )
    assert typed.observed == {"matched": True, "length": 3}


def test_a_screenshot_is_a_real_image(runtime: BrowserRuntime, server: str) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s4", policy=local_policy()))
    run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s4", url=server
            ),
            owner_ref="acct_a",
        )
    )
    shot = run(
        runtime.execute(
            BrowserAction(
                action="browser.screenshot.capture", correlation_id="c2", session_id="s4"
            ),
            owner_ref="acct_a",
        )
    )
    assert shot.observed["bytes"] > 1000


def test_a_redirect_to_a_blocked_host_is_refused_after_it_resolves(
    runtime: BrowserRuntime, server: str
) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s5", policy=local_policy()))
    refused = run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate",
                correlation_id="c1",
                session_id="s5",
                url=f"{server}/redirect-private",
            ),
            owner_ref="acct_a",
        )
    )
    # The security property is that the navigation is refused and the browser never lands on the
    # blocked host. Which refusal code wins depends on whether our request guard or Chromium's
    # private-network policy blocks it first, so the test asserts the outcome, not the winner.
    assert refused.status == "refused"
    # Which guard wins depends on the target: a host outside the allowlist is refused by the
    # allowlist, one inside it that resolves to a private or link-local address by the address
    # check, and a blocked scheme by the scheme check. Every one of them is a refusal.
    assert refused.error_code in {
        "BROWSER_DOMAIN_REFUSED",
        "BROWSER_PRIVATE_NETWORK_REFUSED",
        "BROWSER_SCHEME_REFUSED",
        "BROWSER_NAVIGATION_FAILED",
    }
    assert "169.254" not in (refused.url or "")


def test_a_high_risk_action_waits_for_an_approval_and_then_runs(
    runtime: BrowserRuntime, server: str
) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s6", policy=local_policy()))
    run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s6", url=server
            ),
            owner_ref="acct_a",
        )
    )
    action = BrowserAction(
        action="browser.form.fill",
        correlation_id="c2",
        session_id="s6",
        selector="#name",
        text="Ada",
        submits=True,
    )
    waiting = run(runtime.execute(action, owner_ref="acct_a"))
    assert waiting.status == "awaiting_approval"
    assert waiting.error_code == "BROWSER_APPROVAL_REQUIRED"
    registry = ApprovalRegistry()
    registry.grant(approval_id="ap1", owner_ref="acct_a", action=action, risk="high", actor="owner")
    allowed = run(
        runtime.execute(action, owner_ref="acct_a", approvals=registry, approval_id="ap1")
    )
    assert allowed.status == "completed"


def test_sessions_are_isolated_between_owners(runtime: BrowserRuntime, server: str) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s7", policy=local_policy()))
    run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s7", url=server
            ),
            owner_ref="acct_a",
        )
    )
    stolen = run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c2", session_id="s7"),
            owner_ref="acct_b",
        )
    )
    assert stolen.status == "refused"
    assert stolen.error_code == "BROWSER_SESSION_NOT_FOUND"


def test_a_closed_session_cannot_be_used(runtime: BrowserRuntime, server: str) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s8", policy=local_policy()))
    run(runtime.close("acct_a", "s8"))
    after = run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c1", session_id="s8"),
            owner_ref="acct_a",
        )
    )
    assert after.error_code == "BROWSER_SESSION_NOT_FOUND"


def test_a_paused_session_refuses_actions_until_resumed(
    runtime: BrowserRuntime, server: str
) -> None:
    run(runtime.create_session(owner_ref="acct_a", session_id="s9", policy=local_policy()))
    runtime.pause("acct_a", "s9")
    paused = run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c1", session_id="s9"),
            owner_ref="acct_a",
        )
    )
    assert paused.error_code == "BROWSER_SESSION_PAUSED"
    runtime.resume("acct_a", "s9")
    resumed = run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c2", session_id="s9"),
            owner_ref="acct_a",
        )
    )
    assert resumed.status == "completed"


def test_the_action_limit_is_enforced(runtime: BrowserRuntime, server: str) -> None:
    run(
        runtime.create_session(
            owner_ref="acct_a", session_id="s10", policy=local_policy(max_actions=2)
        )
    )
    run(
        runtime.execute(
            BrowserAction(
                action="browser.navigate", correlation_id="c1", session_id="s10", url=server
            ),
            owner_ref="acct_a",
        )
    )
    run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c2", session_id="s10"),
            owner_ref="acct_a",
        )
    )
    over = run(
        runtime.execute(
            BrowserAction(action="browser.page.inspect", correlation_id="c3", session_id="s10"),
            owner_ref="acct_a",
        )
    )
    assert over.error_code == "BROWSER_ACTION_LIMIT"
