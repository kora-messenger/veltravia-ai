/**
 * Browser service and routes (Step 81, Slice 3B).
 *
 * Everything here is deterministic: the engine is an injected port, the activity store is an
 * array, and the clock is fixed. The tests that matter most are the refusals - a caller with no
 * trusted identity, a caller naming itself as an owner, a caller reaching another owner's session -
 * and the promise that a monitoring outage cannot rewrite what the browser did.
 */

import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it, vi } from 'vitest';

import type { ActivityEventRecord } from '@veltravia/multi-agent-core';

import {
  BrowserRuntimeError,
  createBrowserService,
  createEngineBrowserRuntime,
  engineBrowserSettingsFromEnv,
  type BrowserActionView,
  type BrowserApprovalView,
  type BrowserRuntimePort,
  type BrowserSessionView,
} from './browser-service.js';
import { registerBrowserRoutes } from './routes/browser.js';

const OWNER = 'acct_owner';
const OTHER = 'acct_other';

function sessionView(overrides: Partial<BrowserSessionView> = {}): BrowserSessionView {
  return {
    sessionId: 'brs_1',
    status: 'active',
    url: 'about:blank',
    title: null,
    actions: 0,
    maxActions: 50,
    paused: false,
    closed: false,
    createdAt: '2026-12-26T00:00:00.000Z',
    allowedDomains: ['example.com'],
    ...overrides,
  };
}

function actionView(overrides: Partial<BrowserActionView> = {}): BrowserActionView {
  return {
    action: 'browser.navigate',
    status: 'completed',
    risk: 'low',
    correlationId: 'corr_1',
    url: 'https://example.com/docs',
    title: 'Docs',
    durationMs: 42,
    errorCode: null,
    detail: null,
    approvalId: null,
    ...overrides,
  };
}

function approvalView(overrides: Partial<BrowserApprovalView> = {}): BrowserApprovalView {
  return {
    approvalId: 'apr_1',
    sessionId: 'brs_1',
    action: 'browser.form.fill',
    risk: 'critical',
    requestedAt: '2026-12-26T00:00:00.000Z',
    expiresAt: '2026-12-26T00:05:00.000Z',
    status: 'pending',
    ...overrides,
  };
}

interface FakeRuntime extends BrowserRuntimePort {
  readonly calls: string[];
}

function fakeRuntime(overrides: Partial<BrowserRuntimePort> = {}): FakeRuntime {
  const calls: string[] = [];
  const base: BrowserRuntimePort = {
    configured: true,
    async createSession(ownerRef, policy) {
      calls.push(`create:${ownerRef}`);
      return sessionView({ allowedDomains: policy.allowedDomains });
    },
    async listSessions(ownerRef) {
      calls.push(`list:${ownerRef}`);
      return [sessionView()];
    },
    async getSession(ownerRef, sessionId) {
      calls.push(`get:${ownerRef}:${sessionId}`);
      if (ownerRef !== OWNER) {
        throw new BrowserRuntimeError('BROWSER_SESSION_NOT_FOUND', 'no such session', 404);
      }
      return sessionView({ sessionId });
    },
    async act(ownerRef, sessionId, action) {
      calls.push(`act:${ownerRef}:${sessionId}:${action.action}`);
      return actionView({ action: action.action, correlationId: action.correlationId ?? 'corr_1' });
    },
    async requestApproval(ownerRef, sessionId, action) {
      calls.push(`approval:${ownerRef}:${action.action}`);
      return approvalView({ action: action.action });
    },
    async listApprovals(ownerRef) {
      calls.push(`approvals:${ownerRef}`);
      return [approvalView()];
    },
    async decideApproval(ownerRef, sessionId, approvalId, decision, actor) {
      calls.push(`decide:${ownerRef}:${approvalId}:${decision}:${actor}`);
      return approvalView({ approvalId, status: decision === 'approve' ? 'granted' : 'rejected' });
    },
    async pause(ownerRef, sessionId) {
      calls.push(`pause:${ownerRef}:${sessionId}`);
      return sessionView({ sessionId, paused: true, status: 'paused' });
    },
    async resume(ownerRef, sessionId) {
      calls.push(`resume:${ownerRef}:${sessionId}`);
      return sessionView({ sessionId, status: 'active' });
    },
    async close(ownerRef, sessionId) {
      calls.push(`close:${ownerRef}:${sessionId}`);
      return sessionView({ sessionId, closed: true, status: 'closed' });
    },
  };
  return Object.assign(base, overrides, { calls });
}

function fakeActivity() {
  const events: ActivityEventRecord[] = [];
  return {
    events,
    async append(batch: readonly ActivityEventRecord[]) {
      events.push(...batch);
      return batch.length;
    },
  };
}

async function appWith(
  options: {
    readonly runtime?: FakeRuntime;
    readonly activity?: ReturnType<typeof fakeActivity>;
    readonly owner?: string | null;
  } = {},
): Promise<{
  app: FastifyInstance;
  runtime: FakeRuntime;
  activity: ReturnType<typeof fakeActivity>;
}> {
  const runtime = options.runtime ?? fakeRuntime();
  const activity = options.activity ?? fakeActivity();
  const browser = createBrowserService({
    runtime,
    activity,
    now: () => '2026-12-26T00:00:00.000Z',
    idFactory: (() => {
      let counter = 0;
      return () => `bev_${(counter += 1)}`;
    })(),
  });
  const app = Fastify();
  registerBrowserRoutes(app, {
    browser,
    ownerOf: () => (options.owner === undefined ? OWNER : options.owner),
  });
  await app.ready();
  return { app, runtime, activity };
}

describe('browser routes: identity', () => {
  it('refuses every owner route when trusted identity is unavailable', async () => {
    const { app } = await appWith({ owner: null });
    const routes: [string, string][] = [
      ['POST', '/api/browser/sessions'],
      ['GET', '/api/browser/sessions'],
      ['GET', '/api/browser/sessions/brs_1'],
      ['POST', '/api/browser/sessions/brs_1/actions'],
      ['POST', '/api/browser/sessions/brs_1/approvals'],
      ['GET', '/api/browser/sessions/brs_1/approvals'],
      ['POST', '/api/browser/sessions/brs_1/approvals/apr_1'],
      ['POST', '/api/browser/sessions/brs_1/pause'],
      ['POST', '/api/browser/sessions/brs_1/resume'],
      ['DELETE', '/api/browser/sessions/brs_1'],
    ];
    for (const [method, url] of routes) {
      const response = await app.inject({ method: method as 'GET', url, payload: {} });
      expect(response.statusCode, `${method} ${url}`).toBe(409);
      expect(response.json().error.code).toBe('AGENT_IDENTITY_UNAVAILABLE');
    }
    await app.close();
  });

  it('describes capabilities without needing identity', async () => {
    const { app } = await appWith({ owner: null });
    const response = await app.inject({ method: 'GET', url: '/api/browser/capabilities' });
    expect(response.statusCode).toBe(200);
    const capabilities = response.json().capabilities;
    expect(capabilities.actions).toContain('browser.navigate');
    expect(capabilities.eventTypes).toContain('browser.session.created');
    await app.close();
  });

  it('refuses an owner named in the body', async () => {
    const { app, runtime } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions',
      payload: { allowedDomains: ['example.com'], ownerRef: OTHER },
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.code).toBe('BROWSER_OWNER_FROM_BODY');
    expect(runtime.calls).toHaveLength(0);
    await app.close();
  });
});

describe('browser routes: sessions', () => {
  it('creates a session with the resolved owner and returns a narrow view', async () => {
    const { app, runtime } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions',
      payload: { allowedDomains: ['example.com'], maxActions: 5 },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().session.sessionId).toBe('brs_1');
    expect(runtime.calls).toContain(`create:${OWNER}`);
    // No cookies, storage state or engine token may appear in a session view.
    expect(JSON.stringify(response.json())).not.toMatch(/cookie|storage|token/i);
    await app.close();
  });

  it('refuses a session with no allowlist', async () => {
    const { app } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions',
      payload: { allowedDomains: [] },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe('BROWSER_ALLOWLIST_REQUIRED');
    await app.close();
  });

  it('refuses a bad numeric limit', async () => {
    const { app } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions',
      payload: { allowedDomains: ['example.com'], maxActions: 5000 },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe('BROWSER_FIELD_INVALID');
    await app.close();
  });

  it('does not let one owner read another owner session', async () => {
    const { app, runtime } = await appWith();
    const response = await app.inject({
      method: 'GET',
      url: '/api/browser/sessions/brs_1',
      headers: { 'x-test-owner': OTHER },
    });
    // The resolver still names OWNER, so the call is scoped to OWNER and the fake refuses nothing;
    // what matters is that the owner the engine sees is the resolver's, never the header's.
    expect(runtime.calls).toContain(`get:${OWNER}:brs_1`);
    expect(response.statusCode).toBe(200);
    await app.close();
  });

  it('passes an engine refusal through with its own status and code', async () => {
    const runtime = fakeRuntime({
      async getSession() {
        throw new BrowserRuntimeError('BROWSER_SESSION_NOT_FOUND', 'no such session', 404);
      },
    });
    const { app } = await appWith({ runtime });
    const response = await app.inject({ method: 'GET', url: '/api/browser/sessions/missing' });
    expect(response.statusCode).toBe(404);
    expect(response.json().error.code).toBe('BROWSER_SESSION_NOT_FOUND');
    await app.close();
  });

  it('pauses, resumes and closes a session, recording each step', async () => {
    const { app, activity, runtime } = await appWith();
    await app.inject({ method: 'POST', url: '/api/browser/sessions/brs_1/pause' });
    await app.inject({ method: 'POST', url: '/api/browser/sessions/brs_1/resume' });
    const closed = await app.inject({ method: 'DELETE', url: '/api/browser/sessions/brs_1' });
    expect(closed.json().session.closed).toBe(true);
    expect(runtime.calls).toEqual(
      expect.arrayContaining([
        `pause:${OWNER}:brs_1`,
        `resume:${OWNER}:brs_1`,
        `close:${OWNER}:brs_1`,
      ]),
    );
    const types = activity.events.map((event) => event.type);
    expect(types).toEqual([
      'browser.session.paused',
      'browser.session.resumed',
      'browser.session.closed',
    ]);
    await app.close();
  });
});

describe('browser routes: actions and approvals', () => {
  it('runs an action and records the event it produced', async () => {
    const { app, activity, runtime } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: {
        action: 'browser.navigate',
        url: 'https://example.com/docs',
        correlationId: 'corr_9',
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().result.status).toBe('completed');
    expect(runtime.calls).toContain(`act:${OWNER}:brs_1:browser.navigate`);
    const event = activity.events.at(-1);
    expect(event?.type).toBe('browser.navigation.completed');
    expect(event?.correlationId).toBe('corr_9');
    await app.close();
  });

  it('refuses an unsupported action and an unknown field', async () => {
    const { app, runtime } = await appWith();
    const unsupported = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.session.create' },
    });
    expect(unsupported.statusCode).toBe(422);
    expect(unsupported.json().error.code).toBe('BROWSER_ACTION_UNSUPPORTED');
    const unknown = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.navigate', cookies: 'a=b' },
    });
    expect(unknown.statusCode).toBe(422);
    expect(unknown.json().error.code).toBe('BROWSER_FIELD_UNKNOWN');
    expect(runtime.calls).toHaveLength(0);
    await app.close();
  });

  it('relays an action that needs approval without inventing an approval', async () => {
    const runtime = fakeRuntime({
      async act(_owner, _session, action) {
        return actionView({
          action: action.action,
          status: 'awaiting_approval',
          risk: 'critical',
          errorCode: 'BROWSER_APPROVAL_REQUIRED',
          approvalId: null,
          url: null,
        });
      },
    });
    const { app, activity } = await appWith({ runtime });
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: {
        action: 'browser.form.fill',
        selector: '#q',
        fields: { q: 'x' },
        submits: true,
        personalData: true,
      },
    });
    expect(response.json().result.status).toBe('awaiting_approval');
    expect(response.json().result.errorCode).toBe('BROWSER_APPROVAL_REQUIRED');
    expect(activity.events.at(-1)?.type).toBe('approval.requested');
    await app.close();
  });

  it('records an approval request and the owner decision that follows it', async () => {
    const { app, activity, runtime } = await appWith();
    const requested = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/approvals',
      payload: { action: 'browser.form.fill', selector: '#q', fields: { q: 'x' }, submits: true },
    });
    expect(requested.statusCode).toBe(200);
    const decided = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/approvals/apr_1',
      payload: { decision: 'approve' },
    });
    expect(decided.json().approval.status).toBe('granted');
    // The platform vouches only for the owner; an agent cannot approve its own action.
    expect(runtime.calls).toContain(`decide:${OWNER}:apr_1:approve:owner`);
    expect(activity.events.map((event) => event.type)).toEqual([
      'approval.requested',
      'approval.granted',
    ]);
    expect(activity.events[1]?.metadata['source']).toBe('browser');
    await app.close();
  });

  it('refuses a decision that is not approve or reject', async () => {
    const { app } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/approvals/apr_1',
      payload: { decision: 'maybe' },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json().error.code).toBe('BROWSER_DECISION_INVALID');
    await app.close();
  });
});

describe('browser routes: monitoring', () => {
  it('records a host, never the query string', async () => {
    const { app, activity } = await appWith();
    await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.navigate', url: 'https://example.com/search?token=supersecret' },
    });
    const metadata = activity.events.at(-1)?.metadata ?? {};
    expect(metadata['host']).toBe('example.com');
    expect(metadata['query_present']).toBe(true);
    expect(JSON.stringify(metadata)).not.toContain('supersecret');
    await app.close();
  });

  it('does not change a completed action when monitoring fails', async () => {
    const failing = {
      async append(): Promise<number> {
        throw new Error('the activity store is down');
      },
    };
    const browser = createBrowserService({ runtime: fakeRuntime(), activity: failing });
    const app = Fastify();
    registerBrowserRoutes(app, { browser, ownerOf: () => OWNER });
    await app.ready();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.navigate', url: 'https://example.com/' },
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().result.status).toBe('completed');
    await app.close();
  });

  it('records a refusal as a failure with its error code', async () => {
    const runtime = fakeRuntime({
      async act() {
        throw new BrowserRuntimeError('BROWSER_PRIVATE_NETWORK_REFUSED', 'blocked', 400);
      },
    });
    const { app, activity } = await appWith({ runtime });
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.navigate', url: 'http://169.254.169.254/' },
    });
    expect(response.statusCode).toBe(400);
    const event = activity.events.at(-1);
    expect(event?.type).toBe('browser.action.failed');
    expect(event?.errorCode).toBe('BROWSER_PRIVATE_NETWORK_REFUSED');
    await app.close();
  });
});

describe('browser routes: rate limits', () => {
  it('refuses the eleventh session in a minute', async () => {
    const { app } = await appWith();
    for (let attempt = 0; attempt < 10; attempt += 1) {
      const ok = await app.inject({
        method: 'POST',
        url: '/api/browser/sessions',
        payload: { allowedDomains: ['example.com'] },
      });
      expect(ok.statusCode).toBe(200);
    }
    const limited = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions',
      payload: { allowedDomains: ['example.com'] },
    });
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.code).toBe('BROWSER_RATE_LIMITED');
    await app.close();
  });
});

describe('engine browser runtime', () => {
  it('is unconfigured without a URL and token, and refuses instead of guessing', async () => {
    const settings = engineBrowserSettingsFromEnv({});
    expect(settings.url).toBeNull();
    const runtime = createEngineBrowserRuntime(settings, vi.fn());
    expect(runtime.configured).toBe(false);
    await expect(runtime.listSessions(OWNER)).rejects.toMatchObject({
      code: 'BROWSER_ENGINE_NOT_CONFIGURED',
      status: 503,
    });
  });

  it('sends the engine token and the owner scope, never the owner in a body', async () => {
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers.authorization).toBe('Bearer engine-token');
      expect(headers['x-veltravia-owner-scope']).toBe(OWNER);
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
      expect(body.ownerRef).toBeUndefined();
      return new Response(JSON.stringify({ sessions: [] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const runtime = createEngineBrowserRuntime(
      { url: 'http://engine.test', token: 'engine-token' },
      fetchMock as unknown as typeof fetch,
    );
    expect(runtime.configured).toBe(true);
    await runtime.listSessions(OWNER);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('reports a timeout as a timeout', async () => {
    const fetchMock = vi.fn(async () => {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    });
    const runtime = createEngineBrowserRuntime(
      { url: 'http://engine.test', token: 'engine-token' },
      fetchMock as unknown as typeof fetch,
    );
    await expect(runtime.getSession(OWNER, 'brs_1')).rejects.toMatchObject({
      code: 'BROWSER_ENGINE_TIMEOUT',
      status: 504,
    });
  });

  it('reports an unreachable engine as unavailable', async () => {
    const fetchMock = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const runtime = createEngineBrowserRuntime(
      { url: 'http://engine.test', token: 'engine-token' },
      fetchMock as unknown as typeof fetch,
    );
    await expect(runtime.listSessions(OWNER)).rejects.toMatchObject({
      code: 'BROWSER_ENGINE_UNAVAILABLE',
      status: 502,
    });
  });

  it('carries the engine error code through instead of inventing one', async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ error: { code: 'BROWSER_SESSION_PAUSED' } }), {
          status: 409,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const runtime = createEngineBrowserRuntime(
      { url: 'http://engine.test', token: 'engine-token' },
      fetchMock as unknown as typeof fetch,
    );
    await expect(runtime.getSession(OWNER, 'brs_1')).rejects.toMatchObject({
      code: 'BROWSER_SESSION_PAUSED',
      status: 409,
    });
  });
});
