# Browser runtime (Step 81, in progress)

`veltravia_engine/browser.py` is the Playwright-based browser runtime: one isolated Chromium
context per owner session, a policy that judges every request (not only the one the agent asked
for), risk classification, and approvals that name a single action and expire.

Run its tests with a real browser:

```
pip install playwright
VELTRAVIA_CHROME_PATH=/usr/bin/google-chrome python3 -m pytest tests/test_browser.py
```

`VELTRAVIA_CHROME_PATH` is only needed when the bundled Playwright shell is not downloaded; the
tests skip rather than pass when no browser can be launched.

## File transfer (Slice 4A)

Downloads and uploads run inside the same runtime, policy and approval rules as every other
action. Two rules shape the design: a website never names a file, and a path is never built from
anything a caller sent.

### Configuration

| Variable                           | Meaning                         | Default                             |
| ---------------------------------- | ------------------------------- | ----------------------------------- |
| `VELTRAVIA_BROWSER_FILES_DIR`      | Root of the file store          | `.browser-files` beside the package |
| `VELTRAVIA_BROWSER_MAX_FILE_BYTES` | Largest file accepted, per file | `8388608` (8 MiB)                   |
| `VELTRAVIA_BROWSER_CHROME`         | Chromium binary                 | the Playwright bundle               |

Per-session limits live in `FilePolicy`: 8 MiB per file, 20 files per session, 24 hour retention.
A session may also be created with `allowDownloads`/`allowUploads` false, in which case both
directions refuse with `BROWSER_DOWNLOADS_REFUSED` or `BROWSER_UPLOADS_REFUSED`.

### Owner isolation

Owner references and session ids are hashed into directory names (`sha256`, 32 hex characters),
so the identifier itself never appears in a path and cannot steer one. Downloads and uploads live
in separate directories under the session, every resolved path is compared against the real root,
files are opened with `O_CREAT | O_EXCL | O_NOFOLLOW`, and a symlink is never treated as a stored
file. Another owner asking for a session gets `404`, and a file id belonging to another owner is
`BROWSER_FILE_NOT_FOUND`.

### Allowed and prohibited types

Allowed: `csv doc docx gif jpeg jpg json md ods odt pdf png pptx rtf txt webp xls xlsx xml zip`.

Prohibited even if an allow-list is edited later: `apk app bat bin cmd com dll dmg exe hta iso jar
js jse lnk mjs msi pif ps1 scr sh svg vbs wsf`. An extension nobody allowed is refused, and so is
a file with no extension. The media type is always the server's, taken from the stored extension,
never the type the page claimed.

### Download lifecycle

1. The action names a URL or a selector, and is refused unless the session may download.
2. The download is awaited; Chromium reports the navigation as aborted whenever the response is
   an attachment, so the download event, not the navigation, is the outcome.
3. The store reserves a server-named destination from the suggested name's extension only.
4. The file is written, then verified: non-empty, within the size limit, extension allowed, and
   its first bytes not an executable or a script.
5. Only then is the file reported. A refusal, a partial write or a timeout deletes it.

### Upload lifecycle and approval

An upload is staged first (`POST /v1/browser/sessions/:id/files`, multipart), which stores it in
the session's upload directory and returns a file id. The `browser.upload` action then attaches
that id to a file input. The runtime refuses to send a downloaded file (`BROWSER_UPLOAD_PATH_REFUSED`)
and never submits the form; the result says `submitted: false` so no caller can assume otherwise.
Staging is not consequential; attaching a file is medium risk, and attaching personal data is
critical and needs an owner approval, exactly like every other critical action.

### Cleanup and retention

`cleanup_session` removes both directories when a session closes. `sweep()` deletes session
directories older than the retention window and returns how many went. A runtime started without a
store refuses both file actions with `BROWSER_FILES_UNAVAILABLE` rather than writing somewhere
unexpected.

### Endpoints

- `GET /v1/browser/sessions/:id/files` lists stored files with safe metadata.
- `GET /v1/browser/sessions/:id/files/:fileId` streams one file with the server's media type and
  `no-store`; the filename in `Content-Disposition` is the server's id, not the page's name.
- `GET /v1/browser/sessions/:id/files/:fileId/metadata` returns the metadata alone.
- `POST /v1/browser/sessions/:id/files` stages an upload.

No response contains a filesystem path, a cookie or browser storage state.

### Known limitations

Files live on the engine's local disk, so a multi-host deployment needs shared storage before this
is production-ready. There is no malware scanner: validation is extension, size and magic-byte
based, and that is a filter, not an antivirus. Files are not encrypted at rest. The TypeScript
routes, credit accounting for file operations and the workspace UI are later slices.
