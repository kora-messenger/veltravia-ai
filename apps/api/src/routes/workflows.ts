/**
 * Workflow routes (Step 72).
 *
 * Two families, guarded differently on purpose.
 *
 * **Catalogue routes** (`/api/workflows/capabilities`, `/api/workflows/actions`)
 * answer without identity, because they describe what this deployment can do and
 * carry no owner data. A screen needs them to explain itself before anyone signs
 * in, and an API client needs them to know which actions exist.
 *
 * **Owner routes** need trusted identity, so in this deployment they refuse with
 * `WORKFLOW_IDENTITY_UNAVAILABLE` before touching a row. They are written in full
 * because the engine is complete and tested; it is the deployment that cannot yet
 * prove who is calling.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { WorkflowError, type WorkflowErrorCode } from '@veltravia/workflow-core';

import { createRateLimiter } from '../rate-limit.js';
import type { WorkflowService } from '../workflow-service.js';

const STATUS: Record<WorkflowErrorCode, number> = {
  WORKFLOW_INVALID_REQUEST: 400,
  WORKFLOW_ACTOR_UNVERIFIED: 403,
  WORKFLOW_IDENTITY_UNAVAILABLE: 409,
  WORKFLOW_FORBIDDEN: 403,
  WORKFLOW_NOT_FOUND: 404,
  WORKFLOW_REVISION_CONFLICT: 409,
  WORKFLOW_TRANSITION_REFUSED: 400,
  WORKFLOW_PROJECT_INELIGIBLE: 409,
  WORKFLOW_LIMIT_REACHED: 409,
  WORKFLOW_DEFINITION_INVALID: 400,
  WORKFLOW_ACTION_UNKNOWN: 400,
  WORKFLOW_ACTION_UNAVAILABLE: 409,
  WORKFLOW_ACTION_INPUT_INVALID: 400,
  WORKFLOW_SECRET_REJECTED: 422,
  WORKFLOW_NOT_ACTIVE: 409,
  WORKFLOW_RUN_NOT_FOUND: 404,
  WORKFLOW_RUN_CONFLICT: 409,
  WORKFLOW_RUN_NOT_CANCELLABLE: 409,
  WORKFLOW_RUN_NOT_RETRYABLE: 409,
  WORKFLOW_RUN_INTERRUPTED: 409,
  WORKFLOW_IDEMPOTENCY_CONFLICT: 409,
  WORKFLOW_TASK_DISPATCH_UNAVAILABLE: 503,
  WORKFLOW_METERING_UNAVAILABLE: 503,
  WORKFLOW_CREDITS_EXHAUSTED: 402,
  WORKFLOW_STEP_TIMEOUT: 504,
  WORKFLOW_RATE_LIMITED: 429,
};

function failure(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof WorkflowError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return reply.code(500).send({ error: { code: 'WORKFLOW_FAILED', message } });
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
  return typeof value === 'string' ? value : null;
}

function integer(source: Record<string, unknown>, key: string): number {
  const value = source[key];
  if (typeof value === 'number' && Number.isInteger(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') return Number(value);
  return Number.NaN;
}

/** Every body that needs an expected revision says so, in one place. */
function requiredRevision(payload: Record<string, unknown>): number {
  const revision = integer(payload, 'expectedRevision');
  if (!Number.isInteger(revision) || revision < 1) {
    throw new WorkflowError(
      'WORKFLOW_INVALID_REQUEST',
      'expectedRevision is required, so an edit cannot overwrite a change you have not seen.',
    );
  }
  return revision;
}

export function registerWorkflowRoutes(
  app: FastifyInstance,
  options: { readonly workflows: WorkflowService },
): void {
  const { manager, proofFor } = options.workflows;
  const proof = (request: FastifyRequest) => proofFor(request);

  // Per-caller-of-record. With no trusted identity that is one bucket, which is
  // honest rather than useful; it still bounds a runaway client.
  const createLimiter = createRateLimiter({ max: 20, windowMs: 60_000 });
  const runLimiter = createRateLimiter({ max: 30, windowMs: 60_000 });

  app.get('/api/workflows/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await manager.capabilities() });
  });

  app.get('/api/workflows/actions', async (_request, reply) => {
    const capabilities = await manager.capabilities();
    return reply.send({ actions: capabilities.actions });
  });

  app.post('/api/workflows', async (request, reply) => {
    const wait = createLimiter.take('workflow:create');
    if (wait > 0) {
      return reply
        .status(429)
        .header('retry-after', String(wait))
        .send({
          error: {
            code: 'WORKFLOW_RATE_LIMITED',
            message: `Too many requests. Try again in ${wait} seconds.`,
          },
        });
    }
    const payload = body(request);
    try {
      const workflow = await manager.createWorkflow({
        callerProof: proof(request),
        projectId: text(payload, 'projectId') ?? '',
        workspaceId: text(payload, 'workspaceId'),
        name: text(payload, 'name') ?? '',
        ...(typeof payload['description'] === 'string'
          ? { description: payload['description'] }
          : {}),
        definition: payload['definition'],
      });
      return reply.status(201).send({ workflow });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/workflows', async (request, reply) => {
    try {
      const workflows = await manager.listWorkflows(proof(request), {
        projectId: text(query(request), 'projectId'),
      });
      return reply.send({ workflows });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId',
    async (request, reply) => {
      try {
        return reply.send({
          workflow: await manager.getWorkflow(proof(request), request.params.workflowId),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.patch<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId',
    async (request, reply) => {
      const payload = body(request);
      try {
        const workflow = await manager.updateWorkflow({
          callerProof: proof(request),
          workflowId: request.params.workflowId,
          expectedRevision: requiredRevision(payload),
          ...(typeof payload['name'] === 'string' ? { name: payload['name'] } : {}),
          ...(typeof payload['description'] === 'string'
            ? { description: payload['description'] }
            : {}),
          ...(payload['definition'] === undefined ? {} : { definition: payload['definition'] }),
        });
        return reply.send({ workflow });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/status',
    async (request, reply) => {
      const payload = body(request);
      try {
        const workflow = await manager.setStatus({
          callerProof: proof(request),
          workflowId: request.params.workflowId,
          expectedRevision: requiredRevision(payload),
          transition: (text(payload, 'transition') ?? '') as never,
        });
        return reply.send({ workflow });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/runs',
    async (request, reply) => {
      const wait = runLimiter.take('workflow:run');
      if (wait > 0) {
        return reply
          .status(429)
          .header('retry-after', String(wait))
          .send({
            error: {
              code: 'WORKFLOW_RATE_LIMITED',
              message: `Too many requests. Try again in ${wait} seconds.`,
            },
          });
      }
      const payload = body(request);
      try {
        const run = await manager.execute({
          callerProof: proof(request),
          workflowId: request.params.workflowId,
          // The header is the conventional place for an idempotency key; the body
          // is accepted too, so a client can use whichever it has.
          idempotencyKey:
            (request.headers['idempotency-key'] as string | undefined) ??
            text(payload, 'idempotencyKey'),
          ...(payload['input'] === undefined
            ? {}
            : { input: payload['input'] as Record<string, string | number | boolean> }),
        });
        return reply.status(202).send({ run });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/runs',
    async (request, reply) => {
      try {
        return reply.send({
          runs: await manager.listRuns({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { workflowId: string; runId: string } }>(
    '/api/workflows/:workflowId/runs/:runId',
    async (request, reply) => {
      try {
        return reply.send({
          run: await manager.getRun({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            runId: request.params.runId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string; runId: string } }>(
    '/api/workflows/:workflowId/runs/:runId/cancel',
    async (request, reply) => {
      const payload = body(request);
      try {
        return reply.send({
          run: await manager.cancelRun({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            runId: request.params.runId,
            ...(text(payload, 'reason') === null
              ? {}
              : { reason: text(payload, 'reason') as string }),
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string; runId: string } }>(
    '/api/workflows/:workflowId/runs/:runId/retry',
    async (request, reply) => {
      try {
        return reply.status(202).send({
          run: await manager.retryRun({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            runId: request.params.runId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/history',
    async (request, reply) => {
      try {
        return reply.send({
          events: await manager.history(proof(request), request.params.workflowId),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );
}
