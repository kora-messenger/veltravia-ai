/**
 * Background agent jobs over HTTP (Step 77).
 *
 * **Owner routes** need trusted identity, so in this deployment every one of them
 * refuses with `WORKFLOW_IDENTITY_UNAVAILABLE` before touching a row. They are
 * written in full because the manager is complete and tested; it is the deployment
 * that cannot yet prove who is calling. Nothing is served from a header.
 *
 * **The worker door** (`/api/background-jobs/tick`) takes no caller identity, because
 * it drains a queue rather than acting for a person, and it needs the operator token.
 * It is shut when no token is configured.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import {
  BackgroundJobError,
  BACKGROUND_JOB_STATUSES,
  BACKGROUND_JOB_LIMITS,
  type BackgroundJobErrorCode,
  type BackgroundJobStatus,
} from '@veltravia/background-jobs-core';

import { createRateLimiter } from '../rate-limit.js';
import type { BackgroundJobService } from '../background-job-service.js';

const STATUS: Record<BackgroundJobErrorCode, number> = {
  BACKGROUND_JOB_INVALID_REQUEST: 400,
  BACKGROUND_JOB_ACTOR_UNVERIFIED: 403,
  WORKFLOW_IDENTITY_UNAVAILABLE: 409,
  BACKGROUND_JOB_NOT_FOUND: 404,
  BACKGROUND_JOB_REVISION_CONFLICT: 409,
  BACKGROUND_JOB_TRANSITION_REFUSED: 409,
  BACKGROUND_JOB_LIMIT_REACHED: 429,
  BACKGROUND_JOB_CLAIM_REFUSED: 409,
  BACKGROUND_JOB_LEASE_LOST: 409,
  BACKGROUND_JOB_NOT_CANCELLABLE: 409,
  BACKGROUND_JOB_CANCELLED: 409,
  BACKGROUND_JOB_APPROVAL_REQUIRED: 409,
  BACKGROUND_JOB_APPROVAL_REFUSED: 403,
  BACKGROUND_JOB_APPROVAL_MISMATCH: 409,
  BACKGROUND_JOB_CREDITS_EXHAUSTED: 402,
  BACKGROUND_JOB_METERING_UNAVAILABLE: 503,
  BACKGROUND_JOB_TASK_DISPATCH_UNAVAILABLE: 503,
  BACKGROUND_JOB_ATTEMPTS_EXHAUSTED: 409,
  BACKGROUND_JOB_SECRET_REJECTED: 400,
  BACKGROUND_JOB_PROGRESS_INVALID: 400,
};

function failure(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof BackgroundJobError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return reply.code(500).send({ error: { code: 'BACKGROUND_JOB_FAILED', message } });
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function query(request: FastifyRequest): Record<string, unknown> {
  const raw = request.query;
  return typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
}

function text(source: Record<string, unknown>, key: string): string | null {
  const value = source[key];
  return typeof value === 'string' && value.trim() !== '' ? value : null;
}

function tooMany(reply: FastifyReply, wait: number): FastifyReply {
  return reply
    .status(429)
    .header('retry-after', String(wait))
    .send({
      error: {
        code: 'BACKGROUND_JOB_RATE_LIMITED',
        message: `Too many requests. Try again in ${wait} seconds.`,
      },
    });
}

function operatorAllowed(
  request: FastifyRequest,
  reply: FastifyReply,
  expected: string | undefined,
): boolean {
  if (expected === undefined || expected.length === 0) {
    reply.status(409).send({
      error: {
        code: 'BACKGROUND_JOB_WORKER_UNAVAILABLE',
        message: 'This deployment has no operator token, so the worker cannot be driven here.',
      },
    });
    return false;
  }
  const authorization = request.headers.authorization ?? '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const header = request.headers['x-veltravia-admin'];
  const presented = bearer.length > 0 ? bearer : typeof header === 'string' ? header.trim() : '';
  if (presented !== expected) {
    reply.status(403).send({
      error: { code: 'BACKGROUND_JOB_FORBIDDEN', message: 'That token is not the operator token.' },
    });
    return false;
  }
  return true;
}

export function registerBackgroundJobRoutes(
  app: FastifyInstance,
  options: { readonly jobs: BackgroundJobService; readonly operatorToken?: string },
): void {
  const { manager, proofFor } = options.jobs;
  const proof = (request: FastifyRequest) => proofFor(request);

  const createLimiter = createRateLimiter({ max: 20, windowMs: 60_000 });
  const writeLimiter = createRateLimiter({ max: 30, windowMs: 60_000 });
  const readLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });

  /** What this deployment can offer, and the limits a client should know. */
  app.get('/api/background-jobs/capabilities', async (_request, reply) => {
    const capabilities = await manager.capabilities();
    return reply.send({
      capabilities: {
        ...capabilities,
        statuses: BACKGROUND_JOB_STATUSES,
        limits: {
          titleMaxLength: BACKGROUND_JOB_LIMITS.titleMaxLength,
          instructionMaxLength: BACKGROUND_JOB_LIMITS.instructionMaxLength,
          maxAttempts: BACKGROUND_JOB_LIMITS.maxAttempts,
          maxOpenJobs: BACKGROUND_JOB_LIMITS.maxOpenJobs,
          maxPriority: BACKGROUND_JOB_LIMITS.maxPriority,
        },
        persistent: options.jobs.persistent,
      },
    });
  });

  app.post('/api/background-jobs', async (request, reply) => {
    const wait = createLimiter.take('bgjobs:create');
    if (wait > 0) return tooMany(reply, wait);
    const payload = body(request);
    const projectId = text(payload, 'projectId');
    const title = text(payload, 'title');
    const instruction = text(payload, 'instruction');
    if (projectId === null || title === null || instruction === null) {
      return reply.code(400).send({
        error: {
          code: 'BACKGROUND_JOB_INVALID_REQUEST',
          message: 'A job needs a projectId, a title and an instruction.',
        },
      });
    }
    try {
      const job = await manager.submit({
        callerProof: proof(request),
        projectId,
        title,
        instruction,
        ...(text(payload, 'workspaceId') === null
          ? {}
          : { workspaceId: text(payload, 'workspaceId') }),
        ...(payload['priority'] === undefined ? {} : { priority: payload['priority'] as number }),
        ...(payload['maxAttempts'] === undefined
          ? {}
          : { maxAttempts: payload['maxAttempts'] as number }),
      });
      return reply.code(201).send({ job });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/background-jobs', async (request, reply) => {
    const wait = readLimiter.take('bgjobs:list');
    if (wait > 0) return tooMany(reply, wait);
    const filters = query(request);
    const status = text(filters, 'status');
    if (status !== null && !(BACKGROUND_JOB_STATUSES as readonly string[]).includes(status)) {
      return reply.code(400).send({
        error: {
          code: 'BACKGROUND_JOB_INVALID_REQUEST',
          message: `Unknown status. Use one of: ${BACKGROUND_JOB_STATUSES.join(', ')}.`,
        },
      });
    }
    try {
      const jobs = await manager.list({
        callerProof: proof(request),
        ...(status === null ? {} : { status: [status as BackgroundJobStatus] }),
        ...(text(filters, 'projectId') === null ? {} : { projectId: text(filters, 'projectId') }),
      });
      return reply.send({ jobs });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { jobId: string } }>('/api/background-jobs/:jobId', async (request, reply) => {
    const wait = readLimiter.take('bgjobs:read');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({
        job: await manager.get({ callerProof: proof(request), jobId: request.params.jobId }),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { jobId: string } }>(
    '/api/background-jobs/:jobId/history',
    async (request, reply) => {
      const wait = readLimiter.take('bgjobs:read');
      if (wait > 0) return tooMany(reply, wait);
      try {
        const events = await manager.history({
          callerProof: proof(request),
          jobId: request.params.jobId,
        });
        return reply.send({ events });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/background-jobs/:jobId/cancel',
    async (request, reply) => {
      const wait = writeLimiter.take('bgjobs:write');
      if (wait > 0) return tooMany(reply, wait);
      const payload = body(request);
      try {
        const job = await manager.cancel({
          callerProof: proof(request),
          jobId: request.params.jobId,
          ...(text(payload, 'reason') === null ? {} : { reason: text(payload, 'reason')! }),
        });
        return reply.send({ job });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/background-jobs/:jobId/review',
    async (request, reply) => {
      const wait = writeLimiter.take('bgjobs:write');
      if (wait > 0) return tooMany(reply, wait);
      const payload = body(request);
      const decision = text(payload, 'decision');
      if (decision !== 'accept' && decision !== 'reject') {
        return reply.code(400).send({
          error: {
            code: 'BACKGROUND_JOB_INVALID_REQUEST',
            message: 'A review decision is either "accept" or "reject".',
          },
        });
      }
      try {
        const job = await manager.review({
          callerProof: proof(request),
          jobId: request.params.jobId,
          decision,
          ...(text(payload, 'note') === null ? {} : { note: text(payload, 'note')! }),
        });
        return reply.send({ job });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { jobId: string } }>(
    '/api/background-jobs/:jobId/resume',
    async (request, reply) => {
      const wait = writeLimiter.take('bgjobs:write');
      if (wait > 0) return tooMany(reply, wait);
      const payload = body(request);
      const approvalId = text(payload, 'approvalId');
      if (approvalId === null) {
        return reply.code(400).send({
          error: {
            code: 'BACKGROUND_JOB_INVALID_REQUEST',
            message: 'Resuming needs the approvalId that was requested.',
          },
        });
      }
      try {
        const job = await manager.resumeAfterApproval({
          callerProof: proof(request),
          jobId: request.params.jobId,
          approvalId,
        });
        return reply.send({ job });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /**
   * The worker door. No caller identity: it drains the queue, it does not act for a
   * person. Shut unless the deployment configured an operator token.
   */
  app.post('/api/background-jobs/tick', async (request, reply) => {
    if (!operatorAllowed(request, reply, options.operatorToken)) return reply;
    const payload = body(request);
    const workerId = text(payload, 'workerId') ?? 'operator-tick';
    try {
      return reply.send(await manager.tick({ workerId }));
    } catch (error) {
      return failure(reply, error);
    }
  });
}
