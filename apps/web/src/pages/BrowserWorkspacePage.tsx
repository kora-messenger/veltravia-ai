/**
 * Browser workspace (Step 81, Slice 5).
 *
 * A session list on one side, the selected session on the other: address bar, the actions the
 * engine actually supports, the approvals waiting on this owner, and the session's files.
 *
 * Three things this page refuses to do. It never shows a screenshot it was not given - the engine
 * reports a capture's size and dimensions, not its pixels, so the panel says so instead of drawing
 * a fake viewport. It never decides an approval on its own. And it never treats a staged file as an
 * upload: staging and the browser upload action are two different things, and the second still needs
 * the owner's approval at the risk the engine assigns.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type React from 'react';

import { ApiError, errorMessage } from '../api/client';
import {
  actInBrowser,
  browserFileMetadata,
  closeBrowserSession,
  createBrowserSession,
  decideBrowserApproval,
  downloadBrowserFile,
  getBrowserCapabilities,
  getBrowserCosts,
  getBrowserScreenshot,
  getBrowserSession,
  listBrowserApprovals,
  listBrowserFiles,
  listBrowserSessions,
  pauseBrowserSession,
  resumeBrowserSession,
  stageBrowserFile,
  type BrowserActionInput,
  type BrowserActionView,
  type BrowserApprovalView,
  type BrowserCapabilities,
  type BrowserFileView,
  type BrowserSessionView,
  type BrowserBillingSummary,
  type BrowserVerificationView,
  type BrowserCosts,
} from '../api/browser';
import { Badge, Button, EmptyState, ErrorState, Input, Spinner } from '../components/ui';

import './browser-workspace.css';

const IDENTITY_CODE = 'AGENT_IDENTITY_UNAVAILABLE';

type Load =
  | { readonly kind: 'loading' }
  | { readonly kind: 'ready' }
  | { readonly kind: 'identity' }
  | { readonly kind: 'error'; readonly message: string };

type ActionKind =
  'navigate' | 'inspect' | 'click' | 'type' | 'fill' | 'scroll' | 'screenshot' | 'verify';

const ACTION_NAMES: Readonly<Record<ActionKind, string>> = {
  navigate: 'browser.navigate',
  inspect: 'browser.page.inspect',
  click: 'browser.element.click',
  type: 'browser.element.type',
  fill: 'browser.form.fill',
  scroll: 'browser.page.scroll',
  screenshot: 'browser.screenshot.capture',
  verify: 'browser.action.verify',
};

const ACTION_LABELS: Readonly<Record<ActionKind, string>> = {
  navigate: 'Navigate',
  inspect: 'Inspect page',
  click: 'Click element',
  type: 'Type text',
  fill: 'Fill form',
  scroll: 'Scroll',
  screenshot: 'Capture screenshot',
  verify: 'Verify',
};

const formatBytes = (bytes: number): string =>
  bytes < 1024 ? `${bytes} B` : `${(bytes / 1024).toFixed(1)} KB`;

const when = (value: string | null): string => {
  if (value === null) return 'unknown';
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? 'unknown' : parsed.toLocaleString();
};

const isExpired = (approval: BrowserApprovalView, now: number): boolean => {
  if (approval.expiresAt === null) return false;
  const at = new Date(approval.expiresAt).getTime();
  return !Number.isNaN(at) && at <= now;
};

const identityMessage =
  'This deployment cannot prove who is asking, so browser work is refused rather than faked.';

/**
 * One line about credits, in the words the backend's `billing` object supports.
 *
 * A released reservation is never described as a charge, and a hold that is still open is never
 * described as settled: each outcome says only what actually happened.
 */
function billingLine(billing: BrowserBillingSummary): string {
  switch (billing.outcome) {
    case 'charged':
      return `Charged ${billing.chargedCredits} Integration Credits.`;
    case 'released':
      return billing.releasedCredits > 0
        ? `No charge: ${billing.releasedCredits} Integration Credits were released because the action did not run.`
        : 'No charge: the reservation was released because the action did not run.';
    case 'held':
    case 'uncertain':
      return `Billing is pending: the operation may have executed, so its ${billing.estimateCredits} Integration Credits stay held until reconciliation. Nothing has been charged.`;
    case 'not-billable':
      return 'No Integration Credits are charged for this operation.';
    default:
      return `The service reported a billing outcome this page does not recognise${
        billing.reason === null ? '' : `: ${billing.reason}`
      }.`;
  }
}

/**
 * A verification is only a pass when the engine says the checks ran and matched. A timeout and an
 * engine error are not failed expectations, and an empty expectation list verified nothing.
 */
function verifyHeadline(verification: BrowserVerificationView): string {
  if (verification.reason === 'timeout') {
    return 'Verification timed out before the page could be checked. Nothing was verified.';
  }
  if (verification.reason === 'engine_error') {
    return 'Verification could not run: the engine reported an error. Nothing was verified.';
  }
  if (verification.reason === 'failed') {
    return 'Verification failed: the page did not match every expectation.';
  }
  if (verification.checks.length === 0) {
    return 'No expectations were supplied, so nothing was verified.';
  }
  return 'Verification passed: every expectation matched.';
}

export function BrowserWorkspacePage(): React.JSX.Element {
  const [load, setLoad] = useState<Load>({ kind: 'loading' });
  const [capabilities, setCapabilities] = useState<BrowserCapabilities | null>(null);
  const [sessions, setSessions] = useState<readonly BrowserSessionView[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [session, setSession] = useState<BrowserSessionView | null>(null);
  const [domains, setDomains] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [actionKind, setActionKind] = useState<ActionKind>('navigate');
  const [address, setAddress] = useState('');
  const [selector, setSelector] = useState('');
  const [typed, setTyped] = useState('');
  const [fieldsText, setFieldsText] = useState('');
  const [expectText, setExpectText] = useState('');
  const [result, setResult] = useState<BrowserActionView | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [costs, setCosts] = useState<BrowserCosts | null>(null);
  const [costsError, setCostsError] = useState<string | null>(null);
  const [billing, setBilling] = useState<BrowserBillingSummary | null>(null);
  const [billingBlock, setBillingBlock] = useState<string | null>(null);
  const [shot, setShot] = useState<{ readonly url: string; readonly screenshotId: string } | null>(
    null,
  );
  const [shotBusy, setShotBusy] = useState(false);
  const [shotError, setShotError] = useState<string | null>(null);
  const [approvals, setApprovals] = useState<readonly BrowserApprovalView[]>([]);
  const [files, setFiles] = useState<readonly BrowserFileView[]>([]);
  const [filesError, setFilesError] = useState<string | null>(null);
  const [fileNotice, setFileNotice] = useState<string | null>(null);
  const [capturedAt, setCapturedAt] = useState<string | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const picker = useRef<HTMLInputElement | null>(null);

  const selectedCost = useMemo(
    () => costs?.operations.find((entry) => entry.operationId === ACTION_NAMES[actionKind]) ?? null,
    [costs, actionKind],
  );

  const failure = useCallback((error: unknown): string => {
    if (error instanceof ApiError && error.code === IDENTITY_CODE) {
      setLoad({ kind: 'identity' });
      return identityMessage;
    }
    return errorMessage(error);
  }, []);

  /*
   * What this account pays for each browser operation, from GET /api/browser/costs. The page never
   * works a price out for itself: a failed or unreadable cost response leaves the estimate blank
   * and says so, instead of showing a number nobody published.
   */
  const refreshCosts = useCallback(async () => {
    try {
      setCosts(await getBrowserCosts());
      setCostsError(null);
    } catch (error) {
      setCostsError(errorMessage(error));
    }
  }, []);

  const refreshSessions = useCallback(async () => {
    const list = await listBrowserSessions();
    setSessions(list);
    return list;
  }, []);

  const loadSession = useCallback(async (sessionId: string) => {
    const [detail, waiting, stored] = await Promise.all([
      getBrowserSession(sessionId),
      listBrowserApprovals(sessionId),
      listBrowserFiles(sessionId),
    ]);
    setSession(detail);
    setAddress(detail.url ?? '');
    setApprovals(waiting);
    setFiles(stored);
    setFilesError(null);
  }, []);

  useEffect(() => {
    let live = true;
    void refreshCosts();
    void (async () => {
      try {
        const [caps, list] = await Promise.all([getBrowserCapabilities(), listBrowserSessions()]);
        if (!live) return;
        setCapabilities(caps);
        setSessions(list);
        setLoad({ kind: 'ready' });
        if (list.length > 0) {
          setSelectedId(list[0]?.sessionId ?? null);
          await loadSession(list[0]?.sessionId ?? '');
        }
      } catch (error) {
        if (!live) return;
        if (error instanceof ApiError && error.code === IDENTITY_CODE) {
          setLoad({ kind: 'identity' });
        } else {
          setLoad({ kind: 'error', message: errorMessage(error) });
        }
      }
    })();
    return () => {
      live = false;
    };
  }, [loadSession, refreshCosts]);

  useEffect(() => {
    if (approvals.length === 0) return;
    const timer = window.setInterval(() => setNow(Date.now()), 15_000);
    return () => window.clearInterval(timer);
  }, [approvals.length]);

  const engineReady = capabilities?.engineConfigured === true;
  const closed = session?.closed === true;
  const canAct = engineReady && session !== null && !closed && busy === null;

  const create = async () => {
    const list = domains
      .split(',')
      .map((entry) => entry.trim())
      .filter((entry) => entry !== '');
    if (list.length === 0) {
      setCreateError('A session needs at least one allowed domain.');
      return;
    }
    setCreating(true);
    setCreateError(null);
    try {
      const created = await createBrowserSession(list);
      setBilling(created.billing ?? null);
      setBillingBlock(null);
      void refreshCosts();
      await refreshSessions();
      setSelectedId(created.sessionId);
      await loadSession(created.sessionId);
    } catch (error) {
      setCreateError(failure(error));
    } finally {
      setCreating(false);
    }
  };

  const select = async (sessionId: string) => {
    setSelectedId(sessionId);
    setBusy('open');
    setActionError(null);
    try {
      await loadSession(sessionId);
    } catch (error) {
      setActionError(failure(error));
    } finally {
      setBusy(null);
    }
  };

  const control = async (verb: 'pause' | 'resume' | 'close') => {
    if (session === null) return;
    setBusy(verb);
    setActionError(null);
    try {
      const next =
        verb === 'pause'
          ? await pauseBrowserSession(session.sessionId)
          : verb === 'resume'
            ? await resumeBrowserSession(session.sessionId)
            : await closeBrowserSession(session.sessionId);
      setSession(next);
      setSessions(await refreshSessions());
    } catch (error) {
      setActionError(failure(error));
    } finally {
      setBusy(null);
    }
  };

  /*
   * A capture is fetched through the API with this owner's identity, turned into a local object
   * URL for the image element, and revoked when it is replaced or the page goes away. No public
   * URL is ever produced, and the bytes are never held longer than the preview needs them.
   */
  const previewId = result?.screenshot?.screenshotId ?? null;
  const loadShot = useCallback(
    async (screenshotId: string) => {
      if (selectedId === null) return;
      setShotBusy(true);
      setShotError(null);
      try {
        const blob = await getBrowserScreenshot(selectedId, screenshotId);
        setShot({ url: URL.createObjectURL(blob), screenshotId });
      } catch (error) {
        setShotError(failure(error));
      } finally {
        setShotBusy(false);
      }
    },
    [selectedId],
  );

  useEffect(() => {
    if (previewId === null) return;
    void loadShot(previewId);
  }, [previewId, loadShot]);

  useEffect(() => {
    if (shot === null) return undefined;
    return () => URL.revokeObjectURL(shot.url);
  }, [shot]);

  const runAction = async (kind: ActionKind = actionKind) => {
    if (session === null || busy !== null) return;
    const input: { -readonly [K in keyof BrowserActionInput]: BrowserActionInput[K] } = {
      action: ACTION_NAMES[kind],
    };
    if (kind === 'navigate') {
      if (address.trim() === '') {
        setActionError('An address is required.');
        return;
      }
      input.url = address.trim();
    }
    if (kind === 'click' || kind === 'type') {
      if (selector.trim() === '') {
        setActionError('A selector is required for that action.');
        return;
      }
      input.selector = selector.trim();
    }
    if (kind === 'type') input.text = typed;
    if (kind === 'scroll') input.text = typed.trim() === '' ? '600' : typed.trim();
    if (kind === 'fill') {
      const pairs = fieldsText
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => {
          const at = line.indexOf('=');
          return at === -1 ? null : ([line.slice(0, at).trim(), line.slice(at + 1)] as const);
        });
      if (pairs.length === 0 || pairs.some((pair) => pair === null)) {
        setActionError('Fill needs one "selector=value" pair per line.');
        return;
      }
      input.fields = Object.fromEntries(pairs as readonly (readonly [string, string])[]);
      input.submits = false;
    }
    if (kind === 'verify') {
      if (expectText.trim() === '') {
        setActionError('Verify needs the text you expect to find.');
        return;
      }
      input.expect = { text_present: expectText.trim() };
    }
    setBusy('action');
    setActionError(null);
    setBillingBlock(null);
    try {
      const answer = await actInBrowser(session.sessionId, input);
      const view = answer.action;
      setResult(view);
      setBilling(answer.billing ?? null);
      void refreshCosts();
      if (kind === 'screenshot') setCapturedAt(new Date().toISOString());
      const [detail, waiting] = await Promise.all([
        getBrowserSession(session.sessionId),
        listBrowserApprovals(session.sessionId),
      ]);
      setSession(detail);
      setAddress(detail.url ?? address);
      setApprovals(waiting);
    } catch (error) {
      if (error instanceof ApiError && String(error.code) === 'INSUFFICIENT_CREDITS') {
        /*
         * Refused before the engine was touched. Nothing ran, so nothing may read as success: the
         * previous result is cleared, the session is left exactly as it was, and the message names
         * the shortfall the cost list published.
         */
        const row = costs?.operations.find((entry) => entry.operationId === input.action) ?? null;
        setResult(null);
        setBilling(null);
        setActionError(null);
        setBillingBlock(
          row !== null && row.shortfall > 0
            ? `${errorMessage(error)} This action is short by ${row.shortfall} Integration Credits. The session is still open, so you can run it once your balance covers it.`
            : `${errorMessage(error)} The session is still open, so you can run it once your balance covers it.`,
        );
        void refreshCosts();
      } else {
        setActionError(failure(error));
      }
    } finally {
      setBusy(null);
    }
  };

  const decide = async (approval: BrowserApprovalView, decision: 'approve' | 'reject') => {
    if (session === null) return;
    setBusy(`approval:${approval.approvalId}`);
    setActionError(null);
    try {
      await decideBrowserApproval(session.sessionId, approval.approvalId, decision);
      setApprovals(await listBrowserApprovals(session.sessionId));
      setResult(null);
    } catch (error) {
      setActionError(failure(error));
    } finally {
      setBusy(null);
    }
  };

  const refreshFiles = async () => {
    if (session === null) return;
    setBusy('files');
    try {
      setFiles(await listBrowserFiles(session.sessionId));
      setFilesError(null);
    } catch (error) {
      setFilesError(failure(error));
    } finally {
      setBusy(null);
    }
  };

  const inspectFile = async (file: BrowserFileView) => {
    if (session === null) return;
    setBusy(`file:${file.fileId}`);
    try {
      const detail = await browserFileMetadata(session.sessionId, file.fileId);
      setFileNotice(
        `${detail.name} - ${detail.mediaType}, ${formatBytes(detail.bytes)}, ${detail.direction}`,
      );
      setFilesError(null);
    } catch (error) {
      setFilesError(failure(error));
    } finally {
      setBusy(null);
    }
  };

  const download = async (file: BrowserFileView) => {
    if (session === null) return;
    setBusy(`download:${file.fileId}`);
    try {
      const saved = await downloadBrowserFile(session.sessionId, file.fileId);
      const url = URL.createObjectURL(saved.blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = saved.filename;
      anchor.click();
      URL.revokeObjectURL(url);
      setFileNotice(`Downloaded ${saved.filename} (${formatBytes(saved.blob.size)}).`);
      setFilesError(null);
    } catch (error) {
      setFilesError(failure(error));
    } finally {
      setBusy(null);
    }
  };

  const stage = async (file: File | undefined) => {
    if (session === null || file === undefined) return;
    setBusy('stage');
    setFileNotice(null);
    try {
      const staged = await stageBrowserFile(session.sessionId, file);
      setFileNotice(
        `Staged ${staged.file.name} as ${staged.file.fileId}. Nothing was uploaded to a page.`,
      );
      setFiles(await listBrowserFiles(session.sessionId));
      setFilesError(null);
    } catch (error) {
      setFilesError(failure(error));
    } finally {
      setBusy(null);
      if (picker.current !== null) picker.current.value = '';
    }
  };

  const waitingOnOwner = useMemo(
    () => approvals.filter((approval) => approval.status === 'pending' || approval.status === null),
    [approvals],
  );

  if (load.kind === 'loading') {
    return (
      <div className="v-browser v-browser--centred">
        <Spinner aria-label="Loading browser sessions" />
      </div>
    );
  }

  if (load.kind === 'identity') {
    return (
      <div className="v-browser v-browser--centred">
        <EmptyState
          title="Browser work is unavailable here"
          description={`${identityMessage} Browser execution needs a trusted identity provider, and this deployment has none yet.`}
        />
      </div>
    );
  }

  if (load.kind === 'error') {
    return (
      <div className="v-browser v-browser--centred">
        <ErrorState
          title="The browser service could not be read"
          description={load.message}
          retry={{ label: 'Try again', onClick: () => window.location.reload() }}
        />
      </div>
    );
  }

  return (
    <div className="v-browser">
      <header className="v-browser__head">
        <div>
          <h1 className="v-browser__title">Browser workspace</h1>
          <p className="v-browser__sub">
            Sessions run in an isolated browser the engine controls. The engine classifies risk and
            enforces approvals; this page cannot waive one.
          </p>
        </div>
        <Badge tone={engineReady ? 'success' : 'warning'}>
          {engineReady ? 'Engine connected' : 'Engine not configured'}
        </Badge>
      </header>

      {!engineReady && (
        <p className="v-browser__notice" role="status">
          No browser engine is configured for this deployment, so sessions cannot run. Everything
          below is disabled rather than simulated.
        </p>
      )}

      <div className="v-browser__grid">
        <aside className="v-browser__panel" aria-label="Browser sessions">
          <h2 className="v-browser__panel-title">Sessions</h2>
          <div className="v-browser__create">
            <Input
              label="Allowed domains"
              value={domains}
              placeholder="example.com, docs.example.com"
              onChange={(event) => setDomains(event.target.value)}
              disabled={!engineReady || creating}
            />
            <Button
              onClick={() => void create()}
              disabled={!engineReady || creating}
              loading={creating}
            >
              New session
            </Button>
            {createError !== null && <p className="v-browser__error">{createError}</p>}
          </div>

          {sessions.length === 0 ? (
            <p className="v-browser__muted">
              No sessions yet. Create one with the domains it may visit.
            </p>
          ) : (
            <ul className="v-browser__sessions">
              {sessions.map((entry) => (
                <li key={entry.sessionId}>
                  <button
                    type="button"
                    className={
                      entry.sessionId === selectedId
                        ? 'v-browser__session v-browser__session--active'
                        : 'v-browser__session'
                    }
                    onClick={() => void select(entry.sessionId)}
                    aria-current={entry.sessionId === selectedId}
                  >
                    <span className="v-browser__session-url">{entry.url ?? 'about:blank'}</span>
                    <span className="v-browser__session-meta">
                      {entry.closed ? 'closed' : entry.paused ? 'paused' : (entry.status ?? 'open')}
                      {entry.actions !== null && entry.maxActions !== null
                        ? ` - ${entry.actions}/${entry.maxActions} actions`
                        : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </aside>

        <main className="v-browser__main">
          {session === null ? (
            <EmptyState
              title="No session selected"
              description="Create a session or pick one from the list to use the browser."
            />
          ) : (
            <>
              <section className="v-browser__card">
                <div className="v-browser__row">
                  <Input
                    aria-label="Page address"
                    value={address}
                    placeholder="https://example.com"
                    onChange={(event) => setAddress(event.target.value)}
                    disabled={!canAct}
                  />
                  <Button
                    onClick={() => void runAction()}
                    disabled={!canAct}
                    loading={busy === 'action'}
                  >
                    Go
                  </Button>
                </div>
                <p className="v-browser__muted">
                  {session.title ?? 'Untitled page'} - {session.url ?? 'about:blank'} - created{' '}
                  {when(session.createdAt)}
                </p>
                <div className="v-browser__row v-browser__row--wrap">
                  <Button
                    variant="ghost"
                    onClick={() => void control('pause')}
                    disabled={!engineReady || closed || session.paused || busy !== null}
                    loading={busy === 'pause'}
                  >
                    Pause
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => void control('resume')}
                    disabled={!engineReady || closed || !session.paused || busy !== null}
                    loading={busy === 'resume'}
                  >
                    Resume
                  </Button>
                  <Button
                    variant="ghost"
                    onClick={() => void control('close')}
                    disabled={!engineReady || closed || busy !== null}
                    loading={busy === 'close'}
                  >
                    Close session
                  </Button>
                </div>
                {closed && (
                  <p className="v-browser__notice">
                    This session is closed. Its files remain listed.
                  </p>
                )}
              </section>

              <section className="v-browser__card">
                <h2 className="v-browser__panel-title">Actions</h2>
                <div className="v-browser__row">
                  <select
                    aria-label="Browser action"
                    className="v-browser__select"
                    value={actionKind}
                    onChange={(event) => setActionKind(event.target.value as ActionKind)}
                    disabled={!canAct}
                  >
                    {(Object.keys(ACTION_NAMES) as ActionKind[]).map((kind) => (
                      <option key={kind} value={kind}>
                        {ACTION_LABELS[kind]}
                      </option>
                    ))}
                  </select>
                  <Button
                    onClick={() => void runAction()}
                    disabled={!canAct}
                    loading={busy === 'action'}
                  >
                    Run action
                  </Button>
                </div>

                <div className="v-browser__billing" aria-live="polite">
                  {costsError !== null ? (
                    <p className="v-browser__muted">
                      What this action costs is unavailable right now: {costsError}
                    </p>
                  ) : costs === null ? (
                    <p className="v-browser__muted">Checking what this action costs...</p>
                  ) : costs.configured === false ? (
                    <p className="v-browser__muted">
                      Credit accounting is not configured on this deployment, so no cost is shown
                      for this action.
                    </p>
                  ) : selectedCost === null ? (
                    <p className="v-browser__muted">
                      No published cost for this action on your account.
                    </p>
                  ) : !selectedCost.billable ? (
                    <p className="v-browser__muted">
                      {selectedCost.label}: no Integration Credits are charged.
                      {selectedCost.reason === null ? '' : ` ${selectedCost.reason}`}
                    </p>
                  ) : (
                    <>
                      <p className="v-browser__muted">
                        {selectedCost.label}: estimated {selectedCost.estimateCredits} Integration
                        Credits. AI token credits are counted separately.
                      </p>
                      <p
                        className={
                          selectedCost.affordable ? 'v-browser__muted' : 'v-browser__error'
                        }
                      >
                        {selectedCost.affordable
                          ? 'Your balance covers this action.'
                          : `Your balance does not cover this action - short by ${selectedCost.shortfall} Integration Credits.`}
                      </p>
                    </>
                  )}
                </div>

                {(actionKind === 'click' || actionKind === 'type') && (
                  <Input
                    aria-label="Element selector"
                    value={selector}
                    placeholder="#search, input[name=q]"
                    onChange={(event) => setSelector(event.target.value)}
                    disabled={!canAct}
                  />
                )}
                {(actionKind === 'type' || actionKind === 'scroll') && (
                  <Input
                    aria-label="Text to type"
                    value={typed}
                    placeholder={actionKind === 'scroll' ? '600 (pixels)' : 'Text to type'}
                    onChange={(event) => setTyped(event.target.value)}
                    disabled={!canAct}
                  />
                )}
                {actionKind === 'fill' && (
                  <textarea
                    aria-label="Form fields"
                    className="v-browser__textarea"
                    value={fieldsText}
                    placeholder={'#email=owner@example.com\n#name=Example'}
                    onChange={(event) => setFieldsText(event.target.value)}
                    disabled={!canAct}
                    rows={4}
                  />
                )}
                {actionKind === 'fill' && (
                  <p className="v-browser__muted">
                    Filling never submits. Submitting is a separate action the engine classifies and
                    you approve.
                  </p>
                )}
                {actionKind === 'verify' && (
                  <Input
                    aria-label="Expected text"
                    value={expectText}
                    placeholder="Text the page should contain"
                    onChange={(event) => setExpectText(event.target.value)}
                    disabled={!canAct}
                  />
                )}

                {actionError !== null && <p className="v-browser__error">{actionError}</p>}

                {billingBlock !== null && (
                  <p className="v-browser__error" role="alert">
                    {billingBlock}
                  </p>
                )}

                {result !== null && (
                  <div className="v-browser__result" role="status">
                    <p>
                      <strong>{result.action}</strong> - {result.status}
                      {result.risk !== null ? ` - risk ${result.risk}` : ''}
                      {result.durationMs !== null ? ` - ${result.durationMs} ms` : ''}
                    </p>
                    {result.detail !== null && <p className="v-browser__muted">{result.detail}</p>}
                    {result.errorCode !== null && (
                      <p className="v-browser__error">{result.errorCode}</p>
                    )}
                    {result.verification != null && (
                      <div className="v-browser__verify" role="status">
                        <p>{verifyHeadline(result.verification)}</p>
                        {result.verification.checks.length > 0 && (
                          <ul className="v-browser__verify-list">
                            {result.verification.checks.map((check) => (
                              <li key={check.name} data-matched={check.matched}>
                                {check.name}: {check.matched ? 'passed' : 'failed'}
                              </li>
                            ))}
                          </ul>
                        )}
                      </div>
                    )}
                    {result.approvalId !== null && (
                      <p className="v-browser__muted">
                        Waiting on approval {result.approvalId}. Nothing happens until you decide.
                      </p>
                    )}
                    {billing !== null && (
                      <p
                        className={
                          billing.outcome === 'charged' ? 'v-browser__muted' : 'v-browser__notice'
                        }
                      >
                        {billingLine(billing)}
                      </p>
                    )}
                  </div>
                )}
              </section>

              <section className="v-browser__card">
                <h2 className="v-browser__panel-title">Screenshot</h2>
                <p className="v-browser__muted">
                  The engine captures the viewport and keeps the image in this session's private
                  storage. What you see below is that capture, fetched with your identity - not a
                  live viewport, and not a public link.
                </p>
                <div className="v-browser__row v-browser__row--wrap">
                  <Button
                    onClick={() => {
                      setActionKind('screenshot');
                      void runAction('screenshot');
                    }}
                    disabled={!canAct}
                    loading={busy === 'action'}
                  >
                    Capture screenshot
                  </Button>
                  {capturedAt !== null && (
                    <span className="v-browser__muted">Last capture: {when(capturedAt)}</span>
                  )}
                </div>
                {previewId !== null && (
                  <div className="v-browser__shot">
                    {shotBusy && <Spinner aria-label="Loading the capture" />}
                    {shotError !== null && (
                      <div>
                        <p className="v-browser__error" role="alert">
                          {shotError}
                        </p>
                        <Button variant="ghost" size="sm" onClick={() => void loadShot(previewId)}>
                          Try again
                        </Button>
                      </div>
                    )}
                    {!shotBusy && shotError === null && shot !== null && (
                      <>
                        <img
                          className="v-browser__shot-image"
                          src={shot.url}
                          alt="Captured screenshot of the session page"
                        />
                        <div className="v-browser__row v-browser__row--wrap">
                          <Button
                            variant="ghost"
                            size="sm"
                            onClick={() => void loadShot(previewId)}
                            loading={shotBusy}
                          >
                            Refresh preview
                          </Button>
                          <span className="v-browser__muted">
                            Capture {shot.screenshotId.slice(0, 13)} - {when(capturedAt)}
                          </span>
                        </div>
                      </>
                    )}
                  </div>
                )}
                {result !== null &&
                  result.action === ACTION_NAMES.screenshot &&
                  previewId === null && (
                    <p className="v-browser__muted">
                      The engine reported a capture it did not keep, so there is no image to show.
                    </p>
                  )}
              </section>

              <section className="v-browser__card">
                <h2 className="v-browser__panel-title">
                  Approvals {waitingOnOwner.length > 0 ? `(${waitingOnOwner.length} waiting)` : ''}
                </h2>
                {approvals.length === 0 ? (
                  <p className="v-browser__muted">No action is waiting on you.</p>
                ) : (
                  <ul className="v-browser__approvals">
                    {approvals.map((approval) => {
                      const expired = isExpired(approval, now);
                      return (
                        <li key={approval.approvalId} className="v-browser__approval">
                          <div>
                            <p className="v-browser__approval-action">{approval.action}</p>
                            <p className="v-browser__muted">
                              risk {approval.risk ?? 'unstated'} - requested{' '}
                              {when(approval.requestedAt)} - expires {when(approval.expiresAt)}
                            </p>
                          </div>
                          <Badge tone={expired ? 'warning' : 'neutral'}>
                            {expired ? 'expired' : (approval.status ?? 'pending')}
                          </Badge>
                          <div className="v-browser__row">
                            <Button
                              onClick={() => void decide(approval, 'approve')}
                              disabled={expired || busy !== null || closed}
                              loading={busy === `approval:${approval.approvalId}`}
                            >
                              Approve
                            </Button>
                            <Button
                              variant="ghost"
                              onClick={() => void decide(approval, 'reject')}
                              disabled={expired || busy !== null}
                            >
                              Reject
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              <section className="v-browser__card">
                <h2 className="v-browser__panel-title">Files</h2>
                <div className="v-browser__row v-browser__row--wrap">
                  <Button
                    variant="ghost"
                    onClick={() => void refreshFiles()}
                    loading={busy === 'files'}
                  >
                    Refresh files
                  </Button>
                  <input
                    ref={picker}
                    type="file"
                    aria-label="Choose a file to stage"
                    onChange={(event) => void stage(event.target.files?.[0])}
                    disabled={!engineReady || closed || busy !== null}
                  />
                </div>
                <p className="v-browser__muted">
                  Staging puts a file in the session. Sending it to a page is a separate browser
                  upload action, which needs your approval.
                </p>
                {fileNotice !== null && (
                  <p className="v-browser__notice" role="status">
                    {fileNotice}
                  </p>
                )}
                {filesError !== null && <p className="v-browser__error">{filesError}</p>}
                {files.length === 0 ? (
                  <p className="v-browser__muted">This session has no files.</p>
                ) : (
                  <ul className="v-browser__files">
                    {files.map((file) => (
                      <li key={file.fileId} className="v-browser__file">
                        <div>
                          <p className="v-browser__file-name">{file.name}</p>
                          <p className="v-browser__muted">
                            {file.direction} - {file.mediaType} - {formatBytes(file.bytes)}
                          </p>
                        </div>
                        <div className="v-browser__row">
                          <Button
                            variant="ghost"
                            onClick={() => void inspectFile(file)}
                            loading={busy === `file:${file.fileId}`}
                          >
                            Details
                          </Button>
                          <Button
                            onClick={() => void download(file)}
                            disabled={file.direction !== 'download' || busy !== null}
                            loading={busy === `download:${file.fileId}`}
                          >
                            Download
                          </Button>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </>
          )}
        </main>
      </div>
    </div>
  );
}
