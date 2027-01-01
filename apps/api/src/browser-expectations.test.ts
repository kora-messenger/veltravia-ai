/**
 * Verification expectations end to end through the Fastify route and the service (Step 81, Slice 9).
 *
 * The engine is a fake: what is proven here is that the expectation reaches it, that malformed
 * expectations never do, and that what comes back is parsed without a failure being softened.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  createBrowserService,
  createEngineBrowserRuntime,
  type BrowserActionInput,
  type BrowserRuntimePort,
  type BrowserVerificationView,
} from './browser-service.js';
import { registerBrowserRoutes } from './routes/browser.js';

const OWNER = 'acct_owner';

interface Harness {
  readonly app: FastifyInstance;
  readonly sent: BrowserActionInput[];
}

async function appWith(
  options: {
    readonly result?: Record<string, unknown>;
    readonly owner?: string | null;
  } = {},
): Promise<Harness> {
  const sent: BrowserActionInput[] = [];
  const runtime = {
    async act(_ownerRef: string, _sessionId: string, action: BrowserActionInput) {
      sent.push(action);
      return (
        options.result ?? {
          action: 'browser.action.verify',
          status: 'completed',
          correlationId: 'corr_1',
          observed: { matched: true, checks: [{ name: 'text_present', matched: true }] },
        }
      );
    },
  } as unknown as BrowserRuntimePort;
  const browser = createBrowserService({
    runtime,
    activity: { append: async (events) => events.length },
  });
  const app = Fastify();
  registerBrowserRoutes(app, {
    browser,
    ownerOf: () => (options.owner === undefined ? OWNER : options.owner),
  });
  await app.ready();
  return { app, sent };
}

interface ActBody {
  readonly result: {
    readonly status: string;
    readonly errorCode: string | null;
    readonly verification: BrowserVerificationView | null;
  };
  readonly billing: unknown;
}

/**
 * The same route, but with the real engine runtime behind it: only the HTTP call is faked, so the
 * parse from `observed` into a typed view is the code under test rather than the fake's return.
 */
async function engineWith(payload: Record<string, unknown>): Promise<FastifyInstance> {
  const fetchImpl = (async () =>
    ({
      ok: true,
      status: 200,
      headers: new Headers({ 'content-type': 'application/json' }),
      json: async () => ({ result: payload }),
    }) as unknown as Response) as unknown as typeof fetch;
  const runtime = createEngineBrowserRuntime(
    { url: 'http://engine.test', token: 'engine-token', timeoutMs: 5_000 },
    fetchImpl,
  );
  const browser = createBrowserService({
    runtime,
    activity: { append: async (events) => events.length },
  });
  const app = Fastify();
  registerBrowserRoutes(app, { browser, ownerOf: () => OWNER });
  await app.ready();
  return app;
}

async function verify(app: FastifyInstance): Promise<ActBody> {
  const response = await app.inject({
    method: 'POST',
    url: '/api/browser/sessions/brs_1/actions',
    payload: VERIFY,
  });
  expect(response.statusCode).toBe(200);
  return response.json() as ActBody;
}

const VERIFY = { action: 'browser.action.verify', expect: { text_present: 'pricing' } };

describe('browser verification: expectations', () => {
  it('forwards expect to the engine instead of dropping it', async () => {
    const { app, sent } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: VERIFY,
    });
    expect(response.statusCode).toBe(200);
    expect(sent[0]?.expect).toEqual({ text_present: 'pricing' });
    await app.close();
  });

  it('refuses an expectation the engine cannot evaluate, before it is sent', async () => {
    const { app, sent } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.action.verify', expect: { cookie_present: 'session' } },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_EXPECT_UNSUPPORTED' } });
    expect(sent).toEqual([]);
    await app.close();
  });

  it('refuses a blank expectation rather than verifying nothing', async () => {
    const { app, sent } = await appWith();
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/actions',
      payload: { action: 'browser.action.verify', expect: { text_present: '   ' } },
    });
    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_EXPECT_INVALID' } });
    expect(sent).toEqual([]);
    await app.close();
  });

  it('parses every check the engine reports', async () => {
    const app = await engineWith({
      action: 'browser.action.verify',
      status: 'completed',
      correlationId: 'corr_1',
      observed: {
        matched: true,
        checks: [
          { name: 'url_contains', matched: true },
          { name: 'title_contains', matched: true },
          { name: 'text_present', matched: true },
        ],
      },
    });
    const body = await verify(app);
    expect(body.result.verification).toEqual({
      matched: true,
      checks: [
        { name: 'url_contains', matched: true },
        { name: 'title_contains', matched: true },
        { name: 'text_present', matched: true },
      ],
      reason: 'passed',
    });
    expect(body.result.status).toBe('completed');
    await app.close();
  });

  it('keeps a failed verification failed instead of reporting it as refused', async () => {
    const app = await engineWith({
      action: 'browser.action.verify',
      status: 'failed',
      errorCode: 'BROWSER_VERIFICATION_FAILED',
      correlationId: 'corr_1',
      observed: {
        matched: false,
        checks: [
          { name: 'url_contains', matched: true },
          { name: 'text_present', matched: false },
        ],
      },
    });
    const body = await verify(app);
    expect(body.result.status).toBe('failed');
    expect(body.result.errorCode).toBe('BROWSER_VERIFICATION_FAILED');
    expect(body.result.verification.reason).toBe('failed');
    expect(body.result.verification.matched).toBe(false);
    expect(body.result.verification.checks).toEqual([
      { name: 'url_contains', matched: true },
      { name: 'text_present', matched: false },
    ]);
    await app.close();
  });

  it('calls a timeout a timeout, not a failed expectation', async () => {
    const app = await engineWith({
      action: 'browser.action.verify',
      status: 'failed',
      errorCode: 'BROWSER_TIMEOUT',
      correlationId: 'corr_1',
      detail: 'the action did not finish in time',
    });
    const body = await verify(app);
    expect(body.result.verification.reason).toBe('timeout');
    // Nothing was checked, so there is no match result: a timeout is not a failed expectation.
    expect(body.result.verification.matched).toBeNull();
    await app.close();
  });

  it('calls an engine error an engine error', async () => {
    const app = await engineWith({
      action: 'browser.action.verify',
      status: 'refused',
      errorCode: 'BROWSER_ACTION_FAILED',
      correlationId: 'corr_1',
    });
    const body = await verify(app);
    expect(body.result.verification.reason).toBe('engine_error');
    await app.close();
  });

  it('never calls an empty expectation set verified', async () => {
    const app = await engineWith({
      action: 'browser.action.verify',
      status: 'completed',
      correlationId: 'corr_1',
      observed: { matched: true, checks: [] },
    });
    const body = await verify(app);
    expect(body.result.verification).toBeNull();
    await app.close();
  });
});
