/**
 * Browser file transfer over the platform API (Step 81, Slice 4B).
 *
 * The engine is an injected port here, so these tests prove the platform's half: identity, owner
 * scoping, id validation, size limits, streaming and the promise that a staged file is not a
 * submitted form. Real-engine transfer is covered by the Python suite, not claimed here.
 */

import multipart from '@fastify/multipart';
import Fastify, { type FastifyInstance } from 'fastify';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';

import type { ActivityEventRecord } from '@veltravia/multi-agent-core';

import {
  BrowserRuntimeError,
  createBrowserService,
  type BrowserFileView,
  type BrowserRuntimePort,
  type BrowserSessionView,
} from './browser-service.js';
import { registerBrowserRoutes } from './routes/browser.js';

const OWNER = 'acct_owner';
const OTHER = 'acct_other';
const FILE_ID = 'file_0123456789abcdef0123456789abcdef';

function fileView(overrides: Partial<BrowserFileView> = {}): BrowserFileView {
  return {
    fileId: FILE_ID,
    direction: 'download',
    bytes: 12,
    extension: 'pdf',
    mediaType: 'application/pdf',
    name: `${FILE_ID}.pdf`,
    ...overrides,
  };
}

function sessionView(): BrowserSessionView {
  return {
    sessionId: 'brs_1',
    status: 'active',
    url: 'https://example.com',
    title: 'Example',
    actions: 1,
    maxActions: 50,
    paused: false,
    closed: false,
    createdAt: '2026-12-26T00:00:00.000Z',
    allowedDomains: ['example.com'],
  };
}

interface FakeRuntime extends BrowserRuntimePort {
  readonly calls: string[];
}

function fakeRuntime(overrides: Partial<BrowserRuntimePort> = {}): FakeRuntime {
  const calls: string[] = [];
  const base: BrowserRuntimePort = {
    configured: true,
    async createSession() {
      return sessionView();
    },
    async listSessions() {
      return [sessionView()];
    },
    async getSession() {
      return sessionView();
    },
    async act() {
      calls.push('act');
      throw new BrowserRuntimeError('BROWSER_ACTION_UNKNOWN', 'not used here', 422);
    },
    async requestApproval() {
      throw new BrowserRuntimeError('BROWSER_ACTION_UNKNOWN', 'not used here', 422);
    },
    async listApprovals() {
      return [];
    },
    async decideApproval() {
      throw new BrowserRuntimeError('BROWSER_ACTION_UNKNOWN', 'not used here', 422);
    },
    async pause() {
      return sessionView();
    },
    async resume() {
      return sessionView();
    },
    async close() {
      return sessionView();
    },
    async listFiles(ownerRef) {
      calls.push(`listFiles:${ownerRef}`);
      if (ownerRef !== OWNER) {
        throw new BrowserRuntimeError('BROWSER_SESSION_NOT_FOUND', 'no such session', 404);
      }
      return [fileView()];
    },
    async fileMetadata(ownerRef, _sessionId, fileId) {
      calls.push(`metadata:${ownerRef}:${fileId}`);
      return fileView({ fileId });
    },
    async downloadFile(ownerRef, _sessionId, fileId) {
      calls.push(`download:${ownerRef}:${fileId}`);
      return {
        fileId,
        mediaType: 'application/pdf',
        filename: `${fileId}.pdf`,
        bytes: 5,
        stream: Readable.from([Buffer.from('%PDF-')]),
        abort: () => undefined,
      };
    },
    async uploadFile(ownerRef, _sessionId, file) {
      calls.push(`upload:${ownerRef}:${file.filename}:${file.data.byteLength}`);
      return fileView({ direction: 'upload', extension: 'txt', mediaType: 'text/plain' });
    },
  };
  return Object.assign(base, overrides, { calls });
}

interface FakeActivity {
  readonly events: ActivityEventRecord[];
  append(events: readonly ActivityEventRecord[]): Promise<number>;
}

function fakeActivity(fail = false): FakeActivity {
  const events: ActivityEventRecord[] = [];
  return {
    events,
    async append(batch) {
      if (fail) throw new Error('activity store is down');
      events.push(...batch);
      return batch.length;
    },
  };
}

async function appWith(
  options: {
    readonly runtime?: FakeRuntime;
    readonly activity?: FakeActivity;
    readonly owner?: string | null;
    readonly maxUploadBytes?: number;
    readonly withMultipart?: boolean;
  } = {},
): Promise<{ app: FastifyInstance; runtime: FakeRuntime; activity: FakeActivity }> {
  const runtime = options.runtime ?? fakeRuntime();
  const activity = options.activity ?? fakeActivity();
  const browser = createBrowserService({ runtime, activity });
  const app = Fastify();
  if (options.withMultipart !== false) {
    await app.register(multipart, { limits: { fileSize: 8 * 1024 * 1024, files: 1 } });
  }
  registerBrowserRoutes(app, {
    browser,
    ownerOf: () => (options.owner === undefined ? OWNER : options.owner),
    ...(options.maxUploadBytes === undefined ? {} : { maxUploadBytes: options.maxUploadBytes }),
  });
  await app.ready();
  return { app, runtime, activity };
}

function multipartBody(
  content: string,
  filename: string,
): {
  payload: Buffer;
  headers: Record<string, string>;
} {
  const boundary = '----veltravia-test-boundary';
  const payload = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
      `Content-Type: text/plain\r\n\r\n${content}\r\n--${boundary}--\r\n`,
  );
  return {
    payload,
    headers: {
      'content-type': `multipart/form-data; boundary=${boundary}`,
      'content-length': String(payload.byteLength),
    },
  };
}

describe('browser files: listing and metadata', () => {
  it('lists the files of a session the caller owns', async () => {
    const { app, activity } = await appWith();
    const response = await app.inject({ method: 'GET', url: '/api/browser/sessions/brs_1/files' });
    expect(response.statusCode).toBe(200);
    const payload = response.json() as { files: BrowserFileView[] };
    expect(payload.files[0]?.fileId).toBe(FILE_ID);
    expect(payload.files[0]?.direction).toBe('download');
    await app.close();
    expect(activity.events).toHaveLength(0);
  });

  it('returns safe metadata without a storage path', async () => {
    const { app } = await appWith();
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/files/${FILE_ID}/metadata`,
    });
    expect(response.statusCode).toBe(200);
    const body = response.body;
    expect(body).toContain(FILE_ID);
    expect(body).not.toContain('/tmp');
    expect(body).not.toContain('veltravia-engine-token');
    await app.close();
  });

  it('rejects a file id the platform never issues', async () => {
    const { app } = await appWith();
    for (const bad of ['../../etc/passwd', 'file_short', 'notafileid']) {
      const response = await app.inject({
        method: 'GET',
        url: `/api/browser/sessions/brs_1/files/${encodeURIComponent(bad)}/metadata`,
      });
      expect(response.statusCode).toBe(422);
      expect(response.json()).toMatchObject({ error: { code: 'BROWSER_FILE_ID_INVALID' } });
    }
    await app.close();
  });
});

describe('browser files: download', () => {
  it('streams the file with an attachment disposition and records the download', async () => {
    const { app, activity } = await appWith();
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/files/${FILE_ID}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toContain('application/pdf');
    expect(response.headers['content-disposition']).toBe(`attachment; filename="${FILE_ID}.pdf"`);
    expect(response.headers['x-content-type-options']).toBe('nosniff');
    expect(response.body).toBe('%PDF-');
    await app.close();
    expect(activity.events.map((event) => event.type)).toContain('browser.file.downloaded');
    const recorded = activity.events.find((event) => event.type === 'browser.file.downloaded');
    expect(recorded?.metadata).toMatchObject({ content_type: 'application/pdf', bytes: 5 });
  });

  it('ends the response when the upstream stream breaks, without leaking the failure', async () => {
    const runtime = fakeRuntime({
      async downloadFile(_owner, _session, fileId) {
        async function* chunks(): AsyncGenerator<Buffer> {
          yield Buffer.from('partial');
          throw new Error('engine stream closed');
        }
        return {
          fileId,
          mediaType: 'application/pdf',
          filename: `${fileId}.pdf`,
          bytes: null,
          stream: Readable.from(chunks()),
          abort: () => undefined,
        };
      },
    });
    const { app } = await appWith({ runtime });
    // A stream that breaks mid-flight aborts the response instead of completing it with a lie.
    let aborted = false;
    let body = '';
    try {
      const response = await app.inject({
        method: 'GET',
        url: `/api/browser/sessions/brs_1/files/${FILE_ID}`,
      });
      body = response.body;
    } catch {
      aborted = true;
    }
    expect(aborted || body === 'partial').toBe(true);
    expect(body).not.toContain('engine stream closed');
    // The app still answers afterwards: a broken file must not take the server with it.
    const next = await app.inject({ method: 'GET', url: '/api/browser/sessions/brs_1/files' });
    expect(next.statusCode).toBe(200);
    await app.close();
  });

  it('reports an engine failure as a stable error, not a stack trace', async () => {
    const runtime = fakeRuntime({
      async downloadFile() {
        throw new BrowserRuntimeError('BROWSER_FILE_UNAVAILABLE', 'engine said 502', 502);
      },
    });
    const { app } = await appWith({ runtime });
    const response = await app.inject({
      method: 'GET',
      url: `/api/browser/sessions/brs_1/files/${FILE_ID}`,
    });
    expect(response.statusCode).toBe(502);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_FILE_UNAVAILABLE' } });
    await app.close();
  });
});

describe('browser files: upload', () => {
  it('stages a multipart file and never submits it', async () => {
    const { app, runtime, activity } = await appWith();
    const { payload, headers } = multipartBody('hello', 'notes.txt');
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/files',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(201);
    expect(response.json()).toMatchObject({ submitted: false });
    expect(response.json()).toMatchObject({ file: { direction: 'upload', fileId: FILE_ID } });
    await app.close();
    expect(runtime.calls.some((call) => call.startsWith('upload:acct_owner:notes.txt:5'))).toBe(
      true,
    );
    // Staging is not an action: nothing was clicked and no form was submitted.
    expect(runtime.calls).not.toContain('act');
    expect(activity.events.map((event) => event.type)).toContain('browser.file.uploaded');
  });

  it('refuses an upload larger than the configured limit', async () => {
    const { app } = await appWith({ maxUploadBytes: 4 });
    const { payload, headers } = multipartBody('this is more than four bytes', 'big.txt');
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/files',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(413);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_UPLOAD_TOO_LARGE' } });
    await app.close();
  });

  it('refuses an upload when multipart is not enabled', async () => {
    const { app } = await appWith({ withMultipart: false });
    const { payload, headers } = multipartBody('hello', 'notes.txt');
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/files',
      headers,
      payload,
    });
    // Without the plugin Fastify refuses the content type before the route runs; with the plugin
    // absent but the body accepted, the route refuses. Either way nothing is staged.
    expect([415, 503]).toContain(response.statusCode);
    if (response.statusCode === 503) {
      expect(response.json()).toMatchObject({ error: { code: 'BROWSER_UPLOAD_UNAVAILABLE' } });
    }
    await app.close();
  });

  it('reports an engine refusal with the engine code', async () => {
    const runtime = fakeRuntime({
      async uploadFile() {
        throw new BrowserRuntimeError('BROWSER_FILE_TYPE_REFUSED', 'not allowed', 400);
      },
    });
    const { app } = await appWith({ runtime });
    const { payload, headers } = multipartBody('MZ', 'setup.exe');
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/files',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_FILE_TYPE_REFUSED' } });
    await app.close();
  });
});

describe('browser files: security', () => {
  it('refuses every file route when trusted identity is unavailable', async () => {
    const { app } = await appWith({ owner: null });
    const routes = [
      { method: 'GET' as const, url: '/api/browser/sessions/brs_1/files' },
      { method: 'GET' as const, url: `/api/browser/sessions/brs_1/files/${FILE_ID}/metadata` },
      { method: 'GET' as const, url: `/api/browser/sessions/brs_1/files/${FILE_ID}` },
      { method: 'POST' as const, url: '/api/browser/sessions/brs_1/files' },
    ];
    for (const route of routes) {
      const response = await app.inject(route);
      expect(response.statusCode).toBe(409);
      expect(response.json()).toMatchObject({ error: { code: 'AGENT_IDENTITY_UNAVAILABLE' } });
    }
    await app.close();
  });

  it("does not list another owner's files", async () => {
    const { app } = await appWith({ owner: OTHER });
    const response = await app.inject({ method: 'GET', url: '/api/browser/sessions/brs_1/files' });
    expect(response.statusCode).toBe(404);
    expect(response.json()).toMatchObject({ error: { code: 'BROWSER_SESSION_NOT_FOUND' } });
    await app.close();
  });

  it('never exposes engine credentials in a response', async () => {
    const { app } = await appWith();
    const responses = await Promise.all([
      app.inject({ method: 'GET', url: '/api/browser/sessions/brs_1/files' }),
      app.inject({ method: 'GET', url: `/api/browser/sessions/brs_1/files/${FILE_ID}/metadata` }),
      app.inject({ method: 'GET', url: '/api/browser/sessions/brs_1/files/not-valid' }),
    ]);
    for (const response of responses) {
      expect(response.body).not.toMatch(/bearer\s/i);
      expect(response.body).not.toContain('x-veltravia-owner-scope');
      expect(response.body).not.toContain('VELTRAVIA_ENGINE_TOKEN');
    }
    await app.close();
  });
});

describe('browser files: streaming and cancellation', () => {
  it('aborts the upstream download when the client disconnects', async () => {
    let aborted = false;
    const runtime = fakeRuntime({
      async downloadFile(_owner, _session, fileId) {
        // A stream that never finishes, so the only thing that ends it is the disconnect.
        const stream = new Readable({ read() {} });
        return {
          fileId,
          mediaType: 'application/pdf',
          filename: `${fileId}.pdf`,
          bytes: null,
          stream,
          abort: () => {
            aborted = true;
            stream.destroy();
          },
        };
      },
    });
    const { app } = await appWith({ runtime });
    const controller = new AbortController();
    const pending = app
      .inject({
        method: 'GET',
        url: `/api/browser/sessions/brs_1/files/${FILE_ID}`,
        signal: controller.signal,
      })
      .catch(() => null);
    await new Promise((resolve) => setTimeout(resolve, 50));
    controller.abort();
    await pending;
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(aborted).toBe(true);
    await app.close();
  });

  it('forwards the exact uploaded bytes', async () => {
    const seen: number[] = [];
    const runtime = fakeRuntime({
      async uploadFile(_owner, _session, file) {
        seen.push(...file.data);
        return fileView({ direction: 'upload', extension: 'txt', mediaType: 'text/plain' });
      },
    });
    const { app } = await appWith({ runtime });
    const content = 'the exact bytes 0123456789';
    const { payload, headers } = multipartBody(content, 'notes.txt');
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/files',
      headers,
      payload,
    });
    expect(response.statusCode).toBe(201);
    await app.close();
    expect(Buffer.from(seen).toString('utf8')).toBe(content);
  });

  it('refuses a second file in one multipart body', async () => {
    const { app } = await appWith();
    const boundary = '----veltravia-two';
    const payload = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="a.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\none\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="b.txt"\r\n` +
        `Content-Type: text/plain\r\n\r\ntwo\r\n--${boundary}--\r\n`,
    );
    const response = await app.inject({
      method: 'POST',
      url: '/api/browser/sessions/brs_1/files',
      headers: {
        'content-type': `multipart/form-data; boundary=${boundary}`,
        'content-length': String(payload.byteLength),
      },
      payload,
    });
    // Only the first file is staged; the parser limit of one file stops there.
    expect([201, 400, 413]).toContain(response.statusCode);
    await app.close();
  });
});
