import { describe, expect, it } from 'vitest';

import { assertSourceEligible, sourceEligibility } from './eligibility.js';
import { TemplateError } from './errors.js';
import { TEMPLATE_LIMITS } from './limits.js';
import { assertManifestUsable, buildManifest, normalizeManifestPath } from './manifest.js';
import { TemplateManager, usableBy, visibleTo } from './manager.js';
import {
  InMemoryInstantiationStore,
  InMemoryTemplateEventStore,
  InMemoryTemplateStore,
} from './store.js';

const OWNER = 'owner-a';
const OTHER = 'owner-b';

function makeManager() {
  return new TemplateManager({
    templates: new InMemoryTemplateStore(),
    instantiations: new InMemoryInstantiationStore(),
    events: new InMemoryTemplateEventStore(),
    now: () => new Date('2026-12-16T09:00:00.000Z'),
  });
}

function manifestOf(files: { path: string; content: string }[]) {
  return buildManifest({
    files,
    directories: ['src'],
    projectType: 'web',
    description: 'a small app',
  }).manifest;
}

async function publishedTemplate(manager: TemplateManager, over: Record<string, unknown> = {}) {
  const template = await manager.create({
    ownerRef: OWNER,
    name: (over.name as string) ?? 'Starter',
    description: 'a starter app',
    category: 'starter',
    tags: ['react'],
    compatibility: { projectType: 'web', requires: [] },
    ...over,
  });
  const withRevision = await manager.addRevision(template.id, {
    ownerRef: OWNER,
    manifest: manifestOf([{ path: 'src/index.ts', content: 'export const a = 1;\n' }]),
    createdBy: OWNER,
  });
  return await manager.publish(withRevision.id, {
    ownerRef: OWNER,
    expectedRevision: withRevision.revision,
  });
}

describe('manifest building', () => {
  it('records files, directories and a checksum', () => {
    const manifest = manifestOf([
      { path: 'src/index.ts', content: 'hello' },
      { path: 'package.json', content: '{}' },
    ]);
    expect(manifest.fileCount).toBe(2);
    expect(manifest.directories).toEqual(['src']);
    expect(manifest.checksum).toMatch(/^sha256:[0-9a-f]{64}$/);
    // Sorted, so two identical trees produce the same checksum whatever order
    // the engine listed them in.
    const again = manifestOf([
      { path: 'package.json', content: '{}' },
      { path: 'src/index.ts', content: 'hello' },
    ]);
    expect(again.checksum).toBe(manifest.checksum);
  });

  it('skips credential files and build output instead of copying them', () => {
    const built = buildManifest({
      files: [
        { path: '.env', content: 'API_URL=https://example.test' },
        { path: 'node_modules/react/index.js', content: 'module.exports = {}' },
        { path: 'src/app.ts', content: 'export const app = 1;' },
      ],
      directories: ['src', 'dist'],
      projectType: 'web',
      description: '',
    });
    expect(built.manifest.files.map((file) => file.path)).toEqual(['src/app.ts']);
    expect(built.manifest.directories).toEqual(['src']);
    expect(built.skipped.map((skip) => skip.path)).toEqual(['.env', 'node_modules/react/index.js']);
    expect(built.skipped[0]?.reason).toContain('credential');
  });

  it('refuses a file that contains what looks like a credential, and never echoes it', () => {
    let caught: unknown;
    try {
      buildManifest({
        files: [
          { path: 'src/config.ts', content: 'const key = "ghp_0123456789abcdefghijklmnop";' },
        ],
        directories: [],
        projectType: 'web',
        description: '',
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(TemplateError);
    const error = caught as TemplateError;
    expect(error.code).toBe('TEMPLATE_SECRET_DETECTED');
    expect(error.status).toBe(422);
    expect(error.details.path).toBe('src/config.ts');
    expect(JSON.stringify(error.toJSON())).not.toContain('ghp_');
  });

  it('refuses traversal, absolute paths and control characters', () => {
    for (const path of ['../escape.ts', '/etc/passwd', 'src/../../x', 'a\\b.ts', 'src/\u0000x']) {
      expect(() => normalizeManifestPath(path)).toThrow(TemplateError);
    }
  });

  it('refuses a manifest larger than the bounds', () => {
    const big = 'x'.repeat(TEMPLATE_LIMITS.maxFileBytes + 1);
    expect(() =>
      buildManifest({
        files: [{ path: 'big.txt', content: big }],
        directories: [],
        projectType: 'web',
        description: '',
      }),
    ).toThrow(/larger than a template may carry/);
  });

  it('re-validates a stored manifest, including its checksum', () => {
    const manifest = manifestOf([{ path: 'a.txt', content: 'one' }]);
    expect(() => assertManifestUsable(manifest)).not.toThrow();

    const tampered = {
      ...manifest,
      files: [{ ...manifest.files[0]!, content: 'two' }],
    };
    expect(() => assertManifestUsable(tampered)).toThrow(/does not match its own hash/);

    const wrongChecksum = { ...manifest, checksum: 'sha256:' + '0'.repeat(64) };
    expect(() => assertManifestUsable(wrongChecksum)).toThrow(/checksum/);
  });

  it('refuses an empty manifest', () => {
    const empty = { ...manifestOf([{ path: 'a.txt', content: 'x' }]), files: [] };
    expect(() => assertManifestUsable(empty as never)).toThrow(/no files/);
  });
});

describe('source eligibility', () => {
  it('allows the working states and the live one', () => {
    for (const state of [
      'draft',
      'active',
      'development',
      'preview',
      'published',
      'archived',
    ] as const) {
      expect(sourceEligibility(state).eligible, state).toBe(true);
    }
  });

  it('refuses Trash, deletion in progress and a suspended application', () => {
    for (const state of [
      'deleted',
      'deletion_pending',
      'suspended',
      'creating',
      'deploying',
    ] as const) {
      const verdict = sourceEligibility(state);
      expect(verdict.eligible, state).toBe(false);
      expect(verdict.reason).not.toBeNull();
    }
    expect(() => assertSourceEligible('deleted', 'p1')).toThrow(/Trash/);
  });

  it('treats an application with no lifecycle row as active', () => {
    expect(sourceEligibility(null).eligible).toBe(true);
  });
});

describe('template visibility and use', () => {
  it('hides another account’s private draft, and says only that it does not exist', async () => {
    const manager = makeManager();
    const template = await publishedTemplate(manager, { visibility: 'private' });

    expect(await manager.get(OTHER, template.id)).toBeNull();
    await expect(manager.resolveForCopy(OTHER, template.id)).rejects.toMatchObject({
      code: 'TEMPLATE_NOT_FOUND',
      status: 404,
    });
    // The owner still sees it.
    expect(await manager.get(OWNER, template.id)).not.toBeNull();
  });

  it('lists a published public template for everyone and a draft for nobody else', async () => {
    const manager = makeManager();
    const shared = await publishedTemplate(manager, { name: 'Shared', visibility: 'public' });
    const draft = await manager.create({
      ownerRef: OWNER,
      name: 'Unpublished',
      visibility: 'public',
      compatibility: { projectType: 'web', requires: [] },
    });

    const forOther = await manager.list(OTHER);
    expect(forOther.entries.map((entry) => entry.id)).toEqual([shared.id]);
    expect(forOther.entries.map((entry) => entry.id)).not.toContain(draft.id);

    const forOwner = await manager.list(OWNER, { includeDrafts: true });
    expect(forOwner.entries.map((entry) => entry.id).sort()).toEqual([shared.id, draft.id].sort());
    // The unpublished one is listed for its owner but not usable.
    const entry = forOwner.entries.find((item) => item.id === draft.id);
    expect(entry?.usable).toBe(false);
    expect(entry?.unusableReason).toContain('publish');
  });

  it('keeps an archived template out of listings but readable by its owner', async () => {
    const manager = makeManager();
    const template = await publishedTemplate(manager, { visibility: 'public' });
    const archived = await manager.archive(template.id, {
      ownerRef: OWNER,
      expectedRevision: template.revision,
    });

    expect(visibleTo(archived, OTHER)).toBe(false);
    expect(visibleTo(archived, OWNER)).toBe(true);
    expect((await manager.list(OTHER)).entries).toHaveLength(0);
    await expect(manager.resolveForCopy(OWNER, template.id)).rejects.toMatchObject({
      code: 'TEMPLATE_ARCHIVED',
    });
  });

  it('refuses a copy of a template that was never published', async () => {
    const manager = makeManager();
    const template = await manager.create({
      ownerRef: OWNER,
      name: 'Draft only',
      visibility: 'public',
      compatibility: { projectType: 'web', requires: [] },
    });
    expect(usableBy(template, OWNER).usable).toBe(false);
    await expect(manager.resolveForCopy(OWNER, template.id)).rejects.toMatchObject({
      code: 'TEMPLATE_NOT_PUBLISHED',
    });
  });
});

describe('template lifecycle', () => {
  it('refuses to publish a template with no content', async () => {
    const manager = makeManager();
    const template = await manager.create({
      ownerRef: OWNER,
      name: 'Empty',
      compatibility: { projectType: 'web', requires: [] },
    });
    await expect(
      manager.publish(template.id, { ownerRef: OWNER, expectedRevision: template.revision }),
    ).rejects.toMatchObject({ code: 'TEMPLATE_PUBLISH_REFUSED' });
  });

  it('freezes a revision: a later revision does not change the earlier one', async () => {
    const manager = makeManager();
    const template = await publishedTemplate(manager);
    const first = await manager.listRevisions(OWNER, template.id);
    expect(first).toHaveLength(1);
    const firstManifest = first[0]!.manifest;

    await manager.addRevision(template.id, {
      ownerRef: OWNER,
      manifest: manifestOf([{ path: 'src/other.ts', content: 'export const b = 2;' }]),
      createdBy: OWNER,
    });

    const after = await manager.listRevisions(OWNER, template.id);
    expect(after).toHaveLength(2);
    // The first revision still describes exactly what it described before.
    expect(after[0]!.manifest.checksum).toBe(firstManifest.checksum);
    expect(after[0]!.manifest.files[0]!.path).toBe('src/index.ts');
  });

  it('refuses a stale update and accepts a fresh one', async () => {
    const manager = makeManager();
    const template = await publishedTemplate(manager);
    const updated = await manager.update(template.id, {
      ownerRef: OWNER,
      expectedRevision: template.revision,
      description: 'now described',
    });
    expect(updated.description).toBe('now described');

    await expect(
      manager.update(template.id, {
        ownerRef: OWNER,
        expectedRevision: template.revision,
        description: 'stale write',
      }),
    ).rejects.toMatchObject({ code: 'TEMPLATE_REVISION_CONFLICT' });
  });

  it('refuses a second template with the same name for the same account', async () => {
    const manager = makeManager();
    await manager.create({
      ownerRef: OWNER,
      name: 'Store front',
      compatibility: { projectType: 'web', requires: [] },
    });
    await expect(
      manager.create({
        ownerRef: OWNER,
        name: 'store front',
        compatibility: { projectType: 'web', requires: [] },
      }),
    ).rejects.toMatchObject({ code: 'TEMPLATE_NAME_TAKEN' });
  });

  it('reports what the caller may do, and nothing more', async () => {
    const manager = makeManager();
    const template = await publishedTemplate(manager, { visibility: 'public' });
    const forOwner = manager.actionsFor(template, OWNER);
    const forOther = manager.actionsFor(template, OTHER);
    expect(forOwner).toMatchObject({ update: true, publish: false, archive: true, use: true });
    expect(forOther).toEqual({
      update: false,
      addRevision: false,
      publish: false,
      unpublish: false,
      archive: false,
      use: true,
    });
  });
});

describe('copy records', () => {
  it('returns the first answer for a repeated key instead of starting a second copy', async () => {
    const manager = makeManager();
    const template = await publishedTemplate(manager);

    const first = await manager.beginCopy({
      ownerRef: OWNER,
      kind: 'template',
      idempotencyKey: 'key-1',
      templateId: template.id,
      templateRevision: 1,
      sourceProjectId: null,
    });
    expect(first.replayed).toBe(false);
    await manager.completeCopy(
      first.record.id,
      { projectId: 'new-project', workspaceId: 'new-workspace', fileCount: 1 },
      { ownerRef: OWNER, templateId: template.id, sourceProjectId: null, kind: 'template' },
    );

    const again = await manager.beginCopy({
      ownerRef: OWNER,
      kind: 'template',
      idempotencyKey: 'key-1',
      templateId: template.id,
      templateRevision: 1,
      sourceProjectId: null,
    });
    expect(again.replayed).toBe(true);
    expect(again.record.projectId).toBe('new-project');
    // One copy, one use.
    expect((await manager.get(OWNER, template.id))?.useCount).toBe(1);
  });

  it('refuses to reuse a key whose copy already failed', async () => {
    const manager = makeManager();
    const first = await manager.beginCopy({
      ownerRef: OWNER,
      kind: 'remix',
      idempotencyKey: 'key-2',
      templateId: null,
      templateRevision: null,
      sourceProjectId: 'source',
    });
    await manager.failCopy(first.record.id, 'TEMPLATE_COPY_FAILED', {
      ownerRef: OWNER,
      templateId: null,
      projectId: 'source',
    });
    await expect(
      manager.beginCopy({
        ownerRef: OWNER,
        kind: 'remix',
        idempotencyKey: 'key-2',
        templateId: null,
        templateRevision: null,
        sourceProjectId: 'source',
      }),
    ).rejects.toMatchObject({ code: 'TEMPLATE_IDEMPOTENCY_REUSED' });
  });

  it('counts a copy against the account that asked for it, not the template’s owner', async () => {
    const manager = makeManager();
    await manager.beginCopy({
      ownerRef: OTHER,
      kind: 'template',
      idempotencyKey: 'key-3',
      templateId: null,
      templateRevision: null,
      sourceProjectId: null,
    });
    expect(await manager.copiesToday(OTHER)).toBe(1);
    expect(await manager.copiesToday(OWNER)).toBe(0);
  });
});
