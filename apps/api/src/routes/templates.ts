/**
 * App remixing and template routes (Step 65).
 *
 *   GET    /api/templates                       the catalogue, scoped to the caller
 *   GET    /api/templates/capabilities          categories, sorts and limits
 *   GET    /api/templates/:templateId           one template, with what the caller may do
 *   GET    /api/templates/:templateId/revisions its frozen revisions
 *   POST   /api/templates                       take a template from an application
 *   PATCH  /api/templates/:templateId           rename, retag, re-describe
 *   POST   /api/templates/:templateId/revisions add a fresh revision from the source
 *   POST   /api/templates/:templateId/publish   make it usable by others
 *   POST   /api/templates/:templateId/unpublish back to a draft
 *   POST   /api/templates/:templateId/archive   withdraw it
 *   POST   /api/templates/:templateId/use       start a new application from it
 *   POST   /api/remixes                         copy the caller's own application
 *   GET    /api/projects/:projectId/remix       whether it may be copied right now
 *   GET    /api/templates/history               copies this account has started
 *
 * Three rules the code keeps visible:
 *  - The actor is the caller's owner ref, resolved server-side. No body may name
 *    who is acting, and no body may name an owner for the new application.
 *  - A template that is not the caller's answers exactly like one that does not
 *    exist, so an id cannot be probed for existence.
 *  - Every refusal carries a code and a sentence a person can act on; nothing here
 *    reports a copy it did not make.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  TEMPLATE_CATEGORIES,
  TEMPLATE_LIMITS,
  TEMPLATE_SORTS,
  TEMPLATE_VISIBILITIES,
  TemplateError,
  isTemplateError,
  templateHttpStatus,
  type TemplateCategory,
  type TemplateSort,
  type TemplateVisibility,
} from '@veltravia/templates-core';

import { resolveCallerOwnerRef } from '../project-access.js';
import type { TemplateService } from '../template-service.js';

export interface TemplateRouteOptions {
  readonly templates: TemplateService;
}

function failure(reply: FastifyReply, error: unknown): FastifyReply {
  if (isTemplateError(error)) {
    return reply.status(error.status).send({ error: error.toJSON() });
  }
  const code =
    typeof error === 'object' && error !== null && 'code' in error
      ? String((error as { code: unknown }).code)
      : 'INTERNAL';
  return reply
    .status(templateHttpStatus(code))
    .send({ error: { code, message: 'the request could not be completed' } });
}

/** One template as a caller sees it: the row plus what they may do with it. */
function templateView(
  service: TemplateService,
  ownerRef: string,
  template: NonNullable<Awaited<ReturnType<TemplateService['templates']['get']>>>,
): Record<string, unknown> {
  return {
    id: template.id,
    name: template.name,
    description: template.description,
    category: template.category,
    tags: template.tags,
    visibility: template.visibility,
    status: template.status,
    authorName: template.authorName,
    ownerRef: template.ownerRef,
    isOwned: template.ownerRef === ownerRef,
    sourceProjectId: template.sourceProjectId,
    latestRevision: template.latestRevision,
    revisionCount: template.revisionCount,
    revision: template.revision,
    compatibility: template.compatibility,
    useCount: template.useCount,
    createdAt: template.createdAt,
    updatedAt: template.updatedAt,
    actions: service.templates.actionsFor(template, ownerRef),
  };
}

function readIdempotencyKey(request: FastifyRequest, body: Record<string, unknown>): string {
  const header = request.headers['idempotency-key'];
  const fromHeader = Array.isArray(header) ? header[0] : header;
  const fromBody = typeof body.idempotencyKey === 'string' ? body.idempotencyKey : undefined;
  const key = (fromBody ?? fromHeader ?? '').trim();
  if (key === '') {
    throw new TemplateError(
      'TEMPLATE_INVALID_REQUEST',
      'this request needs an Idempotency-Key so a retry cannot build a second application',
    );
  }
  if (key.length > 200) {
    throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'that Idempotency-Key is too long');
  }
  return key;
}

function readText(body: Record<string, unknown>, field: string): string | undefined {
  const value = body[field];
  return typeof value === 'string' ? value : undefined;
}

export function registerTemplateRoutes(app: FastifyInstance, options: TemplateRouteOptions): void {
  const service = options.templates;

  app.get('/api/templates/capabilities', async () => ({
    categories: TEMPLATE_CATEGORIES,
    sorts: TEMPLATE_SORTS,
    visibilities: TEMPLATE_VISIBILITIES,
    limits: {
      pageSize: TEMPLATE_LIMITS.defaultPageSize,
      maxPageSize: TEMPLATE_LIMITS.maxPageSize,
      maxFiles: TEMPLATE_LIMITS.maxFiles,
      maxFileBytes: TEMPLATE_LIMITS.maxFileBytes,
      maxTotalBytes: TEMPLATE_LIMITS.maxTotalBytes,
      maxRevisions: TEMPLATE_LIMITS.maxRevisions,
      dailyCopies: TEMPLATE_LIMITS.maxDailyCopies,
    },
  }));

  app.get('/api/templates/history', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const records = await service.history(ownerRef, 20);
      return { records };
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/templates', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const query = request.query as Record<string, string | undefined>;
      const tags =
        query.tags === undefined
          ? undefined
          : query.tags
              .split(',')
              .map((tag) => tag.trim().toLowerCase())
              .filter((tag) => tag !== '');
      const page = await service.templates.list(ownerRef, {
        search: query.search,
        category: query.category as TemplateCategory | undefined,
        tags,
        visibility: query.visibility as TemplateVisibility | undefined,
        sort: (query.sort as TemplateSort | undefined) ?? 'recent',
        includeDrafts: query.includeDrafts === 'true',
        limit: query.limit === undefined ? undefined : Number.parseInt(query.limit, 10),
        cursor: query.cursor,
      });
      return {
        templates: page.entries,
        total: page.total,
        nextCursor: page.nextCursor,
        categories: page.categories,
        tags: page.tags,
      };
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/templates/:templateId', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const { templateId } = request.params as { templateId: string };
      const template = await service.templates.get(ownerRef, templateId);
      if (template === null) {
        return reply
          .status(404)
          .send({ error: { code: 'TEMPLATE_NOT_FOUND', message: 'this template does not exist' } });
      }
      return { template: templateView(service, ownerRef, template) };
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/templates/:templateId/revisions', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const { templateId } = request.params as { templateId: string };
      const revisions = await service.templates.listRevisions(ownerRef, templateId);
      return {
        revisions: revisions.map((revision) => ({
          revision: revision.revision,
          checksum: revision.manifest.checksum,
          fileCount: revision.manifest.fileCount,
          totalBytes: revision.manifest.totalBytes,
          createdBy: revision.createdBy,
          createdAt: revision.createdAt,
        })),
      };
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/templates', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const projectId = readText(body, 'projectId');
      const name = readText(body, 'name');
      if (projectId === undefined || name === undefined) {
        throw new TemplateError(
          'TEMPLATE_INVALID_REQUEST',
          'a template needs a source application and a name',
        );
      }
      const template = await service.createFromProject({
        ownerRef,
        projectId,
        name,
        description: readText(body, 'description'),
        category: readText(body, 'category') as TemplateCategory | undefined,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        visibility: readText(body, 'visibility') as TemplateVisibility | undefined,
        authorName: readText(body, 'authorName'),
        publish: body.publish === true,
      });
      return reply.status(201).send({ template: templateView(service, ownerRef, template) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.patch('/api/templates/:templateId', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const { templateId } = request.params as { templateId: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      const expectedRevision = Number(body.expectedRevision);
      if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
        throw new TemplateError(
          'TEMPLATE_INVALID_REQUEST',
          'expectedRevision is required so two edits cannot overwrite each other',
        );
      }
      const template = await service.templates.update(templateId, {
        ownerRef,
        expectedRevision,
        name: readText(body, 'name'),
        description: readText(body, 'description'),
        category: readText(body, 'category') as TemplateCategory | undefined,
        tags: Array.isArray(body.tags) ? body.tags.map(String) : undefined,
        visibility: readText(body, 'visibility') as TemplateVisibility | undefined,
      });
      return { template: templateView(service, ownerRef, template) };
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post('/api/templates/:templateId/revisions', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const { templateId } = request.params as { templateId: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      const projectId = readText(body, 'projectId');
      const expectedRevision = Number(body.expectedRevision);
      if (projectId === undefined || !Number.isInteger(expectedRevision)) {
        throw new TemplateError(
          'TEMPLATE_INVALID_REQUEST',
          'a new revision needs a source application and the revision you last saw',
        );
      }
      const template = await service.refreshFromProject({
        ownerRef,
        templateId,
        projectId,
        expectedRevision,
      });
      return reply.status(201).send({ template: templateView(service, ownerRef, template) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  for (const [path, action] of [
    ['publish', 'publish'],
    ['unpublish', 'unpublish'],
    ['archive', 'archive'],
  ] as const) {
    app.post(`/api/templates/:templateId/${path}`, async (request, reply) => {
      try {
        const ownerRef = resolveCallerOwnerRef(request);
        const { templateId } = request.params as { templateId: string };
        const body = (request.body ?? {}) as Record<string, unknown>;
        const expectedRevision = Number(body.expectedRevision);
        if (!Number.isInteger(expectedRevision) || expectedRevision < 1) {
          throw new TemplateError(
            'TEMPLATE_INVALID_REQUEST',
            'expectedRevision is required so a concurrent edit is not overwritten',
          );
        }
        const template = await service.templates[action](templateId, {
          ownerRef,
          expectedRevision,
        });
        return { template: templateView(service, ownerRef, template) };
      } catch (error) {
        return failure(reply, error);
      }
    });
  }

  app.post('/api/templates/:templateId/use', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const { templateId } = request.params as { templateId: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      const key = readIdempotencyKey(request, body);
      const name = readText(body, 'name');
      if (name === undefined) {
        throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'the new application needs a name');
      }
      const outcome = await service.instantiate({
        ownerRef,
        templateId,
        name,
        description: readText(body, 'description'),
        idempotencyKey: key,
      });
      return reply.status(201).send({ application: outcome });
    } catch (error) {
      return failure(reply, error);
    }
  });

  /*
   * The remix copy names its source in the BODY, not in the path.
   *
   * That is deliberate. `project-access.ts` answers a deleted project exactly like
   * a missing one, which is right for every ordinary route and is not something
   * this step may weaken. But a remix of an application in Trash has to be refused
   * with the reason ("it is in Trash"), not with "not found", so the copy runs on a
   * path the guard does not rewrite. Ownership and eligibility are both checked in
   * the service, which is where they belong for a copy that creates a new project.
   */
  app.post('/api/remixes', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const body = (request.body ?? {}) as Record<string, unknown>;
      const key = readIdempotencyKey(request, body);
      const name = readText(body, 'name');
      const sourceProjectId = readText(body, 'sourceProjectId');
      if (name === undefined || sourceProjectId === undefined) {
        throw new TemplateError(
          'TEMPLATE_INVALID_REQUEST',
          'a remix needs the application it copies and a name for the new one',
        );
      }
      const outcome = await service.remix({
        ownerRef,
        sourceProjectId,
        name,
        description: readText(body, 'description'),
        idempotencyKey: key,
      });
      return reply.status(201).send({ application: outcome });
    } catch (error) {
      return failure(reply, error);
    }
  });

  /** Whether an application may be copied, so a screen never offers a refusal. */
  app.get('/api/projects/:projectId/remix', async (request, reply) => {
    try {
      const ownerRef = resolveCallerOwnerRef(request);
      const { projectId } = request.params as { projectId: string };
      const verdict = await service.sourceEligibility(ownerRef, projectId);
      return { eligible: verdict.eligible, reason: verdict.reason };
    } catch (error) {
      return failure(reply, error);
    }
  });
}
