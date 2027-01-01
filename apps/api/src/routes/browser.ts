/**
 * Browser routes (Step 81, Slice 3B).
 *
 * The contract with the browser is the same one used since Step 67: an owner route refuses before
 * it reads, a body is validated before the service sees it, and a refusal is reported as a refusal.
 * `GET /api/browser/capabilities` is open because it describes what this deployment can do, not
 * what any owner has done.
 *
 * Two things this file deliberately cannot do: name the owner (the resolver does, and it fails
 * closed until trusted identity exists) and approve a risky action (the engine classifies risk and
 * enforces approvals; the platform only relays a decision the owner made).
 */
import type { MultipartFile } from '@fastify/multipart';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { IntegrationCreditError } from '@veltravia/integration-credits-core';

import { createBrowserBilling } from '../browser-billing.js';
import type { IntegrationCreditService } from '../integration-credit-service.js';
import { createRateLimiter } from '../rate-limit.js';
import {
  BROWSER_ACTION_NAMES,
  BrowserRuntimeError,
  isBrowserActionName,
  type BrowserActionInput,
  type BrowserService,
} from '../browser-service.js';

const IDENTITY_MESSAGE =
  'Using the browser needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.';

const OWNER_KEYS = new Set(['ownerRef', 'owner_ref', 'ownerId', 'owner_id', 'userEmail']);

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function fail(reply: FastifyReply, code: string, message: string, status = 400): FastifyReply {
  return reply.status(status).send({ error: { code, message } });
}

/** A caller may not describe itself as an owner. The header the platform sets is the only source. */
function carriesOwner(bodyValue: Record<string, unknown>): boolean {
  return Object.keys(bodyValue).some((key) => OWNER_KEYS.has(key));
}

function stringList(value: unknown, max = 50): readonly string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > max) return null;
  if (!value.every((entry) => typeof entry === 'string' && entry.trim() !== '')) return null;
  return value.map((entry) => (entry as string).trim());
}

function positiveInt(value: unknown, max: number): number | null {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > max) {
    return null;
  }
  return value;
}

/** The expectations the engine evaluates. Anything else is refused, never silently ignored. */
export const EXPECTATION_KEYS = new Set(['url_contains', 'title_contains', 'text_present']);

const ACTION_FIELDS = new Set([
  'action',
  'correlationId',
  'url',
  'target',
  'text',
  'fields',
  'selector',
  'submits',
  'personalData',
  'expect',
  'approvalId',
]);

/**
 * Validate one action. Unknown fields are refused rather than ignored, because an ignored field
 * looks to the caller like a setting that took effect.
 */
/**
 * Validate an expectation map. Only the three names the engine evaluates are accepted, and an empty
 * value is refused: both would otherwise look to the caller like a check that ran and passed.
 */
function expectationOf(
  reply: FastifyReply,
  value: unknown,
): Record<string, string> | undefined | null {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'object' || Array.isArray(value)) {
    fail(reply, 'BROWSER_EXPECT_INVALID', 'expect must be an object of strings.', 422);
    return null;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  const unsupported = entries
    .map(([key]) => key)
    .filter((key) => !EXPECTATION_KEYS.has(key))
    .sort();
  if (unsupported.length > 0) {
    fail(
      reply,
      'BROWSER_EXPECT_UNSUPPORTED',
      `These expectations are not supported: ${unsupported.join(', ')}; supported: ${[...EXPECTATION_KEYS].sort().join(', ')}.`,
      422,
    );
    return null;
  }
  const map: Record<string, string> = {};
  for (const [key, raw] of entries) {
    if (typeof raw !== 'string' || raw.trim() === '') {
      fail(reply, 'BROWSER_EXPECT_INVALID', 'An expectation cannot be empty.', 422);
      return null;
    }
    map[key] = raw;
  }
  return map;
}

function actionOf(
  payload: Record<string, unknown>,
  reply: FastifyReply,
): BrowserActionInput | null {
  const name = payload['action'];
  if (typeof name !== 'string' || !isBrowserActionName(name)) {
    fail(
      reply,
      'BROWSER_ACTION_UNSUPPORTED',
      `An action must be one of: ${BROWSER_ACTION_NAMES.join(', ')}.`,
      422,
    );
    return null;
  }
  for (const key of Object.keys(payload)) {
    if (!ACTION_FIELDS.has(key)) {
      fail(reply, 'BROWSER_FIELD_UNKNOWN', `This route does not accept "${key}".`, 422);
      return null;
    }
  }
  const optionalString = (key: string): string | undefined => {
    const value = payload[key];
    if (value === undefined) return undefined;
    if (typeof value !== 'string' || value.length > 4_000) {
      throw new Error(`BROWSER_FIELD_INVALID:${key}`);
    }
    return value;
  };
  try {
    const fields = payload['fields'];
    const expect = expectationOf(reply, payload['expect']);
    if (expect === null) return null;
    if (
      fields !== undefined &&
      (typeof fields !== 'object' ||
        fields === null ||
        !Object.values(fields as Record<string, unknown>).every(
          (entry) => typeof entry === 'string',
        ))
    ) {
      fail(reply, 'BROWSER_FIELD_INVALID', 'fields must be a map of strings.', 422);
      return null;
    }
    return {
      action: name,
      ...(optionalString('correlationId') === undefined
        ? {}
        : { correlationId: optionalString('correlationId') as string }),
      ...(optionalString('url') === undefined ? {} : { url: optionalString('url') as string }),
      ...(optionalString('target') === undefined
        ? {}
        : { target: optionalString('target') as string }),
      ...(optionalString('text') === undefined ? {} : { text: optionalString('text') as string }),
      ...(optionalString('selector') === undefined
        ? {}
        : { selector: optionalString('selector') as string }),
      ...(optionalString('approvalId') === undefined
        ? {}
        : { approvalId: optionalString('approvalId') as string }),
      ...(fields === undefined ? {} : { fields: fields as Record<string, string> }),
      ...(expect === undefined ? {} : { expect }),
      ...(typeof payload['submits'] === 'boolean' ? { submits: payload['submits'] } : {}),
      ...(typeof payload['personalData'] === 'boolean'
        ? { personalData: payload['personalData'] }
        : {}),
    };
  } catch {
    fail(reply, 'BROWSER_FIELD_INVALID', 'A field carried an unusable value.', 422);
    return null;
  }
}

export function registerBrowserRoutes(
  app: FastifyInstance,
  options: {
    readonly browser: BrowserService;
    /** Trusted identity. Defaults to fail-closed, exactly like the orchestration routes. */
    readonly ownerOf?: (request: FastifyRequest) => string | null | Promise<string | null>;
    /** Ceiling for one uploaded file. The engine enforces its own limit as well. */
    readonly maxUploadBytes?: number;
    /**
     * Step 81, Slice 6: the existing Integration Credit service. Absent, every operation runs and
     * the response says plainly that nothing was accounted for rather than pretending it was free.
     */
    readonly credits?: IntegrationCreditService | null;
  },
): void {
  const { browser } = options;
  const billing = createBrowserBilling(options.credits ?? null);
  const ownerOf = options.ownerOf ?? (() => null);
  const maxUploadBytes = options.maxUploadBytes ?? 8 * 1024 * 1024;
  const readLimiter = createRateLimiter({ max: 120, windowMs: 60_000 });
  const createLimiter = createRateLimiter({ max: 10, windowMs: 60_000 });
  const actionLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });

  const refuse = (reply: FastifyReply) =>
    fail(reply, 'AGENT_IDENTITY_UNAVAILABLE', IDENTITY_MESSAGE, 409);

  const limited = (reply: FastifyReply, key: string, wait: number): FastifyReply =>
    reply
      .status(429)
      .header('retry-after', String(wait))
      .send({ error: { code: 'BROWSER_RATE_LIMITED', message: `Try again in ${wait} seconds.` } });

  const failed = (reply: FastifyReply, error: unknown): FastifyReply => {
    if (error instanceof BrowserRuntimeError) {
      return fail(reply, error.code, error.message, error.status);
    }
    /*
     * Step 81, Slice 6: a refusal to pay, a duplicate in flight and a failure that released its
     * hold all come back through the existing credit error, with the billing summary attached so
     * the workspace can say what happened to the credits as well as to the action.
     */
    if (error instanceof IntegrationCreditError) {
      return reply.status(error.status).send({
        error: {
          code: error.code,
          message: error.message,
          ...(Object.keys(error.details).length === 0 ? {} : { details: error.details }),
        },
      });
    }
    return fail(reply, 'BROWSER_FAILED', 'The browser operation could not be completed.', 502);
  };

  app.get('/api/browser/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: browser.capabilities() });
  });

  /*
   * What each browser operation costs on this account, before anything runs. Read-only, free, and
   * scoped to the caller: the prices come from the existing policy table, not from this file.
   */
  app.get('/api/browser/costs', async (request, reply) => {
    const owner = await ownerOf(request);
    if (owner === null) return refuse(reply);
    try {
      return reply.send({
        billing: { configured: billing.enabled, operations: await billing.costs(owner) },
      });
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post('/api/browser/sessions', async (request, reply) => {
    const owner = await ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = createLimiter.take(`browser:create:${owner}`);
    if (wait > 0) return limited(reply, 'create', wait);
    const payload = body(request);
    if (carriesOwner(payload)) {
      return fail(
        reply,
        'BROWSER_OWNER_FROM_BODY',
        'An owner is never taken from the body; the platform supplies it.',
        400,
      );
    }
    const allowedDomains = stringList(payload['allowedDomains']);
    if (allowedDomains === null) {
      return fail(
        reply,
        'BROWSER_ALLOWLIST_REQUIRED',
        'A session needs between 1 and 50 allowed domains.',
        422,
      );
    }
    const deniedDomains =
      payload['deniedDomains'] === undefined ? undefined : stringList(payload['deniedDomains']);
    if (deniedDomains === null) {
      return fail(reply, 'BROWSER_DENYLIST_INVALID', 'deniedDomains must be a list of hosts.', 422);
    }
    if (
      payload['allowPrivateNetwork'] !== undefined &&
      typeof payload['allowPrivateNetwork'] !== 'boolean'
    ) {
      return fail(reply, 'BROWSER_FIELD_INVALID', 'allowPrivateNetwork must be a boolean.', 422);
    }
    const maxActions =
      payload['maxActions'] === undefined ? undefined : positiveInt(payload['maxActions'], 500);
    if (maxActions === null) {
      return fail(reply, 'BROWSER_FIELD_INVALID', 'maxActions must be 1 to 500.', 422);
    }
    const maxSessionSeconds =
      payload['maxSessionSeconds'] === undefined
        ? undefined
        : positiveInt(payload['maxSessionSeconds'], 3_600);
    if (maxSessionSeconds === null) {
      return fail(reply, 'BROWSER_FIELD_INVALID', 'maxSessionSeconds must be 1 to 3600.', 422);
    }
    try {
      const session = await browser.createSession(owner, {
        allowedDomains,
        ...(deniedDomains === undefined ? {} : { deniedDomains }),
        ...(payload['allowPrivateNetwork'] === undefined
          ? {}
          : { allowPrivateNetwork: payload['allowPrivateNetwork'] as boolean }),
        ...(maxActions === undefined ? {} : { maxActions }),
        ...(maxSessionSeconds === undefined ? {} : { maxSessionSeconds }),
      });
      return reply.send({ session });
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.get('/api/browser/sessions', async (request, reply) => {
    const owner = await ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = readLimiter.take(`browser:list:${owner}`);
    if (wait > 0) return limited(reply, 'list', wait);
    try {
      return reply.send({ sessions: await browser.listSessions(owner) });
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.get<{ Params: { id: string } }>('/api/browser/sessions/:id', async (request, reply) => {
    const owner = await ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = readLimiter.take(`browser:get:${owner}`);
    if (wait > 0) return limited(reply, 'get', wait);
    if (request.params.id.trim() === '') {
      return fail(reply, 'BROWSER_SESSION_ID_REQUIRED', 'A session id is required.', 422);
    }
    try {
      return reply.send({ session: await browser.getSession(owner, request.params.id) });
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.post<{ Params: { id: string } }>(
    '/api/browser/sessions/:id/actions',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = actionLimiter.take(`browser:act:${owner}`);
      if (wait > 0) return limited(reply, 'act', wait);
      const payload = body(request);
      if (carriesOwner(payload)) {
        return fail(
          reply,
          'BROWSER_OWNER_FROM_BODY',
          'An owner is never taken from the body.',
          400,
        );
      }
      const action = actionOf(payload, reply);
      if (action === null) return reply;
      try {
        const billed = await billing.run(
          {
            ownerRef: owner,
            sessionId: request.params.id,
            operation: action.action,
            correlationId: action.correlationId ?? null,
            requestId: action.correlationId ?? null,
          },
          () => browser.act(owner, request.params.id, action),
          (result) => {
            if (result.status === 'completed') return 'executed';
            if (result.status === 'refused' || result.status === 'awaiting_approval') {
              return 'not-executed';
            }
            // A status this build does not know is not evidence that the page was touched.
            return 'uncertain';
          },
        );
        return reply.send({ result: billed.result, billing: billed.billing });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/browser/sessions/:id/approvals',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = actionLimiter.take(`browser:approve:${owner}`);
      if (wait > 0) return limited(reply, 'approvals', wait);
      const payload = body(request);
      if (carriesOwner(payload)) {
        return fail(
          reply,
          'BROWSER_OWNER_FROM_BODY',
          'An owner is never taken from the body.',
          400,
        );
      }
      const action = actionOf(payload, reply);
      if (action === null) return reply;
      try {
        return reply.send({
          approval: await browser.requestApproval(owner, request.params.id, action),
        });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string } }>(
    '/api/browser/sessions/:id/approvals',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = readLimiter.take(`browser:approvals:${owner}`);
      if (wait > 0) return limited(reply, 'approvals', wait);
      try {
        return reply.send({ approvals: await browser.listApprovals(owner, request.params.id) });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string; approvalId: string } }>(
    '/api/browser/sessions/:id/approvals/:approvalId',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = actionLimiter.take(`browser:decide:${owner}`);
      if (wait > 0) return limited(reply, 'decide', wait);
      const payload = body(request);
      if (carriesOwner(payload)) {
        return fail(
          reply,
          'BROWSER_OWNER_FROM_BODY',
          'An owner is never taken from the body.',
          400,
        );
      }
      const decision = payload['decision'];
      if (decision !== 'approve' && decision !== 'reject') {
        return fail(reply, 'BROWSER_DECISION_INVALID', 'decision must be approve or reject.', 422);
      }
      try {
        return reply.send({
          approval: await browser.decideApproval(
            owner,
            request.params.id,
            request.params.approvalId,
            decision,
            // The only actor this platform can vouch for is the owner; the engine rejects others.
            'owner',
          ),
        });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  for (const verb of ['pause', 'resume'] as const) {
    app.post<{ Params: { id: string } }>(
      `/api/browser/sessions/:id/${verb}`,
      async (request, reply) => {
        const owner = await ownerOf(request);
        if (owner === null) return refuse(reply);
        const wait = actionLimiter.take(`browser:${verb}:${owner}`);
        if (wait > 0) return limited(reply, verb, wait);
        try {
          const session =
            verb === 'pause'
              ? await browser.pause(owner, request.params.id)
              : await browser.resume(owner, request.params.id);
          return reply.send({ session });
        } catch (error) {
          return failed(reply, error);
        }
      },
    );
  }

  app.delete<{ Params: { id: string } }>('/api/browser/sessions/:id', async (request, reply) => {
    const owner = await ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = actionLimiter.take(`browser:close:${owner}`);
    if (wait > 0) return limited(reply, 'close', wait);
    try {
      return reply.send({ session: await browser.close(owner, request.params.id) });
    } catch (error) {
      return failed(reply, error);
    }
  });

  /*
   * File transfer (Slice 4B). The engine stores the bytes and names them; the platform lists,
   * describes and streams them, and never learns or reports a storage path.
   */
  const filesLimiter = createRateLimiter({ max: 120, windowMs: 60_000 });
  const screenshotLimiter = createRateLimiter({ max: 120, windowMs: 60_000 });
  const uploadLimiter = createRateLimiter({ max: 20, windowMs: 60_000 });
  const FILE_ID = /^file_[a-f0-9]{32}$/;

  const fileIdOf = (reply: FastifyReply, raw: string): string | null => {
    if (!FILE_ID.test(raw)) {
      fail(reply, 'BROWSER_FILE_ID_INVALID', 'That is not a file id this platform issues.', 422);
      return null;
    }
    return raw;
  };

  app.get<{ Params: { id: string } }>('/api/browser/sessions/:id/files', async (request, reply) => {
    const owner = await ownerOf(request);
    if (owner === null) return refuse(reply);
    const wait = filesLimiter.take(`browser:files:${owner}`);
    if (wait > 0) return limited(reply, 'files', wait);
    try {
      return reply.send({ files: await browser.listFiles(owner, request.params.id) });
    } catch (error) {
      return failed(reply, error);
    }
  });

  app.get<{ Params: { id: string; fileId: string } }>(
    '/api/browser/sessions/:id/files/:fileId/metadata',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = filesLimiter.take(`browser:files:${owner}`);
      if (wait > 0) return limited(reply, 'files', wait);
      const fileId = fileIdOf(reply, request.params.fileId);
      if (fileId === null) return reply;
      try {
        return reply.send({ file: await browser.fileMetadata(owner, request.params.id, fileId) });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.get<{ Params: { id: string; fileId: string } }>(
    '/api/browser/sessions/:id/files/:fileId',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = filesLimiter.take(`browser:download:${owner}`);
      if (wait > 0) return limited(reply, 'download', wait);
      const fileId = fileIdOf(reply, request.params.fileId);
      if (fileId === null) return reply;
      try {
        const file = await browser.downloadFile(owner, request.params.id, fileId);
        reply
          .header('content-type', file.mediaType)
          .header('content-disposition', `attachment; filename="${file.filename}"`)
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'no-store');
        if (file.bytes !== null) reply.header('content-length', String(file.bytes));
        // Streamed, not buffered: an interrupted upstream ends the response rather than the process.
        // An upstream failure ends this response; a client that disconnects cancels the engine
        // request instead of leaving it writing into a dead socket.
        file.stream.on('error', () => {
          file.abort();
          reply.raw.destroy();
        });
        reply.raw.on('close', () => {
          if (!reply.raw.writableEnded) file.abort();
        });
        return reply.send(file.stream);
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  /*
   * The capture itself. Owner and session come from the resolved identity and the path, never from
   * the query, and the engine decides whether this owner has that session at all. Retrieval is a
   * read of something already paid for: it reserves nothing and charges nothing.
   */
  app.get<{ Params: { id: string; screenshotId: string } }>(
    '/api/browser/sessions/:id/screenshots/:screenshotId',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = screenshotLimiter.take(`browser:screenshot:${owner}`);
      if (wait > 0) return limited(reply, 'screenshot', wait);
      try {
        const shot = await browser.screenshot(
          owner,
          request.params.id,
          request.params.screenshotId,
        );
        if (shot.mediaType.split(';')[0]?.trim() !== 'image/png') {
          shot.abort();
          return fail(
            reply,
            'BROWSER_SCREENSHOT_TYPE_REFUSED',
            'The engine sent a capture this API will not serve.',
            502,
          );
        }
        reply
          .header('content-type', 'image/png')
          .header('content-disposition', 'inline; filename="' + shot.screenshotId + '.png"')
          .header('x-content-type-options', 'nosniff')
          .header('cache-control', 'private, no-store')
          .header('x-veltravia-screenshot-id', shot.screenshotId);
        if (shot.bytes !== null) reply.header('content-length', String(shot.bytes));
        shot.stream.on('error', () => {
          shot.abort();
          reply.raw.destroy();
        });
        reply.raw.on('close', () => {
          if (!reply.raw.writableEnded) shot.abort();
        });
        return reply.send(shot.stream);
      } catch (error) {
        return failed(reply, error);
      }
    },
  );

  app.post<{ Params: { id: string } }>(
    '/api/browser/sessions/:id/files',
    async (request, reply) => {
      const owner = await ownerOf(request);
      if (owner === null) return refuse(reply);
      const wait = uploadLimiter.take(`browser:upload:${owner}`);
      if (wait > 0) return limited(reply, 'upload', wait);
      // Multipart is registered by the server; a test app that has not registered it refuses
      // rather than guessing, which is the same fail-closed rule as identity.
      const upload = request as FastifyRequest & {
        file?: (options: {
          limits: { fileSize: number; files: number };
        }) => Promise<MultipartFile | undefined>;
      };
      if (typeof upload.file !== 'function') {
        return fail(reply, 'BROWSER_UPLOAD_UNAVAILABLE', 'Uploads are not enabled here.', 503);
      }
      let part: MultipartFile | undefined;
      try {
        part = await upload.file({ limits: { fileSize: maxUploadBytes, files: 1 } });
      } catch {
        return fail(reply, 'BROWSER_UPLOAD_INVALID', 'That upload could not be read.', 400);
      }
      if (part === undefined) {
        return fail(reply, 'BROWSER_UPLOAD_REQUIRED', 'Send the file as a multipart field.', 422);
      }
      let data: Buffer;
      try {
        data = await part.toBuffer();
      } catch {
        return fail(
          reply,
          'BROWSER_UPLOAD_TOO_LARGE',
          `That file is larger than the ${maxUploadBytes} byte limit.`,
          413,
        );
      }
      if (part.file.truncated || data.byteLength > maxUploadBytes) {
        return fail(
          reply,
          'BROWSER_UPLOAD_TOO_LARGE',
          `That file is larger than the ${maxUploadBytes} byte limit.`,
          413,
        );
      }
      try {
        const staged = await browser.uploadFile(owner, request.params.id, {
          filename: part.filename,
          contentType: part.mimetype,
          data,
        });
        // Staged only. The browser upload action submits nothing on its own.
        return reply.status(201).send({ file: staged, submitted: false });
      } catch (error) {
        return failed(reply, error);
      }
    },
  );
}
