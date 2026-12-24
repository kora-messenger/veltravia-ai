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

import {
  analyseGraph,
  fromDefinition,
  validateDefinition,
  WorkflowError,
  type BuilderGraph,
  type ScheduleDraftInput,
  type ScheduleRule,
  type WorkflowActionRegistry,
  type WorkflowErrorCode,
} from '@veltravia/workflow-core';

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
  WORKFLOW_VERSION_UNKNOWN: 404,
  WORKFLOW_EVENT_UNKNOWN: 400,
  WORKFLOW_EVENT_INVALID: 400,
  WORKFLOW_EVENT_DUPLICATE: 409,
  WORKFLOW_TRIGGER_NOT_FOUND: 404,
  WORKFLOW_TRIGGER_DUPLICATE: 409,
  WORKFLOW_SCHEDULE_INVALID: 400,
  WORKFLOW_SCHEDULE_NOT_FOUND: 404,
  WORKFLOW_SCHEDULE_UNAVAILABLE: 409,
  WORKFLOW_SCHEDULE_CLAIMED: 409,
  WORKFLOW_SCHEDULE_NOT_DUE: 409,
  WORKFLOW_VERSION_UNAVAILABLE: 409,
  WORKFLOW_VERSION_UNCHANGED: 409,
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
function tooMany(reply: FastifyReply, wait: number): FastifyReply {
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

/** A version number from a path segment, refused rather than coerced. */
function versionNumber(raw: string): number {
  const value = Number(raw);
  if (!Number.isInteger(value) || value < 1) {
    throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'A version number is a whole number.');
  }
  return value;
}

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

/**
 * Either shape is accepted: a canvas graph from the builder, or an already-stored
 * definition. Both go through the same analysis, so an owner editing a saved
 * workflow and one starting from nothing get the same answer.
 */
function analyseBuilderPayload(
  payload: Record<string, unknown>,
  registry: WorkflowActionRegistry,
): ReturnType<typeof analyseGraph> {
  const graph = payload['graph'];
  if (graph !== undefined) {
    if (typeof graph !== 'object' || graph === null || Array.isArray(graph)) {
      throw new WorkflowError('WORKFLOW_INVALID_REQUEST', 'graph must be an object.');
    }
    const source = graph as Record<string, unknown>;
    const nodes = source['nodes'];
    const edges = source['edges'] ?? [];
    if (!Array.isArray(nodes) || !Array.isArray(edges)) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        'A graph needs a nodes list and an edges list.',
      );
    }
    if (nodes.length > 200 || edges.length > 400) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        'That graph is larger than a workflow can hold.',
      );
    }
    // Shape only: the analysis is what judges the contents, and it reports each
    // problem against the node it belongs to.
    const safeNodes = nodes.map((node, index) => {
      const record =
        typeof node === 'object' && node !== null ? (node as Record<string, unknown>) : {};
      const position =
        typeof record['position'] === 'object' && record['position'] !== null
          ? (record['position'] as Record<string, unknown>)
          : {};
      return {
        id: typeof record['id'] === 'string' ? record['id'] : `node-${index}`,
        action: typeof record['action'] === 'string' ? record['action'] : '',
        label: typeof record['label'] === 'string' ? record['label'] : null,
        input:
          typeof record['input'] === 'object' && record['input'] !== null
            ? (record['input'] as Record<string, unknown>)
            : {},
        position: {
          x: typeof position['x'] === 'number' ? position['x'] : 0,
          y: typeof position['y'] === 'number' ? position['y'] : 0,
        },
      };
    });
    const safeEdges = edges.map((edge) => {
      const record =
        typeof edge === 'object' && edge !== null ? (edge as Record<string, unknown>) : {};
      return {
        from: typeof record['from'] === 'string' ? record['from'] : '',
        to: typeof record['to'] === 'string' ? record['to'] : '',
      };
    });
    return analyseGraph({ nodes: safeNodes, edges: safeEdges } as BuilderGraph, registry);
  }

  const definition = payload['definition'];
  if (definition === undefined) {
    throw new WorkflowError(
      'WORKFLOW_INVALID_REQUEST',
      'Send either a graph or a definition to validate.',
    );
  }
  // A stored definition is already ordered, so it becomes a graph and is analysed
  // like any other - including the rules it could only break if it were hand-made.
  const stored = validateDefinition(definition, registry);
  return analyseGraph(fromDefinition(stored), registry);
}

/** Read the schedule body without trusting any of it. */
function readScheduleDraft(raw: unknown): ScheduleDraftInput {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new WorkflowError(
      'WORKFLOW_SCHEDULE_INVALID',
      'A schedule must be an object with a name, a rule and a timezone.',
    );
  }
  const source = raw as Record<string, unknown>;
  const rule = source['rule'];
  if (typeof rule !== 'object' || rule === null || Array.isArray(rule)) {
    throw new WorkflowError('WORKFLOW_SCHEDULE_INVALID', 'A schedule needs a rule.');
  }
  const ruleSource = rule as Record<string, unknown>;
  const kind = ruleSource['kind'];
  const parsedRule: ScheduleRule =
    kind === 'once'
      ? { kind: 'once', at: String(ruleSource['at'] ?? '') }
      : kind === 'cron'
        ? { kind: 'cron', expression: String(ruleSource['expression'] ?? '') }
        : (() => {
            throw new WorkflowError(
              'WORKFLOW_SCHEDULE_INVALID',
              'A rule is either {"kind":"once"} or {"kind":"cron"}.',
            );
          })();
  const retry = source['retry'];
  return {
    name: typeof source['name'] === 'string' ? source['name'] : '',
    description: typeof source['description'] === 'string' ? source['description'] : null,
    rule: parsedRule,
    timeZone: typeof source['timeZone'] === 'string' ? source['timeZone'] : '',
    startsAt: typeof source['startsAt'] === 'string' ? source['startsAt'] : null,
    endsAt: typeof source['endsAt'] === 'string' ? source['endsAt'] : null,
    ...(typeof retry === 'object' && retry !== null && !Array.isArray(retry)
      ? {
          retry: {
            ...(typeof (retry as Record<string, unknown>)['maxAttempts'] === 'number'
              ? { maxAttempts: (retry as Record<string, unknown>)['maxAttempts'] as number }
              : {}),
            ...(typeof (retry as Record<string, unknown>)['backoffMs'] === 'number'
              ? { backoffMs: (retry as Record<string, unknown>)['backoffMs'] as number }
              : {}),
          },
        }
      : {}),
  };
}

function readRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isInteger(raw) || raw < 1) {
    throw new WorkflowError(
      'WORKFLOW_INVALID_REQUEST',
      'Send the revision you are editing, so a stale screen cannot overwrite newer work.',
    );
  }
  return raw;
}

/**
 * The operator token, read the same way the wallet routes read it. With no token
 * configured the door is shut rather than open.
 */
function operatorAllowed(
  request: FastifyRequest,
  reply: FastifyReply,
  expected: string | undefined,
): boolean {
  if (expected === undefined || expected.length === 0) {
    reply.status(409).send({
      error: {
        code: 'WORKFLOW_SCHEDULE_UNAVAILABLE',
        message: 'This deployment has no operator token, so the scheduler cannot be driven here.',
      },
    });
    return false;
  }
  const authorization = request.headers.authorization ?? '';
  const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
  const header = request.headers['x-veltravia-admin'];
  const token =
    bearer.length > 0
      ? bearer
      : typeof header === 'string'
        ? header
        : Array.isArray(header)
          ? header[0]
          : undefined;
  if (token !== expected) {
    reply.status(403).send({
      error: { code: 'WORKFLOW_FORBIDDEN', message: 'That operator token is not valid.' },
    });
    return false;
  }
  return true;
}

export function registerWorkflowRoutes(
  app: FastifyInstance,
  options: { readonly workflows: WorkflowService; readonly operatorToken?: string },
): void {
  const { manager, proofFor, registry } = options.workflows;
  const proof = (request: FastifyRequest) => proofFor(request);

  // Per-caller-of-record. With no trusted identity that is one bucket, which is
  // honest rather than useful; it still bounds a runaway client.
  const createLimiter = createRateLimiter({ max: 20, windowMs: 60_000 });
  const validateLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });
  const runLimiter = createRateLimiter({ max: 30, windowMs: 60_000 });
  const readLimiter = createRateLimiter({ max: 60, windowMs: 60_000 });
  const writeLimiter = createRateLimiter({ max: 20, windowMs: 60_000 });

  app.get('/api/workflows/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await manager.capabilities() });
  });

  app.get('/api/workflows/actions', async (_request, reply) => {
    const capabilities = await manager.capabilities();
    return reply.send({ actions: capabilities.actions });
  });

  /**
   * Check a builder graph without saving it (Step 73).
   *
   * This is open for the same reason the catalogue is: it is a pure function of
   * the request and the action registry. It reads no workflow, no application and
   * no owner, so it cannot be used to discover one, and it means the canvas can be
   * checked by the server even while identity - and therefore saving - is closed.
   *
   * The answer is the same analysis the screen runs locally, from the same module,
   * so the two cannot drift apart. The definition it returns is what would be
   * saved, and it has already passed `validateDefinition`.
   */
  app.post('/api/workflows/validate', async (request, reply) => {
    const wait = validateLimiter.take('workflow:validate');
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
      const analysis = analyseBuilderPayload(payload, registry);
      return reply.send({ analysis });
    } catch (error) {
      return failure(reply, error);
    }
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

  /**
   * Version history (Step 74).
   *
   * Every route here goes through the manager, which resolves the caller through
   * the identity port first, so this deployment answers 409
   * WORKFLOW_IDENTITY_UNAVAILABLE exactly like the rest of the workflow surface.
   * Nothing is served from a header.
   */
  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/versions',
    async (request, reply) => {
      const wait = readLimiter.take('workflow:versions');
      if (wait > 0) return tooMany(reply, wait);
      try {
        return reply.send(
          await manager.listVersions({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
          }),
        );
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { workflowId: string; version: string } }>(
    '/api/workflows/:workflowId/versions/:version',
    async (request, reply) => {
      try {
        return reply.send({
          version: await manager.getVersion({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            version: versionNumber(request.params.version),
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { workflowId: string; version: string } }>(
    '/api/workflows/:workflowId/versions/:version/compare',
    async (request, reply) => {
      const payload = query(request);
      try {
        return reply.send({
          diff: await manager.compareVersions({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            from: versionNumber(request.params.version),
            to:
              payload['to'] === undefined || payload['to'] === 'current'
                ? 'current'
                : versionNumber(String(payload['to'])),
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string; version: string } }>(
    '/api/workflows/:workflowId/versions/:version/restore',
    async (request, reply) => {
      const wait = writeLimiter.take('workflow:restore');
      if (wait > 0) return tooMany(reply, wait);
      const payload = body(request);
      try {
        const result = await manager.restoreVersion({
          callerProof: proof(request),
          workflowId: request.params.workflowId,
          version: versionNumber(request.params.version),
          expectedRevision: requiredRevision(payload),
        });
        return reply.send(result);
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /* ------------------------------------------------- event triggers (Step 75) */

  /* ------------------------------------------------------ schedules (Step 76) */

  /** Every schedule route is owner-scoped, so identity is checked first. */
  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/schedules',
    async (request, reply) => {
      const wait = readLimiter.take('workflow:schedules');
      if (wait > 0) return tooMany(reply, wait);
      try {
        const schedules = await manager.listSchedules({
          callerProof: proof(request),
          workflowId: request.params.workflowId,
        });
        return reply.send({ schedules });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string }; Body: { schedule?: unknown } }>(
    '/api/workflows/:workflowId/schedules',
    async (request, reply) => {
      const wait = writeLimiter.take('workflow:schedules:create');
      if (wait > 0) return tooMany(reply, wait);
      try {
        const schedule = await manager.createSchedule({
          callerProof: proof(request),
          workflowId: request.params.workflowId,
          schedule: readScheduleDraft(request.body?.schedule),
        });
        return reply.status(201).send({ schedule });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get('/api/schedules', async (request, reply) => {
    const wait = readLimiter.take('workflow:schedules:list');
    if (wait > 0) return tooMany(reply, wait);
    try {
      return reply.send({
        schedules: await manager.listSchedules({ callerProof: proof(request) }),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get<{ Params: { scheduleId: string } }>(
    '/api/schedules/:scheduleId',
    async (request, reply) => {
      try {
        return reply.send({
          schedule: await manager.getSchedule({
            callerProof: proof(request),
            scheduleId: request.params.scheduleId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.patch<{
    Params: { scheduleId: string };
    Body: { expectedRevision?: unknown; schedule?: unknown; repinWorkflow?: unknown };
  }>('/api/schedules/:scheduleId', async (request, reply) => {
    const wait = writeLimiter.take('workflow:schedules:update');
    if (wait > 0) return tooMany(reply, wait);
    try {
      const schedule = await manager.updateSchedule({
        callerProof: proof(request),
        scheduleId: request.params.scheduleId,
        expectedRevision: readRevision(request.body?.expectedRevision),
        schedule: readScheduleDraft(request.body?.schedule),
        repinWorkflow: request.body?.repinWorkflow === true,
      });
      return reply.send({ schedule });
    } catch (error) {
      return failure(reply, error);
    }
  });

  for (const transition of ['pause', 'resume', 'cancel'] as const) {
    app.post<{ Params: { scheduleId: string }; Body: { expectedRevision?: unknown } }>(
      `/api/schedules/:scheduleId/${transition}`,
      async (request, reply) => {
        const wait = writeLimiter.take(`workflow:schedules:${transition}`);
        if (wait > 0) return tooMany(reply, wait);
        try {
          const schedule = await manager.setScheduleStatus({
            callerProof: proof(request),
            scheduleId: request.params.scheduleId,
            expectedRevision: readRevision(request.body?.expectedRevision),
            transition,
          });
          return reply.send({ schedule });
        } catch (error) {
          return failure(reply, error);
        }
      },
    );
  }

  app.get<{ Params: { scheduleId: string } }>(
    '/api/schedules/:scheduleId/occurrences',
    async (request, reply) => {
      const wait = readLimiter.take('workflow:schedules:occurrences');
      if (wait > 0) return tooMany(reply, wait);
      try {
        return reply.send({
          occurrences: await manager.listScheduleOccurrences({
            callerProof: proof(request),
            scheduleId: request.params.scheduleId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { scheduleId: string } }>(
    '/api/schedules/:scheduleId/audit',
    async (request, reply) => {
      try {
        return reply.send({
          audit: await manager.listScheduleAudit({
            callerProof: proof(request),
            scheduleId: request.params.scheduleId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /**
   * The scheduler's own door: operator-gated, never public. It takes no caller
   * proof because it is not acting for one owner; it drains the queue that
   * PostgreSQL holds, which is why the deployed site cannot reach it without the
   * operator token.
   */
  app.post('/api/schedules/tick', async (request, reply) => {
    if (!operatorAllowed(request, reply, options.operatorToken)) return reply;
    try {
      return reply.send(await manager.tickSchedules({ workerId: 'operator-tick' }));
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/schedules/queue', async (request, reply) => {
    if (!operatorAllowed(request, reply, options.operatorToken)) return reply;
    try {
      return reply.send(await manager.dueSchedules({}));
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/workflows/events', async (_request, reply) => {
    // The catalogue is a closed list of what this build can emit, with the fields
    // each event carries. It reads nothing of an owner, like the action catalogue.
    return reply.send({
      events: options.workflows.manager.events.list().map((descriptor) => ({
        type: descriptor.type,
        title: descriptor.title,
        description: descriptor.description,
        emitted: descriptor.emitted,
        fields: descriptor.fields,
      })),
    });
  });

  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/triggers',
    async (request, reply) => {
      try {
        return reply.send({
          triggers: await manager.listTriggers({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/triggers',
    async (request, reply) => {
      const wait = writeLimiter.take('workflow:trigger:create');
      if (wait > 0) return tooMany(reply, wait);
      try {
        return reply.status(201).send({
          trigger: await manager.createTrigger({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            trigger: body(request)['trigger'] ?? body(request),
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.patch<{ Params: { workflowId: string; triggerId: string } }>(
    '/api/workflows/:workflowId/triggers/:triggerId',
    async (request, reply) => {
      const wait = writeLimiter.take('workflow:trigger:update');
      if (wait > 0) return tooMany(reply, wait);
      const payload = body(request);
      try {
        const status = payload['status'];
        return reply.send({
          trigger: await manager.updateTrigger({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            triggerId: request.params.triggerId,
            expectedRevision: requiredRevision(payload),
            ...(payload['trigger'] === undefined ? {} : { trigger: payload['trigger'] }),
            ...(status === 'active' || status === 'paused' ? { status } : {}),
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.delete<{ Params: { workflowId: string; triggerId: string } }>(
    '/api/workflows/:workflowId/triggers/:triggerId',
    async (request, reply) => {
      const wait = writeLimiter.take('workflow:trigger:remove');
      if (wait > 0) return tooMany(reply, wait);
      try {
        return reply.send(
          await manager.removeTrigger({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            triggerId: request.params.triggerId,
          }),
        );
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { workflowId: string } }>(
    '/api/workflows/:workflowId/deliveries',
    async (request, reply) => {
      try {
        return reply.send({
          deliveries: await manager.listDeliveries({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { workflowId: string; deliveryId: string } }>(
    '/api/workflows/:workflowId/deliveries/:deliveryId/retry',
    async (request, reply) => {
      const wait = writeLimiter.take('workflow:delivery:retry');
      if (wait > 0) return tooMany(reply, wait);
      try {
        return reply.send({
          delivery: await manager.retryDelivery({
            callerProof: proof(request),
            workflowId: request.params.workflowId,
            deliveryId: request.params.deliveryId,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /**
   * Internal ingestion. Not a product route: an event is produced inside the
   * platform, so this takes an operator token rather than an owner, and it is off
   * in a deployment without one. A browser can never call it.
   */
  app.post('/api/workflows/events/ingest', async (request, reply) => {
    const expected = process.env['VELTRAVIA_OPERATOR_TOKEN'] ?? '';
    if (expected === '') {
      return reply.status(503).send({
        error: {
          code: 'WORKFLOW_EVENT_INGEST_CLOSED',
          message: 'This deployment has no operator token, so internal event ingestion is closed.',
        },
      });
    }
    const authorization = request.headers.authorization ?? '';
    const bearer = authorization.startsWith('Bearer ') ? authorization.slice(7).trim() : '';
    const header = request.headers['x-veltravia-admin'];
    const token =
      bearer.length > 0
        ? bearer
        : typeof header === 'string'
          ? header
          : Array.isArray(header)
            ? header[0]
            : '';
    if (token !== expected) {
      return reply.status(403).send({
        error: {
          code: 'WORKFLOW_EVENT_INGEST_DENIED',
          message: 'That operator token is not valid.',
        },
      });
    }
    const payload = body(request);
    try {
      return reply.send(
        await manager.ingestEvent({
          id: typeof payload['id'] === 'string' ? payload['id'] : '',
          type: typeof payload['type'] === 'string' ? payload['type'] : '',
          ownerRef: typeof payload['ownerRef'] === 'string' ? payload['ownerRef'] : '',
          projectId: typeof payload['projectId'] === 'string' ? payload['projectId'] : '',
          payload: payload['payload'] ?? {},
        }),
      );
    } catch (error) {
      return failure(reply, error);
    }
  });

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
