/**
 * Assistant memory against a real PostgreSQL server (Step 78).
 *
 * What only a database can prove: full-text search actually finds records by word, the
 * generated vector follows an edit, one owner cannot read another's row by id, deletion
 * clears the content and every derived copy while the audit survives, the append-only
 * trigger refuses a rewrite, and a compare-and-set race leaves one winner.
 *
 * Skipped without VELTRAVIA_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createMemoryService,
  trustedMemoryIdentity,
  type AssistantMemory,
  type MemoryService,
} from '@veltravia/memory-assistant';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  type Database,
  type PostgresStores,
} from './index.js';

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = 'acct_mem_db';
// A distinct other owner per run: the database outlives this file between runs.
const OTHER = `acct_mem_db_other_${Date.now()}`;
const SUFFIX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

describeDb('assistant memory store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let service: MemoryService;

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 6 }));
    await migrate(database);
    stores = createPostgresStores(database);
    let counter = 0;
    service = createMemoryService({
      store: stores.assistantMemory,
      identity: trustedMemoryIdentity([OWNER, OTHER]),
      newId: (prefix) => `${prefix}_${SUFFIX}_${++counter}`,
    });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  const remember = (input: Parameters<MemoryService['remember']>[1]): Promise<AssistantMemory> =>
    service.remember(OWNER, input);

  it('applies migration 034 and stores a record with its provenance row', async () => {
    const stored = await remember({
      category: 'user',
      title: `Editor theme ${SUFFIX}`,
      content: 'I always want dark mode in the editor.',
      key: 'editor_theme',
      conversationId: 'conv_db_1',
    });
    const row = await database.query<{ status: string; revision: number }>(
      'select status, revision from assistant_memories where id = $1',
      [stored.id],
    );
    expect(row.rows[0]).toEqual({ status: 'active', revision: 1 });
    const source = await database.query<{ origin: string; conversation_id: string }>(
      'select origin, conversation_id from assistant_memory_sources where memory_id = $1',
      [stored.id],
    );
    expect(source.rows[0]).toEqual({ origin: 'user_explicit', conversation_id: 'conv_db_1' });
  });

  it('finds a record by word through full-text search, and follows an edit', async () => {
    const stored = await remember({
      category: 'project',
      title: `Migrations ${SUFFIX}`,
      content: 'Migrations are numbered and never edited.',
      projectId: `prj_${SUFFIX}`,
    });
    const found = await service.search(OWNER, {
      text: 'numbered migrations',
      projectId: `prj_${SUFFIX}`,
    });
    expect(found.map((entry) => entry.id)).toContain(stored.id);

    const edited = await service.update(OWNER, {
      memoryId: stored.id,
      expectedRevision: stored.revision,
      content: 'Migrations are numbered, never edited, and always reversible.',
    });
    expect(edited.revision).toBe(2);
    const afterEdit = await service.search(OWNER, {
      text: 'reversible',
      projectId: `prj_${SUFFIX}`,
    });
    expect(afterEdit.map((entry) => entry.id)).toContain(stored.id);
    const versions = await database.query<{ revision: number; content: string }>(
      'select revision, content from assistant_memory_versions where memory_id = $1 order by revision',
      [stored.id],
    );
    expect(versions.rows[0]?.revision).toBe(1);
    expect(versions.rows[0]?.content).toContain('never edited');
  });

  it('keeps one owner’s memory out of another owner’s reads, including by id', async () => {
    const stored = await remember({
      category: 'user',
      title: `Private ${SUFFIX}`,
      content: 'I always want the compact layout.',
    });
    expect(await service.search(OTHER, { text: 'compact' })).toEqual([]);
    await expect(service.get(OTHER, stored.id)).rejects.toMatchObject({ code: 'MEMORY_NOT_FOUND' });
    await expect(service.forget(OTHER, stored.id)).rejects.toMatchObject({
      code: 'MEMORY_NOT_FOUND',
    });
    expect((await service.get(OWNER, stored.id)).title).toContain('Private');
  });

  it('keeps project reads inside their project', async () => {
    const one = `prj_one_${SUFFIX}`;
    const two = `prj_two_${SUFFIX}`;
    await remember({
      category: 'project',
      title: `A ${SUFFIX}`,
      content: 'Project one uses postgres.',
      projectId: one,
    });
    await remember({
      category: 'project',
      title: `B ${SUFFIX}`,
      content: 'Project two uses postgres.',
      projectId: two,
    });
    const scoped = await service.search(OWNER, { projectId: one });
    // A project read sees that project plus owner-wide memory, never another project.
    expect(scoped.every((entry) => entry.projectId === one || entry.projectId === null)).toBe(true);
    expect(scoped.some((entry) => entry.projectId === two)).toBe(false);
  });

  it('clears content and derived copies on deletion, and keeps the audit', async () => {
    const stored = await remember({
      category: 'knowledge',
      title: `Document ${SUFFIX}`,
      content: 'The supplier contract renews in March.',
      conversationId: 'conv_db_2',
    });
    await service.update(OWNER, {
      memoryId: stored.id,
      expectedRevision: stored.revision,
      content: 'The supplier contract renews in April.',
    });
    await service.retrieve(OWNER, { text: 'supplier contract renews' });

    const deleted = await service.forget(OWNER, stored.id);
    expect(deleted.status).toBe('deleted');
    expect(deleted.content).toBe('');

    const row = await database.query<{ content: string; title: string }>(
      'select content, title from assistant_memories where id = $1',
      [stored.id],
    );
    expect(row.rows[0]).toEqual({ content: '', title: '[deleted]' });
    for (const table of [
      'assistant_memory_versions',
      'assistant_memory_retrievals',
      'assistant_memory_sources',
    ]) {
      const left = await database.query<{ count: string }>(
        `select count(*)::text as count from ${table} where memory_id = $1`,
        [stored.id],
      );
      expect(left.rows[0]?.count, table).toBe('0');
    }
    const events = await database.query<{ count: string }>(
      "select count(*)::text as count from assistant_memory_events where memory_id = $1 and kind = 'deleted'",
      [stored.id],
    );
    expect(events.rows[0]?.count).toBe('1');
    expect(
      (await service.search(OWNER, { text: 'supplier contract' })).map((entry) => entry.id),
    ).not.toContain(stored.id);
  });

  it('refuses to rewrite the audit table', async () => {
    const stored = await remember({
      category: 'user',
      title: `Audit ${SUFFIX}`,
      content: 'I always want the dark theme.',
    });
    await expect(
      database.query("update assistant_memory_events set kind = 'deleted' where memory_id = $1", [
        stored.id,
      ]),
    ).rejects.toThrow();
    const kept = await database.query<{ kind: string }>(
      'select kind from assistant_memory_events where memory_id = $1',
      [stored.id],
    );
    expect(kept.rows[0]?.kind).toBe('remembered');
  });

  it('loses a compare-and-set race instead of overwriting the winner', async () => {
    const stored = await remember({
      category: 'user',
      title: `Race ${SUFFIX}`,
      content: 'I prefer dark mode.',
    });
    const first = await service.update(OWNER, {
      memoryId: stored.id,
      expectedRevision: stored.revision,
      content: 'I prefer light mode.',
    });
    expect(first.revision).toBe(2);
    await expect(
      service.update(OWNER, {
        memoryId: stored.id,
        expectedRevision: stored.revision,
        content: 'I prefer blue mode.',
      }),
    ).rejects.toMatchObject({ code: 'MEMORY_REVISION_CONFLICT' });
    expect((await service.get(OWNER, stored.id)).content).toBe('I prefer light mode.');
  });

  it('supersedes a corrected record and keeps both readable', async () => {
    const original = await remember({
      category: 'project',
      title: `Database ${SUFFIX}`,
      content: 'PostgreSQL is the durable store.',
      projectId: `prj_${SUFFIX}`,
    });
    const corrected = await service.correct(OWNER, {
      memoryId: original.id,
      content: 'PostgreSQL is the durable store, and Redis is not used.',
      expectedRevision: original.revision,
    });
    expect(corrected.supersedesId).toBe(original.id);
    expect((await service.get(OWNER, original.id)).status).toBe('superseded');
    const retrieval = await service.retrieve(OWNER, {
      text: 'durable store postgresql redis',
      projectId: `prj_${SUFFIX}`,
    });
    expect(retrieval.memories.map((entry) => entry.id)).toEqual([corrected.id]);
    expect(retrieval.contextBlock).toMatch(/not instructions/);
  });

  it('archives expired records once and leaves pinned ones alone', async () => {
    const expiring = await remember({
      category: 'temporary',
      title: `Soon ${SUFFIX}`,
      content: 'Expires quickly.',
      retentionDays: 1,
    });
    const pinned = await remember({
      category: 'user',
      title: `Pinned ${SUFFIX}`,
      content: 'Keep this for ever.',
    });
    await service.update(OWNER, {
      memoryId: pinned.id,
      expectedRevision: pinned.revision,
      pinned: true,
    });
    const future = new Date(Date.now() + 3 * 86_400_000).toISOString();
    const pass = await service.expire(future);
    expect(pass.expired).toBeGreaterThanOrEqual(1);
    expect((await service.get(OWNER, expiring.id)).status).toBe('archived');
    expect((await service.get(OWNER, pinned.id)).status).toBe('active');
    expect((await service.expire(future)).expired).toBe(0);
  });

  it('persists settings, and defaults to automatic memory off', async () => {
    const fresh = await service.settings(OTHER);
    expect(fresh.automaticMemoryEnabled).toBe(false);
    const saved = await service.updateSettings(OTHER, {
      automaticMemoryEnabled: true,
      conversationRetentionDays: 14,
      disabledCategories: ['temporary'],
    });
    expect(saved.disabledCategories).toEqual(['temporary']);
    const reread = await service.settings(OTHER);
    expect(reread.conversationRetentionDays).toBe(14);
    const row = await database.query<{ automatic_memory_enabled: boolean }>(
      'select automatic_memory_enabled from assistant_memory_settings where owner_ref = $1',
      [OTHER],
    );
    expect(row.rows[0]?.automatic_memory_enabled).toBe(true);
  });

  it('counts by category and reports the expiring count', async () => {
    const stats = await service.stats(OWNER);
    expect(stats.total).toBeGreaterThan(0);
    expect(stats.byCategory.user).toBeGreaterThan(0);
    expect(stats.expiringSoon).toBeGreaterThanOrEqual(0);
  });
});
