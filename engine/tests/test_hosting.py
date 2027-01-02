"""Production hosting contract: readiness, shutdown and the token gate (Step 81, Slice 11)."""

from __future__ import annotations

import os
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

import veltravia_engine.app as app_module
from veltravia_engine.app import browser_storage_dir, chromium_path, create_app

TOKEN = "hosting-token"
AUTH = {"authorization": f"Bearer {TOKEN}"}


@pytest.fixture()
def storage(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> Path:
    monkeypatch.setenv("VELTRAVIA_BROWSER_FILES_DIR", str(tmp_path / "files"))
    return tmp_path / "files"


def test_liveness_answers_without_a_token_but_readiness_does_not(
    storage: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(app_module, "chromium_path", lambda: "/usr/bin/chromium")
    app = create_app({})
    with TestClient(app) as client:
        # Liveness stays cheap: it must not restart a healthy process over a missing dependency.
        assert client.get("/health").status_code == 200
        ready = client.get("/ready")
        assert ready.status_code == 503
        assert ready.json()["checks"]["tokenConfigured"] is False


def test_readiness_reports_each_dependency(storage: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(app_module, "chromium_path", lambda: "/usr/bin/chromium")
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})
    with TestClient(app) as client:
        ready = client.get("/ready")
        assert ready.status_code == 200, ready.text
        body = ready.json()
        assert body["status"] == "ready"
        assert body["checks"] == {
            "tokenConfigured": True,
            "chromium": True,
            "storageWritable": True,
        }


def test_readiness_refuses_an_engine_with_no_chromium(
    storage: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(app_module, "chromium_path", lambda: None)
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})
    with TestClient(app) as client:
        ready = client.get("/ready")
        assert ready.status_code == 503
        assert ready.json()["checks"]["chromium"] is False
        assert ready.json()["status"] == "not-ready"


def test_chromium_path_honours_the_configured_binary(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    binary = tmp_path / "chrome"
    binary.write_text("#!/bin/sh\n")
    monkeypatch.setenv("VELTRAVIA_CHROME_PATH", str(binary))
    assert chromium_path() == str(binary)
    monkeypatch.setenv("VELTRAVIA_CHROME_PATH", str(tmp_path / "absent"))
    assert chromium_path() is None


def test_chromium_path_finds_a_playwright_download(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("VELTRAVIA_CHROME_PATH", raising=False)
    monkeypatch.delenv("VELTRAVIA_BROWSER_CHROME", raising=False)
    monkeypatch.setenv("PLAYWRIGHT_BROWSERS_PATH", str(tmp_path))
    assert chromium_path() is None
    chrome = tmp_path / "chromium-1200" / "chrome-linux" / "chrome"
    chrome.parent.mkdir(parents=True)
    chrome.write_text("#!/bin/sh\n")
    assert chromium_path() == str(chrome)


def test_the_storage_directory_is_created_and_reported(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    target = tmp_path / "nested" / "files"
    monkeypatch.setenv("VELTRAVIA_BROWSER_FILES_DIR", str(target))
    assert browser_storage_dir() == str(target)
    assert target.is_dir()


def test_unauthenticated_browser_calls_are_refused(storage: Path) -> None:
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})
    with TestClient(app) as client:
        assert client.get("/v1/browser/sessions").status_code == 403
        assert (
            client.get(
                "/v1/browser/sessions", headers={"authorization": "Bearer not-the-token"}
            ).status_code
            == 403
        )


def test_shutdown_closes_the_browser_runtime(storage: Path) -> None:
    """SIGTERM must not leave Chromium running behind a dead engine."""
    stopped: list[str] = []
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})

    async def record_stop() -> None:
        stopped.append("stopped")

    app.state.browser.stop = record_stop  # type: ignore[method-assign]
    with TestClient(app):
        pass
    assert stopped == ["stopped"]


def test_a_tokenless_engine_refuses_every_browser_call(storage: Path) -> None:
    app = create_app({})
    with TestClient(app) as client:
        response = client.get("/v1/browser/sessions", headers=AUTH)
        assert response.status_code == 503
        assert response.json()["detail"]["code"] == "ENGINE_TOKEN_REQUIRED"


def test_no_browser_is_launched_at_import(storage: Path) -> None:
    """Readiness must not cost a browser: the runtime starts on first use, not on boot."""
    app = create_app({"VELTRAVIA_ENGINE_TOKEN": TOKEN})
    assert app.state.browser._started is False  # noqa: SLF001 - the point of the test
    assert os.path.isdir(browser_storage_dir())
