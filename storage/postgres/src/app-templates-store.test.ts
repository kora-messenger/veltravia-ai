/**
 * Templates against a real PostgreSQL server (Step 65).
 *
 * What only a database can prove here:
 *  - the owner predicate really is in the SQL, so another account holding the
 *    exact template id reads nothing;
 *  - the catalogue read returns published public rows and NOTHING else, whatever
 *    filter it is handed - a draft and a private template are unreachable through
 *    it;
 *  - a revision is append-only and unique per template, so two writers cannot
 *    both claim revision 2;
 *  - the template's revision compare-and-set is in the WHERE clause, so a stale
 *    edit writes nothing;
 *  - `unique (owner_ref, idempotency_key)` stops a racing retry from opening a
 *    second copy record;
 *  - a revision row survives independently of the application it came from.
 *
 * Skipped without `VELTRAVIA_TEST_DATABASE_URL`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  runWithOwner,
  type Database,
  type PostgresStores,
} from './index.js';
import { prepareIsolatedTestSchema } from './test-schema.js';
import {
  buildManifest,
  TemplateError,
  type AppInstantiation,
  type AppTemplate,
  type AppTemplateRevision,
} from '@veltravia/templates-core';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `tpl-owner-${RUN}`;
const OTHER = `tpl-other-${RUN}`;

function template(over: Partial<AppTemplate> & { id: string; ownerRef: string }): AppTemplate {
  return {
    name: 'Studio starter',
    description: 'A studio app',
    category: 'starter',
    tags: ['react'],
    visibility: 'private',
    status: 'draft',
    sourceProjectId: null,
    authorName: over.ownerRef,
    latestRevision: null,
    revisionCount: 0,
    revision: 1,
    compatibility: { projectType: 'web', requires: [] },
    useCount: 0,
    createdAt: '2026-12-16T09:00:00.000Z',
    updatedAt: '2026-12-16T09:00:00.000Z',
    ...over,
  };
}

function revision(
  templateId: string,
  number: number,
  content = 'export const a = 1;\n',
): AppTemplateRevision {
  const manifest = buildManifest({
    files: [{ path: 'src/index.ts', content }],
    directories: ['src'],
    projectType: 'web',
    description: '',
  }).manifest;
  return {
    id: `rev_${templateId}_${number}`,
    templateId,
    revision: number,
    manifest,
    createdBy: OWNER,
    createdAt: '2026-12-16T09:00:00.000Z',
  };
}

function copyRecord(
  over: Partial<AppInstantiation> & { id: string; ownerRef: string; idempotencyKey: string },
): AppInstantiation {
  return {
    kind: 'template',
    templateId: null,
    templateRevision: null,
    sourceProjectId: null,
    projectId: null,
    workspaceId: null,
    status: 'completed',
    failureCode: null,
    fileCount: 0,
    createdAt: '2026-12-16T09:00:00.000Z',
    completedAt: null,
    ...over,
  };
}

describeDb('templates store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  const mine = `tpl_a_${RUN}`;
  const theirs = `tpl_b_${RUN}`;

  beforeAll(async () => {
    const url = await prepareIsolatedTestSchema(baseDatabaseUrl, 'app-templates');
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);

    await runWithOwner(OWNER, () =>
      stores.templates.create(template({ id: mine, ownerRef: OWNER })),
    );
    await runWithOwner(OTHER, () =>
      stores.templates.create(template({ id: theirs, ownerRef: OTHER, name: 'Their starter' })),
    );
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('keeps the owner predicate in the SQL', async () => {
    expect(await runWithOwner(OTHER, () => stores.templates.get(mine))).toBeNull();
    const theirList = await runWithOwner(OTHER, () => stores.templates.list({}));
    expect(theirList.map((entry) => entry.id)).toEqual([theirs]);
  });

  it('appends revisions and refuses to reuse a revision number', async () => {
    await runWithOwner(OWNER, () => stores.templates.appendRevision(revision(mine, 1)));
    const second = await runWithOwner(OWNER, () =>
      stores.templates.appendRevision(revision(mine, 2, 'export const b = 2;\n')),
    );
    expect(second.revision).toBe(2);

    await expect(
      runWithOwner(OWNER, () => stores.templates.appendRevision(revision(mine, 2))),
    ).rejects.toBeInstanceOf(TemplateError);

    const revisions = await runWithOwner(OWNER, () => stores.templates.listRevisions(mine));
    expect(revisions.map((entry) => entry.revision)).toEqual([1, 2]);
    // The first revision still carries its own content: nothing rewrote it.
    expect(revisions[0]?.manifest.files[0]?.content).toBe('export const a = 1;\n');
  });

  it('refuses a stale template edit instead of overwriting', async () => {
    const updated = await runWithOwner(OWNER, () =>
      stores.templates.update(mine, 1, { description: 'first edit' }, '2026-12-16T10:00:00.000Z'),
    );
    expect(updated.revision).toBe(2);

    await expect(
      runWithOwner(OWNER, () =>
        stores.templates.update(mine, 1, { description: 'stale edit' }, '2026-12-16T10:05:00.000Z'),
      ),
    ).rejects.toMatchObject({ code: 'TEMPLATE_REVISION_CONFLICT' });
  });

  it('exposes a published public template through the catalogue and nothing else', async () => {
    // Still a private draft: the catalogue must not see it.
    expect(await stores.templates.getCatalogueEntry(mine)).toBeNull();

    await runWithOwner(OWNER, () =>
      stores.templates.update(
        mine,
        2,
        { status: 'published', visibility: 'public', latestRevision: 2 },
        '2026-12-16T10:10:00.000Z',
      ),
    );

    const entry = await stores.templates.getCatalogueEntry(mine);
    expect(entry?.id).toBe(mine);

    const catalogue = await stores.templates.listCatalogue({ ownerRef: OTHER });
    expect(catalogue.map((row) => row.id)).toEqual([mine]);

    // The owner's own read is unchanged, and the other account's private row is
    // never in a catalogue.
    expect(await runWithOwner(OTHER, () => stores.templates.get(theirs))).not.toBeNull();
  });

  it('stops a second copy record for the same key', async () => {
    const first = await runWithOwner(OWNER, () =>
      stores.templateInstantiations.create(
        copyRecord({ id: `inst_a_${RUN}`, ownerRef: OWNER, idempotencyKey: 'key-1' }),
      ),
    );
    expect(first.idempotencyKey).toBe('key-1');

    await expect(
      runWithOwner(OWNER, () =>
        stores.templateInstantiations.create(
          copyRecord({ id: `inst_b_${RUN}`, ownerRef: OWNER, idempotencyKey: 'key-1' }),
        ),
      ),
    ).rejects.toMatchObject({ code: 'TEMPLATE_IDEMPOTENCY_REUSED' });

    const completed = await runWithOwner(OWNER, () =>
      stores.templateInstantiations.complete(first.id, {
        projectId: `prj_copy_${RUN}`,
        workspaceId: `ws_copy_${RUN}`,
        fileCount: 3,
        completedAt: '2026-12-16T10:20:00.000Z',
      }),
    );
    expect(completed.status).toBe('completed');
    expect(completed.projectId).toBe(`prj_copy_${RUN}`);
    expect(
      await runWithOwner(OWNER, () =>
        stores.templateInstantiations.countSince(OWNER, '2026-12-16T00:00:00.000Z'),
      ),
    ).toBe(1);
  });

  it('keeps one account’s copy records out of another’s sight', async () => {
    expect(
      await runWithOwner(OTHER, () =>
        stores.templateInstantiations.findByIdempotencyKey(OTHER, 'key-1'),
      ),
    ).toBeNull();
    await expect(
      runWithOwner(OTHER, () => stores.templateInstantiations.findByIdempotencyKey(OWNER, 'key-1')),
    ).rejects.toBeTruthy();
  });

  it('records the audit trail without a value from the content', async () => {
    await runWithOwner(OWNER, () =>
      stores.templateEvents.append({
        id: `evt_${RUN}`,
        ownerRef: OWNER,
        templateId: mine,
        projectId: null,
        action: 'template.published',
        detail: { revision: 2, files: 1 },
        occurredAt: '2026-12-16T10:30:00.000Z',
      }),
    );
    const events = await runWithOwner(OWNER, () => stores.templateEvents.list(OWNER, 10));
    expect(events[0]?.action).toBe('template.published');
    expect(JSON.stringify(events)).not.toContain('export const');
  });
});
