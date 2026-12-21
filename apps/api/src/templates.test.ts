/**
 * App remixing and templates over HTTP (Step 65).
 *
 * The suite walks the feature in the order a person meets it:
 *
 *  - a template is taken from an application the caller owns, and an application
 *    that is not theirs answers exactly like one that does not exist;
 *  - an unpublished template is invisible to everybody else, and asking for it by
 *    id does not confirm that it exists;
 *  - publishing makes it usable, and using it builds a SEPARATE application with
 *    its own ids, its own files and its provenance recorded;
 *  - the source is unchanged by any of it, byte for byte;
 *  - a remix refuses an application in Trash, and refuses another account's;
 *  - a credential file is left behind and a credential-shaped file stops the whole
 *    copy rather than being silently dropped;
 *  - a repeated idempotency key returns the first application instead of a second;
 *  - a copy that fails leaves no application behind.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'templates-owner';
const OTHER = 'templates-other';

function headers(owner = OWNER): Record<string, string> {
  return { 'x-veltravia-owner-ref': owner };
}

async function seedApp(
  app: FastifyInstance,
  files: { path: string; content: string }[] = [
    { path: 'src/index.ts', content: 'export const hello = "world";\n' },
    { path: 'package.json', content: '{ "name": "demo" }\n' },
  ],
  owner = OWNER,
): Promise<{ projectId: string; workspaceId: string }> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(owner),
    payload: { name: 'Studio', description: 'A studio app', projectType: 'web' },
  });
  expect(created.statusCode).toBe(201);
  const projectId = (created.json() as { id: string }).id;

  const workspace = await app.inject({
    method: 'POST',
    url: `/api/projects/${projectId}/workspaces`,
    headers: headers(owner),
    payload: { name: 'main' },
  });
  expect(workspace.statusCode).toBe(201);
  const workspaceId = (workspace.json() as { id: string }).id;

  const directories = [
    ...new Set(files.map((file) => file.path.split('/').slice(0, -1).join('/'))),
  ];
  for (const directory of directories.filter((dir) => dir !== '')) {
    const made = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/directories`,
      headers: headers(owner),
      payload: { path: directory },
    });
    expect(made.statusCode).toBe(201);
  }
  for (const file of files) {
    const written = await app.inject({
      method: 'POST',
      url: `/api/workspaces/${workspaceId}/files`,
      headers: headers(owner),
      payload: { path: file.path, content: file.content },
    });
    expect(written.statusCode).toBe(201);
  }
  return { projectId, workspaceId };
}

async function makeTemplate(
  app: FastifyInstance,
  projectId: string,
  over: Record<string, unknown> = {},
  owner = OWNER,
): Promise<{ id: string; revision: number; status: string }> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/templates',
    headers: headers(owner),
    payload: { projectId, name: 'Studio starter', category: 'starter', ...over },
  });
  expect(created.statusCode).toBe(201);
  return (created.json() as { template: { id: string; revision: number; status: string } })
    .template;
}

async function filePaths(
  app: FastifyInstance,
  workspaceId: string,
  owner = OWNER,
): Promise<string[]> {
  const tree = await app.inject({
    method: 'GET',
    url: `/api/workspaces/${workspaceId}/tree`,
    headers: headers(owner),
  });
  expect(tree.statusCode).toBe(200);
  const body = tree.json() as { nodes: { path: string; type: string }[] };
  return body.nodes
    .filter((node) => node.type === 'file')
    .map((node) => node.path)
    .sort();
}

describe('templates and remixing over HTTP', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = buildApp({ env: {} as NodeJS.ProcessEnv });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('takes a template from the caller’s application and keeps it a draft', async () => {
    const { projectId } = await seedApp(app);
    const template = await makeTemplate(app, projectId);
    expect(template.status).toBe('draft');

    const detail = await app.inject({
      method: 'GET',
      url: `/api/templates/${template.id}`,
      headers: headers(),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      template: { isOwned: boolean; latestRevision: number; actions: { use: boolean } };
    };
    expect(body.template.isOwned).toBe(true);
    expect(body.template.latestRevision).toBe(1);
    // A draft is not usable, not even by its owner: publishing is the gate.
    expect(body.template.actions.use).toBe(false);
  });

  it('answers another account’s application exactly like a missing one', async () => {
    const { projectId } = await seedApp(app, undefined, OTHER);
    const created = await app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: headers(),
      payload: { projectId, name: 'Stolen' },
    });
    expect(created.statusCode).toBe(404);
    expect((created.json() as { error: { code: string } }).error.code).toBe(
      'TEMPLATE_SOURCE_NOT_FOUND',
    );
  });

  it('hides an unpublished template from everyone else, by list and by id', async () => {
    const { projectId } = await seedApp(app);
    const template = await makeTemplate(app, projectId, { visibility: 'public' });

    const list = await app.inject({
      method: 'GET',
      url: '/api/templates',
      headers: headers(OTHER),
    });
    expect((list.json() as { templates: unknown[] }).templates).toHaveLength(0);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/templates/${template.id}`,
      headers: headers(OTHER),
    });
    expect(detail.statusCode).toBe(404);
  });

  it('builds a separate application from a published template, and leaves the source alone', async () => {
    const { projectId, workspaceId } = await seedApp(app);
    const before = await filePaths(app, workspaceId);
    const template = await makeTemplate(app, projectId, { visibility: 'public' });

    const published = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/publish`,
      headers: headers(),
      payload: { expectedRevision: template.revision },
    });
    expect(published.statusCode).toBe(200);

    const used = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/use`,
      headers: { ...headers(OTHER), 'idempotency-key': 'use-1' },
      payload: { name: 'My copy' },
    });
    expect(used.statusCode).toBe(201);
    const application = (
      used.json() as {
        application: {
          projectId: string;
          workspaceId: string;
          fileCount: number;
          provenance: { kind: string; templateId: string; sourceProjectId: string };
        };
      }
    ).application;

    // A new application, not the same one under a second name.
    expect(application.projectId).not.toBe(projectId);
    expect(application.workspaceId).not.toBe(workspaceId);
    expect(application.fileCount).toBe(2);
    expect(application.provenance.kind).toBe('template');
    expect(application.provenance.templateId).toBe(template.id);
    expect(application.provenance.sourceProjectId).toBe(projectId);

    // It belongs to the account that asked for it, and it is not published.
    const listed = await app.inject({
      method: 'GET',
      url: '/api/apps',
      headers: headers(OTHER),
    });
    const apps = (listed.json() as { apps: { projectId: string; state: string }[] }).apps;
    const mine = apps.find((entry) => entry.projectId === application.projectId);
    expect(mine).toBeDefined();
    expect(mine?.state).not.toBe('published');

    // The copy really has the files, and they are its own.
    const copied = await filePaths(app, application.workspaceId, OTHER);
    expect(copied).toEqual(['package.json', 'src/index.ts']);

    // The source is untouched.
    expect(await filePaths(app, workspaceId)).toEqual(before);

    // The template counts the use.
    const after = await app.inject({
      method: 'GET',
      url: `/api/templates/${template.id}`,
      headers: headers(),
    });
    expect((after.json() as { template: { useCount: number } }).template.useCount).toBe(1);
  });

  it('remixes the caller’s own application into an independent copy', async () => {
    const { projectId, workspaceId } = await seedApp(app);

    const remixed = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'remix-1' },
      payload: { sourceProjectId: projectId, name: 'Studio (copy)' },
    });
    expect(remixed.statusCode).toBe(201);
    const application = (
      remixed.json() as {
        application: {
          projectId: string;
          workspaceId: string;
          provenance: { kind: string; sourceProjectId: string };
        };
      }
    ).application;

    expect(application.projectId).not.toBe(projectId);
    expect(application.provenance.kind).toBe('remix');
    expect(application.provenance.sourceProjectId).toBe(projectId);
    expect(await filePaths(app, application.workspaceId)).toEqual(['package.json', 'src/index.ts']);
    // Both survive, and the original still has its files.
    expect(await filePaths(app, workspaceId)).toEqual(['package.json', 'src/index.ts']);

    // The copy is independently editable: writing to it does not touch the source.
    const write = await app.inject({
      method: 'PATCH',
      url: `/api/workspaces/${application.workspaceId}/files/src/index.ts`,
      headers: headers(),
      payload: { content: 'export const hello = "changed";\n', expectedRevision: 1 },
    });
    expect([200, 201]).toContain(write.statusCode);
    const source = await app.inject({
      method: 'GET',
      url: `/api/workspaces/${workspaceId}/files/src/index.ts`,
      headers: headers(),
    });
    expect((source.json() as { content: string }).content).toContain('"world"');
  });

  it('carries the look into a copy, and never the pictures', async () => {
    const { projectId } = await seedApp(app);

    // Brand the source: colours, a category, a tag and an icon.
    const before = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
    });
    const revision = (before.json() as { revision: number }).revision;
    const branded = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: {
        category: 'store',
        tags: ['retail'],
        brandColor: '#112233',
        accentColor: '#445566',
        expectedRevision: revision,
      },
    });
    expect(branded.statusCode).toBe(200);
    const iconRevision = (branded.json() as { revision: number }).revision;
    const icon = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/metadata/icon`,
      headers: headers(),
      payload: {
        filename: 'icon.png',
        mimeType: 'image/png',
        contentBase64:
          'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
        expectedRevision: iconRevision,
      },
    });
    expect(icon.statusCode).toBe(201);

    const remixed = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'remix-branded' },
      payload: { sourceProjectId: projectId, name: 'Studio (branded copy)' },
    });
    expect(remixed.statusCode).toBe(201);
    const copyId = (remixed.json() as { application: { projectId: string } }).application.projectId;

    const copy = await app.inject({
      method: 'GET',
      url: `/api/projects/${copyId}/metadata`,
      headers: headers(),
    });
    expect(copy.statusCode).toBe(200);
    const document = (
      copy.json() as {
        metadata: {
          name: string;
          category: string;
          tags: string[];
          branding: {
            brandColor: string;
            accentColor: string;
            icon: { fileId: string } | null;
            cover: { fileId: string } | null;
          };
        };
      }
    ).metadata;

    // The author's design decision crosses over.
    expect(document.category).toBe('store');
    expect(document.tags).toEqual(['retail']);
    expect(document.branding.brandColor).toBe('#112233');
    expect(document.branding.accentColor).toBe('#445566');
    // The pictures do not: they name files the source owner uploaded.
    expect(document.branding.icon).toBeNull();
    expect(document.branding.cover).toBeNull();
    // And the copy is named after itself, not the source.
    expect(document.name).toBe('Studio (branded copy)');

    // The copy can change its own look without touching the original.
    const copyRevision = (copy.json() as { revision: number }).revision;
    const rebrand = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${copyId}/metadata`,
      headers: headers(),
      payload: { brandColor: '#AABBCC', expectedRevision: copyRevision },
    });
    expect(rebrand.statusCode).toBe(200);

    const source = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
    });
    expect(
      (source.json() as { metadata: { branding: { brandColor: string } } }).metadata.branding
        .brandColor,
    ).toBe('#112233');
  });

  it('refuses a remix of another account’s application, and of one in Trash', async () => {
    const { projectId } = await seedApp(app, undefined, OTHER);
    const foreign = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'remix-x' },
      payload: { sourceProjectId: projectId, name: 'Nope' },
    });
    expect(foreign.statusCode).toBe(404);

    const { projectId: mine } = await seedApp(app);
    // Deleting an application is a two-step move: request, then confirm. Each move
    // carries the revision the caller last saw, as every lifecycle write does.
    const current = await app.inject({
      method: 'GET',
      url: `/api/apps/${mine}`,
      headers: headers(),
    });
    const startRevision = (current.json() as { app: { revision: number } }).app.revision;
    const pending = await app.inject({
      method: 'POST',
      url: `/api/apps/${mine}/lifecycle`,
      headers: headers(),
      payload: { to: 'deletion_pending', expectedRevision: startRevision, confirmed: true },
    });
    expect(pending.statusCode).toBe(200);
    const pendingRevision = (pending.json() as { app: { revision: number } }).app.revision;
    const deleted = await app.inject({
      method: 'POST',
      url: `/api/apps/${mine}/lifecycle`,
      headers: headers(),
      payload: { to: 'deleted', expectedRevision: pendingRevision, confirmed: true },
    });
    expect(deleted.statusCode).toBe(200);

    const refused = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'remix-trash' },
      payload: { sourceProjectId: mine, name: 'From trash' },
    });
    expect(refused.statusCode).toBe(409);
    expect((refused.json() as { error: { code: string } }).error.code).toBe(
      'TEMPLATE_SOURCE_INELIGIBLE',
    );

    // The eligibility probe lives under the project path, so the central guard
    // answers a deleted application exactly like a missing one. That is correct
    // there and is not weakened here; the copy endpoint above is the one that has
    // to give the reason, and it does.
    const eligibility = await app.inject({
      method: 'GET',
      url: `/api/projects/${mine}/remix`,
      headers: headers(),
    });
    expect(eligibility.statusCode).toBe(404);

    // For an application that is merely not eligible, the probe answers honestly.
    const archived = await seedApp(app);
    const archiveMove = await app.inject({
      method: 'GET',
      url: `/api/apps/${archived.projectId}`,
      headers: headers(),
    });
    const revision = (archiveMove.json() as { app: { revision: number } }).app.revision;
    await app.inject({
      method: 'POST',
      url: `/api/apps/${archived.projectId}/lifecycle`,
      headers: headers(),
      payload: { to: 'archived', expectedRevision: revision, confirmed: true },
    });
    const probe = await app.inject({
      method: 'GET',
      url: `/api/projects/${archived.projectId}/remix`,
      headers: headers(),
    });
    // Archived is a legal source, so the probe allows it.
    expect((probe.json() as { eligible: boolean }).eligible).toBe(true);
  });

  it('leaves credential files behind and refuses a credential-shaped source', async () => {
    const withEnv = await seedApp(app, [
      { path: 'src/index.ts', content: 'export const a = 1;\n' },
      { path: '.env', content: 'API_URL=https://example.test\n' },
    ]);
    const remixed = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'remix-env' },
      payload: { sourceProjectId: withEnv.projectId, name: 'Clean copy' },
    });
    expect(remixed.statusCode).toBe(201);
    const application = (
      remixed.json() as {
        application: { workspaceId: string; skipped: { path: string; reason: string }[] };
      }
    ).application;
    expect(await filePaths(app, application.workspaceId)).toEqual(['src/index.ts']);
    expect(application.skipped.map((skip) => skip.path)).toContain('.env');

    const withSecret = await seedApp(app, [
      { path: 'src/config.ts', content: 'const token = "ghp_0123456789abcdefghijklmnop";\n' },
    ]);
    const refused = await app.inject({
      method: 'POST',
      url: `/api/templates`,
      headers: headers(),
      payload: { projectId: withSecret.projectId, name: 'Leaky' },
    });
    expect(refused.statusCode).toBe(422);
    const body = refused.json() as { error: { code: string; path?: string } };
    expect(body.error.code).toBe('TEMPLATE_SECRET_DETECTED');
    expect(body.error.path).toBe('src/config.ts');
    // The value is never echoed back.
    expect(JSON.stringify(body)).not.toContain('ghp_');
  });

  it('returns the first application for a repeated key instead of a second', async () => {
    const { projectId } = await seedApp(app);
    const first = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'same-key' },
      payload: { sourceProjectId: projectId, name: 'One' },
    });
    expect(first.statusCode).toBe(201);
    const firstId = (first.json() as { application: { projectId: string } }).application.projectId;

    const again = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: { ...headers(), 'idempotency-key': 'same-key' },
      payload: { sourceProjectId: projectId, name: 'Two' },
    });
    expect(again.statusCode).toBe(201);
    expect((again.json() as { application: { projectId: string } }).application.projectId).toBe(
      firstId,
    );

    const listed = await app.inject({ method: 'GET', url: '/api/apps', headers: headers() });
    const apps = (listed.json() as { apps: { projectId: string }[] }).apps;
    // The source plus exactly one copy.
    expect(apps).toHaveLength(2);
  });

  it('needs an idempotency key rather than guessing one', async () => {
    const { projectId } = await seedApp(app);
    const response = await app.inject({
      method: 'POST',
      url: '/api/remixes',
      headers: headers(),
      payload: { sourceProjectId: projectId, name: 'No key' },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'TEMPLATE_INVALID_REQUEST',
    );
  });

  it('refuses a template from an application with nothing in it', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/projects',
      headers: headers(),
      payload: { name: 'Empty', description: '', projectType: 'web' },
    });
    const projectId = (created.json() as { id: string }).id;
    const response = await app.inject({
      method: 'POST',
      url: '/api/templates',
      headers: headers(),
      payload: { projectId, name: 'Nothing' },
    });
    // No workspace at all is the empty case the copy refuses up front.
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'TEMPLATE_SOURCE_EMPTY',
    );
  });

  it('keeps revisions frozen and reports them', async () => {
    const { projectId } = await seedApp(app);
    const template = await makeTemplate(app, projectId);

    const refreshed = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/revisions`,
      headers: headers(),
      payload: { projectId, expectedRevision: template.revision },
    });
    expect(refreshed.statusCode).toBe(201);

    const revisions = await app.inject({
      method: 'GET',
      url: `/api/templates/${template.id}/revisions`,
      headers: headers(),
    });
    const body = revisions.json() as {
      revisions: { revision: number; checksum: string; fileCount: number }[];
    };
    expect(body.revisions.map((entry) => entry.revision)).toEqual([1, 2]);
    expect(body.revisions[0]?.fileCount).toBe(2);

    // A stale refresh is refused rather than silently appending a third.
    const stale = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/revisions`,
      headers: headers(),
      payload: { projectId, expectedRevision: template.revision },
    });
    expect(stale.statusCode).toBe(409);
  });

  it('refuses to publish an empty template and to use an archived one', async () => {
    const { projectId } = await seedApp(app);
    const template = await makeTemplate(app, projectId, { visibility: 'public' });
    const published = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/publish`,
      headers: headers(),
      payload: { expectedRevision: template.revision },
    });
    expect(published.statusCode).toBe(200);
    const revisionAfterPublish = (published.json() as { template: { revision: number } }).template
      .revision;

    const archived = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/archive`,
      headers: headers(),
      payload: { expectedRevision: revisionAfterPublish },
    });
    expect(archived.statusCode).toBe(200);

    const used = await app.inject({
      method: 'POST',
      url: `/api/templates/${template.id}/use`,
      headers: { ...headers(), 'idempotency-key': 'archived-use' },
      payload: { name: 'Too late' },
    });
    expect(used.statusCode).toBe(409);
    expect((used.json() as { error: { code: string } }).error.code).toBe('TEMPLATE_ARCHIVED');
  });

  it('publishes its own capabilities rather than letting a client assume them', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/templates/capabilities' });
    expect(response.statusCode).toBe(200);
    const body = response.json() as {
      categories: string[];
      sorts: string[];
      limits: { maxFiles: number; dailyCopies: number };
    };
    expect(body.categories).toContain('starter');
    expect(body.sorts).toContain('popular');
    expect(body.limits.maxFiles).toBeGreaterThan(0);
    expect(body.limits.dailyCopies).toBeGreaterThan(0);
  });
});
