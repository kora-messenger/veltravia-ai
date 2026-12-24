/**
 * The memory service (Step 78).
 *
 * The behaviours the product promises: an explicit remember is stored and retrievable,
 * an automatic proposal waits for review and is not retrieved, a correction supersedes
 * rather than overwrites, deletion clears the content and leaves a tombstone, retention
 * expires on read and in the sweep, one owner cannot see another's memory, and with no
 * trusted identity every operation refuses before it reads anything.
 */
import { describe, expect, it } from 'vitest';

import {
  createMemoryService,
  trustedMemoryIdentity,
  unavailableMemoryIdentity,
  type MemoryService,
} from './service.js';
import { InMemoryMemoryStore } from './store.js';
import { MemoryError } from './errors.js';

const OWNER = 'acct_owner';
const OTHER = 'acct_other';

function service(owners: readonly string[] = [OWNER, OTHER]): MemoryService {
  let tick = 0;
  return createMemoryService({
    store: new InMemoryMemoryStore(),
    identity: trustedMemoryIdentity(owners),
    // A clock that moves a second per call keeps ordering deterministic.
    now: () => new Date(Date.parse('2026-12-24T12:00:00.000Z') + tick++ * 1000).toISOString(),
    newId: (prefix) => `${prefix}_${++tick}`,
  });
}

describe('explicit remember', () => {
  it('stores what the owner asked for, active and verified, with provenance', async () => {
    const memory = service();
    const stored = await memory.remember(OWNER, {
      category: 'user',
      title: 'Editor theme',
      content: 'I always want dark mode in the editor.',
      key: 'editor_theme',
      conversationId: 'conv_1',
    });
    expect(stored.status).toBe('active');
    expect(stored.verification).toBe('verified');
    expect(stored.source.origin).toBe('user_explicit');
    expect(stored.source.conversationId).toBe('conv_1');
    expect(stored.retention.kind).toBe('permanent');
  });

  it('refuses a credential and stores nothing', async () => {
    const memory = service();
    await expect(
      memory.remember(OWNER, {
        category: 'user',
        title: 'API key',
        content: 'sk-live-9f8a7b6c5d4e3f2a1b0c9d8e',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_SECRET_REJECTED' });
    expect(await memory.stats(OWNER)).toMatchObject({ total: 0 });
  });

  it('refuses sensitive content without consent', async () => {
    const memory = service();
    await expect(
      memory.remember(OWNER, {
        category: 'user',
        title: 'Medication',
        content: 'My medication changed this week.',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_SENSITIVE_CONSENT_REQUIRED' });
  });

  it('refuses a category the owner switched off', async () => {
    const memory = service();
    await memory.updateSettings(OWNER, { disabledCategories: ['conversation'] });
    await expect(
      memory.remember(OWNER, { category: 'conversation', title: 't', content: 'c' }),
    ).rejects.toMatchObject({ code: 'MEMORY_TRANSITION_REFUSED' });
  });
});

describe('automatic proposals', () => {
  it('are refused entirely while automatic memory is off', async () => {
    const memory = service();
    await expect(
      memory.propose(OWNER, {
        category: 'project',
        title: 'Database',
        content: 'PostgreSQL is the only durable store.',
        source: {
          origin: 'assistant_candidate',
          referenceId: null,
          label: null,
          conversationId: 'conv_1',
        },
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_TRANSITION_REFUSED' });
  });

  it('are stored as candidates and are not retrieved until accepted', async () => {
    const memory = service();
    await memory.updateSettings(OWNER, { automaticMemoryEnabled: true });
    const candidate = await memory.propose(OWNER, {
      category: 'project',
      title: 'Database',
      content: 'PostgreSQL is the only durable store for projects.',
      source: {
        origin: 'assistant_candidate',
        referenceId: null,
        label: null,
        conversationId: 'conv_1',
      },
    });
    expect(candidate.status).toBe('candidate');

    const before = await memory.retrieve(OWNER, { text: 'durable store postgresql' });
    expect(before.memories).toHaveLength(0);

    const accepted = await memory.accept(OWNER, candidate.id, candidate.revision);
    expect(accepted.status).toBe('active');
    const after = await memory.retrieve(OWNER, { text: 'durable store postgresql' });
    expect(after.memories.map((entry) => entry.id)).toEqual([candidate.id]);
  });

  it('are accepted immediately only when the owner chose that', async () => {
    const memory = service();
    await memory.updateSettings(OWNER, {
      automaticMemoryEnabled: true,
      autoAcceptCandidates: true,
    });
    const stored = await memory.propose(OWNER, {
      category: 'project',
      title: 'Migrations',
      content: 'Migrations are numbered and never edited.',
      source: {
        origin: 'assistant_candidate',
        referenceId: null,
        label: null,
        conversationId: null,
      },
    });
    expect(stored.status).toBe('active');
  });

  it('can be rejected, after which they never appear in retrieval', async () => {
    const memory = service();
    await memory.updateSettings(OWNER, { automaticMemoryEnabled: true });
    const candidate = await memory.propose(OWNER, {
      category: 'conversation',
      title: 'Side note',
      content: 'The owner mentioned postgres twice today.',
      source: {
        origin: 'assistant_candidate',
        referenceId: null,
        label: null,
        conversationId: 'conv_1',
      },
    });
    const rejected = await memory.reject(OWNER, candidate.id, candidate.revision);
    expect(rejected.status).toBe('archived');
    expect((await memory.retrieve(OWNER, { text: 'postgres' })).memories).toHaveLength(0);
  });
});

describe('corrections and conflicts', () => {
  it('supersedes the old record and keeps the correction as a new one', async () => {
    const memory = service();
    const original = await memory.remember(OWNER, {
      category: 'project',
      title: 'Database',
      content: 'PostgreSQL is the durable store.',
    });
    const corrected = await memory.correct(OWNER, {
      memoryId: original.id,
      content: 'PostgreSQL is the durable store, and Redis is not used at all.',
      expectedRevision: original.revision,
    });
    expect(corrected.id).not.toBe(original.id);
    expect(corrected.supersedesId).toBe(original.id);
    expect(corrected.source.origin).toBe('user_correction');

    const old = await memory.get(OWNER, original.id);
    expect(old.status).toBe('superseded');
    const retrieval = await memory.retrieve(OWNER, { text: 'durable store postgresql redis' });
    expect(retrieval.memories.map((entry) => entry.id)).toEqual([corrected.id]);
  });

  it('loses a revision race instead of overwriting the winner', async () => {
    const memory = service();
    const original = await memory.remember(OWNER, {
      category: 'user',
      title: 'Theme',
      content: 'I prefer dark mode.',
    });
    await memory.update(OWNER, {
      memoryId: original.id,
      expectedRevision: original.revision,
      content: 'I prefer light mode.',
    });
    await expect(
      memory.update(OWNER, {
        memoryId: original.id,
        expectedRevision: original.revision,
        content: 'I prefer blue mode.',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_REVISION_CONFLICT' });
    expect((await memory.get(OWNER, original.id)).content).toBe('I prefer light mode.');
  });

  it('marks an edited memory unverified, because the edit is a new statement', async () => {
    const memory = service();
    const original = await memory.remember(OWNER, {
      category: 'user',
      title: 'Theme',
      content: 'I prefer dark mode.',
    });
    const edited = await memory.update(OWNER, {
      memoryId: original.id,
      expectedRevision: original.revision,
      content: 'I prefer a light theme in summer.',
    });
    expect(edited.verification).toBe('unverified');
    expect(edited.fingerprint).not.toBe(original.fingerprint);
  });
});

describe('deletion', () => {
  it('clears the content, keeps a tombstone, and never retrieves it again', async () => {
    const memory = service();
    const stored = await memory.remember(OWNER, {
      category: 'user',
      title: 'Editor theme',
      content: 'I always want dark mode.',
    });
    const deleted = await memory.forget(OWNER, stored.id);
    expect(deleted.status).toBe('deleted');
    expect(deleted.content).toBe('');
    expect(deleted.title).toBe('[deleted]');
    expect((await memory.retrieve(OWNER, { text: 'dark mode editor' })).memories).toHaveLength(0);
    await expect(memory.get(OWNER, stored.id)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
  });

  it('clears a project’s memory in one call and leaves other projects alone', async () => {
    const memory = service();
    await memory.remember(OWNER, {
      category: 'project',
      title: 'A',
      content: 'Project one uses postgres.',
      projectId: 'prj_1',
    });
    await memory.remember(OWNER, {
      category: 'project',
      title: 'B',
      content: 'Project two uses postgres too.',
      projectId: 'prj_2',
    });
    const result = await memory.forgetScope(OWNER, { projectId: 'prj_1' });
    expect(result.deleted).toBe(1);
    expect((await memory.search(OWNER, { projectId: 'prj_1' })).length).toBe(0);
    expect((await memory.search(OWNER, { projectId: 'prj_2' })).length).toBe(1);
  });

  it('clears conversation-derived memory without touching user memory', async () => {
    const memory = service();
    await memory.remember(OWNER, { category: 'user', title: 'Theme', content: 'Dark mode.' });
    await memory.remember(OWNER, {
      category: 'conversation',
      title: 'Chat',
      content: 'We discussed the theme.',
    });
    const result = await memory.forgetScope(OWNER, { category: 'conversation' });
    expect(result.deleted).toBe(1);
    const remaining = await memory.search(OWNER, {});
    expect(remaining.map((entry) => entry.category)).toEqual(['user']);
  });
});

describe('retention and expiry', () => {
  it('does not retrieve a record whose retention has run out, even before the sweep', async () => {
    let clock = Date.parse('2026-12-24T12:00:00.000Z');
    const memory = createMemoryService({
      store: new InMemoryMemoryStore(),
      identity: trustedMemoryIdentity([OWNER]),
      now: () => new Date(clock).toISOString(),
      newId: (prefix) => `${prefix}_${clock}`,
    });
    const stored = await memory.remember(OWNER, {
      category: 'temporary',
      title: 'Right now',
      content: 'Keep this short for now.',
      retentionDays: 1,
    });
    expect(stored.retention.expiresAt).toBe('2026-12-25T12:00:00.000Z');
    expect((await memory.retrieve(OWNER, { text: 'short' })).memories).toHaveLength(1);
    clock += 2 * 86_400_000;
    expect((await memory.retrieve(OWNER, { text: 'short' })).memories).toHaveLength(0);
  });

  it('archives expired records in the sweep, once', async () => {
    const memory = service();
    await memory.remember(OWNER, {
      category: 'temporary',
      title: 'Soon gone',
      content: 'Expires tomorrow.',
      retentionDays: 1,
    });
    const first = await memory.expire('2026-12-26T00:00:00.000Z');
    expect(first.expired).toBe(1);
    const second = await memory.expire('2026-12-26T00:00:00.000Z');
    expect(second.expired).toBe(0);
  });
});

describe('isolation', () => {
  it('never shows one owner’s memory to another, in any read', async () => {
    const memory = service();
    const stored = await memory.remember(OWNER, {
      category: 'user',
      title: 'Theme',
      content: 'I always want dark mode.',
    });
    expect(await memory.search(OTHER, {})).toEqual([]);
    await expect(memory.get(OTHER, stored.id)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    await expect(memory.forget(OTHER, stored.id)).rejects.toMatchObject({
      code: 'MEMORY_NOT_FOUND',
    });
    await expect(
      memory.update(OTHER, {
        memoryId: stored.id,
        expectedRevision: stored.revision,
        title: 'Hijacked',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    expect((await memory.get(OWNER, stored.id)).title).toBe('Theme');
  });

  it('keeps project and workspace reads inside their scope', async () => {
    const memory = service();
    await memory.remember(OWNER, {
      category: 'project',
      title: 'One',
      content: 'Project one decision.',
      projectId: 'prj_1',
      workspaceId: 'ws_1',
    });
    await memory.remember(OWNER, {
      category: 'project',
      title: 'Two',
      content: 'Project two decision.',
      projectId: 'prj_2',
      workspaceId: 'ws_2',
    });
    expect(
      (await memory.search(OWNER, { projectId: 'prj_1' })).map((entry) => entry.title),
    ).toEqual(['One']);
    expect(
      (await memory.search(OWNER, { workspaceId: 'ws_2' })).map((entry) => entry.title),
    ).toEqual(['Two']);
  });
});

describe('the audit trail', () => {
  it('records every mutation with ids and no content', async () => {
    const memory = service();
    const stored = await memory.remember(OWNER, {
      category: 'user',
      title: 'Theme',
      content: 'I always want dark mode.',
    });
    await memory.update(OWNER, {
      memoryId: stored.id,
      expectedRevision: stored.revision,
      pinned: true,
    });
    await memory.forget(OWNER, stored.id);
    const history = await memory.history(OWNER, stored.id);
    expect(history.map((event) => event.kind)).toEqual(['deleted', 'updated', 'remembered']);
    for (const event of history) {
      expect(JSON.stringify(event.detail)).not.toContain('dark mode');
    }
  });

  it('is per owner: another owner’s history is not readable', async () => {
    const memory = service();
    await memory.remember(OWNER, { category: 'user', title: 'Theme', content: 'Dark mode.' });
    expect(await memory.history(OTHER, null)).toEqual([]);
  });
});

describe('the closed door', () => {
  it('refuses every operation when identity is unavailable, before reading anything', async () => {
    const store = new InMemoryMemoryStore();
    const memory = createMemoryService({
      store,
      identity: unavailableMemoryIdentity('Memory needs proof of who is asking.'),
    });
    const calls: (() => Promise<unknown>)[] = [
      () => memory.settings('anything'),
      () => memory.updateSettings('anything', { automaticMemoryEnabled: true }),
      () => memory.remember('anything', { category: 'user', title: 't', content: 'c' }),
      () => memory.retrieve('anything', { text: 'anything' }),
      () => memory.search('anything', {}),
      () => memory.get('anything', 'mem_1'),
      () => memory.forget('anything', 'mem_1'),
      () => memory.stats('anything'),
      () => memory.history('anything', null),
      () => memory.export('anything'),
    ];
    for (const call of calls) {
      await expect(call()).rejects.toMatchObject({ code: 'MEMORY_IDENTITY_UNAVAILABLE' });
    }
    expect((await memory.capabilities()).enabled).toBe(false);
  });

  it('refuses a caller the identity port does not know', async () => {
    const memory = service([OWNER]);
    await expect(memory.stats('acct_stranger')).rejects.toMatchObject({ code: 'MEMORY_FORBIDDEN' });
  });
});

describe('settings, stats and export', () => {
  it('creates safe defaults on first read: automatic memory off', async () => {
    const memory = service();
    const settings = await memory.settings(OWNER);
    expect(settings.automaticMemoryEnabled).toBe(false);
    expect(settings.autoAcceptCandidates).toBe(false);
    expect(settings.sensitiveConsent).toBe(false);
    expect(settings.disabledCategories).toEqual([]);
  });

  it('counts by category and reports what expires soon', async () => {
    const memory = service();
    await memory.remember(OWNER, { category: 'user', title: 'A', content: 'Dark mode.' });
    await memory.remember(OWNER, {
      category: 'temporary',
      title: 'B',
      content: 'For now.',
      retentionDays: 2,
    });
    const stats = await memory.stats(OWNER);
    expect(stats.total).toBe(2);
    expect(stats.active).toBe(2);
    expect(stats.byCategory.user).toBe(1);
    expect(stats.byCategory.temporary).toBe(1);
    expect(stats.expiringSoon).toBe(1);
  });

  it('exports a versioned document of everything stored', async () => {
    const memory = service();
    await memory.remember(OWNER, { category: 'user', title: 'A', content: 'Dark mode.' });
    const exported = await memory.export(OWNER);
    expect(exported.version).toBe(1);
    expect(exported.memories).toHaveLength(1);
    expect(exported.settings.ownerRef).toBe(OWNER);
    expect((await memory.history(OWNER, null)).map((event) => event.kind)).toContain('exported');
  });

  it('reports sources and version history for one memory', async () => {
    const memory = service();
    const stored = await memory.remember(OWNER, {
      category: 'project',
      title: 'Database',
      content: 'PostgreSQL is the durable store.',
      conversationId: 'conv_9',
    });
    await memory.update(OWNER, {
      memoryId: stored.id,
      expectedRevision: stored.revision,
      content: 'PostgreSQL is the only durable store.',
    });
    const sources = await memory.sources(OWNER, stored.id);
    expect(sources.source.origin).toBe('user_explicit');
    expect(sources.source.conversationId).toBe('conv_9');
    expect(sources.versions).toHaveLength(1);
  });
});

describe('limits', () => {
  it('refuses an unknown category rather than storing it', async () => {
    const memory = service();
    await expect(
      memory.remember(OWNER, { category: 'nonsense' as never, title: 't', content: 'c' }),
    ).rejects.toBeInstanceOf(MemoryError);
  });
});
