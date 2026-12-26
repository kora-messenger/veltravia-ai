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
