/**
 * The browser workspace API surface (Step 81, Slice 5).
 *
 * Every shape here mirrors `apps/api/src/browser-service.ts`. A payload this build cannot read
 * becomes a typed error rather than a half-filled screen, and no response ever carries a storage
 * path or an engine credential - the platform does not send one, so this client does not expect one.
 */
import { ApiError, apiRequest } from './client';
import { runtimeConfig } from '../config/runtime-config.js';

export interface BrowserCapabilities {
  readonly engineConfigured: boolean;
  readonly actions: readonly string[];
  readonly eventTypes: readonly string[];
  readonly approvals: string;
}

export interface BrowserSessionView {
  readonly sessionId: string;
  readonly status: string | null;
  readonly url: string | null;
  readonly title: string | null;
  readonly actions: number | null;
  readonly maxActions: number | null;
  readonly paused: boolean;
  readonly closed: boolean;
  readonly createdAt: string | null;
  readonly allowedDomains: readonly string[];
}

/** One expectation and whether the live page satisfied it. */
export interface BrowserCheckView {
  readonly name: string;
  readonly matched: boolean;
}

/** What a verification did, and why, without ever carrying page text back. */
export interface BrowserVerificationView {
  readonly matched: boolean | null;
  readonly checks: readonly BrowserCheckView[];
  readonly reason: 'passed' | 'failed' | 'timeout' | 'engine_error' | null;
}

export interface BrowserActionView {
  readonly action: string;
  readonly status: string;
  readonly risk: string | null;
  readonly correlationId: string;
  readonly url: string | null;
  readonly title: string | null;
  readonly durationMs: number | null;
  readonly errorCode: string | null;
  readonly detail: string | null;
  readonly approvalId: string | null;
  readonly screenshot: BrowserScreenshotView | null;
  readonly verification: BrowserVerificationView | null;
}

/** A capture the engine kept for this owner. Retrieved through the API, never a public URL. */
export interface BrowserScreenshotView {
  readonly screenshotId: string;
  readonly mediaType: string;
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface BrowserApprovalView {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly action: string;
  readonly risk: string | null;
  readonly requestedAt: string | null;
  readonly expiresAt: string | null;
  readonly status: string | null;
}

export interface BrowserFileView {
  readonly fileId: string;
  readonly direction: 'download' | 'upload';
  readonly bytes: number;
  readonly extension: string;
  readonly mediaType: string;
  readonly name: string;
}

/** What one action may carry. Only the fields the engine accepts; nothing invented here. */
export interface BrowserActionInput {
  readonly action: string;
  readonly correlationId?: string;
  readonly url?: string;
  readonly target?: string;
  readonly text?: string;
  readonly fields?: Readonly<Record<string, string>>;
  readonly selector?: string;
  readonly submits?: boolean;
  readonly personalData?: boolean;
  readonly expect?: Readonly<Record<string, string | boolean>>;
  readonly approvalId?: string;
}

/**
 * What the backend decided about credits for one operation (Step 81, Slice 6).
 *
 * The page never computes a price: every number here comes from the API's own `billing` object,
 * and an operation that was not billed says so in its own words rather than showing a zero.
 */
export type BrowserBillingOutcome = 'charged' | 'released' | 'not-billable' | 'held' | 'uncertain';

export interface BrowserBillingSummary {
  readonly operationId: string;
  readonly billable: boolean;
  readonly estimateCredits: number;
  readonly chargedCredits: number;
  readonly releasedCredits: number;
  readonly outcome: BrowserBillingOutcome | 'unknown';
  readonly reason: string | null;
}

/** One row of `GET /api/browser/costs`: what this account pays for an operation. */
export interface BrowserCostView {
  readonly operationId: string;
  readonly label: string;
  readonly billable: boolean;
  readonly estimateCredits: number;
  readonly affordable: boolean;
  readonly shortfall: number;
  readonly reason: string | null;
}

export interface BrowserCosts {
  /** False when this deployment has no credit service; the page says so rather than guessing. */
  readonly configured: boolean;
  readonly operations: readonly BrowserCostView[];
}

export interface BrowserActionResult {
  readonly action: BrowserActionView;
  readonly billing: BrowserBillingSummary | null;
}

/**
 * A created session with what it cost. The session fields stay at the top level so existing
 * callers keep working; `billing` is additive and null when the service sent none.
 */
export type BrowserSessionResult = BrowserSessionView & {
  readonly billing: BrowserBillingSummary | null;
};

export interface BrowserCallOptions {
  readonly baseUrl?: string;
  readonly fetchImpl?: typeof fetch;
}

function malformed(what: string): ApiError {
  return new ApiError(502, 'BROWSER_MALFORMED', `The service sent ${what} this page cannot read.`);
}

function record(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'object' || raw === null) throw malformed('a response');
  return raw as Record<string, unknown>;
}

function text(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function count(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function flag(value: unknown): boolean {
  return value === true;
}

function strings(value: unknown): readonly string[] {
  return Array.isArray(value)
    ? value.filter((entry): entry is string => typeof entry === 'string')
    : [];
}

const BILLING_OUTCOMES = new Set(['charged', 'released', 'not-billable', 'held', 'uncertain']);

function billingOf(raw: unknown): BrowserBillingSummary | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const outcome = text(value['outcome']);
  return {
    operationId: text(value['operationId']) ?? '',
    billable: flag(value['billable']),
    estimateCredits: count(value['estimateCredits']) ?? 0,
    chargedCredits: count(value['chargedCredits']) ?? 0,
    releasedCredits: count(value['releasedCredits']) ?? 0,
    outcome:
      outcome !== null && BILLING_OUTCOMES.has(outcome)
        ? (outcome as BrowserBillingOutcome)
        : 'unknown',
    reason: text(value['reason']),
  };
}

function costOf(raw: unknown): BrowserCostView {
  const value = record(raw);
  if (typeof value['operationId'] !== 'string') throw malformed('a browser cost');
  return {
    operationId: value['operationId'],
    label: text(value['label']) ?? value['operationId'],
    billable: flag(value['billable']),
    estimateCredits: count(value['estimateCredits']) ?? 0,
    affordable: flag(value['affordable']),
    shortfall: count(value['shortfall']) ?? 0,
    reason: text(value['reason']),
  };
}

function sessionOf(raw: unknown): BrowserSessionView {
  const value = record(raw);
  if (typeof value['sessionId'] !== 'string') throw malformed('a session');
  return {
    sessionId: value['sessionId'],
    status: text(value['status']),
    url: text(value['url']),
    title: text(value['title']),
    actions: count(value['actions']),
    maxActions: count(value['maxActions']),
    paused: flag(value['paused']),
    closed: flag(value['closed']),
    createdAt: text(value['createdAt']),
    allowedDomains: strings(value['allowedDomains']),
  };
}

function screenshotOf(raw: unknown): BrowserScreenshotView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const id = value['screenshotId'];
  if (typeof id !== 'string' || !/^shot_[0-9a-f]{32}$/.test(id)) return null;
  return {
    screenshotId: id,
    mediaType: text(value['mediaType']) ?? 'image/png',
    bytes: count(value['bytes']),
    width: count(value['width']),
    height: count(value['height']),
  };
}

function verificationOf(
  observed: unknown,
  errorCode: string | null,
): BrowserVerificationView | null {
  if (typeof observed !== 'object' || observed === null) {
    return errorCode === null ? null : { matched: null, checks: [], reason: reasonOf(errorCode) };
  }
  const source = observed as Record<string, unknown>;
  const rawChecks = Array.isArray(source['checks']) ? source['checks'] : [];
  const checks = rawChecks.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const check = entry as Record<string, unknown>;
    if (typeof check['name'] !== 'string' || typeof check['matched'] !== 'boolean') return [];
    return [{ name: check['name'], matched: check['matched'] }];
  });
  const matched = typeof source['matched'] === 'boolean' ? source['matched'] : null;
  if (matched === null && checks.length === 0) {
    return errorCode === null ? null : { matched: null, checks: [], reason: reasonOf(errorCode) };
  }
  return { matched, checks, reason: errorCode === null ? 'passed' : reasonOf(errorCode) };
}

function reasonOf(errorCode: string): BrowserVerificationView['reason'] {
  if (errorCode === 'BROWSER_VERIFICATION_FAILED') return 'failed';
  if (errorCode === 'BROWSER_TIMEOUT') return 'timeout';
  return 'engine_error';
}

function actionOf(raw: unknown): BrowserActionView {
  const value = record(raw);
  if (typeof value['action'] !== 'string' || typeof value['correlationId'] !== 'string') {
    throw malformed('an action result');
  }
  return {
    action: value['action'],
    status: text(value['status']) ?? 'unknown',
    risk: text(value['risk']),
    correlationId: value['correlationId'],
    url: text(value['url']),
    title: text(value['title']),
    durationMs: count(value['durationMs']),
    errorCode: text(value['errorCode']),
    detail: text(value['detail']),
    approvalId: text(value['approvalId']),
    screenshot: screenshotOf(value['screenshot']),
    verification: verificationOf(value['observed'], text(value['errorCode'])),
  };
}

function approvalOf(raw: unknown): BrowserApprovalView {
  const value = record(raw);
  if (typeof value['approvalId'] !== 'string') throw malformed('an approval');
  return {
    approvalId: value['approvalId'],
    sessionId: text(value['sessionId']) ?? '',
    action: text(value['action']) ?? '',
    risk: text(value['risk']),
    requestedAt: text(value['requestedAt']),
    expiresAt: text(value['expiresAt']),
    status: text(value['status']),
  };
}

function fileOf(raw: unknown): BrowserFileView {
  const value = record(raw);
  if (typeof value['fileId'] !== 'string') throw malformed('a file');
  const direction = value['direction'] === 'upload' ? 'upload' : 'download';
  return {
    fileId: value['fileId'],
    direction,
    bytes: count(value['bytes']) ?? 0,
    extension: text(value['extension']) ?? '',
    mediaType: text(value['mediaType']) ?? 'application/octet-stream',
    name: text(value['name']) ?? value['fileId'],
  };
}

const BASE = '/api/browser';

export async function getBrowserCapabilities(
  options: BrowserCallOptions = {},
): Promise<BrowserCapabilities> {
  const raw = record(await apiRequest<unknown>(`${BASE}/capabilities`, options));
  const capabilities = record(raw['capabilities']);
  return {
    engineConfigured: flag(capabilities['engineConfigured']),
    actions: strings(capabilities['actions']),
    eventTypes: strings(capabilities['eventTypes']),
    approvals: text(capabilities['approvals']) ?? '',
  };
}

export async function createBrowserSession(
  allowedDomains: readonly string[],
  options: BrowserCallOptions & { readonly maxActions?: number } = {},
): Promise<BrowserSessionResult> {
  const raw = record(
    await apiRequest<unknown>(`${BASE}/sessions`, {
      ...options,
      method: 'POST',
      body: {
        allowedDomains: [...allowedDomains],
        ...(options.maxActions === undefined ? {} : { maxActions: options.maxActions }),
      },
    }),
  );
  return { ...sessionOf(raw['session']), billing: billingOf(raw['billing']) };
}

export async function listBrowserSessions(
  options: BrowserCallOptions = {},
): Promise<readonly BrowserSessionView[]> {
  const raw = record(await apiRequest<unknown>(`${BASE}/sessions`, options));
  const sessions = raw['sessions'];
  if (!Array.isArray(sessions)) throw malformed('a session list');
  return sessions.map(sessionOf);
}

export async function getBrowserSession(
  sessionId: string,
  options: BrowserCallOptions = {},
): Promise<BrowserSessionView> {
  const raw = record(
    await apiRequest<unknown>(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, options),
  );
  return sessionOf(raw['session']);
}

export async function actInBrowser(
  sessionId: string,
  input: BrowserActionInput,
  options: BrowserCallOptions = {},
): Promise<BrowserActionResult> {
  const raw = record(
    await apiRequest<unknown>(`${BASE}/sessions/${encodeURIComponent(sessionId)}/actions`, {
      ...options,
      method: 'POST',
      body: input,
    }),
  );
  /*
   * The action route answers `{ result, billing }`. This used to read `action`, which the route
   * has never sent, so every real call threw BROWSER_MALFORMED while the mocked tests passed.
   */
  return { action: actionOf(raw['result']), billing: billingOf(raw['billing']) };
}

/** What each browser operation costs on this account. Free to read, and free to call. */
export async function getBrowserCosts(options: BrowserCallOptions = {}): Promise<BrowserCosts> {
  const raw = record(await apiRequest<unknown>(`${BASE}/costs`, options));
  const billing = record(raw['billing']);
  const operations = billing['operations'];
  if (!Array.isArray(operations)) throw malformed('a browser cost list');
  return { configured: flag(billing['configured']), operations: operations.map(costOf) };
}

export async function listBrowserApprovals(
  sessionId: string,
  options: BrowserCallOptions = {},
): Promise<readonly BrowserApprovalView[]> {
  const raw = record(
    await apiRequest<unknown>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/approvals`,
      options,
    ),
  );
  const approvals = raw['approvals'];
  if (!Array.isArray(approvals)) throw malformed('an approval list');
  return approvals.map(approvalOf);
}

/** Approves or rejects one action. The decision is the owner's: nothing here decides on its own. */
export async function decideBrowserApproval(
  sessionId: string,
  approvalId: string,
  decision: 'approve' | 'reject',
  options: BrowserCallOptions = {},
): Promise<BrowserApprovalView> {
  const raw = record(
    await apiRequest<unknown>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/approvals/${encodeURIComponent(approvalId)}`,
      { ...options, method: 'POST', body: { decision } },
    ),
  );
  return approvalOf(raw['approval']);
}

async function sessionVerb(
  sessionId: string,
  verb: 'pause' | 'resume',
  options: BrowserCallOptions,
): Promise<BrowserSessionView> {
  const raw = record(
    await apiRequest<unknown>(`${BASE}/sessions/${encodeURIComponent(sessionId)}/${verb}`, {
      ...options,
      method: 'POST',
    }),
  );
  return sessionOf(raw['session']);
}

export const pauseBrowserSession = (sessionId: string, options: BrowserCallOptions = {}) =>
  sessionVerb(sessionId, 'pause', options);

export const resumeBrowserSession = (sessionId: string, options: BrowserCallOptions = {}) =>
  sessionVerb(sessionId, 'resume', options);

export async function closeBrowserSession(
  sessionId: string,
  options: BrowserCallOptions = {},
): Promise<BrowserSessionView> {
  const raw = record(
    await apiRequest<unknown>(`${BASE}/sessions/${encodeURIComponent(sessionId)}`, {
      ...options,
      method: 'DELETE',
    }),
  );
  return sessionOf(raw['session']);
}

export async function listBrowserFiles(
  sessionId: string,
  options: BrowserCallOptions = {},
): Promise<readonly BrowserFileView[]> {
  const raw = record(
    await apiRequest<unknown>(`${BASE}/sessions/${encodeURIComponent(sessionId)}/files`, options),
  );
  const files = raw['files'];
  if (!Array.isArray(files)) throw malformed('a file list');
  return files.map(fileOf);
}

export async function browserFileMetadata(
  sessionId: string,
  fileId: string,
  options: BrowserCallOptions = {},
): Promise<BrowserFileView> {
  const raw = record(
    await apiRequest<unknown>(
      `${BASE}/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}/metadata`,
      options,
    ),
  );
  return fileOf(raw['file']);
}

/**
 * Downloads a completed file through the authenticated transport.
 *
 * The bytes are fetched with the same client the rest of the app uses, because the route is
 * owner-scoped: opening it in a new tab would arrive without the caller's identity.
 */
export async function downloadBrowserFile(
  sessionId: string,
  fileId: string,
  options: BrowserCallOptions = {},
): Promise<{ readonly blob: Blob; readonly filename: string }> {
  const baseUrl = options.baseUrl ?? runtimeConfig().apiBaseUrl;
  const fetchImpl = options.fetchImpl ?? fetch;
  const path = `${BASE}/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}`;
  const response = await fetchImpl(`${baseUrl}${path}`, { credentials: 'same-origin' });
  if (!response.ok) {
    let code = 'BROWSER_DOWNLOAD_FAILED';
    let message = 'That file could not be downloaded.';
    try {
      const payload = record(await response.json());
      const error = record(payload['error']);
      code = text(error['code']) ?? code;
      message = text(error['message']) ?? message;
    } catch {
      // A body this client cannot read keeps the generic message rather than inventing one.
    }
    throw new ApiError(response.status, code, message);
  }
  const disposition = response.headers.get('content-disposition') ?? '';
  const named = /filename="([^"]+)"/.exec(disposition);
  return {
    blob: await response.blob(),
    filename: named?.[1] ?? fileId,
  };
}

/**
 * Fetches a capture through the authenticated API. The bytes never appear in a URL, and the
 * response is `private, no-store`, so the browser must not keep a copy of its own.
 */
export async function getBrowserScreenshot(
  sessionId: string,
  screenshotId: string,
  options: BrowserCallOptions = {},
): Promise<Blob> {
  const baseUrl = options.baseUrl ?? runtimeConfig().apiBaseUrl;
  const fetchImpl = options.fetchImpl ?? fetch;
  const path =
    BASE +
    '/sessions/' +
    encodeURIComponent(sessionId) +
    '/screenshots/' +
    encodeURIComponent(screenshotId);
  const response = await fetchImpl(baseUrl + path, { credentials: 'same-origin' });
  if (!response.ok) {
    let code = 'BROWSER_SCREENSHOT_FAILED';
    let message = 'That capture could not be loaded.';
    try {
      const payload = record(await response.json());
      const error = record(payload['error']);
      code = text(error['code']) ?? code;
      message = text(error['message']) ?? message;
    } catch {
      // A body this client cannot read keeps the generic message rather than inventing one.
    }
    throw new ApiError(response.status, code, message);
  }
  return response.blob();
}

/** Stages a local file for the browser to upload later. It submits nothing. */
export async function stageBrowserFile(
  sessionId: string,
  file: File,
  options: BrowserCallOptions = {},
): Promise<{ readonly file: BrowserFileView; readonly submitted: boolean }> {
  const baseUrl = options.baseUrl ?? runtimeConfig().apiBaseUrl;
  const fetchImpl = options.fetchImpl ?? fetch;
  const body = new FormData();
  body.append('file', file, file.name);
  const response = await fetchImpl(
    `${baseUrl}${BASE}/sessions/${encodeURIComponent(sessionId)}/files`,
    { method: 'POST', body, credentials: 'same-origin' },
  );
  if (!response.ok) {
    let code = 'BROWSER_UPLOAD_FAILED';
    let message = 'That file could not be staged.';
    try {
      const payload = record(await response.json());
      const error = record(payload['error']);
      code = text(error['code']) ?? code;
      message = text(error['message']) ?? message;
    } catch {
      // Same rule as the download: no invented detail.
    }
    throw new ApiError(response.status, code, message);
  }
  const payload = record(await response.json());
  return { file: fileOf(payload['file']), submitted: flag(payload['submitted']) };
}
