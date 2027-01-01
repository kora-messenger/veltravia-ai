/**
 * The browser service (Step 81, Slice 3B).
 *
 * Two rules shape this file. First, the platform never speaks to a browser directly: it speaks to
 * the Python engine through one authenticated, owner-scoped channel, and the engine owns the
 * session, the policy, the risk classification and the approvals. Second, monitoring is a witness,
 * never a participant: an activity write that fails must not turn a completed click into a failed
 * one, so every emit is wrapped and its failure is swallowed.
 *
 * Owner identity arrives from the caller's trusted context and is forwarded as the engine's owner
 * scope header. It is never read from a request body, and the engine refuses a call without it.
 */

import { Readable } from 'node:stream';

import {
  BROWSER_ACTIVITY_EVENT_TYPES,
  browserTargetMetadata,
  redactActivityMetadata,
  type ActivityEventRecord,
  type ActivityEventType,
} from '@veltravia/multi-agent-core';

/** Actions a caller may run through the action route. Session create and close have their own. */
export const BROWSER_ACTION_NAMES = [
  'browser.navigate',
  'browser.page.inspect',
  'browser.element.click',
  'browser.element.type',
  'browser.form.fill',
  'browser.page.scroll',
  'browser.screenshot.capture',
  'browser.action.verify',
] as const;

export type BrowserActionName = (typeof BROWSER_ACTION_NAMES)[number];

const ACTION_SET: ReadonlySet<string> = new Set(BROWSER_ACTION_NAMES);

export function isBrowserActionName(value: string): value is BrowserActionName {
  return ACTION_SET.has(value);
}

/** What the platform asks for when it creates a session. Policy is the engine's to enforce. */
export interface BrowserSessionPolicyInput {
  readonly allowedDomains: readonly string[];
  readonly deniedDomains?: readonly string[];
  readonly allowPrivateNetwork?: boolean;
  readonly maxActions?: number;
  readonly maxSessionSeconds?: number;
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

export type BrowserActionStatus = 'completed' | 'failed' | 'refused' | 'awaiting_approval';

/** One expectation and whether the live page satisfied it. */
export interface BrowserCheckView {
  readonly name: string;
  readonly matched: boolean;
}

/**
 * What a verification actually did. `reason` separates a check that ran and failed from one the
 * engine never evaluated, so a timeout is never shown as a failed expectation.
 */
export interface BrowserVerificationView {
  readonly matched: boolean | null;
  readonly checks: readonly BrowserCheckView[];
  readonly reason: 'passed' | 'failed' | 'timeout' | 'engine_error' | null;
}

export interface BrowserActionView {
  readonly action: string;
  readonly status: BrowserActionStatus;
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

export interface BrowserApprovalView {
  readonly approvalId: string;
  readonly sessionId: string;
  readonly action: string;
  readonly risk: string | null;
  readonly requestedAt: string | null;
  readonly expiresAt: string | null;
  readonly status: string | null;
}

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

/** The engine port. An injected implementation is what tests substitute. */
/** One stored browser file, as the platform describes it. Never a storage path. */
export interface BrowserFileView {
  readonly fileId: string;
  readonly direction: 'download' | 'upload';
  readonly bytes: number;
  readonly extension: string;
  readonly mediaType: string;
  readonly name: string;
}

/** A file streamed from the engine, with the headers the platform should send. */
export interface BrowserFileDownload {
  readonly fileId: string;
  readonly mediaType: string;
  readonly filename: string;
  readonly bytes: number | null;
  readonly stream: Readable;
  /** Cancels the upstream request. Called when the client disconnects. */
  readonly abort: () => void;
}

export interface BrowserFileUploadInput {
  readonly filename: string;
  readonly contentType: string;
  readonly data: Buffer;
}

export interface BrowserRuntimePort {
  readonly configured: boolean;
  createSession(ownerRef: string, policy: BrowserSessionPolicyInput): Promise<BrowserSessionView>;
  listSessions(ownerRef: string): Promise<readonly BrowserSessionView[]>;
  getSession(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  act(ownerRef: string, sessionId: string, action: BrowserActionInput): Promise<BrowserActionView>;
  requestApproval(
    ownerRef: string,
    sessionId: string,
    action: BrowserActionInput,
  ): Promise<BrowserApprovalView>;
  listApprovals(ownerRef: string, sessionId: string): Promise<readonly BrowserApprovalView[]>;
  decideApproval(
    ownerRef: string,
    sessionId: string,
    approvalId: string,
    decision: 'approve' | 'reject',
    actor: string,
  ): Promise<BrowserApprovalView>;
  pause(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  resume(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  close(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  listFiles(ownerRef: string, sessionId: string): Promise<readonly BrowserFileView[]>;
  fileMetadata(ownerRef: string, sessionId: string, fileId: string): Promise<BrowserFileView>;
  downloadFile(ownerRef: string, sessionId: string, fileId: string): Promise<BrowserFileDownload>;
  /** The capture itself, for its owner. A retrieval is not an action and costs nothing. */
  screenshot(
    ownerRef: string,
    sessionId: string,
    screenshotId: string,
  ): Promise<BrowserScreenshotDownload>;
  uploadFile(
    ownerRef: string,
    sessionId: string,
    file: BrowserFileUploadInput,
  ): Promise<BrowserFileView>;
}

/** Where activity goes. Narrow on purpose: the Step 80 store satisfies it unchanged. */
export interface BrowserActivityPort {
  append(events: readonly ActivityEventRecord[]): Promise<number>;
}

export class BrowserRuntimeError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status: number = 502,
  ) {
    super(message);
    this.name = 'BrowserRuntimeError';
  }
}

/** A capture on its way to the owner. The bytes are streamed, never buffered whole. */
export interface BrowserScreenshotDownload {
  readonly screenshotId: string;
  readonly mediaType: string;
  readonly bytes: number | null;
  readonly stream: Readable;
  readonly abort: () => void;
}

/** What the action response says about a capture, if it made one. */
export interface BrowserScreenshotView {
  readonly screenshotId: string;
  readonly mediaType: string;
  readonly bytes: number | null;
  readonly width: number | null;
  readonly height: number | null;
}

export interface BrowserCapabilities {
  readonly engineConfigured: boolean;
  readonly actions: readonly string[];
  readonly eventTypes: readonly string[];
  readonly approvals: string;
}

export interface BrowserService {
  readonly persistent: boolean;
  capabilities(): BrowserCapabilities;
  createSession(ownerRef: string, policy: BrowserSessionPolicyInput): Promise<BrowserSessionView>;
  listSessions(ownerRef: string): Promise<readonly BrowserSessionView[]>;
  getSession(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  act(ownerRef: string, sessionId: string, action: BrowserActionInput): Promise<BrowserActionView>;
  requestApproval(
    ownerRef: string,
    sessionId: string,
    action: BrowserActionInput,
  ): Promise<BrowserApprovalView>;
  listApprovals(ownerRef: string, sessionId: string): Promise<readonly BrowserApprovalView[]>;
  decideApproval(
    ownerRef: string,
    sessionId: string,
    approvalId: string,
    decision: 'approve' | 'reject',
    actor: string,
  ): Promise<BrowserApprovalView>;
  pause(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  resume(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  close(ownerRef: string, sessionId: string): Promise<BrowserSessionView>;
  listFiles(ownerRef: string, sessionId: string): Promise<readonly BrowserFileView[]>;
  fileMetadata(ownerRef: string, sessionId: string, fileId: string): Promise<BrowserFileView>;
  downloadFile(ownerRef: string, sessionId: string, fileId: string): Promise<BrowserFileDownload>;
  /** The capture itself, for its owner. A retrieval is not an action and costs nothing. */
  screenshot(
    ownerRef: string,
    sessionId: string,
    screenshotId: string,
  ): Promise<BrowserScreenshotDownload>;
  uploadFile(
    ownerRef: string,
    sessionId: string,
    file: BrowserFileUploadInput,
  ): Promise<BrowserFileView>;
}

export interface CreateBrowserServiceOptions {
  readonly runtime: BrowserRuntimePort;
  readonly activity?: BrowserActivityPort;
  readonly now?: () => string;
  readonly idFactory?: () => string;
}

/** Which activity type an action produces, so a refusal is recorded as a refusal. */
function eventTypeFor(
  action: string,
  status: BrowserActionStatus,
  errorCode: string | null,
): ActivityEventType {
  if (status === 'awaiting_approval') return 'approval.requested';
  if (errorCode === 'BROWSER_TIMEOUT') return 'browser.action.timed_out';
  if (status === 'refused') {
    return errorCode?.startsWith('BROWSER_') === true &&
      (errorCode.includes('POLICY') ||
        errorCode.includes('PRIVATE_NETWORK') ||
        errorCode.includes('SCHEME') ||
        errorCode.includes('DOMAIN'))
      ? 'browser.policy.refused'
      : 'browser.action.failed';
  }
  switch (action) {
    case 'browser.navigate':
      return 'browser.navigation.completed';
    case 'browser.page.inspect':
      return 'browser.page.inspected';
    case 'browser.element.click':
      return 'browser.element.clicked';
    case 'browser.element.type':
      return 'browser.element.typed';
    case 'browser.form.fill':
      return 'browser.form.filled';
    case 'browser.page.scroll':
      return 'browser.page.scrolled';
    case 'browser.screenshot.capture':
      return 'browser.screenshot.captured';
    case 'browser.action.verify':
      return 'browser.action.verified';
    default:
      return 'browser.action.failed';
  }
}

export function createBrowserService(options: CreateBrowserServiceOptions): BrowserService {
  const { runtime, activity } = options;
  const now = options.now ?? (() => new Date().toISOString());
  const idFactory = options.idFactory ?? (() => `bev_${Math.random().toString(36).slice(2, 12)}`);
  // Sequence is per session, which is the run key these events are stored under. A restart can
  // repeat a number, and the append ignores the duplicate rather than rewriting history.
  const sequences = new Map<string, number>();

  function nextSequence(sessionId: string): number {
    const current = (sequences.get(sessionId) ?? 0) + 1;
    sequences.set(sessionId, current);
    return current;
  }

  /**
   * Record one browser event. Never throws: a monitoring outage is a gap in the record, not a
   * change to what the browser actually did.
   */
  async function emit(
    ownerRef: string,
    sessionId: string,
    type: ActivityEventType,
    input: {
      readonly correlationId: string;
      readonly durationMs?: number | null;
      readonly errorCode?: string | null;
      readonly url?: string | null;
      readonly metadata?: Readonly<Record<string, unknown>>;
    },
  ): Promise<void> {
    if (activity === undefined) return;
    try {
      // The caller's own metadata is redacted first, then the facts this function owns are
      // written over it, so a caller cannot relabel a session id or a target host.
      const metadata = redactActivityMetadata({
        ...(input.metadata ?? {}),
        session_id: sessionId,
        ...(input.url === undefined || input.url === null ? {} : browserTargetMetadata(input.url)),
      });
      const record: ActivityEventRecord = {
        id: idFactory(),
        ownerRef,
        // Browser events are grouped by the session that produced them: the column is the run key.
        orchestrationId: sessionId,
        correlationId: input.correlationId,
        sequence: nextSequence(sessionId),
        type,
        occurredAt: now(),
        taskId: null,
        agentId: 'browser',
        durationMs: input.durationMs ?? null,
        errorCode: input.errorCode ?? null,
        metadata,
        schemaVersion: '1',
      };
      await activity.append([record]);
    } catch {
      // Deliberately silent: the operation already happened and its result stands.
    }
  }

  return {
    persistent: activity !== undefined,
    capabilities() {
      return {
        engineConfigured: runtime.configured,
        actions: BROWSER_ACTION_NAMES,
        eventTypes: BROWSER_ACTIVITY_EVENT_TYPES,
        approvals:
          'the engine classifies risk and enforces approvals; the platform cannot waive one',
      };
    },

    async createSession(ownerRef, policy) {
      const started = Date.now();
      const session = await runtime.createSession(ownerRef, policy);
      await emit(ownerRef, session.sessionId, 'browser.session.created', {
        correlationId: session.sessionId,
        durationMs: Date.now() - started,
        metadata: { action: 'browser.session.create', status: session.status },
      });
      return session;
    },

    listSessions(ownerRef) {
      return runtime.listSessions(ownerRef);
    },

    getSession(ownerRef, sessionId) {
      return runtime.getSession(ownerRef, sessionId);
    },

    async act(ownerRef, sessionId, action) {
      const started = Date.now();
      const correlationId = action.correlationId ?? idFactory();
      try {
        const result = await runtime.act(ownerRef, sessionId, { ...action, correlationId });
        await emit(
          ownerRef,
          sessionId,
          eventTypeFor(result.action, result.status, result.errorCode),
          {
            correlationId: result.correlationId,
            durationMs: result.durationMs ?? Date.now() - started,
            errorCode: result.errorCode,
            // A navigation event names where the action was aimed; a redirect may land elsewhere
            // and that final URL stays in the API response rather than overwriting the target.
            url: action.url ?? result.url,
            metadata: { action: result.action, risk: result.risk, status: result.status },
          },
        );
        return result;
      } catch (error) {
        await emit(ownerRef, sessionId, 'browser.action.failed', {
          correlationId,
          durationMs: Date.now() - started,
          errorCode: error instanceof BrowserRuntimeError ? error.code : 'BROWSER_UNKNOWN',
          metadata: { action: action.action, status: 'failed' },
        });
        throw error;
      }
    },

    async requestApproval(ownerRef, sessionId, action) {
      const approval = await runtime.requestApproval(ownerRef, sessionId, action);
      await emit(ownerRef, sessionId, 'approval.requested', {
        correlationId: approval.approvalId,
        metadata: {
          action: approval.action,
          risk: approval.risk,
          status: 'requested',
          approval_id: approval.approvalId,
          source: 'browser',
        },
      });
      return approval;
    },

    listApprovals(ownerRef, sessionId) {
      return runtime.listApprovals(ownerRef, sessionId);
    },

    async decideApproval(ownerRef, sessionId, approvalId, decision, actor) {
      const approval = await runtime.decideApproval(
        ownerRef,
        sessionId,
        approvalId,
        decision,
        actor,
      );
      await emit(
        ownerRef,
        sessionId,
        decision === 'approve' ? 'approval.granted' : 'approval.rejected',
        {
          correlationId: approvalId,
          metadata: {
            action: approval.action,
            risk: approval.risk,
            status: decision,
            approval_id: approvalId,
            source: 'browser',
          },
        },
      );
      return approval;
    },

    async pause(ownerRef, sessionId) {
      const session = await runtime.pause(ownerRef, sessionId);
      await emit(ownerRef, sessionId, 'browser.session.paused', {
        correlationId: sessionId,
        metadata: { action: 'browser.session.pause', status: session.status },
      });
      return session;
    },

    async resume(ownerRef, sessionId) {
      const session = await runtime.resume(ownerRef, sessionId);
      await emit(ownerRef, sessionId, 'browser.session.resumed', {
        correlationId: sessionId,
        metadata: { action: 'browser.session.resume', status: session.status },
      });
      return session;
    },

    async close(ownerRef, sessionId) {
      const session = await runtime.close(ownerRef, sessionId);
      await emit(ownerRef, sessionId, 'browser.session.closed', {
        correlationId: sessionId,
        metadata: { action: 'browser.session.close', status: 'closed' },
      });
      return session;
    },

    async listFiles(ownerRef, sessionId) {
      return runtime.listFiles(ownerRef, sessionId);
    },

    async fileMetadata(ownerRef, sessionId, fileId) {
      return runtime.fileMetadata(ownerRef, sessionId, fileId);
    },

    async downloadFile(ownerRef, sessionId, fileId) {
      const started = Date.now();
      try {
        const file = await runtime.downloadFile(ownerRef, sessionId, fileId);
        await emit(ownerRef, sessionId, 'browser.file.downloaded', {
          correlationId: fileId,
          durationMs: Date.now() - started,
          metadata: {
            action: 'browser.download',
            status: 'completed',
            content_type: file.mediaType,
            file_extension: file.filename.split('.').pop() ?? '',
            ...(file.bytes === null ? {} : { bytes: file.bytes }),
          },
        });
        return file;
      } catch (error) {
        await emit(ownerRef, sessionId, 'browser.action.failed', {
          correlationId: fileId,
          durationMs: Date.now() - started,
          errorCode: error instanceof BrowserRuntimeError ? error.code : 'BROWSER_FILE_FAILED',
          metadata: { action: 'browser.download', status: 'failed' },
        });
        throw error;
      }
    },

    async screenshot(ownerRef, sessionId, screenshotId) {
      if (!SCREENSHOT_ID.test(screenshotId)) {
        throw new BrowserRuntimeError(
          'BROWSER_SCREENSHOT_ID_INVALID',
          'That is not a screenshot id.',
          422,
        );
      }
      return runtime.screenshot(ownerRef, sessionId, screenshotId);
    },

    async uploadFile(ownerRef, sessionId, file) {
      const started = Date.now();
      try {
        const staged = await runtime.uploadFile(ownerRef, sessionId, file);
        await emit(ownerRef, sessionId, 'browser.file.uploaded', {
          correlationId: staged.fileId,
          durationMs: Date.now() - started,
          metadata: {
            action: 'browser.upload',
            status: 'staged',
            content_type: staged.mediaType,
            file_extension: staged.extension,
            bytes: staged.bytes,
          },
        });
        return staged;
      } catch (error) {
        await emit(ownerRef, sessionId, 'browser.action.failed', {
          correlationId: sessionId,
          durationMs: Date.now() - started,
          errorCode: error instanceof BrowserRuntimeError ? error.code : 'BROWSER_FILE_FAILED',
          metadata: { action: 'browser.upload', status: 'failed' },
        });
        throw error;
      }
    },
  };
}

export interface EngineBrowserRuntimeSettings {
  readonly url: string | null;
  readonly token: string | null;
  readonly timeoutMs?: number;
}

export function engineBrowserSettingsFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): EngineBrowserRuntimeSettings {
  const url = (env['VELTRAVIA_ENGINE_URL'] ?? '').trim().replace(/\/+$/, '');
  const token = (env['VELTRAVIA_ENGINE_TOKEN'] ?? '').trim();
  return { url: url === '' ? null : url, token: token === '' ? null : token };
}

function sessionOf(payload: unknown): BrowserSessionView {
  const source = (payload ?? {}) as Record<string, unknown>;
  const raw = (source['session'] ?? source) as Record<string, unknown>;
  const domains = raw['allowedDomains'];
  return {
    sessionId: String(raw['sessionId'] ?? ''),
    status: raw['status'] === undefined ? null : String(raw['status']),
    url: raw['url'] === undefined || raw['url'] === null ? null : String(raw['url']),
    title: raw['title'] === undefined || raw['title'] === null ? null : String(raw['title']),
    actions: typeof raw['actions'] === 'number' ? raw['actions'] : null,
    maxActions: typeof raw['maxActions'] === 'number' ? raw['maxActions'] : null,
    paused: raw['paused'] === true,
    closed: raw['closed'] === true,
    createdAt:
      raw['createdAt'] === undefined || raw['createdAt'] === null ? null : String(raw['createdAt']),
    allowedDomains: Array.isArray(domains) ? domains.map((entry) => String(entry)) : [],
  };
}

/** An id the engine chose, or nothing. A capture the engine did not name is not shown. */
const SCREENSHOT_ID = /^shot_[0-9a-f]{32}$/;

function screenshotOf(observed: unknown): BrowserScreenshotView | null {
  if (typeof observed !== 'object' || observed === null) return null;
  const source = observed as Record<string, unknown>;
  const id = source['screenshotId'];
  if (typeof id !== 'string' || !SCREENSHOT_ID.test(id)) return null;
  const number = (value: unknown): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? value : null;
  return {
    screenshotId: id,
    mediaType: typeof source['mediaType'] === 'string' ? source['mediaType'] : 'image/png',
    bytes: number(source['bytes']),
    width: number(source['width']),
    height: number(source['height']),
  };
}

/**
 * The engine reports `{matched, checks:[{name, matched}]}` and nothing about the page. A status of
 * failed with the verification code is a check that ran and did not match; any other code means the
 * engine never got that far, and the two must not look alike.
 */
function verificationOf(
  observed: unknown,
  status: string,
  errorCode: string | null,
): BrowserVerificationView | null {
  const source =
    typeof observed === 'object' && observed !== null ? (observed as Record<string, unknown>) : {};
  const rawChecks = Array.isArray(source['checks']) ? source['checks'] : [];
  const checks: BrowserCheckView[] = rawChecks.flatMap((entry) => {
    if (typeof entry !== 'object' || entry === null) return [];
    const check = entry as Record<string, unknown>;
    if (typeof check['name'] !== 'string' || typeof check['matched'] !== 'boolean') return [];
    return [{ name: check['name'], matched: check['matched'] }];
  });
  const matched = typeof source['matched'] === 'boolean' ? source['matched'] : null;
  // No expectation means nothing was checked. A vacuous pass is not a verification, so an empty
  // check list never reports 'passed' no matter what the engine said.
  if (checks.length === 0) {
    return errorCode === null ? null : { matched: null, checks: [], reason: reasonFor(errorCode) };
  }
  if (status === 'completed' && errorCode === null) {
    return { matched, checks, reason: 'passed' };
  }
  return { matched: false, checks, reason: reasonFor(errorCode) };
}

function reasonFor(errorCode: string | null): BrowserVerificationView['reason'] {
  if (errorCode === 'BROWSER_VERIFICATION_FAILED') return 'failed';
  if (errorCode === 'BROWSER_TIMEOUT') return 'timeout';
  return 'engine_error';
}

function actionOf(payload: unknown): BrowserActionView {
  const source = (payload ?? {}) as Record<string, unknown>;
  const raw = (source['result'] ?? source) as Record<string, unknown>;
  const status = String(raw['status'] ?? 'refused');
  return {
    action: String(raw['action'] ?? 'unknown'),
    status:
      status === 'completed' || status === 'awaiting_approval' || status === 'failed'
        ? status
        : ('refused' as const),
    risk: raw['risk'] === undefined || raw['risk'] === null ? null : String(raw['risk']),
    correlationId: String(raw['correlationId'] ?? ''),
    url: raw['url'] === undefined || raw['url'] === null ? null : String(raw['url']),
    title: raw['title'] === undefined || raw['title'] === null ? null : String(raw['title']),
    durationMs: typeof raw['durationMs'] === 'number' ? raw['durationMs'] : null,
    errorCode:
      raw['errorCode'] === undefined || raw['errorCode'] === null ? null : String(raw['errorCode']),
    detail: raw['detail'] === undefined || raw['detail'] === null ? null : String(raw['detail']),
    approvalId:
      raw['approvalId'] === undefined || raw['approvalId'] === null
        ? null
        : String(raw['approvalId']),
    screenshot: screenshotOf(raw['observed']),
    verification: verificationOf(
      raw['observed'],
      status,
      raw['errorCode'] === undefined || raw['errorCode'] === null ? null : String(raw['errorCode']),
    ),
  };
}

function approvalOf(payload: unknown): BrowserApprovalView {
  const source = (payload ?? {}) as Record<string, unknown>;
  const raw = (source['approval'] ?? source) as Record<string, unknown>;
  const optional = (key: string): string | null =>
    raw[key] === undefined || raw[key] === null ? null : String(raw[key]);
  return {
    approvalId: String(raw['approvalId'] ?? raw['approval_id'] ?? ''),
    sessionId: String(raw['sessionId'] ?? raw['session_id'] ?? ''),
    action: String(raw['action'] ?? 'unknown'),
    risk: optional('risk'),
    requestedAt: optional('requestedAt') ?? optional('requested_at'),
    expiresAt: optional('expiresAt') ?? optional('expires_at'),
    status: optional('status'),
  };
}

/**
 * The engine port over HTTP.
 *
 * The owner scope is sent as the header the engine requires and never in the body, so a caller
 * cannot describe itself as somebody else. The engine token stays server-side.
 */
export function createEngineBrowserRuntime(
  settings: EngineBrowserRuntimeSettings,
  fetchImpl: typeof fetch = fetch,
): BrowserRuntimePort {
  const configured = settings.url !== null && settings.token !== null;
  const timeoutMs = settings.timeoutMs ?? 30_000;

  async function call(
    path: string,
    input: { readonly ownerRef: string; readonly method?: string; readonly body?: unknown },
  ): Promise<unknown> {
    if (settings.url === null || settings.token === null) {
      throw new BrowserRuntimeError(
        'BROWSER_ENGINE_NOT_CONFIGURED',
        'No browser engine is configured for this deployment, so no session was created.',
        503,
      );
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${settings.url}${path}`, {
        method: input.method ?? 'GET',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${settings.token}`,
          'x-veltravia-owner-scope': input.ownerRef,
        },
        ...(input.body === undefined ? {} : { body: JSON.stringify(input.body) }),
        signal: controller.signal,
      });
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        let code = 'BROWSER_ENGINE_FAILED';
        try {
          const parsed = JSON.parse(text) as { error?: { code?: string; message?: string } };
          if (typeof parsed.error?.code === 'string') code = parsed.error.code;
        } catch {
          // A body that is not our error shape still carries a status, which is enough.
        }
        throw new BrowserRuntimeError(
          code,
          `The browser engine answered ${response.status}.`,
          response.status,
        );
      }
      return (await response.json()) as unknown;
    } catch (error) {
      if (error instanceof BrowserRuntimeError) throw error;
      if (error instanceof Error && error.name === 'AbortError') {
        throw new BrowserRuntimeError(
          'BROWSER_ENGINE_TIMEOUT',
          'The browser engine did not answer in time.',
          504,
        );
      }
      throw new BrowserRuntimeError(
        'BROWSER_ENGINE_UNAVAILABLE',
        'The browser engine could not be reached.',
        502,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    configured,
    async createSession(ownerRef, policy) {
      const payload = await call('/v1/browser/sessions', {
        ownerRef,
        method: 'POST',
        body: {
          allowedDomains: policy.allowedDomains,
          ...(policy.deniedDomains === undefined ? {} : { deniedDomains: policy.deniedDomains }),
          ...(policy.allowPrivateNetwork === undefined
            ? {}
            : { allowPrivateNetwork: policy.allowPrivateNetwork }),
          ...(policy.maxActions === undefined ? {} : { maxActions: policy.maxActions }),
          ...(policy.maxSessionSeconds === undefined
            ? {}
            : { maxSessionSeconds: policy.maxSessionSeconds }),
        },
      });
      return sessionOf(payload);
    },
    async listSessions(ownerRef) {
      const payload = (await call('/v1/browser/sessions', { ownerRef })) as {
        sessions?: unknown[];
      };
      return Array.isArray(payload.sessions) ? payload.sessions.map(sessionOf) : [];
    },
    async getSession(ownerRef, sessionId) {
      return sessionOf(await call(`/v1/browser/sessions/${sessionId}`, { ownerRef }));
    },
    async act(ownerRef, sessionId, action) {
      return actionOf(
        await call(`/v1/browser/sessions/${sessionId}/actions`, {
          ownerRef,
          method: 'POST',
          body: action,
        }),
      );
    },
    async requestApproval(ownerRef, sessionId, action) {
      return approvalOf(
        await call(`/v1/browser/sessions/${sessionId}/approvals`, {
          ownerRef,
          method: 'POST',
          body: action,
        }),
      );
    },
    async listApprovals(ownerRef, sessionId) {
      const payload = (await call(`/v1/browser/sessions/${sessionId}/approvals`, {
        ownerRef,
      })) as { approvals?: unknown[] };
      return Array.isArray(payload.approvals) ? payload.approvals.map(approvalOf) : [];
    },
    async decideApproval(ownerRef, sessionId, approvalId, decision, actor) {
      return approvalOf(
        await call(`/v1/browser/sessions/${sessionId}/approvals/${approvalId}`, {
          ownerRef,
          method: 'POST',
          body: { decision, actor },
        }),
      );
    },
    async pause(ownerRef, sessionId) {
      return sessionOf(
        await call(`/v1/browser/sessions/${sessionId}/pause`, { ownerRef, method: 'POST' }),
      );
    },
    async resume(ownerRef, sessionId) {
      return sessionOf(
        await call(`/v1/browser/sessions/${sessionId}/resume`, { ownerRef, method: 'POST' }),
      );
    },
    async close(ownerRef, sessionId) {
      return sessionOf(
        await call(`/v1/browser/sessions/${sessionId}`, { ownerRef, method: 'DELETE' }),
      );
    },
    ...createEngineFileMethods({ url: settings.url, token: settings.token, timeoutMs, fetchImpl }),
  };
}

/** One stored file, from either the engine or a test double. Unknown shapes are refused. */
function fileOf(value: unknown): BrowserFileView {
  if (typeof value !== 'object' || value === null) {
    throw new BrowserRuntimeError('BROWSER_FILE_UNAVAILABLE', 'The engine sent no file.', 502);
  }
  const record = value as Record<string, unknown>;
  const fileId = typeof record['fileId'] === 'string' ? record['fileId'] : '';
  if (fileId === '') {
    throw new BrowserRuntimeError('BROWSER_FILE_UNAVAILABLE', 'The engine sent no file id.', 502);
  }
  return {
    fileId,
    direction: record['direction'] === 'upload' ? 'upload' : 'download',
    bytes: typeof record['bytes'] === 'number' ? record['bytes'] : 0,
    extension: typeof record['extension'] === 'string' ? record['extension'] : '',
    mediaType:
      typeof record['mediaType'] === 'string' ? record['mediaType'] : 'application/octet-stream',
    name: typeof record['name'] === 'string' ? record['name'] : fileId,
  };
}

/** The engine names the file; the platform only reads the name it was given. */
function filenameFrom(disposition: string | null, fallback: string): string {
  if (typeof disposition !== 'string') return fallback;
  const match = /filename="?([^";]+)"?/i.exec(disposition);
  const name = match?.[1]?.trim();
  return name === undefined || name === '' ? fallback : name.replace(/[\r\n"]/g, '');
}

/** The engine's file routes, as port methods. Kept together so the adapter stays readable. */
function createEngineFileMethods(options: {
  readonly url: string | null;
  readonly token: string | null;
  readonly timeoutMs: number;
  readonly fetchImpl: typeof fetch;
}): Pick<
  BrowserRuntimePort,
  'listFiles' | 'fileMetadata' | 'downloadFile' | 'screenshot' | 'uploadFile'
> {
  const { url, token, timeoutMs, fetchImpl } = options;

  function requireConfiguration(what: string): { base: string; bearer: string } {
    if (url === null || token === null) {
      throw new BrowserRuntimeError(
        'BROWSER_ENGINE_NOT_CONFIGURED',
        `No browser engine is configured for this deployment, so ${what}.`,
        503,
      );
    }
    return { base: url, bearer: token };
  }

  function scopedHeaders(ownerRef: string): Record<string, string> {
    return {
      authorization: `Bearer ${requireConfiguration('nothing was sent').bearer}`,
      'x-veltravia-owner-scope': ownerRef,
    };
  }

  async function jsonCall(ownerRef: string, path: string): Promise<Record<string, unknown>> {
    const { base } = requireConfiguration('no file was read');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(`${base}${path}`, {
        method: 'GET',
        headers: scopedHeaders(ownerRef),
        signal: controller.signal,
      });
      const text = await response.text().catch(() => '');
      if (!response.ok) {
        throw new BrowserRuntimeError(
          response.status === 404 ? 'BROWSER_FILE_NOT_FOUND' : 'BROWSER_ENGINE_FAILED',
          `The engine answered ${response.status} for that file.`,
          response.status === 404 ? 404 : 502,
        );
      }
      return JSON.parse(text) as Record<string, unknown>;
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async listFiles(ownerRef, sessionId) {
      const payload = await jsonCall(ownerRef, `/v1/browser/sessions/${sessionId}/files`);
      const files = payload['files'];
      return Array.isArray(files) ? files.map(fileOf) : [];
    },
    async fileMetadata(ownerRef, sessionId, fileId) {
      const payload = await jsonCall(
        ownerRef,
        `/v1/browser/sessions/${sessionId}/files/${encodeURIComponent(fileId)}/metadata`,
      );
      return fileOf(payload['file']);
    },
    async downloadFile(ownerRef, sessionId, fileId) {
      const { base } = requireConfiguration('no file was fetched');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(
          `${base}/v1/browser/sessions/${sessionId}/files/${encodeURIComponent(fileId)}`,
          { method: 'GET', headers: scopedHeaders(ownerRef), signal: controller.signal },
        );
        if (!response.ok || response.body === null) {
          throw new BrowserRuntimeError(
            response.status === 404 ? 'BROWSER_FILE_NOT_FOUND' : 'BROWSER_FILE_UNAVAILABLE',
            `The engine answered ${response.status} for that file.`,
            response.status === 404 ? 404 : 502,
          );
        }
        const length = Number(response.headers.get('content-length') ?? '');
        const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
        stream.once('close', () => clearTimeout(timer));
        return {
          fileId,
          mediaType: response.headers.get('content-type') ?? 'application/octet-stream',
          filename: filenameFrom(response.headers.get('content-disposition'), fileId),
          bytes: Number.isFinite(length) && length > 0 ? length : null,
          stream,
          // A disconnect must not leave the engine writing into a socket nobody reads.
          abort: () => {
            controller.abort();
            stream.destroy();
            clearTimeout(timer);
          },
        };
      } finally {
        // The timeout covers the response headers, not an open-ended stream.
        setTimeout(() => clearTimeout(timer), 0);
      }
    },
    async screenshot(ownerRef, sessionId, screenshotId) {
      const { base } = requireConfiguration('no capture was fetched');
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(
          base +
            '/v1/browser/sessions/' +
            sessionId +
            '/screenshots/' +
            encodeURIComponent(screenshotId),
          { method: 'GET', headers: scopedHeaders(ownerRef), signal: controller.signal },
        );
        if (!response.ok || response.body === null) {
          throw new BrowserRuntimeError(
            response.status === 404
              ? 'BROWSER_SCREENSHOT_NOT_FOUND'
              : 'BROWSER_SCREENSHOT_UNAVAILABLE',
            'The engine answered ' + response.status + ' for that capture.',
            response.status === 404 ? 404 : 502,
          );
        }
        const mediaType = response.headers.get('content-type') ?? 'application/octet-stream';
        const length = Number(response.headers.get('content-length') ?? '');
        const stream = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
        stream.once('close', () => clearTimeout(timer));
        return {
          screenshotId,
          mediaType,
          bytes: Number.isFinite(length) && length > 0 ? length : null,
          stream,
          abort: () => {
            controller.abort();
            stream.destroy();
            clearTimeout(timer);
          },
        };
      } finally {
        setTimeout(() => clearTimeout(timer), 0);
      }
    },

    async uploadFile(ownerRef, sessionId, file) {
      const { base } = requireConfiguration('no file was staged');
      const form = new FormData();
      form.append('file', new Blob([file.data], { type: file.contentType }), file.filename);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetchImpl(`${base}/v1/browser/sessions/${sessionId}/files`, {
          method: 'POST',
          headers: scopedHeaders(ownerRef),
          body: form,
          signal: controller.signal,
        });
        const text = await response.text().catch(() => '');
        if (!response.ok) {
          let code = 'BROWSER_ENGINE_FAILED';
          try {
            const parsed = JSON.parse(text) as { error?: { code?: string } };
            if (typeof parsed.error?.code === 'string') code = parsed.error.code;
          } catch {
            // An error body that is not ours still carries a status.
          }
          throw new BrowserRuntimeError(code, 'The engine refused that upload.', response.status);
        }
        return fileOf((JSON.parse(text) as { file?: unknown }).file);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
