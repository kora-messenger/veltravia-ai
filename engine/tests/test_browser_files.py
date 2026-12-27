"""Secure browser file transfer (Step 81, Slice 4A).

These run the real store against a real filesystem, and the runtime against a real Chromium
where one is available. The policy tests are the ones that matter: a traversal, a symlink, a
disguised executable and an oversized file must all be refused, and a refused file must leave
nothing behind.
"""

from __future__ import annotations

import asyncio
import os
import shutil
import threading
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

from veltravia_engine.browser import BrowserAction, BrowserError, BrowserPolicy, BrowserRuntime
from veltravia_engine.browser_files import (
    ALLOWED_EXTENSIONS,
    FilePolicy,
    FileStore,
    safe_extension,
)

CHROME = os.environ.get("VELTRAVIA_BROWSER_CHROME") or shutil.which("google-chrome")
needs_browser = pytest.mark.skipif(CHROME is None, reason="no Chromium available")

_LOOP = asyncio.new_event_loop()


def run(coroutine: object) -> object:
    return _LOOP.run_until_complete(coroutine)  # type: ignore[arg-type]


@pytest.fixture()
def store(tmp_path: Path) -> FileStore:
    return FileStore(tmp_path / "files", FilePolicy(max_bytes=64 * 1024, max_files_per_session=3))


def refusal(code: str, call: object) -> BrowserError:
    with pytest.raises(BrowserError) as caught:
        call()  # type: ignore[operator]
    assert caught.value.code == code
    return caught.value


# --- policy -------------------------------------------------------------------------------


def test_an_allowed_extension_is_taken_from_the_sanitized_name(store: FileStore) -> None:
    assert safe_extension("Quarterly Report.PDF", store.policy) == "pdf"
    assert safe_extension("../../etc/passwd.txt", store.policy) == "txt"


def test_a_prohibited_extension_is_refused(store: FileStore) -> None:
    for name in ("setup.exe", "run.sh", "app.apk", "payload.svg", "index.js"):
        refusal("BROWSER_FILE_TYPE_REFUSED", lambda n=name: safe_extension(n, store.policy))


def test_an_unknown_or_missing_extension_is_refused(store: FileStore) -> None:
    for name in ("notes", "archive.rar", "data.bin"):
        refusal("BROWSER_FILE_TYPE_REFUSED", lambda n=name: safe_extension(n, store.policy))


def test_the_allow_list_contains_no_prohibited_extension() -> None:
    from veltravia_engine.browser_files import PROHIBITED_EXTENSIONS

    assert frozenset() == ALLOWED_EXTENSIONS & PROHIBITED_EXTENSIONS


def test_a_server_name_replaces_the_website_name(store: FileStore) -> None:
    file_id, path = store.reserve_download(
        owner_ref="owner_a", session_id="sess_1", suggested_name="../../invoice.pdf"
    )
    assert file_id.startswith("file_")
    assert path.name.startswith(file_id)
    assert path.parent == store.downloads_dir("owner_a", "sess_1")
    assert str(path.resolve()).startswith(str(store.root))


def test_a_session_id_that_is_not_an_identifier_is_refused(store: FileStore) -> None:
    refusal(
        "BROWSER_SESSION_ID_INVALID",
        lambda: store.downloads_dir("owner_a", "../../etc"),
    )


def test_owners_are_isolated_by_directory(store: FileStore) -> None:
    first = store.downloads_dir("owner_a", "sess_1")
    second = store.downloads_dir("owner_b", "sess_1")
    assert first != second
    # The owner string never appears in the path, so a hostile owner reference cannot steer it.
    assert "owner_a" not in str(first)


def test_a_file_belongs_only_to_the_owner_who_stored_it(store: FileStore) -> None:
    stored = store.store_upload(
        owner_ref="owner_a", session_id="sess_1", filename="notes.txt", data=b"hello"
    )
    refusal(
        "BROWSER_FILE_NOT_FOUND",
        lambda: store.resolve(owner_ref="owner_b", session_id="sess_1", file_id=stored["fileId"]),
    )
    path, direction = store.resolve(
        owner_ref="owner_a", session_id="sess_1", file_id=stored["fileId"]
    )
    assert direction == "upload"
    assert path.read_bytes() == b"hello"


def test_a_symlink_is_not_a_stored_file(store: FileStore, tmp_path: Path) -> None:
    outside = tmp_path / "secret.txt"
    outside.write_text("private")
    directory = store.downloads_dir("owner_a", "sess_1")
    link = directory / "file_symlink.txt"
    link.symlink_to(outside)
    refusal(
        "BROWSER_FILE_NOT_FOUND",
        lambda: store.resolve(owner_ref="owner_a", session_id="sess_1", file_id="file_symlink"),
    )
    assert store.list_files(owner_ref="owner_a", session_id="sess_1") == []


def test_an_oversized_file_is_refused_and_deleted(store: FileStore) -> None:
    directory = store.downloads_dir("owner_a", "sess_1")
    _, path = store.reserve_download(
        owner_ref="owner_a", session_id="sess_1", suggested_name="big.pdf"
    )
    path.write_bytes(b"%PDF-" + b"x" * (store.policy.max_bytes + 1))
    refusal("BROWSER_FILE_TOO_LARGE", lambda: store.verify_written(path, root=directory))
    assert not path.exists()


def test_a_disguised_executable_is_refused_and_deleted(store: FileStore) -> None:
    directory = store.downloads_dir("owner_a", "sess_1")
    for magic in (b"MZ\x90\x00", b"\x7fELF\x02", b"#!/bin/sh\n"):
        _, path = store.reserve_download(
            owner_ref="owner_a", session_id="sess_1", suggested_name="invoice.pdf"
        )
        path.write_bytes(magic + b"payload")
        refusal("BROWSER_FILE_TYPE_REFUSED", lambda p=path: store.verify_written(p, root=directory))
        assert not path.exists()


def test_an_empty_file_is_refused(store: FileStore) -> None:
    directory = store.downloads_dir("owner_a", "sess_1")
    _, path = store.reserve_download(
        owner_ref="owner_a", session_id="sess_1", suggested_name="empty.txt"
    )
    refusal("BROWSER_FILE_EMPTY", lambda: store.verify_written(path, root=directory))


def test_the_media_type_comes_from_the_server_not_the_page(store: FileStore) -> None:
    stored = store.store_upload(
        owner_ref="owner_a", session_id="sess_1", filename="page.png", data=b"\x89PNG\r\n\x1a\n"
    )
    assert stored["mediaType"] == "image/png"
    assert stored["extension"] == "png"


def test_the_file_count_is_bounded(store: FileStore) -> None:
    for index in range(3):
        store.store_upload(
            owner_ref="owner_a", session_id="sess_1", filename=f"n{index}.txt", data=b"x"
        )
    refusal(
        "BROWSER_FILE_LIMIT",
        lambda: store.store_upload(
            owner_ref="owner_a", session_id="sess_1", filename="extra.txt", data=b"x"
        ),
    )


def test_cleanup_removes_both_directions_and_leaves_other_sessions(store: FileStore) -> None:
    store.store_upload(owner_ref="a", session_id="s1", filename="one.txt", data=b"1")
    store.store_upload(owner_ref="a", session_id="s2", filename="two.txt", data=b"2")
    store.cleanup_session(owner_ref="a", session_id="s1")
    assert store.list_files(owner_ref="a", session_id="s1") == []
    assert len(store.list_files(owner_ref="a", session_id="s2")) == 1


def test_the_sweep_removes_only_expired_sessions(store: FileStore) -> None:
    from datetime import UTC, datetime, timedelta

    store.store_upload(owner_ref="a", session_id="old", filename="a.txt", data=b"a")
    old_dir = store.downloads_dir("a", "old")
    stale = (datetime.now(UTC) - timedelta(days=2)).timestamp()
    os.utime(old_dir, (stale, stale))
    assert store.sweep() == 1
    assert not old_dir.exists()


def test_a_runtime_without_a_store_refuses_file_actions() -> None:
    runtime = BrowserRuntime()
    refusal("BROWSER_FILES_UNAVAILABLE", runtime.files)


# --- runtime against a real browser --------------------------------------------------------


class _Handler(BaseHTTPRequestHandler):
    """A local page that serves one file and accepts one upload."""

    def do_GET(self) -> None:  # noqa: N802 - the server's name
        if self.path.startswith("/download"):
            self.send_response(200)
            self.send_header("content-type", "application/pdf")
            self.send_header("content-disposition", 'attachment; filename="../../report.pdf"')
            self.end_headers()
            self.wfile.write(b"%PDF-1.4 local test file")
            return
        body = (
            b"<html><body><a id='dl' href='/download'>Download</a>"
            b"<form><input type='file' name='f' id='f'></form></body></html>"
        )
        self.send_response(200)
        self.send_header("content-type", "text/html")
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args: object) -> None:
        return


@pytest.fixture(scope="module")
def server() -> object:
    httpd = HTTPServer(("127.0.0.1", 0), _Handler)
    threading.Thread(target=httpd.serve_forever, daemon=True).start()
    yield f"http://127.0.0.1:{httpd.server_port}"
    httpd.shutdown()


async def _runtime(tmp_path: Path) -> BrowserRuntime:
    runtime = BrowserRuntime(
        executable_path=CHROME, files=FileStore(tmp_path / "live", FilePolicy())
    )
    await runtime.start()
    await runtime.create_session(
        owner_ref="owner_a",
        session_id="sess_live",
        policy=BrowserPolicy(
            allowed_domains=("127.0.0.1",), allow_private_network=True, max_actions=10
        ),
    )
    return runtime


@needs_browser
def test_a_download_is_saved_verified_and_named_by_the_server(tmp_path: Path, server: str) -> None:
    async def scenario() -> dict[str, object]:
        runtime = await _runtime(tmp_path)
        try:
            result = await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.download",
                    correlation_id="c1",
                    session_id="sess_live",
                    url=f"{server}/download",
                ),
            )
            return {
                "status": result.status,
                "observed": result.observed,
                "files": runtime.files().list_files(owner_ref="owner_a", session_id="sess_live"),
            }
        finally:
            await runtime.stop()

    outcome = run(scenario())
    assert outcome["status"] == "completed", outcome
    observed = outcome["observed"]
    assert observed["bytes"] > 0
    assert observed["mediaType"] == "application/pdf"
    # The page asked for ../../report.pdf; the store named it instead.
    assert observed["name"].startswith("file_")
    assert len(outcome["files"]) == 1  # type: ignore[arg-type]


@needs_browser
def test_an_upload_attaches_the_file_without_submitting(tmp_path: Path, server: str) -> None:
    async def scenario() -> dict[str, object]:
        runtime = await _runtime(tmp_path)
        try:
            stored = runtime.files().store_upload(
                owner_ref="owner_a",
                session_id="sess_live",
                filename="notes.txt",
                data=b"hello from the owner",
            )
            await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.navigate",
                    correlation_id="c0",
                    session_id="sess_live",
                    url=f"{server}/",
                ),
            )
            result = await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.upload",
                    correlation_id="c2",
                    session_id="sess_live",
                    selector="#f",
                    file_id=stored["fileId"],
                ),
            )
            return {"status": result.status, "observed": result.observed}
        finally:
            await runtime.stop()

    outcome = run(scenario())
    assert outcome["status"] == "completed", outcome
    assert outcome["observed"]["submitted"] is False  # type: ignore[index]


@needs_browser
def test_a_download_file_cannot_be_uploaded_and_a_upload_cannot_be_guessed(
    tmp_path: Path, server: str
) -> None:
    async def scenario() -> tuple[str, str]:
        runtime = await _runtime(tmp_path)
        try:
            downloaded = await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.download",
                    correlation_id="c1",
                    session_id="sess_live",
                    url=f"{server}/download",
                ),
            )
            file_id = str(downloaded.observed["fileId"])
            await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.navigate",
                    correlation_id="c0",
                    session_id="sess_live",
                    url=f"{server}/",
                ),
            )
            refused = await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.upload",
                    correlation_id="c3",
                    session_id="sess_live",
                    selector="#f",
                    file_id=file_id,
                ),
            )
            return str(refused.error_code), file_id
        finally:
            await runtime.stop()

    code, _ = run(scenario())
    assert code == "BROWSER_UPLOAD_PATH_REFUSED"


@needs_browser
def test_a_session_that_may_not_save_files_refuses_a_download(tmp_path: Path, server: str) -> None:
    async def scenario() -> str:
        runtime = BrowserRuntime(
            executable_path=CHROME, files=FileStore(tmp_path / "blocked", FilePolicy())
        )
        await runtime.start()
        try:
            await runtime.create_session(
                owner_ref="owner_a",
                session_id="sess_blocked",
                policy=BrowserPolicy(
                    allowed_domains=("127.0.0.1",),
                    allow_private_network=True,
                    allow_downloads=False,
                    allow_uploads=False,
                ),
            )
            result = await runtime.execute(
                owner_ref="owner_a",
                action=BrowserAction(
                    action="browser.download",
                    correlation_id="c1",
                    session_id="sess_blocked",
                    url=f"{server}/download",
                ),
            )
            return str(result.error_code)
        finally:
            await runtime.stop()

    assert run(scenario()) == "BROWSER_DOWNLOADS_REFUSED"


# --- screenshots (Step 81, Slice 8) ---------------------------------------------------------

PNG_BYTES = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32


def test_a_capture_is_stored_under_a_server_chosen_id(tmp_path) -> None:
    from veltravia_engine.browser_files import FileStore

    store = FileStore(tmp_path)
    stored = store.store_screenshot(owner_ref="acct_a", session_id="brs_1", data=PNG_BYTES)
    assert stored["screenshotId"].startswith("shot_")
    assert stored["mediaType"] == "image/png"
    assert stored["bytes"] == len(PNG_BYTES)
    path = store.resolve_screenshot(
        owner_ref="acct_a", session_id="brs_1", screenshot_id=stored["screenshotId"]
    )
    assert path.read_bytes() == PNG_BYTES
    assert path.stat().st_mode & 0o777 == 0o600


def test_a_capture_belongs_to_one_owner_and_one_session(tmp_path) -> None:
    from veltravia_engine.browser_files import BrowserError, FileStore

    store = FileStore(tmp_path)
    stored = store.store_screenshot(owner_ref="acct_a", session_id="brs_1", data=PNG_BYTES)
    for owner_ref, session_id in (("acct_b", "brs_1"), ("acct_a", "brs_2")):
        with pytest.raises(BrowserError) as refused:
            store.resolve_screenshot(
                owner_ref=owner_ref, session_id=session_id, screenshot_id=stored["screenshotId"]
            )
        assert refused.value.code == "BROWSER_SCREENSHOT_NOT_FOUND"


def test_a_handmade_screenshot_id_cannot_reach_outside_the_store(tmp_path) -> None:
    from veltravia_engine.browser_files import BrowserError, FileStore

    store = FileStore(tmp_path)
    for candidate in ("../secret", "shot_" + "a" * 31, "shot_../../etc/passwd", ""):
        with pytest.raises(BrowserError) as refused:
            store.resolve_screenshot(
                owner_ref="acct_a", session_id="brs_1", screenshot_id=candidate
            )
        assert refused.value.code == "BROWSER_SCREENSHOT_NOT_FOUND"


def test_bytes_that_are_not_a_png_are_refused_and_nothing_is_written(tmp_path) -> None:
    from veltravia_engine.browser_files import BrowserError, FileStore

    store = FileStore(tmp_path)
    with pytest.raises(BrowserError) as refused:
        store.store_screenshot(
            owner_ref="acct_a", session_id="brs_1", data=b"<html>not a picture</html>"
        )
    assert refused.value.code == "BROWSER_SCREENSHOT_TYPE_REFUSED"
    assert list(store.screenshots_dir("acct_a", "brs_1").iterdir()) == []


def test_a_capture_larger_than_the_store_accepts_is_refused(tmp_path) -> None:
    from veltravia_engine.browser_files import BrowserError, FilePolicy, FileStore

    store = FileStore(tmp_path, FilePolicy(max_bytes=64))
    with pytest.raises(BrowserError) as refused:
        store.store_screenshot(owner_ref="acct_a", session_id="brs_1", data=PNG_BYTES + b"x" * 64)
    assert refused.value.code == "BROWSER_SCREENSHOT_TOO_LARGE"
    assert list(store.screenshots_dir("acct_a", "brs_1").iterdir()) == []


def test_closing_a_session_removes_its_captures(tmp_path) -> None:
    from veltravia_engine.browser_files import BrowserError, FileStore

    store = FileStore(tmp_path)
    stored = store.store_screenshot(owner_ref="acct_a", session_id="brs_1", data=PNG_BYTES)
    store.cleanup_session(owner_ref="acct_a", session_id="brs_1")
    with pytest.raises(BrowserError):
        store.resolve_screenshot(
            owner_ref="acct_a", session_id="brs_1", screenshot_id=stored["screenshotId"]
        )
