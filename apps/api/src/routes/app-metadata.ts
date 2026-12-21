/**
 * App metadata and branding routes (Step 66).
 *
 * Four shapes of call: read, change text, upload a picture, reset the look.
 *
 * Three rules hold across all of them.
 *
 *  - The owner is resolved from the request, never read from the body. A body
 *    field naming an owner is ignored, and the service compares the resolved
 *    owner against the project row.
 *  - A stale write answers 409 with the revision the caller should read. The
 *    settings page then shows "someone changed this" rather than overwriting.
 *  - An upload carries base64 in the body like every other upload on this
 *    platform, and the file service sniffs the bytes. The response never carries
 *    the bytes back, only the route they can be fetched from.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { AppMetadataError } from '@veltravia/app-metadata-core';

import type { AppMetadataService } from '../app-metadata-service.js';
import { resolveCallerOwnerRef } from '../project-access.js';

const STATUS: Record<string, number> = {
  METADATA_INVALID_REQUEST: 400,
  METADATA_FIELD_INVALID: 422,
  METADATA_UNSAFE_CONTENT: 422,
  METADATA_LIMIT_EXCEEDED: 413,
  METADATA_ASSET_INVALID: 422,
  METADATA_ASSET_TOO_LARGE: 413,
  METADATA_ASSET_NOT_FOUND: 404,
  METADATA_REVISION_CONFLICT: 409,
};

function failure(reply: FastifyReply, error: unknown) {
  if (error instanceof AppMetadataError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const code = (error as { code?: string } | null)?.code;
  if (code === 'REVISION_CONFLICT') {
    return reply.code(409).send({
      error: {
        code: 'METADATA_REVISION_CONFLICT',
        message: 'this application changed since you read it; reload and try again',
      },
    });
  }
  return reply
    .code(500)
    .send({ error: { code: 'INTERNAL', message: 'the change could not be saved' } });
}

/** Reads a bounded, trimmed string from a JSON body. */
function readText(body: Record<string, unknown>, key: string): string | undefined {
  const value = body[key];
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed === '' ? undefined : trimmed;
}

function revision(body: Record<string, unknown>): number {
  const raw = body.expectedRevision;
  const value = typeof raw === 'number' ? raw : Number(raw);
  return Number.isInteger(value) ? value : -1;
}

/** The upload body limit is the cover's limit plus room for base64 expansion. */
const UPLOAD_BODY_LIMIT = 8 * 1024 * 1024;

export interface AppMetadataRoutesOptions {
  readonly metadata: AppMetadataService;
}

export function registerAppMetadataRoutes(
  app: FastifyInstance,
  options: AppMetadataRoutesOptions,
): void {
  const service = options.metadata;

  app.get('/api/projects/:projectId/metadata', async (request: FastifyRequest, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      return reply.send(await service.get(resolveCallerOwnerRef(request), projectId));
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.patch('/api/projects/:projectId/metadata', async (request: FastifyRequest, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      // Everything except the revision and the owner is metadata. The service
      // validates each key it recognises and ignores the rest, so a field this
      // build does not know cannot be smuggled into the document.
      const {
        expectedRevision: _expectedRevision,
        ownerRef: _ownerRef,
        projectId: _projectId,
        ...patch
      } = body;
      return reply.send(
        await service.update({
          ownerRef: resolveCallerOwnerRef(request),
          projectId,
          patch,
          expectedRevision: revision(body),
        }),
      );
    } catch (error) {
      return failure(reply, error);
    }
  });

  for (const kind of ['icon', 'cover'] as const) {
    app.post(
      `/api/projects/:projectId/metadata/${kind}`,
      { bodyLimit: UPLOAD_BODY_LIMIT },
      async (request: FastifyRequest, reply) => {
        try {
          const { projectId } = request.params as { projectId: string };
          const body = (request.body ?? {}) as Record<string, unknown>;
          const contentBase64 = readText(body, 'contentBase64');
          if (contentBase64 === undefined)
            throw new AppMetadataError(
              'METADATA_ASSET_INVALID',
              'the upload must carry the image as contentBase64',
            );
          let bytes: Buffer;
          try {
            bytes = Buffer.from(contentBase64, 'base64');
          } catch {
            throw new AppMetadataError('METADATA_ASSET_INVALID', 'the upload is not valid base64');
          }
          return reply.status(201).send(
            await service.uploadAsset({
              ownerRef: resolveCallerOwnerRef(request),
              projectId,
              kind,
              filename: readText(body, 'filename') ?? `${kind}.png`,
              contentType: readText(body, 'mimeType') ?? 'application/octet-stream',
              bytes: new Uint8Array(bytes),
              expectedRevision: revision(body),
            }),
          );
        } catch (error) {
          return failure(reply, error);
        }
      },
    );

    /*
     * The picture itself. Served from here rather than from a file URL so the
     * same owner resolution that guards the settings guards the bytes, and so
     * no storage URL ever reaches a page.
     */
    app.get(`/api/projects/:projectId/metadata/${kind}`, async (request, reply) => {
      try {
        const { projectId } = request.params as { projectId: string };
        const image = await service.assetBytes(resolveCallerOwnerRef(request), projectId, kind);
        return reply
          .header('content-type', image.mimeType)
          .header('x-content-type-options', 'nosniff')
          .header('content-security-policy', "default-src 'none'; sandbox")
          .header('cache-control', 'private, no-store')
          .send(Buffer.from(image.bytes));
      } catch (error) {
        return failure(reply, error);
      }
    });

    app.delete(`/api/projects/:projectId/metadata/${kind}`, async (request, reply) => {
      try {
        const { projectId } = request.params as { projectId: string };
        const body = (request.body ?? {}) as Record<string, unknown>;
        const query = (request.query ?? {}) as Record<string, unknown>;
        return reply.send(
          await service.clearAsset({
            ownerRef: resolveCallerOwnerRef(request),
            projectId,
            kind,
            expectedRevision: revision({ ...query, ...body }),
          }),
        );
      } catch (error) {
        return failure(reply, error);
      }
    });
  }

  app.post('/api/projects/:projectId/metadata/reset-branding', async (request, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      const body = (request.body ?? {}) as Record<string, unknown>;
      return reply.send(
        await service.resetBranding({
          ownerRef: resolveCallerOwnerRef(request),
          projectId,
          expectedRevision: revision(body),
        }),
      );
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.get('/api/projects/:projectId/metadata/history', async (request, reply) => {
    try {
      const { projectId } = request.params as { projectId: string };
      const query = (request.query ?? {}) as Record<string, unknown>;
      const limit = Number(query.limit ?? 50);
      return reply.send({
        events: await service.history(
          resolveCallerOwnerRef(request),
          projectId,
          Number.isInteger(limit) ? limit : 50,
        ),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });
}
