/**
 * App metadata and branding over HTTP (Step 66).
 *
 * The suite walks it in the order a person meets it: read the settings, change
 * the words, upload a picture, reset the look. Around that, the rules that make
 * it safe:
 *
 *  - another account's application answers exactly like one that does not exist,
 *    on every route, including the picture upload;
 *  - a stale revision is refused with 409 and the record is untouched;
 *  - a failed write leaves neither a half-updated project nor an audit row;
 *  - unsafe text, an oversized picture and a non-image are refused with a reason
 *    that names the field;
 *  - the icon is a file the caller uploaded, and the picture route is the file
 *    route, so an unowned file cannot be borrowed into an application;
 *  - a copy inherits the colours, category and tags, and never an asset.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'metadata-owner';
const OTHER = 'metadata-other';

function headers(owner = OWNER): Record<string, string> {
  return { 'x-veltravia-owner-ref': owner };
}

/** A 1x1 PNG. Real bytes, so the file service sniffs a real image. */
const PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

async function seedApp(app: FastifyInstance, owner = OWNER): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(owner),
    payload: { name: 'Studio', description: 'A studio app', projectType: 'web' },
  });
  expect(created.statusCode).toBe(201);
  return (created.json() as { id: string }).id;
}

async function read(app: FastifyInstance, projectId: string, owner = OWNER) {
  const response = await app.inject({
    method: 'GET',
    url: `/api/projects/${projectId}/metadata`,
    headers: headers(owner),
  });
  expect(response.statusCode).toBe(200);
  return response.json() as {
    projectId: string;
    revision: number;
    metadata: {
      name: string;
      shortDescription: string;
      fullDescription: string;
      category: string;
      tags: string[];
      visibility: string;
      brandColor: string;
      accentColor: string;
      icon: { fileId: string; contentType: string; bytes: number } | null;
      cover: { fileId: string } | null;
      branding: {
        brandColor: string;
        accentColor: string;
        icon: { fileId: string } | null;
        cover: { fileId: string } | null;
      };
    };
    assets: { iconUrl: string | null; coverUrl: string | null };
  };
}

describe('app metadata and branding', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('reads an application that has never been branded with safe defaults', async () => {
    const projectId = await seedApp(app);
    const view = await read(app, projectId);
    expect(view.projectId).toBe(projectId);
    expect(view.metadata.name).toBe('Studio');
    expect(view.metadata.shortDescription).toBe('A studio app');
    expect(view.metadata.category).toBe('other');
    expect(view.metadata.visibility).toBe('private');
    expect(view.metadata.tags).toEqual([]);
    expect(view.metadata.branding.brandColor).toBe('#3950E6');
    expect(view.metadata.branding.accentColor).toBe('#FF773C');
    expect(view.metadata.branding.icon).toBeNull();
    expect(view.assets.iconUrl).toBeNull();
  });

  it('saves the words, and the project row follows so a card agrees', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: {
        name: 'Studio Two',
        shortDescription: 'The second studio',
        fullDescription: 'A longer description of what this application is for.',
        category: 'dashboard',
        tags: ['internal', 'reporting'],
        visibility: 'public',
        brandColor: '#112233',
        accentColor: '#445566',
        expectedRevision: before.revision,
      },
    });
    expect(saved.statusCode).toBe(200);
    const view = saved.json() as Awaited<ReturnType<typeof read>>;
    expect(view.metadata.name).toBe('Studio Two');
    expect(view.metadata.category).toBe('dashboard');
    expect(view.metadata.tags).toEqual(['internal', 'reporting']);
    expect(view.metadata.branding.brandColor).toBe('#112233');

    // The project row is the truth a listing reads: it must have moved too.
    const project = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}`,
      headers: headers(),
    });
    const row = project.json() as {
      name: string;
      revision: number;
      metadata: Record<string, unknown>;
    };
    expect(row.name).toBe('Studio Two');
    expect(row.revision).toBe(before.revision + 1);

    // And it survives a reload of the settings screen.
    const again = await read(app, projectId);
    expect(again.metadata.name).toBe('Studio Two');
    expect(again.metadata.fullDescription).toContain('longer description');
  });

  it('refuses another account on every route, exactly like a missing application', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const attempts = [
      { method: 'GET' as const, url: `/api/projects/${projectId}/metadata` },
      {
        method: 'PATCH' as const,
        url: `/api/projects/${projectId}/metadata`,
        payload: { name: 'Hijacked', expectedRevision: before.revision },
      },
      {
        method: 'POST' as const,
        url: `/api/projects/${projectId}/metadata/icon`,
        payload: {
          contentBase64: PNG_BASE64,
          mimeType: 'image/png',
          expectedRevision: before.revision,
        },
      },
      {
        method: 'DELETE' as const,
        url: `/api/projects/${projectId}/metadata/icon?expectedRevision=1`,
      },
      {
        method: 'POST' as const,
        url: `/api/projects/${projectId}/metadata/reset-branding`,
        payload: { expectedRevision: before.revision },
      },
      { method: 'GET' as const, url: `/api/projects/${projectId}/metadata/history` },
    ];

    for (const attempt of attempts) {
      const response = await app.inject({ ...attempt, headers: headers(OTHER) });
      // The platform's project guard answers before this route does: a project
      // that belongs to someone else is not found, which is the same answer as a
      // project that does not exist.
      expect(response.statusCode).toBe(404);
      expect(JSON.stringify(response.json())).not.toContain('Hijacked');
    }

    // A made-up id answers identically, so a 400 cannot confirm an id is real.
    const madeUp = await app.inject({
      method: 'GET',
      url: '/api/projects/prj_does_not_exist/metadata',
      headers: headers(OTHER),
    });
    expect(madeUp.statusCode).toBe(404);

    // Nothing changed.
    const after = await read(app, projectId);
    expect(after.metadata.name).toBe('Studio');
  });

  it('refuses a stale revision and leaves the record untouched', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const first = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: { shortDescription: 'First writer', expectedRevision: before.revision },
    });
    expect(first.statusCode).toBe(200);

    const stale = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: { shortDescription: 'Second writer', expectedRevision: before.revision },
    });
    expect(stale.statusCode).toBe(409);
    expect((stale.json() as { error: { code: string } }).error.code).toBe(
      'METADATA_REVISION_CONFLICT',
    );

    const after = await read(app, projectId);
    expect(after.metadata.shortDescription).toBe('First writer');
  });

  it('refuses unsafe text and names the field, without storing anything', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const cases: [Record<string, unknown>, RegExp][] = [
      [{ fullDescription: '<script>alert(1)</script>' }, /plain text, not markup/],
      [{ name: 'a'.repeat(81) }, /at most 80 characters/],
      [{ category: 'spaceship' }, /category must be/],
      [{ brandColor: 'chartreuse' }, /hex colour/],
      [{ brandColor: '#FFFFFF' }, /too light/],
      [{ tags: Array.from({ length: 9 }, (_, i) => `t${i}`) }, /at most 8/],
      [{ shortDescription: 'api_key: sk_live_abcdef1234567890' }, /credential/],
    ];

    for (const [payload, message] of cases) {
      const response = await app.inject({
        method: 'PATCH',
        url: `/api/projects/${projectId}/metadata`,
        headers: headers(),
        payload: { ...payload, expectedRevision: before.revision },
      });
      expect(response.statusCode).toBeGreaterThanOrEqual(400);
      expect((response.json() as { error: { message: string } }).error.message).toMatch(message);
    }

    const after = await read(app, projectId);
    expect(after.metadata.name).toBe('Studio');
    expect(after.revision).toBe(before.revision);
  });

  it('uploads an icon, serves it from the file route, and clears it', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const uploaded = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/metadata/icon`,
      headers: headers(),
      payload: {
        filename: 'icon.png',
        mimeType: 'image/png',
        contentBase64: PNG_BASE64,
        expectedRevision: before.revision,
      },
    });
    expect(uploaded.statusCode).toBe(201);
    const view = uploaded.json() as Awaited<ReturnType<typeof read>>;
    expect(view.metadata.branding.icon?.contentType).toBe('image/png');
    expect(view.assets.iconUrl).toBe(`/api/projects/${projectId}/metadata/icon`);

    // The reference is a real file the owner can fetch.
    const image = await app.inject({
      method: 'GET',
      url: view.assets.iconUrl ?? '',
      headers: headers(),
    });
    expect(image.statusCode).toBe(200);
    expect(image.headers['content-type']).toBe('image/png');
    expect(image.headers['cache-control']).toContain('no-store');

    const cleared = await app.inject({
      method: 'DELETE',
      url: `/api/projects/${projectId}/metadata/icon`,
      headers: headers(),
      payload: { expectedRevision: view.revision },
    });
    expect(cleared.statusCode).toBe(200);
    const after = cleared.json() as Awaited<ReturnType<typeof read>>;
    expect(after.metadata.branding.icon).toBeNull();
    expect(after.assets.iconUrl).toBeNull();
  });

  it('refuses a picture that is not an image, and one that is too large', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const notAnImage = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/metadata/icon`,
      headers: headers(),
      payload: {
        filename: 'notes.txt',
        mimeType: 'image/png',
        contentBase64: Buffer.from('this is not a picture').toString('base64'),
        expectedRevision: before.revision,
      },
    });
    expect(notAnImage.statusCode).toBeGreaterThanOrEqual(400);

    const tooLarge = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/metadata/cover`,
      headers: headers(),
      payload: {
        filename: 'huge.png',
        mimeType: 'image/png',
        contentBase64: Buffer.alloc(5 * 1024 * 1024 + 1, 7).toString('base64'),
        expectedRevision: before.revision,
      },
    });
    expect(tooLarge.statusCode).toBe(413);

    const after = await read(app, projectId);
    expect(after.metadata.branding.icon).toBeNull();
    expect(after.revision).toBe(before.revision);
  });

  it('resets the look but keeps the words', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const branded = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: {
        shortDescription: 'Kept through a reset',
        category: 'store',
        tags: ['kept'],
        brandColor: '#112233',
        accentColor: '#445566',
        expectedRevision: before.revision,
      },
    });
    expect(branded.statusCode).toBe(200);
    const mid = branded.json() as Awaited<ReturnType<typeof read>>;

    const reset = await app.inject({
      method: 'POST',
      url: `/api/projects/${projectId}/metadata/reset-branding`,
      headers: headers(),
      payload: { expectedRevision: mid.revision },
    });
    expect(reset.statusCode).toBe(200);
    const after = reset.json() as Awaited<ReturnType<typeof read>>;
    expect(after.metadata.branding.brandColor).toBe('#3950E6');
    expect(after.metadata.branding.accentColor).toBe('#FF773C');
    expect(after.metadata.shortDescription).toBe('Kept through a reset');
    expect(after.metadata.category).toBe('store');
    expect(after.metadata.tags).toEqual(['kept']);
  });

  it('records what changed in the audit trail, and never the values', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const saved = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: {
        shortDescription: 'A secret plan for launch',
        brandColor: '#112233',
        expectedRevision: before.revision,
      },
    });
    expect(saved.statusCode).toBe(200);

    const history = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/metadata/history`,
      headers: headers(),
    });
    expect(history.statusCode).toBe(200);
    const body = history.json() as { events: { action: string; changedFields: string[] }[] };
    expect(body.events).toHaveLength(1);
    expect(body.events[0]?.action).toBe('metadata.updated');
    expect(body.events[0]?.changedFields.sort()).toEqual(['brandColor', 'shortDescription']);
    expect(JSON.stringify(body)).not.toContain('A secret plan for launch');
  });

  it('writes no audit row when nothing actually changed', async () => {
    const projectId = await seedApp(app);
    const before = await read(app, projectId);

    const same = await app.inject({
      method: 'PATCH',
      url: `/api/projects/${projectId}/metadata`,
      headers: headers(),
      payload: { name: 'Studio', expectedRevision: before.revision },
    });
    expect(same.statusCode).toBe(200);

    const history = await app.inject({
      method: 'GET',
      url: `/api/projects/${projectId}/metadata/history`,
      headers: headers(),
    });
    expect((history.json() as { events: unknown[] }).events).toEqual([]);
  });
});
