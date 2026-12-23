/**
 * Embed routes (Step 71).
 *
 * Two families, guarded differently on purpose.
 *
 * **Owner routes** (`/api/embeds`, `/api/projects/:projectId/embeds`) need
 * trusted identity, so in this deployment they refuse before touching a row.
 *
 * **The public embed document** (`/embed/:token`) is deliberately outside `/api`
 * and outside the dashboard: it answers from the token alone, carries no owner,
 * account or source data, and states honestly that this deployment does not serve
 * the application runtime. Its frame policy is written by the server from the
 * stored allowlist, because `Origin` and `Referer` are evidence a browser may
 * withhold, never proof.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import { EmbedError, type EmbedErrorCode } from '@veltravia/embed-core';

import type { EmbedService } from '../embed-service.js';

const STATUS: Record<EmbedErrorCode, number> = {
  EMBED_INVALID_REQUEST: 400,
  EMBED_ACTOR_UNVERIFIED: 403,
  EMBED_IDENTITY_UNAVAILABLE: 409,
  EMBED_FORBIDDEN: 403,
  EMBED_NOT_FOUND: 404,
  EMBED_REVISION_CONFLICT: 409,
  EMBED_ORIGIN_INVALID: 400,
  EMBED_ORIGIN_SCHEME: 400,
  EMBED_ORIGIN_INSECURE: 400,
  EMBED_ORIGIN_WILDCARD: 400,
  EMBED_ORIGIN_CREDENTIALS: 400,
  EMBED_ORIGIN_PATH: 400,
  EMBED_ORIGIN_LIMIT: 400,
  EMBED_ORIGINS_REQUIRED: 400,
  EMBED_TRANSITION_REFUSED: 400,
  EMBED_REVOKED: 409,
  EMBED_EXPIRED: 409,
  EMBED_PROJECT_INELIGIBLE: 409,
  EMBED_RATE_LIMITED: 429,
  // A deployment problem, not a caller problem: the host is not there yet.
  EMBED_PUBLIC_URL_UNAVAILABLE: 503,
};

function failure(reply: FastifyReply, error: unknown): FastifyReply {
  if (error instanceof EmbedError) {
    return reply.code(STATUS[error.code] ?? 400).send({ error: error.toJSON() });
  }
  const message = error instanceof Error ? error.message : 'The request failed.';
  return reply.code(500).send({ error: { code: 'EMBED_FAILED', message } });
}

function body(request: FastifyRequest): Record<string, unknown> {
  const raw = request.body;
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

/** The embed document. No application runtime is served by this deployment. */
function embedDocument(resolution: {
  status: string;
  applicationName: string | null;
  reason: string | null;
}): string {
  const title =
    resolution.status === 'active'
      ? `${resolution.applicationName ?? 'Application'} - embedded with Veltravia AI`
      : 'This embed is not available';
  const detail =
    resolution.status === 'active'
      ? 'This application is configured for embedding, but this deployment does not serve the application runtime to third-party pages. Open it in Veltravia AI to use it.'
      : (resolution.reason ?? 'This embed cannot be shown.');
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>${title.replace(/[<>&"]/g, '')}</title>
<style>
  :root { color-scheme: light; }
  body { margin: 0; font: 15px/1.55 system-ui, -apple-system, 'Segoe UI', sans-serif; background: #f8f6f4; color: #1d1b19; display: grid; place-items: center; min-height: 100vh; }
  main { max-width: 34rem; padding: 2rem; }
  h1 { font-size: 1.1rem; margin: 0 0 .5rem; }
  p { margin: 0; color: #57514b; }
  .status { display: inline-block; margin-top: 1rem; font-size: .75rem; letter-spacing: .04em; text-transform: uppercase; color: #57514b; border: 1px solid #ded9d3; border-radius: 999px; padding: .2rem .6rem; background: #fff; }
</style>
</head>
<body>
<main>
  <h1>${title.replace(/[<>&"]/g, '')}</h1>
  <p>${detail.replace(/[<>&"]/g, '')}</p>
  <span class="status">${resolution.status.replace(/[<>&"]/g, '')}</span>
</main>
</body>
</html>`;
}

export function registerEmbedRoutes(
  app: FastifyInstance,
  options: { readonly embeds: EmbedService },
): void {
  const { manager, proofFor } = options.embeds;
  const proof = (request: FastifyRequest) => proofFor(request);

  app.get('/api/embed/capabilities', async (_request, reply) => {
    return reply.send({ capabilities: await manager.capabilities() });
  });

  app.get<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/embeds',
    async (request, reply) => {
      try {
        return reply.send({
          embeds: await manager.listEmbeds(request.params.projectId, proof(request)),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.post<{ Params: { projectId: string } }>(
    '/api/projects/:projectId/embeds',
    async (request, reply) => {
      try {
        const input = body(request);
        const created = await manager.createEmbed({
          callerProof: proof(request),
          projectId: request.params.projectId,
          name: text(input, 'name') ?? '',
          origins: Array.isArray(input.origins) ? (input.origins as string[]) : [],
          expiresAt: text(input, 'expiresAt'),
          activate: input.activate === true,
        });
        return reply.code(201).send({
          embed: created.embed,
          token: created.token,
          embedUrl: created.embedUrl,
          iframeSnippet: created.iframeSnippet,
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { embedId: string } }>('/api/embeds/:embedId', async (request, reply) => {
    try {
      return reply.send({ embed: await manager.getEmbed(request.params.embedId, proof(request)) });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.patch<{ Params: { embedId: string } }>('/api/embeds/:embedId', async (request, reply) => {
    try {
      const input = body(request);
      return reply.send({
        embed: await manager.updateEmbed({
          callerProof: proof(request),
          embedId: request.params.embedId,
          expectedRevision: integer(input, 'revision'),
          ...(typeof input.name === 'string' ? { name: input.name } : {}),
          ...(Array.isArray(input.origins) ? { origins: input.origins as string[] } : {}),
          ...(typeof input.expiresAt === 'string' ? { expiresAt: input.expiresAt } : {}),
        }),
      });
    } catch (error) {
      return failure(reply, error);
    }
  });

  app.post<{ Params: { embedId: string; transition: string } }>(
    '/api/embeds/:embedId/:transition',
    async (request, reply) => {
      try {
        const input = body(request);
        const transition = request.params.transition;
        if (
          transition !== 'activate' &&
          transition !== 'disable' &&
          transition !== 'enable' &&
          transition !== 'revoke'
        ) {
          return reply.code(404).send({
            error: { code: 'EMBED_NOT_FOUND', message: 'That action does not exist.' },
          });
        }
        return reply.send({
          embed: await manager.setStatus({
            callerProof: proof(request),
            embedId: request.params.embedId,
            expectedRevision: integer(input, 'revision'),
            transition,
          }),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  app.get<{ Params: { embedId: string } }>(
    '/api/embeds/:embedId/history',
    async (request, reply) => {
      try {
        return reply.send({
          events: await manager.history(request.params.embedId, proof(request)),
        });
      } catch (error) {
        return failure(reply, error);
      }
    },
  );

  /**
   * The public embed document.
   *
   * No dashboard, no settings, no account data, no source. The frame policy comes
   * from the stored allowlist; an unknown or inactive token gets
   * `frame-ancestors 'none'`, so nothing may frame it at all.
   */
  app.get<{ Params: { token: string } }>('/embed/:token', async (request, reply) => {
    const resolution = await manager.resolveEmbed(request.params.token);
    const ancestors = resolution.frameAncestors;
    const policy = ancestors ?? "frame-ancestors 'none'";
    reply
      .code(resolution.status === 'active' ? 200 : resolution.status === 'not_found' ? 404 : 410)
      .header('content-type', 'text/html; charset=utf-8')
      .header('cache-control', 'no-store')
      .header(
        'content-security-policy',
        `${policy}; default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'`,
      )
      // X-Frame-Options is deliberately absent here: it cannot express a list,
      // and DENY beside a permissive frame-ancestors would block the embed itself.
      .removeHeader('x-frame-options')
      .header('x-robots-tag', 'noindex, nofollow');
    return reply.send(embedDocument(resolution));
  });
}
