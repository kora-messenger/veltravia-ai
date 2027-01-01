"""The browser HTTP surface (Step 81, slice 2).

These tests drive the real app and, where a browser is available, real Chromium. The ones that
matter are the refusals: no token, no owner scope, an owner named in the body, a session that
belongs to somebody else, a blocked destination, and an approval that has already been spent.
"""

from __future__ import annotations

import os
import shutil
import threading
from collections.abc import Iterator
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient

from veltravia_engine.app import create_app

# The runtime needs a Chromium binary. Use the system one when the bundled shell was never
# downloaded, and record it in the environment the app reads at registration.
_CHROME = (
    os.environ.get("VELTRAVIA_BROWSER_CHROME")
    or shutil.which("google-chrome")
    or shutil.which("chromium")
)
if _CHROME:
    os.environ["VELTRAVIA_BROWSER_CHROME"] = _CHROME

TOKEN = "test-engine-token"
OWNER = "acct_owner_a"
OTHER = "acct_owner_b"
AUTH = {"authorization": f"Bearer {TOKEN}"}
SCOPE = {"x-veltravia-owner-scope": OWNER}
OTHER_SCOPE = {"x-veltravia-owner-scope": OTHER}

PAGE = b"""<!doctype html><html><head><title>Browser API fixture</title></head><body>
<h1 id="heading">Fixture</h1>
<button id="go" onclick="document.getElementById('heading').textContent='Clicked'">Go</button>
<input id="name" />
<form id="f" onsubmit="event.preventDefault()"><input name="q" /><button>Send</button></form>
</body></html>"""


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802 - http.server's spelling
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("location", "http://169.254.169.254/latest/meta-data/")
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write(PAGE)

    def log_message(self, *args: object) -> None:  # keep pytest output readable
        return


@pytest.fixture(scope="module")
def base_url() -> Iterator[str]:
    server = HTTPServer(("127.0.0.1", 0), _Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    yield f"http://127.0.0.1:{server.server_port}"
    server.shutdown()


@pytest.fixture(scope="module")
def client() -> Iterator[TestClient]:
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})
    with TestClient(app) as test_client:
        yield test_client


@pytest.fixture(scope="module")
def browser_client(client: TestClient, base_url: str) -> Iterator[TestClient]:
    """Skip the whole browser half when this machine has no Chromium to drive."""
    try:
        response = client.post(
            "/v1/browser/sessions",
            headers={**AUTH, **SCOPE},
            json={"allowedDomains": ["127.0.0.1"], "allowPrivateNetwork": True},
        )
    except Exception as error:  # noqa: BLE001 - no browser here is a skip, not a failure
        pytest.skip(f"no browser runtime available: {type(error).__name__}")
    if response.status_code != 200:
        pytest.skip(f"browser runtime unavailable: {response.status_code} {response.text[:120]}")
    yield client
    client.delete(
        f"/v1/browser/sessions/{response.json()['session']['sessionId']}",
        headers={**AUTH, **SCOPE},
    )


def _session(client: TestClient, headers: dict[str, str]) -> str:
    created = client.post(
        "/v1/browser/sessions",
        headers={**AUTH, **headers},
        json={"allowedDomains": ["127.0.0.1"], "allowPrivateNetwork": True},
    )
    assert created.status_code == 200, created.text
    return created.json()["session"]["sessionId"]


def test_the_contract_publishes_the_actions_and_the_scope_header(client: TestClient) -> None:
    body = client.get("/v1/browser/contract").json()
    assert body["version"] == "1.0"
    assert "browser.navigate" in body["actions"]
    assert body["ownerScopeHeader"] == "x-veltravia-owner-scope"
    assert body["approvalTtlSeconds"] == 300


def test_every_route_refuses_a_missing_token(client: TestClient) -> None:
    assert client.get("/v1/browser/sessions", headers=SCOPE).status_code == 403
    assert (
        client.post("/v1/browser/sessions", headers=SCOPE, json={"allowedDomains": ["a.test"]})
    ).status_code == 403


def test_an_owner_in_the_body_is_refused(client: TestClient) -> None:
    response = client.post(
        "/v1/browser/sessions",
        headers={**AUTH, **SCOPE},
        json={"allowedDomains": ["127.0.0.1"], "ownerRef": OTHER},
    )
    assert response.status_code == 400
    assert response.json()["detail"]["code"] == "BROWSER_OWNER_FROM_BODY"


def test_a_missing_owner_scope_is_refused(client: TestClient) -> None:
    response = client.post(
        "/v1/browser/sessions", headers=AUTH, json={"allowedDomains": ["127.0.0.1"]}
    )
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "BROWSER_OWNER_SCOPE_REQUIRED"


def test_a_session_without_an_allowlist_is_refused(client: TestClient) -> None:
    response = client.post("/v1/browser/sessions", headers={**AUTH, **SCOPE}, json={})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "BROWSER_POLICY_INVALID"


def test_an_unknown_action_is_refused(client: TestClient) -> None:
    session_id = _session(client, SCOPE)
    response = client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.evaluate.anything"},
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "BROWSER_ACTION_UNKNOWN"


def test_a_navigation_is_completed_and_described(browser_client: TestClient, base_url: str) -> None:
    session_id = _session(browser_client, SCOPE)
    navigated = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.navigate", "url": f"{base_url}/"},
    ).json()["result"]
    assert navigated["status"] == "completed", navigated
    assert navigated["title"] == "Browser API fixture"
    described = browser_client.get(
        f"/v1/browser/sessions/{session_id}", headers={**AUTH, **SCOPE}
    ).json()["session"]
    assert described["url"].startswith(base_url)
    assert described["actions"] >= 1


def test_a_blocked_destination_stays_blocked_through_the_api(
    browser_client: TestClient, base_url: str
) -> None:
    session_id = _session(browser_client, SCOPE)
    refused = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.navigate", "url": "http://169.254.169.254/latest/meta-data/"},
    ).json()["result"]
    assert refused["status"] == "refused"
    assert refused["errorCode"] in {
        "BROWSER_PRIVATE_NETWORK_REFUSED",
        "BROWSER_DOMAIN_REFUSED",
        "BROWSER_NAVIGATION_FAILED",
    }
    # The redirect fixture points at the metadata endpoint: it must not be followed either.
    redirected = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.navigate", "url": f"{base_url}/redirect"},
    ).json()["result"]
    assert redirected["status"] == "refused"
    assert "169.254" not in (redirected.get("url") or "")


def test_one_owner_cannot_reach_another_owners_session(
    browser_client: TestClient, base_url: str
) -> None:
    mine = _session(browser_client, SCOPE)
    other = {**AUTH, **OTHER_SCOPE}
    # Knowing a session id is not enough: every session operation answers 404 for a foreign owner,
    # so a caller cannot tell a session they may not touch from one that does not exist.
    denials = [
        browser_client.get(f"/v1/browser/sessions/{mine}", headers=other),
        browser_client.post(
            f"/v1/browser/sessions/{mine}/actions",
            headers=other,
            json={"action": "browser.navigate", "url": f"{base_url}/"},
        ),
        browser_client.post(f"/v1/browser/sessions/{mine}/pause", headers=other),
        browser_client.post(f"/v1/browser/sessions/{mine}/resume", headers=other),
        browser_client.delete(f"/v1/browser/sessions/{mine}", headers=other),
        browser_client.get(f"/v1/browser/sessions/{mine}/files", headers=other),
        browser_client.post(
            f"/v1/browser/sessions/{mine}/approvals",
            headers=other,
            json={"action": "browser.form.fill", "fields": {"#a": "b"}},
        ),
    ]
    for response in denials:
        assert response.status_code == 404, response.text
        assert response.json()["detail"]["code"] == "BROWSER_SESSION_NOT_FOUND"
    # A foreign owner's approval list is empty rather than an error, so it leaks no session.
    assert (
        browser_client.get(f"/v1/browser/sessions/{mine}/approvals", headers=other).json()[
            "approvals"
        ]
        == []
    )
    listed = browser_client.get("/v1/browser/sessions", headers=other).json()
    assert all(entry["sessionId"] != mine for entry in listed["sessions"])
    # The owner keeps access to their own session.
    assert (
        browser_client.get(f"/v1/browser/sessions/{mine}", headers={**AUTH, **SCOPE}).status_code
        == 200
    )
    assert (
        browser_client.post(
            f"/v1/browser/sessions/{mine}/actions",
            headers={**AUTH, **SCOPE},
            json={"action": "browser.navigate", "url": f"{base_url}/"},
        ).json()["result"]["status"]
        == "completed"
    )


def test_pause_resume_and_close_change_what_the_api_allows(
    browser_client: TestClient, base_url: str
) -> None:
    session_id = _session(browser_client, SCOPE)
    assert (
        browser_client.post(
            f"/v1/browser/sessions/{session_id}/pause", headers={**AUTH, **SCOPE}
        ).json()["session"]["paused"]
        is True
    )
    paused = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.navigate", "url": f"{base_url}/"},
    ).json()["result"]
    assert paused["status"] == "refused"
    assert paused["errorCode"] == "BROWSER_SESSION_PAUSED"
    assert (
        browser_client.post(
            f"/v1/browser/sessions/{session_id}/resume", headers={**AUTH, **SCOPE}
        ).json()["session"]["paused"]
        is False
    )
    assert (
        browser_client.delete(
            f"/v1/browser/sessions/{session_id}", headers={**AUTH, **SCOPE}
        ).json()["session"]["closed"]
        is True
    )
    assert (
        browser_client.get(
            f"/v1/browser/sessions/{session_id}", headers={**AUTH, **SCOPE}
        ).status_code
        == 404
    )


def test_a_high_risk_action_needs_an_owner_approval_then_runs(
    browser_client: TestClient, base_url: str
) -> None:
    session_id = _session(browser_client, SCOPE)
    browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.navigate", "url": f"{base_url}/"},
    )
    form = {
        "action": "browser.form.fill",
        "selector": "input[name='q']",
        "fields": {"q": "hello"},
        "submits": True,
        "personalData": True,
    }
    waiting = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions", headers={**AUTH, **SCOPE}, json=form
    ).json()["result"]
    assert waiting["status"] == "awaiting_approval"
    assert waiting["risk"] == "critical"
    assert waiting["errorCode"] == "BROWSER_APPROVAL_REQUIRED"

    requested = browser_client.post(
        f"/v1/browser/sessions/{session_id}/approvals", headers={**AUTH, **SCOPE}, json=form
    ).json()["approval"]
    assert requested["status"] == "pending"

    # An agent cannot approve its own action.
    assert (
        browser_client.post(
            f"/v1/browser/sessions/{session_id}/approvals/{requested['approvalId']}",
            headers={**AUTH, **SCOPE},
            json={"decision": "approve", "actor": "browser-agent"},
        ).status_code
        == 409
    )

    approved = browser_client.post(
        f"/v1/browser/sessions/{session_id}/approvals/{requested['approvalId']}",
        headers={**AUTH, **SCOPE},
        json={"decision": "approve", "actor": "owner"},
    ).json()["approval"]
    assert approved["status"] == "approved"

    done = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={**form, "approvalId": requested["approvalId"]},
    ).json()["result"]
    assert done["status"] == "completed", done

    # The approval was spent: the same id cannot authorise the action twice.
    replay = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={**form, "approvalId": requested["approvalId"]},
    ).json()["result"]
    assert replay["status"] == "refused"
    assert replay["errorCode"] == "BROWSER_APPROVAL_SPENT"


def test_an_expired_approval_is_refused(browser_client: TestClient, base_url: str) -> None:
    session_id = _session(browser_client, SCOPE)
    form = {
        "action": "browser.form.fill",
        "selector": "input[name='q']",
        "fields": {"q": "later"},
        "submits": True,
        "personalData": True,
    }
    requested = browser_client.post(
        f"/v1/browser/sessions/{session_id}/approvals", headers={**AUTH, **SCOPE}, json=form
    ).json()["approval"]
    # Move the deadline into the past rather than sleeping for the TTL.
    browser = browser_client.app.state.browser
    browser._pending[requested["approvalId"]]["expiresAt"] = "2020-01-01T00:00:00+00:00"
    expired = browser_client.post(
        f"/v1/browser/sessions/{session_id}/approvals/{requested['approvalId']}",
        headers={**AUTH, **SCOPE},
        json={"decision": "approve", "actor": "owner"},
    )
    assert expired.status_code == 409
    assert expired.json()["detail"]["code"] == "BROWSER_APPROVAL_EXPIRED"


def test_a_low_risk_action_cannot_be_promoted_to_an_approval_request(
    browser_client: TestClient, base_url: str
) -> None:
    session_id = _session(browser_client, SCOPE)
    response = browser_client.post(
        f"/v1/browser/sessions/{session_id}/approvals",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.page.inspect"},
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "BROWSER_APPROVAL_NOT_REQUIRED"


def test_no_response_carries_cookies_or_storage_state(
    browser_client: TestClient, base_url: str
) -> None:
    session_id = _session(browser_client, SCOPE)
    navigated = browser_client.post(
        f"/v1/browser/sessions/{session_id}/actions",
        headers={**AUTH, **SCOPE},
        json={"action": "browser.navigate", "url": f"{base_url}/"},
    )
    assert "cookie" not in navigated.text.lower()
    assert "storageState" not in navigated.text
    assert "set-cookie" not in {key.lower() for key in navigated.headers}
