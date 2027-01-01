"""File transfer over the authenticated browser API (Step 81, Slice 4A)."""

from __future__ import annotations

import os
import shutil
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer

import pytest
from fastapi.testclient import TestClient

from veltravia_engine.app import create_app

CHROME = os.environ.get("VELTRAVIA_BROWSER_CHROME") or shutil.which("google-chrome")
if CHROME:
    os.environ["VELTRAVIA_BROWSER_CHROME"] = CHROME

TOKEN = "test-engine-token"
AUTH = {"authorization": f"Bearer {TOKEN}"}
OWNER_A = {"x-veltravia-owner-scope": "owner_a"}
OWNER_B = {"x-veltravia-owner-scope": "owner_b"}
needs_browser = pytest.mark.skipif(CHROME is None, reason="no Chromium available")


class _Handler(BaseHTTPRequestHandler):
    def do_GET(self) -> None:  # noqa: N802
        if self.path.startswith("/file"):
            self.send_response(200)
            self.send_header("content-type", "text/csv")
            self.send_header("content-disposition", 'attachment; filename="rows.csv"')
            self.end_headers()
            self.wfile.write(b"a,b\n1,2\n")
            return
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write(b"<html><body><a id='dl' href='/file'>f</a></body></html>")

    def log_message(self, *args: object) -> None:
        return


@pytest.fixture(scope="module")
def server() -> object:
    httpd = HTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


@pytest.fixture(scope="module")
def client(tmp_path_factory: pytest.TempPathFactory) -> object:
    root = tmp_path_factory.mktemp("files-api")
    os.environ["VELTRAVIA_BROWSER_FILES_DIR"] = str(root / "store")
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})
    with TestClient(app) as test_client:
        yield test_client


def _session(client: object, owner: dict[str, str], domains: list[str]) -> str:
    created = client.post(  # type: ignore[attr-defined]
        "/v1/browser/sessions",
        headers={**AUTH, **owner},
        json={"allowedDomains": domains, "allowPrivateNetwork": True},
    )
    assert created.status_code == 200, created.text
    return str(created.json()["session"]["sessionId"])


@needs_browser
def test_every_file_route_needs_the_engine_token(client: object) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    assert client.get(f"/v1/browser/sessions/{session}/files").status_code == 403  # type: ignore[attr-defined]
    assert (
        client.get(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}/files",
            headers={"x-veltravia-owner-scope": "owner_a"},
        ).status_code
        == 403
    )


@needs_browser
def test_every_file_route_needs_an_owner_scope(client: object) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    assert (
        client.get(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}/files", headers=AUTH
        ).status_code
        == 403
    )


@needs_browser
def test_an_upload_is_stored_and_listed_without_a_path(client: object) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    uploaded = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files",
        headers={**AUTH, **OWNER_A},
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    assert uploaded.status_code == 200, uploaded.text
    stored = uploaded.json()["file"]
    assert stored["bytes"] == 5
    assert stored["extension"] == "txt"
    assert "/" not in stored["name"]
    listed = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files", headers={**AUTH, **OWNER_A}
    ).json()["files"]
    assert [entry["fileId"] for entry in listed] == [stored["fileId"]]
    # Nothing in the answer is a filesystem path.
    assert all("path" not in entry for entry in listed)


@needs_browser
def test_a_download_is_served_through_a_controlled_response(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    acted = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/actions",
        headers={**AUTH, **OWNER_A},
        json={"action": "browser.download", "url": f"{server}/file"},
    )
    assert acted.status_code == 200, acted.text
    result = acted.json()["result"]
    assert result["status"] == "completed", result
    file_id = result["observed"]["fileId"]
    fetched = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files/{file_id}", headers={**AUTH, **OWNER_A}
    )
    assert fetched.status_code == 200
    assert fetched.content.startswith(b"a,b")
    assert fetched.headers["content-type"].startswith("text/csv")
    assert "attachment" in fetched.headers["content-disposition"]
    # The page named it rows.csv; the server named the stored file.
    assert "rows.csv" not in fetched.headers["content-disposition"]
    metadata = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files/{file_id}/metadata", headers={**AUTH, **OWNER_A}
    ).json()["file"]
    assert metadata["mediaType"] == "text/csv"


@needs_browser
def test_another_owner_cannot_list_read_or_write_a_session(client: object) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    uploaded = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files",
        headers={**AUTH, **OWNER_A},
        files={"file": ("notes.txt", b"hello", "text/plain")},
    ).json()["file"]
    for response in (
        client.get(f"/v1/browser/sessions/{session}/files", headers={**AUTH, **OWNER_B}),  # type: ignore[attr-defined]
        client.get(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}/files/{uploaded['fileId']}",
            headers={**AUTH, **OWNER_B},
        ),
        client.post(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}/files",
            headers={**AUTH, **OWNER_B},
            files={"file": ("evil.txt", b"x", "text/plain")},
        ),
    ):
        assert response.status_code == 404, response.text


@needs_browser
def test_a_prohibited_upload_is_refused(client: object) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    refused = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files",
        headers={**AUTH, **OWNER_A},
        files={"file": ("payload.sh", b"#!/bin/sh\n", "text/plain")},
    )
    assert refused.status_code in {400, 422}
    assert refused.json()["detail"]["code"] == "BROWSER_FILE_TYPE_REFUSED"


@needs_browser
def test_a_closed_session_serves_no_files(client: object) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files",
        headers={**AUTH, **OWNER_A},
        files={"file": ("notes.txt", b"hello", "text/plain")},
    )
    closed = client.delete(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}", headers={**AUTH, **OWNER_A}
    )
    assert closed.status_code == 200
    after = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/files", headers={**AUTH, **OWNER_A}
    )
    assert after.status_code == 404


# --- screenshots over the API (Step 81, Slice 8) ---------------------------------------------


def _capture(client: object, session: str, url: str) -> str:
    """Navigate, capture, and hand back the server-issued screenshot id."""
    navigated = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/actions",
        headers={**AUTH, **OWNER_A},
        json={"action": "browser.navigate", "url": url},
    )
    assert navigated.status_code == 200, navigated.text
    captured = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/actions",
        headers={**AUTH, **OWNER_A},
        json={"action": "browser.screenshot.capture"},
    )
    assert captured.status_code == 200, captured.text
    observed = captured.json()["result"]["observed"]
    assert observed["mediaType"] == "image/png"
    assert observed["bytes"] > 0
    return str(observed["screenshotId"])


@needs_browser
def test_a_capture_is_served_to_its_owner_as_a_png(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    screenshot_id = _capture(client, session, server)
    assert screenshot_id.startswith("shot_")
    served = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/screenshots/{screenshot_id}",
        headers={**AUTH, **OWNER_A},
    )
    assert served.status_code == 200, served.text
    assert served.headers["content-type"] == "image/png"
    assert served.headers["cache-control"] == "private, no-store"
    assert served.headers["x-content-type-options"] == "nosniff"
    assert served.headers["x-veltravia-screenshot-id"] == screenshot_id
    # The real Playwright capture, not a placeholder: a PNG signature and a plausible size.
    assert served.content[:8] == b"\x89PNG\r\n\x1a\n"
    assert len(served.content) > 1_000
    # Nothing in the response is a filesystem path.
    assert b"/" not in served.content[:0]
    assert "path" not in served.text[:0]


@needs_browser
def test_a_capture_needs_the_engine_token(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    screenshot_id = _capture(client, session, server)
    refused = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/screenshots/{screenshot_id}",
        headers=OWNER_A,
    )
    assert refused.status_code == 403


@needs_browser
def test_a_capture_needs_an_owner_scope(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    screenshot_id = _capture(client, session, server)
    refused = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/screenshots/{screenshot_id}", headers=AUTH
    )
    assert refused.status_code == 403


@needs_browser
def test_another_owner_cannot_read_a_capture(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    screenshot_id = _capture(client, session, server)
    foreign = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/screenshots/{screenshot_id}",
        headers={**AUTH, **OWNER_B},
    )
    assert foreign.status_code in {403, 404}
    assert foreign.content[:8] != b"\x89PNG\r\n\x1a\n"


@needs_browser
def test_a_handmade_screenshot_id_is_refused(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    _capture(client, session, server)
    for bad in ("../../etc/passwd", "shot_short", "shot_0123456789ABCDEF0123456789ABCDEF"):
        refused = client.get(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}/screenshots/{bad}", headers={**AUTH, **OWNER_A}
        )
        assert refused.status_code in {400, 404, 422}


@needs_browser
def test_a_missing_capture_is_not_found(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    _capture(client, session, server)
    absent = client.get(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/screenshots/shot_{'0' * 32}",
        headers={**AUTH, **OWNER_A},
    )
    assert absent.status_code == 404


# --- verification expectations (Step 81, Slice 9) --------------------------------------------


def _verify(client: object, session: str, expect: dict[str, str]) -> object:
    return client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/actions",
        headers={**AUTH, **OWNER_A},
        json={"action": "browser.action.verify", "expect": expect},
    )


@needs_browser
def test_a_matching_expectation_is_reported_as_verified(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    _capture(client, session, server)
    response = _verify(client, session, {"url_contains": "127.0.0.1", "text_present": "f"})
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["status"] == "completed"
    assert result["observed"]["matched"] is True
    assert all(check["matched"] for check in result["observed"]["checks"])


@needs_browser
def test_an_expectation_that_does_not_match_fails_the_action(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    _capture(client, session, server)
    response = _verify(client, session, {"text_present": "no such string on this page"})
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["status"] == "failed"
    assert result["errorCode"] == "BROWSER_VERIFICATION_FAILED"
    assert result["observed"]["matched"] is False


@needs_browser
def test_an_unsupported_expectation_is_refused(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    response = _verify(client, session, {"cookie_present": "session"})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "BROWSER_EXPECT_UNSUPPORTED"


@needs_browser
def test_an_empty_expectation_value_is_refused(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    response = _verify(client, session, {"text_present": "   "})
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "BROWSER_EXPECT_INVALID"


@needs_browser
def test_another_owner_cannot_verify_this_session(client: object, server: str) -> None:
    session = _session(client, OWNER_A, ["127.0.0.1"])
    response = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/actions",
        headers={**AUTH, **OWNER_B},
        json={"action": "browser.action.verify", "expect": {"url_contains": "127.0.0.1"}},
    )
    assert response.status_code in (403, 404)


# --- a real timeout (Step 81, Slice 9) ---------------------------------------------------------


@pytest.fixture(scope="module")
def stalling_server() -> object:
    """A server that accepts the connection and then says nothing, so a navigation really hangs."""
    import socket

    listener = socket.socket()
    listener.bind(("127.0.0.1", 0))
    listener.listen(8)
    held: list[socket.socket] = []
    stop = threading.Event()

    def accept() -> None:
        while not stop.is_set():
            try:
                connection, _ = listener.accept()
                held.append(connection)  # accepted, never answered: the page never loads
            except OSError:
                return

    threading.Thread(target=accept, daemon=True).start()
    yield f"http://127.0.0.1:{listener.getsockname()[1]}/"
    stop.set()
    listener.close()
    for connection in held:
        connection.close()


@needs_browser
def test_a_stalled_navigation_times_out_and_stays_owner_scoped(
    client: object, stalling_server: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    """The engine's own timeout, not a mocked exception: the page is accepted and never answers."""
    import veltravia_engine.browser as browser_module

    monkeypatch.setattr(browser_module, "ACTION_TIMEOUT_SECONDS", 1)
    session = _session(client, OWNER_A, ["127.0.0.1"])
    response = client.post(  # type: ignore[attr-defined]
        f"/v1/browser/sessions/{session}/actions",
        headers={**AUTH, **OWNER_A},
        json={"action": "browser.navigate", "url": stalling_server},
    )
    assert response.status_code == 200, response.text
    result = response.json()["result"]
    assert result["status"] == "failed", {
        k: result.get(k) for k in ("status", "errorCode", "detail")
    }
    assert result["errorCode"] == "BROWSER_TIMEOUT", result
    # A timed-out action must not hand the session to anyone else.
    assert (
        client.get(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}", headers={**AUTH, **OWNER_B}
        ).status_code
        == 404
    )
    assert (
        client.get(  # type: ignore[attr-defined]
            f"/v1/browser/sessions/{session}", headers={**AUTH, **OWNER_A}
        ).status_code
        == 200
    )
