/**
 * Screenshot retrieval over the Fastify route (Step 81, Slice 8).
 *
 * The engine is a fake: what is proven here is the route's own behaviour - who it asks about, what
 * it refuses, and exactly which headers it puts on a capture. The pixels themselves are the Python
 * suite's business.
 */
import { Readable } from 'node:stream';

import Fastify, { type FastifyInstance } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  BrowserRuntimeError,
  createBrowserService,
  type BrowserRuntimePort,
  type BrowserScreenshotDownload,
} from './browser-service.js';
import { registerBrowserRoutes } from './routes/browser.js';

const OWNER = 'acct_owner';
const SHOT = 'shot_0123456789abcdef0123456789abcdef';

function shot(overrides: Partial<BrowserScreenshotDownload> = {}): BrowserScreenshotDownload {
  return {
    screenshotId: SHOT,
    mediaType: 'image/png',
    bytes: 8,
    stream: Readable.from([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])]),
    abort: () => undefined,
    ...overrides,
  };
}

interface Harness {
  readonly app: FastifyInstance;
  readonly calls: string[];
}

async function appWith(
  options: {
    readonly owner?: string | null;
    readonly screenshot?: (
      ownerRef: string,
      sessionId: string,
      id: string,
    ) => Promise<BrowserScreenshotDownload>;
  } = {},
): Promise<Harness> {
  const calls: string[] = [];
  const runtime: BrowserRuntimePort = {
    async createSession() {
      throw new Error('not used');
    },
    async listSessions() {
      return [];
    },
    async getSession() {
      throw new Error('not used');
    },
    async act() {
      throw new Error('not used');
    },
    async listApprovals() {
      return [];
    },
    async decideApproval() {
      throw new Error('not used');
    },
    async pause() {
      throw new Error('not used');
    },
    async resume() {
      throw new Error('not used');
    },
    async close() {
      throw new Error('not used');
    },
    async listFiles() {
      return [];
    },
    async fileMetadata() {
      throw new Error('not used');
    },
    async downloadFile() {
      throw new Error('not used');
    },
    async uploadFile() {
      throw new Error('not used');
    },
    async screenshot(ownerRef, sessionId, id) {
      calls.push(`screenshot:${ownerRef}:${sessionId}:${id}`);
      return (options.screenshot ?? (async () => shot()))(ownerRef, sessionId, id);
    },
  } as BrowserRuntimePort;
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
  return { app, calls };
}

describe('browser screenshots: retrieval', () => {
  it('serves the capture with image/png and the safe headers', async () => {
    const { app } = await appWith();
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/screenshots/${SHOT}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('image/png');
    expect(response.headers['cache-control']).toBe('private, no-store');
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.headers['x-veltravia-screenshot-id']).toBe(SHOT);
    expect(response.rawPayload.subarray(0, 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    await app.close();
  });

  it('asks the engine about the resolved owner, never about a caller-supplied one', async () => {
    const { app, calls } = await appWith();
    await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/screenshots/${SHOT}?ownerRef=acct_other`,
    });
    expect(calls).toEqual([`screenshot:${OWNER}:brs_1:${SHOT}`]);
    await app.close();
  });

  it('refuses a caller whose identity could not be resolved', async () => {
    const { app, calls } = await appWith({ owner: null });
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/screenshots/${SHOT}`,
    });
    expect(response.statusCode).toBeGreaterThanOrEqual(401);
    expect(calls).toEqual([]);
    await app.close();
  });

  it('refuses a screenshot id that is not one the engine issues', async () => {
    const { app, calls } = await appWith();
    for (const bad of ['../secret', 'shot_short', 'shot_0123456789ABCDEF0123456789ABCDEF']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/browser/sessions/brs_1/screenshots/${encodeURIComponent(bad)}`,
      });
      expect(response.statusCode).toBe(422);
    }
    expect(calls).toEqual([]);
    await app.close();
  });

  it('reports a missing capture as not found rather than an empty image', async () => {
    const { app } = await appWith({
      screenshot: async () => {
        throw new BrowserRuntimeError('BROWSER_SCREENSHOT_NOT_FOUND', 'no such capture', 404);
      },
    });
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/screenshots/${SHOT}`,
    });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_SCREENSHOT_NOT_FOUND' } });
    await app.close();
  });

  it('refuses to serve anything the engine calls a capture that is not an image', async () => {
    const { app } = await appWith({
      screenshot: async () => shot({ mediaType: 'text/html' }),
    });
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/screenshots/${SHOT}`,
    });
    expect(response.statusCode).toBe(502);
    expect(response.body).not.toContain('<html');
    await app.close();
  });
});
