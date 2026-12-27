"""File transfer for the browser runtime (Step 81, Slice 4A).

Three rules decide everything here.

1. A website does not name files. The server does: an opaque id plus an extension taken from an
   explicit allow-list. A name arriving from a page is only ever a hint for the human.
2. A path is never built from user input. Owners and sessions are hashed into directory names,
   every resolved path is compared against the real root, and files are opened with O_NOFOLLOW
   so a symlink cannot be used as a door.
3. Nothing is reported as saved until it has been written, sized, sniffed and accepted. A partial
   write is deleted, not published.

Nothing in this module returns a filesystem path to a caller. The API layer answers with a file
id and safe metadata, and reads the bytes itself.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any, Final

from .browser import BrowserError, sanitize_filename

#: Extensions a browser session may save. Everything else is refused, including every extension
#: that a browser or an operating system might execute.
ALLOWED_EXTENSIONS: Final = frozenset(
    {
        "csv",
        "doc",
        "docx",
        "gif",
        "jpeg",
        "jpg",
        "json",
        "md",
        "ods",
        "odt",
        "pdf",
        "png",
        "pptx",
        "rtf",
        "txt",
        "webp",
        "xls",
        "xlsx",
        "xml",
        "zip",
    }
)

#: Extensions refused even if somebody adds them to the allow-list later.
PROHIBITED_EXTENSIONS: Final = frozenset(
    {
        "apk",
        "app",
        "bat",
        "bin",
        "cmd",
        "com",
        "dll",
        "dmg",
        "exe",
        "hta",
        "iso",
        "jar",
        "js",
        "jse",
        "lnk",
        "mjs",
        "msi",
        "pif",
        "ps1",
        "scr",
        "sh",
        "svg",
        "vbs",
        "wsf",
    }
)

#: The media type the server will claim for an extension. It is the server's answer, never the
#: page's: a page claiming text/html for a .png is how a stored XSS is delivered.
MEDIA_TYPES: Final = {
    "csv": "text/csv",
    "doc": "application/msword",
    "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "gif": "image/gif",
    "jpeg": "image/jpeg",
    "jpg": "image/jpeg",
    "json": "application/json",
    "md": "text/markdown",
    "ods": "application/vnd.oasis.opendocument.spreadsheet",
    "odt": "application/vnd.oasis.opendocument.text",
    "pdf": "application/pdf",
    "png": "image/png",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "rtf": "application/rtf",
    "txt": "text/plain",
    "webp": "image/webp",
    "xls": "application/vnd.ms-excel",
    "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "xml": "application/xml",
    "zip": "application/zip",
}

#: First bytes that betray an executable or a script, whatever the extension says.
_MAGIC_REFUSALS: Final = (
    (b"MZ", "a Windows executable"),
    (b"\x7fELF", "an ELF executable"),
    (b"\xca\xfe\xba\xbe", "a Mach-O or Java class file"),
    (b"#!", "a script"),
    (b"%PDF-", None),  # PDFs are allowed; listed so the tuple stays explicit about what is known
)

_SAFE_ID: Final = re.compile(r"^[A-Za-z0-9_-]{1,64}$")

SCREENSHOT_MEDIA_TYPE = "image/png"
#: A PNG always starts with these eight bytes. Checked before anything is written, so the store
#: never holds a file it calls a screenshot that is not one.
PNG_MAGIC = b"\x89PNG\r\n\x1a\n"
_SCREENSHOT_ID = re.compile(r"^shot_[0-9a-f]{32}$")


@dataclass(frozen=True)
class FilePolicy:
    """What may be stored, and how much of it."""

    max_bytes: int = 8 * 1024 * 1024
    max_files_per_session: int = 20
    retention: timedelta = timedelta(hours=24)
    allowed_extensions: frozenset[str] = ALLOWED_EXTENSIONS


def _hashed(value: str, salt: str) -> str:
    """A directory name derived from an identifier, never the identifier itself."""
    return hashlib.sha256(f"{salt}:{value}".encode()).hexdigest()[:32]


def safe_extension(name: str, policy: FilePolicy) -> str:
    """The extension this file may be stored under, or a refusal.

    The extension is taken from the sanitized name, lowercased, and then checked against two
    lists: it must be allowed, and it must not be prohibited. A file with no extension, or with
    one nobody allowed, is refused rather than guessed at.
    """
    cleaned = sanitize_filename(name)
    _, _, suffix = cleaned.rpartition(".")
    extension = suffix.lower()
    if extension == "" or extension == cleaned.lower():
        raise BrowserError("BROWSER_FILE_TYPE_REFUSED", "a stored file needs a known extension")
    if extension in PROHIBITED_EXTENSIONS or extension not in policy.allowed_extensions:
        raise BrowserError(
            "BROWSER_FILE_TYPE_REFUSED", f".{extension} files are not stored by this deployment"
        )
    return extension


class FileStore:
    """Owner- and session-isolated storage for browser transfers."""

    def __init__(self, root: Path | str, policy: FilePolicy | None = None) -> None:
        self._root = Path(root).resolve()
        self._policy = policy or FilePolicy()
        self._root.mkdir(parents=True, exist_ok=True)

    @property
    def root(self) -> Path:
        return self._root

    @property
    def policy(self) -> FilePolicy:
        return self._policy

    # --- layout ---------------------------------------------------------------------------

    def _owner_dir(self, owner_ref: str) -> Path:
        if not owner_ref.strip():
            raise BrowserError("BROWSER_OWNER_SCOPE_REQUIRED", "a file operation needs an owner")
        path = self._root / _hashed(owner_ref, "owner")
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        return path

    def _session_dir(self, owner_ref: str, session_id: str, kind: str) -> Path:
        if not _SAFE_ID.match(session_id):
            raise BrowserError("BROWSER_SESSION_ID_INVALID", "that session id is not usable")
        path = self._owner_dir(owner_ref) / _hashed(session_id, kind)
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
        return path

    def downloads_dir(self, owner_ref: str, session_id: str) -> Path:
        return self._session_dir(owner_ref, session_id, "downloads")

    def uploads_dir(self, owner_ref: str, session_id: str) -> Path:
        return self._session_dir(owner_ref, session_id, "uploads")

    def screenshots_dir(self, owner_ref: str, session_id: str) -> Path:
        """Captures live beside the session's transfers, never in a public or shared directory."""
        return self._session_dir(owner_ref, session_id, "screenshots")

    def _inside(self, path: Path, root: Path) -> Path:
        """The real path, proven to sit under the real root and not to be a symlink."""
        resolved = path.resolve()
        if not str(resolved).startswith(str(root.resolve()) + os.sep):
            raise BrowserError("BROWSER_FILE_PATH_REFUSED", "that path is outside the store")
        if path.is_symlink():
            raise BrowserError("BROWSER_FILE_PATH_REFUSED", "a symlink is not a stored file")
        return resolved

    # --- writing --------------------------------------------------------------------------

    def reserve_download(
        self, *, owner_ref: str, session_id: str, suggested_name: str
    ) -> tuple[str, Path]:
        """Reserve a server-named destination for a download. Returns (file id, path)."""
        directory = self.downloads_dir(owner_ref, session_id)
        self._enforce_count(directory)
        extension = safe_extension(suggested_name, self._policy)
        file_id = f"file_{uuid.uuid4().hex}"
        path = directory / f"{file_id}.{extension}"
        # O_EXCL: if this id somehow exists, fail rather than reuse another transfer's file.
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        os.close(descriptor)
        return file_id, path

    def _enforce_count(self, directory: Path) -> None:
        existing = [entry for entry in directory.iterdir() if entry.is_file()]
        if len(existing) >= self._policy.max_files_per_session:
            raise BrowserError(
                "BROWSER_FILE_LIMIT", "this session already holds as many files as it may"
            )

    def verify_written(self, path: Path, *, root: Path) -> dict[str, Any]:
        """Accept a completed file, or delete it and refuse. Never publishes a bad file."""
        resolved = self._inside(path, root)
        size = resolved.stat().st_size
        try:
            if size == 0:
                raise BrowserError("BROWSER_FILE_EMPTY", "the file arrived empty")
            if size > self._policy.max_bytes:
                raise BrowserError(
                    "BROWSER_FILE_TOO_LARGE",
                    f"the file is larger than the {self._policy.max_bytes} byte limit",
                )
            extension = resolved.suffix.lstrip(".").lower()
            if (
                extension in PROHIBITED_EXTENSIONS
                or extension not in self._policy.allowed_extensions
            ):
                raise BrowserError(
                    "BROWSER_FILE_TYPE_REFUSED", f".{extension} files are not stored"
                )
            with open(resolved, "rb") as handle:
                head = handle.read(8)
            for magic, description in _MAGIC_REFUSALS:
                if description is not None and head.startswith(magic):
                    raise BrowserError(
                        "BROWSER_FILE_TYPE_REFUSED", f"that file looks like {description}"
                    )
            return {
                "fileId": resolved.stem,
                "bytes": size,
                "extension": extension,
                "mediaType": MEDIA_TYPES.get(extension, "application/octet-stream"),
                "name": f"{resolved.stem}.{extension}",
            }
        except BrowserError:
            resolved.unlink(missing_ok=True)
            raise

    def store_upload(
        self, *, owner_ref: str, session_id: str, filename: str, data: bytes
    ) -> dict[str, Any]:
        """Stage an upload for a later browser.upload action."""
        directory = self.uploads_dir(owner_ref, session_id)
        self._enforce_count(directory)
        extension = safe_extension(filename, self._policy)
        if len(data) > self._policy.max_bytes:
            raise BrowserError(
                "BROWSER_FILE_TOO_LARGE",
                f"the file is larger than the {self._policy.max_bytes} byte limit",
            )
        if len(data) == 0:
            raise BrowserError("BROWSER_FILE_EMPTY", "the file arrived empty")
        file_id = f"file_{uuid.uuid4().hex}"
        path = directory / f"{file_id}.{extension}"
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        try:
            with os.fdopen(descriptor, "wb") as handle:
                handle.write(data)
        except Exception:
            path.unlink(missing_ok=True)
            raise
        return self.verify_written(path, root=directory)

    # --- reading --------------------------------------------------------------------------

    def store_screenshot(
        self, *, owner_ref: str, session_id: str, data: bytes
    ) -> dict[str, Any]:
        """Store one capture under a server-chosen id, or refuse it without writing anything."""
        if not data:
            raise BrowserError("BROWSER_SCREENSHOT_EMPTY", "the capture held no bytes")
        if len(data) > self._policy.max_bytes:
            raise BrowserError(
                "BROWSER_SCREENSHOT_TOO_LARGE", "the capture is larger than this store accepts"
            )
        if not data.startswith(PNG_MAGIC):
            raise BrowserError(
                "BROWSER_SCREENSHOT_TYPE_REFUSED", "the capture is not a PNG image"
            )
        directory = self.screenshots_dir(owner_ref, session_id)
        self._enforce_count(directory)
        screenshot_id = f"shot_{uuid.uuid4().hex}"
        path = directory / f"{screenshot_id}.png"
        descriptor = os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW, 0o600)
        try:
            os.write(descriptor, data)
        finally:
            os.close(descriptor)
        return {
            "screenshotId": screenshot_id,
            "mediaType": SCREENSHOT_MEDIA_TYPE,
            "bytes": len(data),
            "name": f"{screenshot_id}.png",
        }

    def resolve_screenshot(
        self, *, owner_ref: str, session_id: str, screenshot_id: str
    ) -> Path:
        """One capture, inside this owner's and session's directory only."""
        if not _SCREENSHOT_ID.match(screenshot_id):
            raise BrowserError("BROWSER_SCREENSHOT_NOT_FOUND", "no such screenshot")
        directory = self.screenshots_dir(owner_ref, session_id)
        for entry in directory.iterdir():
            if entry.stem == screenshot_id and entry.is_file() and not entry.is_symlink():
                return self._inside(entry, directory)
        raise BrowserError("BROWSER_SCREENSHOT_NOT_FOUND", "no such screenshot")

    def list_files(self, *, owner_ref: str, session_id: str) -> list[dict[str, Any]]:
        files: list[dict[str, Any]] = []
        for kind, directory in (
            ("download", self.downloads_dir(owner_ref, session_id)),
            ("upload", self.uploads_dir(owner_ref, session_id)),
        ):
            for entry in sorted(directory.iterdir()):
                if not entry.is_file() or entry.is_symlink():
                    continue
                extension = entry.suffix.lstrip(".").lower()
                files.append(
                    {
                        "fileId": entry.stem,
                        "direction": kind,
                        "bytes": entry.stat().st_size,
                        "extension": extension,
                        "mediaType": MEDIA_TYPES.get(extension, "application/octet-stream"),
                        "name": f"{entry.stem}.{extension}",
                    }
                )
        return files

    def resolve(self, *, owner_ref: str, session_id: str, file_id: str) -> tuple[Path, str]:
        """Find one stored file by id, inside this owner's and session's directories only."""
        if not _SAFE_ID.match(file_id):
            raise BrowserError("BROWSER_FILE_NOT_FOUND", "no such file")
        for kind, directory in (
            ("download", self.downloads_dir(owner_ref, session_id)),
            ("upload", self.uploads_dir(owner_ref, session_id)),
        ):
            for entry in directory.iterdir():
                if entry.stem == file_id and entry.is_file() and not entry.is_symlink():
                    return self._inside(entry, directory), kind
        raise BrowserError("BROWSER_FILE_NOT_FOUND", "no such file")

    # --- cleanup --------------------------------------------------------------------------

    def cleanup_session(self, *, owner_ref: str, session_id: str) -> None:
        """Delete everything this session stored, for both directions."""
        for kind in ("downloads", "uploads", "screenshots"):
            directory = self._session_dir(owner_ref, session_id, kind)
            shutil.rmtree(directory, ignore_errors=True)

    def sweep(self, *, now: datetime | None = None) -> int:
        """Remove session directories older than the retention window. Returns how many."""
        moment = now or datetime.now(UTC)
        removed = 0
        for owner_dir in self._root.iterdir():
            if not owner_dir.is_dir():
                continue
            for session_dir in owner_dir.iterdir():
                if not session_dir.is_dir():
                    continue
                age = moment - datetime.fromtimestamp(session_dir.stat().st_mtime, UTC)
                if age > self._policy.retention:
                    shutil.rmtree(session_dir, ignore_errors=True)
                    removed += 1
        return removed
