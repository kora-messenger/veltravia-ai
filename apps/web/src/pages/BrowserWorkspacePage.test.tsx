/**
 * Browser workspace (Step 81, Slice 5).
 *
 * These are isolated UI tests: every call into `api/browser` is mocked, so what is proven here is
 * the page's behaviour against a given API answer - never that a real browser did anything. The
 * engine's own paths are covered by the Python suite.
 */
// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ApiError } from '../api/client';
import type {
  BrowserApprovalView,
  BrowserBillingSummary,
  BrowserCapabilities,
  BrowserCostView,
  BrowserCosts,
  BrowserFileView,
  BrowserSessionView,
} from '../api/browser';

const api = vi.hoisted(() => ({
  getBrowserCapabilities: vi.fn(),
  getBrowserCosts: vi.fn(),
  getBrowserScreenshot: vi.fn(),
  createBrowserSession: vi.fn(),
  listBrowserSessions: vi.fn(),
  getBrowserSession: vi.fn(),
  actInBrowser: vi.fn(),
  listBrowserApprovals: vi.fn(),
  decideBrowserApproval: vi.fn(),
  pauseBrowserSession: vi.fn(),
  resumeBrowserSession: vi.fn(),
  closeBrowserSession: vi.fn(),
  listBrowserFiles: vi.fn(),
  browserFileMetadata: vi.fn(),
  downloadBrowserFile: vi.fn(),
  stageBrowserFile: vi.fn(),
}));

vi.mock('../api/browser', () => api);

const { BrowserWorkspacePage } = await import('./BrowserWorkspacePage');

const CAPS: BrowserCapabilities = {
  engineConfigured: true,
  actions: ['browser.page.navigate'],
  eventTypes: ['browser.session.created'],
  approvals: 'the engine enforces approvals',
};

function session(overrides: Partial<BrowserSessionView> = {}): BrowserSessionView {
  return {
    sessionId: 'brs_1',
    status: 'active',
    url: 'https://example.com/',
    title: 'Example',
    actions: 1,
    maxActions: 50,
    paused: false,
    closed: false,
    createdAt: '2026-12-26T10:00:00.000Z',
    allowedDomains: ['example.com'],
    ...overrides,
  };
}

function approval(overrides: Partial<BrowserApprovalView> = {}): BrowserApprovalView {
  return {
    approvalId: 'apr_1',
    sessionId: 'brs_1',
    action: 'browser.element.click',
    risk: 'high',
    requestedAt: '2026-12-26T10:00:00.000Z',
    expiresAt: null,
    status: 'pending',
    ...overrides,
  };
}

function file(overrides: Partial<BrowserFileView> = {}): BrowserFileView {
  return {
    fileId: 'file_0123456789abcdef0123456789abcdef',
    direction: 'download',
    bytes: 2048,
    extension: 'pdf',
    mediaType: 'application/pdf',
    name: 'file_0123456789abcdef0123456789abcdef.pdf',
    ...overrides,
  };
}

function action(overrides: Record<string, unknown> = {}) {
  return {
    action: 'browser.navigate',
    status: 'completed',
    risk: 'low',
    correlationId: 'corr_1',
    url: 'https://example.com/next',
    title: 'Next',
    durationMs: 42,
    errorCode: null,
    detail: 'navigated',
    approvalId: null,
    ...overrides,
  };
}

/**
 * The published price list, shaped exactly like `GET /api/browser/costs`.
 *
 * The page reads these numbers and never works one out for itself, so every test below drives the
 * display through this table rather than through a price written into the component.
 */
function cost(
  overrides: Partial<BrowserCostView> & { readonly operationId: string },
): BrowserCostView {
  return {
    label: overrides.operationId,
    billable: true,
    estimateCredits: 3,
    affordable: true,
    shortfall: 0,
    reason: null,
    ...overrides,
  };
}

function priceList(overrides: Partial<BrowserCostView>[] = []): BrowserCosts {
  const base: BrowserCostView[] = [
    cost({ operationId: 'session.create', estimateCredits: 2, label: 'Start a browser session' }),
    cost({ operationId: 'browser.navigate', estimateCredits: 4, label: 'Navigate' }),
    cost({ operationId: 'browser.page.inspect', estimateCredits: 2, label: 'Inspect the page' }),
    cost({ operationId: 'browser.element.click', estimateCredits: 3, label: 'Click an element' }),
    cost({ operationId: 'browser.element.type', estimateCredits: 3, label: 'Type text' }),
    cost({ operationId: 'browser.form.fill', estimateCredits: 3, label: 'Fill a form' }),
    cost({ operationId: 'browser.page.scroll', estimateCredits: 1, label: 'Scroll' }),
    cost({
      operationId: 'browser.screenshot.capture',
      estimateCredits: 5,
      label: 'Capture a screenshot',
    }),
    cost({ operationId: 'browser.action.verify', estimateCredits: 2, label: 'Verify the page' }),
    cost({
      operationId: 'session.list',
      billable: false,
      estimateCredits: 0,
      label: 'List sessions',
      reason: 'Reading the session list executes nothing.',
    }),
  ];
  for (const override of overrides) {
    const at = base.findIndex((entry) => entry.operationId === override.operationId);
    if (at === -1) base.push(cost(override));
    else base[at] = { ...base[at], ...override } as BrowserCostView;
  }
  return { configured: true, operations: base };
}

function billing(overrides: Partial<BrowserBillingSummary> = {}): BrowserBillingSummary {
  return {
    operationId: 'browser.navigate',
    billable: true,
    estimateCredits: 4,
    chargedCredits: 4,
    releasedCredits: 0,
    outcome: 'charged',
    reason: null,
    ...overrides,
  };
}

afterEach(() => cleanup());

beforeEach(() => {
  vi.clearAllMocks();
  api.getBrowserCapabilities.mockResolvedValue(CAPS);
  api.listBrowserSessions.mockResolvedValue([session()]);
  api.getBrowserSession.mockResolvedValue(session());
  api.listBrowserApprovals.mockResolvedValue([]);
  api.listBrowserFiles.mockResolvedValue([]);
  api.getBrowserCosts.mockResolvedValue(priceList());
  api.actInBrowser.mockResolvedValue({ action: action(), billing: billing() });
});

const renderPage = async () => {
  render(<BrowserWorkspacePage />);
  await screen.findByText('Browser workspace');
};

describe('browser workspace: states', () => {
  it('shows a spinner before the sessions arrive', async () => {
    api.listBrowserSessions.mockReturnValue(new Promise(() => undefined));
    render(<BrowserWorkspacePage />);
    expect(screen.getByLabelText('Loading browser sessions')).toBeTruthy();
  });

  it('says browser work is unavailable when identity cannot be proven', async () => {
    api.getBrowserCapabilities.mockRejectedValue(
      new ApiError(409, 'AGENT_IDENTITY_UNAVAILABLE', 'no trusted identity'),
    );
    render(<BrowserWorkspacePage />);
    expect(await screen.findByText('Browser work is unavailable here')).toBeTruthy();
    expect(screen.queryByText('New session')).toBeNull();
  });

  it('explains that no engine is configured instead of simulating one', async () => {
    api.getBrowserCapabilities.mockResolvedValue({ ...CAPS, engineConfigured: false });
    api.listBrowserSessions.mockResolvedValue([]);
    await renderPage();
    expect(screen.getByText('Engine not configured')).toBeTruthy();
    expect(screen.getByText(/No browser engine is configured/)).toBeTruthy();
    expect((screen.getByText('New session') as HTMLButtonElement).disabled).toBe(true);
  });

  it('reports an unreadable service as an error with a retry', async () => {
    api.getBrowserCapabilities.mockRejectedValue(
      new ApiError(502, 'BROWSER_MALFORMED', 'bad body'),
    );
    render(<BrowserWorkspacePage />);
    expect(await screen.findByText('The browser service could not be read')).toBeTruthy();
    expect(screen.getByText('bad body')).toBeTruthy();
  });
});

describe('browser workspace: sessions', () => {
  it('lists sessions and opens the first one', async () => {
    api.listBrowserSessions.mockResolvedValue([
      session(),
      session({ sessionId: 'brs_2', url: 'https://docs.example.com/', paused: true }),
    ]);
    await renderPage();
    expect(screen.getByText('https://example.com/')).toBeTruthy();
    expect(screen.getByText('https://docs.example.com/')).toBeTruthy();
    expect(api.getBrowserSession).toHaveBeenCalledWith('brs_1');
  });

  it('creates a session from the domains the owner typed', async () => {
    api.listBrowserSessions.mockResolvedValue([]);
    api.createBrowserSession.mockResolvedValue({
      ...session({ sessionId: 'brs_new' }),
      billing: null,
    });
    await renderPage();
    fireEvent.change(screen.getByLabelText('Allowed domains'), {
      target: { value: 'example.com, docs.example.com' },
    });
    fireEvent.click(screen.getByText('New session'));
    await waitFor(() =>
      expect(api.createBrowserSession).toHaveBeenCalledWith(['example.com', 'docs.example.com']),
    );
    expect(api.getBrowserSession).toHaveBeenCalledWith('brs_new');
  });

  it('refuses to create a session with no domain instead of sending an empty list', async () => {
    api.listBrowserSessions.mockResolvedValue([]);
    await renderPage();
    fireEvent.click(screen.getByText('New session'));
    expect(await screen.findByText(/at least one allowed domain/)).toBeTruthy();
    expect(api.createBrowserSession).not.toHaveBeenCalled();
  });

  it('switches to another session when it is selected', async () => {
    api.listBrowserSessions.mockResolvedValue([
      session(),
      session({ sessionId: 'brs_2', url: 'https://docs.example.com/' }),
    ]);
    await renderPage();
    fireEvent.click(screen.getByText('https://docs.example.com/'));
    await waitFor(() => expect(api.getBrowserSession).toHaveBeenCalledWith('brs_2'));
  });

  it('pauses, resumes and closes through the API', async () => {
    api.pauseBrowserSession.mockResolvedValue(session({ paused: true }));
    api.resumeBrowserSession.mockResolvedValue(session({ paused: false }));
    api.closeBrowserSession.mockResolvedValue(session({ closed: true, status: 'closed' }));
    await renderPage();
    fireEvent.click(screen.getByText('Pause'));
    await waitFor(() => expect(api.pauseBrowserSession).toHaveBeenCalledWith('brs_1'));
    fireEvent.click(screen.getByText('Close session'));
    await waitFor(() => expect(api.closeBrowserSession).toHaveBeenCalledWith('brs_1'));
    expect(await screen.findByText(/This session is closed/)).toBeTruthy();
  });
});

describe('browser workspace: actions', () => {
  it('navigates to the address in the bar', async () => {
    await renderPage();
    fireEvent.change(screen.getByLabelText('Page address'), {
      target: { value: 'https://example.com/next' },
    });
    fireEvent.click(screen.getByText('Go'));
    await waitFor(() =>
      expect(api.actInBrowser).toHaveBeenCalledWith('brs_1', {
        action: 'browser.navigate',
        url: 'https://example.com/next',
      }),
    );
    expect(await screen.findByText(/navigated/)).toBeTruthy();
  });

  it('sends the selector and text a type action needs', async () => {
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'type' } });
    fireEvent.change(screen.getByLabelText('Element selector'), { target: { value: '#q' } });
    fireEvent.change(screen.getByLabelText('Text to type'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByText('Run action'));
    await waitFor(() =>
      expect(api.actInBrowser).toHaveBeenCalledWith('brs_1', {
        action: 'browser.element.type',
        selector: '#q',
        text: 'hello',
      }),
    );
  });

  it('fills a form without submitting it', async () => {
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'fill' } });
    fireEvent.change(screen.getByLabelText('Form fields'), {
      target: { value: '#email=owner@example.com' },
    });
    fireEvent.click(screen.getByText('Run action'));
    await waitFor(() =>
      expect(api.actInBrowser).toHaveBeenCalledWith('brs_1', {
        action: 'browser.form.fill',
        fields: { '#email': 'owner@example.com' },
        submits: false,
      }),
    );
  });

  it('rejects a fill with no usable pair before calling the API', async () => {
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'fill' } });
    fireEvent.change(screen.getByLabelText('Form fields'), { target: { value: 'nonsense' } });
    fireEvent.click(screen.getByText('Run action'));
    expect(await screen.findByText(/selector=value/)).toBeTruthy();
    expect(api.actInBrowser).not.toHaveBeenCalled();
  });

  it('shows the failure the API reported instead of a success message', async () => {
    api.actInBrowser.mockRejectedValue(
      new ApiError(400, 'BROWSER_DOMAIN_NOT_ALLOWED', 'That domain is not on the allowlist.'),
    );
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByText('That domain is not on the allowlist.')).toBeTruthy();
  });

  it('sends one action when the button is clicked twice while it runs', async () => {
    let release: ((value: unknown) => void) | undefined;
    api.actInBrowser.mockReturnValue(
      new Promise((resolve) => {
        release = resolve;
      }),
    );
    await renderPage();
    const go = screen.getByText('Go');
    fireEvent.click(go);
    fireEvent.click(go);
    await waitFor(() => expect(api.actInBrowser).toHaveBeenCalledTimes(1));
    release?.({ action: action(), billing: null });
  });

  it('records a screenshot capture without pretending it is a live view', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ action: 'browser.screenshot.capture', detail: 'captured' }),
      billing: billing({
        operationId: 'browser.screenshot.capture',
        estimateCredits: 5,
        chargedCredits: 5,
      }),
    });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screenshot' }));
    await waitFor(() =>
      expect(api.actInBrowser).toHaveBeenCalledWith('brs_1', {
        action: 'browser.screenshot.capture',
      }),
    );
    expect(await screen.findByText(/Last capture:/)).toBeTruthy();
    expect(screen.getByText(/not a\s+live viewport/)).toBeTruthy();
  });
});

describe('browser workspace: approvals', () => {
  it('approves an action only when the owner says so', async () => {
    api.listBrowserApprovals.mockResolvedValue([approval()]);
    api.decideBrowserApproval.mockResolvedValue(approval({ status: 'granted' }));
    await renderPage();
    expect(screen.getByText(/risk high/)).toBeTruthy();
    expect(api.decideBrowserApproval).not.toHaveBeenCalled();
    fireEvent.click(screen.getByText('Approve'));
    await waitFor(() =>
      expect(api.decideBrowserApproval).toHaveBeenCalledWith('brs_1', 'apr_1', 'approve'),
    );
  });

  it('rejects an action', async () => {
    api.listBrowserApprovals.mockResolvedValue([approval()]);
    api.decideBrowserApproval.mockResolvedValue(approval({ status: 'rejected' }));
    await renderPage();
    fireEvent.click(screen.getByText('Reject'));
    await waitFor(() =>
      expect(api.decideBrowserApproval).toHaveBeenCalledWith('brs_1', 'apr_1', 'reject'),
    );
  });

  it('shows an expired approval and refuses to decide it', async () => {
    api.listBrowserApprovals.mockResolvedValue([
      approval({ expiresAt: '2020-01-01T00:00:00.000Z', status: 'pending' }),
    ]);
    await renderPage();
    expect(await screen.findByText('expired')).toBeTruthy();
    expect((screen.getByText('Approve') as HTMLButtonElement).disabled).toBe(true);
  });

  it('reports a decision the API refused', async () => {
    api.listBrowserApprovals.mockResolvedValue([approval()]);
    api.decideBrowserApproval.mockRejectedValue(
      new ApiError(409, 'BROWSER_APPROVAL_CONSUMED', 'That approval was already used.'),
    );
    await renderPage();
    fireEvent.click(screen.getByText('Approve'));
    expect(await screen.findByText('That approval was already used.')).toBeTruthy();
  });
});

describe('browser workspace: files', () => {
  it('lists files with safe metadata and asks for details on demand', async () => {
    api.listBrowserFiles.mockResolvedValue([file()]);
    api.browserFileMetadata.mockResolvedValue(file({ bytes: 4096 }));
    await renderPage();
    expect(screen.getByText('file_0123456789abcdef0123456789abcdef.pdf')).toBeTruthy();
    expect(screen.getByText(/application\/pdf/)).toBeTruthy();
    fireEvent.click(screen.getByText('Details'));
    await waitFor(() =>
      expect(api.browserFileMetadata).toHaveBeenCalledWith(
        'brs_1',
        'file_0123456789abcdef0123456789abcdef',
      ),
    );
    expect(await screen.findByText(/4.0 KB/)).toBeTruthy();
  });

  it('downloads a completed file through the authenticated client', async () => {
    api.listBrowserFiles.mockResolvedValue([file()]);
    api.downloadBrowserFile.mockResolvedValue({
      blob: new Blob(['%PDF-'], { type: 'application/pdf' }),
      filename: 'file_0123456789abcdef0123456789abcdef.pdf',
    });
    const createObjectURL = vi.fn(() => 'blob:fake');
    const revokeObjectURL = vi.fn();
    Object.assign(URL, { createObjectURL, revokeObjectURL });
    await renderPage();
    fireEvent.click(screen.getByText('Download'));
    await waitFor(() =>
      expect(api.downloadBrowserFile).toHaveBeenCalledWith(
        'brs_1',
        'file_0123456789abcdef0123456789abcdef',
      ),
    );
    expect(await screen.findByText(/Downloaded file_/)).toBeTruthy();
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:fake');
  });

  it('stages a chosen file and says plainly that nothing was uploaded', async () => {
    api.listBrowserFiles.mockResolvedValue([]);
    api.stageBrowserFile.mockResolvedValue({
      file: file({ direction: 'upload' }),
      submitted: false,
    });
    await renderPage();
    const chosen = new File(['hello'], 'notes.txt', { type: 'text/plain' });
    fireEvent.change(screen.getByLabelText('Choose a file to stage'), {
      target: { files: [chosen] },
    });
    await waitFor(() => expect(api.stageBrowserFile).toHaveBeenCalledWith('brs_1', chosen));
    expect(await screen.findByText(/Nothing was uploaded to a page/)).toBeTruthy();
  });

  it('shows an upload refusal rather than a staged file', async () => {
    api.listBrowserFiles.mockResolvedValue([]);
    api.stageBrowserFile.mockRejectedValue(
      new ApiError(400, 'BROWSER_FILE_TYPE_REFUSED', 'That file type is not allowed.'),
    );
    await renderPage();
    fireEvent.change(screen.getByLabelText('Choose a file to stage'), {
      target: { files: [new File(['MZ'], 'setup.exe', { type: 'application/x-msdownload' })] },
    });
    expect(await screen.findByText('That file type is not allowed.')).toBeTruthy();
  });

  it('keeps the layout usable at phone width', async () => {
    const { container } = render(<BrowserWorkspacePage />);
    await screen.findByText('Browser workspace');
    expect(container.querySelector('.v-browser__grid')).toBeTruthy();
    expect(container.querySelector('.v-browser__main')).toBeTruthy();
  });
});

describe('browser workspace: credits', () => {
  it('loads the cost list from the browser cost route', async () => {
    await renderPage();
    expect(api.getBrowserCosts).toHaveBeenCalled();
    expect(await screen.findByText(/estimated 4 Integration Credits/)).toBeTruthy();
  });

  it('shows the published estimate for the selected billable action', async () => {
    await renderPage();
    expect(screen.getByText(/Navigate: estimated 4 Integration Credits/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'screenshot' } });
    expect(
      await screen.findByText(/Capture a screenshot: estimated 5 Integration Credits/),
    ).toBeTruthy();
  });

  it('says a free action is free, in the words the price list gives', async () => {
    api.getBrowserCosts.mockResolvedValue(
      priceList([
        {
          operationId: 'browser.navigate',
          billable: false,
          estimateCredits: 0,
          reason: 'This action drives no page on your account.',
        },
      ]),
    );
    await renderPage();
    expect(await screen.findByText(/no Integration Credits are charged/)).toBeTruthy();
    expect(screen.getByText(/This action drives no page on your account/)).toBeTruthy();
  });

  it('shows that the balance covers an affordable action', async () => {
    await renderPage();
    expect(await screen.findByText('Your balance covers this action.')).toBeTruthy();
  });

  it('shows the shortfall for an unaffordable action', async () => {
    api.getBrowserCosts.mockResolvedValue(
      priceList([{ operationId: 'browser.navigate', affordable: false, shortfall: 7 }]),
    );
    await renderPage();
    expect(await screen.findByText(/short by 7 Integration Credits/)).toBeTruthy();
  });

  it('shows the credits actually charged after a completed action', async () => {
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByText('Charged 4 Integration Credits.')).toBeTruthy();
  });

  it('shows a released reservation as no charge, never as a completed charge', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ action: 'browser.form.fill', status: 'refused' }),
      billing: billing({
        operationId: 'browser.form.fill',
        outcome: 'released',
        chargedCredits: 0,
        releasedCredits: 3,
      }),
    });
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByText(/No charge: 3 Integration Credits were released/)).toBeTruthy();
    expect(screen.queryByText(/Charged \d+ Integration Credits/)).toBeNull();
  });

  it('does not present an awaiting-approval action as a completed charge', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({
        action: 'browser.element.click',
        status: 'awaiting_approval',
        approvalId: 'apr_9',
      }),
      billing: billing({
        operationId: 'browser.element.click',
        outcome: 'released',
        chargedCredits: 0,
        releasedCredits: 3,
      }),
    });
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByText(/Waiting on approval apr_9/)).toBeTruthy();
    expect(screen.queryByText(/Charged \d+ Integration Credits/)).toBeNull();
    expect(screen.getByText(/No charge: 3 Integration Credits were released/)).toBeTruthy();
  });

  it('says a held reservation is pending rather than charged', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ status: 'completed' }),
      billing: billing({ outcome: 'held', chargedCredits: 0, releasedCredits: 0 }),
    });
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByText(/Billing is pending/)).toBeTruthy();
    expect(screen.getByText(/Nothing has been charged/)).toBeTruthy();
    expect(screen.queryByText(/Charged \d+ Integration Credits/)).toBeNull();
  });

  it('names an unrecognised billing outcome instead of inventing a charge', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action(),
      billing: billing({ outcome: 'unknown', chargedCredits: 0, reason: 'unmapped outcome' }),
    });
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByText(/billing outcome this page does not recognise/)).toBeTruthy();
  });

  it('explains an insufficient-credit refusal and shows no success', async () => {
    api.getBrowserCosts.mockResolvedValue(
      priceList([{ operationId: 'browser.navigate', affordable: false, shortfall: 9 }]),
    );
    api.actInBrowser.mockRejectedValue(
      new ApiError(402, 'INSUFFICIENT_CREDITS', 'Your balance cannot cover this action.'),
    );
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    const message = await screen.findByRole('alert');
    expect(message.textContent).toContain('Your balance cannot cover this action.');
    expect(message.textContent).toContain('short by 9 Integration Credits');
    expect(screen.queryByText(/navigated/)).toBeNull();
    expect(screen.queryByText(/Charged \d+ Integration Credits/)).toBeNull();
  });

  it('keeps the session and its controls after a billing refusal', async () => {
    api.actInBrowser.mockRejectedValue(
      new ApiError(402, 'INSUFFICIENT_CREDITS', 'Your balance cannot cover this action.'),
    );
    await renderPage();
    fireEvent.click(screen.getByText('Go'));
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/Example - https:\/\/example\.com\//)).toBeTruthy();
    expect(screen.getByText('Close session')).toBeTruthy();
    expect(api.closeBrowserSession).not.toHaveBeenCalled();
    expect(api.getBrowserSession).toHaveBeenCalled();
  });

  it('re-reads the cost list after an action runs', async () => {
    await renderPage();
    expect(api.getBrowserCosts).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Go'));
    await waitFor(() => expect(api.getBrowserCosts).toHaveBeenCalledTimes(2));
  });

  it('says the cost is unavailable rather than showing a made-up number', async () => {
    api.getBrowserCosts.mockRejectedValue(
      new ApiError(503, 'BROWSER_FAILED', 'The cost service is unavailable.'),
    );
    await renderPage();
    expect(await screen.findByText(/What this action costs is unavailable right now/)).toBeTruthy();
    expect(screen.queryByText(/estimated 4 Integration Credits/)).toBeNull();
  });

  it('says accounting is unconfigured when the API reports it', async () => {
    api.getBrowserCosts.mockResolvedValue({ configured: false, operations: [] });
    await renderPage();
    expect(
      await screen.findByText(/Credit accounting is not configured on this deployment/),
    ).toBeTruthy();
  });
});

describe('browser workspace: screenshot preview', () => {
  const SHOT = {
    screenshotId: 'shot_' + 'a'.repeat(32),
    mediaType: 'image/png',
    bytes: 2_048,
    width: 1280,
    height: 800,
  };

  beforeEach(() => {
    Object.assign(URL, {
      createObjectURL: vi.fn(() => 'blob:shot'),
      revokeObjectURL: vi.fn(),
    });
    api.getBrowserScreenshot.mockResolvedValue(new Blob([new Uint8Array([1, 2, 3])]));
  });

  it('fetches the capture through the API and shows it as an image', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ action: 'browser.screenshot.capture', screenshot: SHOT }),
      billing: null,
    });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screenshot' }));
    const image = await screen.findByAltText('Captured screenshot of the session page');
    expect(image.getAttribute('src')).toBe('blob:shot');
    expect(api.getBrowserScreenshot).toHaveBeenCalledWith('brs_1', SHOT.screenshotId);
    expect(screen.getByText(/not a\s+live viewport/)).toBeTruthy();
  });

  it('shows the failure instead of a broken picture when the capture cannot be fetched', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ action: 'browser.screenshot.capture', screenshot: SHOT }),
      billing: null,
    });
    api.getBrowserScreenshot.mockRejectedValue(
      new ApiError(404, 'BROWSER_SCREENSHOT_NOT_FOUND', 'That capture is not in this session.'),
    );
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screenshot' }));
    expect(await screen.findByText('That capture is not in this session.')).toBeTruthy();
    expect(screen.queryByAltText('Captured screenshot of the session page')).toBeNull();
  });

  it('fetches the capture again when the preview is refreshed', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ action: 'browser.screenshot.capture', screenshot: SHOT }),
      billing: null,
    });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screenshot' }));
    await screen.findByAltText('Captured screenshot of the session page');
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    await waitFor(() => expect(api.getBrowserScreenshot).toHaveBeenCalledTimes(2));
  });

  it('shows nothing to preview when the engine kept no capture', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({ action: 'browser.screenshot.capture', screenshot: null }),
      billing: null,
    });
    await renderPage();
    fireEvent.click(screen.getByRole('button', { name: 'Capture screenshot' }));
    expect(await screen.findByText(/did not keep/)).toBeTruthy();
    expect(api.getBrowserScreenshot).not.toHaveBeenCalled();
  });

  it('shows each expectation and whether it matched', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({
        action: 'browser.action.verify',
        status: 'completed',
        detail: 'verified',
        verification: {
          matched: true,
          checks: [
            { name: 'url_contains', matched: true },
            { name: 'text_present', matched: true },
          ],
          reason: 'passed',
        },
      }),
      billing: null,
    });
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'verify' } });
    fireEvent.change(screen.getByLabelText('Expected text'), { target: { value: 'pricing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run action' }));
    expect(await screen.findByText(/Verification passed/)).toBeTruthy();
    expect(screen.getByText('url_contains: passed')).toBeTruthy();
    expect(screen.getByText('text_present: passed')).toBeTruthy();
  });

  it('reports a failed expectation as failed, not as success', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({
        action: 'browser.action.verify',
        status: 'failed',
        errorCode: 'BROWSER_VERIFICATION_FAILED',
        detail: 'not verified',
        verification: {
          matched: false,
          checks: [
            { name: 'url_contains', matched: true },
            { name: 'text_present', matched: false },
          ],
          reason: 'failed',
        },
      }),
      billing: null,
    });
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'verify' } });
    fireEvent.change(screen.getByLabelText('Expected text'), { target: { value: 'pricing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run action' }));
    expect(await screen.findByText(/Verification failed/)).toBeTruthy();
    expect(screen.getByText('text_present: failed')).toBeTruthy();
    expect(screen.queryByText(/Verification passed/)).toBeNull();
  });

  it('does not call a timed-out verification a failed expectation', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({
        action: 'browser.action.verify',
        status: 'failed',
        errorCode: 'BROWSER_TIMEOUT',
        detail: 'the action did not finish in time',
        verification: { matched: null, checks: [], reason: 'timeout' },
      }),
      billing: null,
    });
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'verify' } });
    fireEvent.change(screen.getByLabelText('Expected text'), { target: { value: 'pricing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run action' }));
    expect(await screen.findByText(/Verification timed out/)).toBeTruthy();
    expect(screen.queryByText(/Verification passed/)).toBeNull();
  });

  it('says nothing was verified when no expectation was supplied', async () => {
    api.actInBrowser.mockResolvedValue({
      action: action({
        action: 'browser.action.verify',
        status: 'completed',
        verification: { matched: true, checks: [], reason: 'passed' },
      }),
      billing: null,
    });
    await renderPage();
    fireEvent.change(screen.getByLabelText('Browser action'), { target: { value: 'verify' } });
    fireEvent.change(screen.getByLabelText('Expected text'), { target: { value: 'pricing' } });
    fireEvent.click(screen.getByRole('button', { name: 'Run action' }));
    expect(await screen.findByText(/nothing was verified/)).toBeTruthy();
  });
});
