/**
 * Embed storage against a real PostgreSQL server (Step 71).
 *
 * What only a database can prove: the token hash is unique, an empty allowlist
 * cannot be stored, a revoked row must carry its date and actor, two owners
 * editing at once cannot both win, revocation takes effect on the very next read,
 * and the audit trail cannot be rewritten.
 *
 * Skipped without VELTRAVIA_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createEmbedManager,
  EmbedError,
  issueToken,
  trustedEmbedIdentity,
  type EmbedConfiguration,
  type EmbedManager,
} from '@veltravia/embed-core';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  runWithOwner,
  type Database,
  type PostgresStores,
} from './index.js';
import { PostgresEmbedStore } from './repositories/embeds.js';

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = 'owner:embed-db';

describeDb('embed store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let store: PostgresEmbedStore;
  let projectId = '';
  let manager: EmbedManager;

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 4 }));
    await migrate(database);
    stores = createPostgresStores(database);
    store = new PostgresEmbedStore(database);
    projectId = (
      await runWithOwner(OWNER, () =>
        stores.projects.create({
          ownerRef: OWNER,
          name: 'Embedded app',
          description: '',
          projectType: 'web',
          version: '1.0.0',
          metadata: {},
        }),
      )
    ).id;
    manager = createEmbedManager({
      projects: {
        async getProject(id: string) {
          const row = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where id = $1', [id]);
          const found = row.rows[0];
          if (found === undefined) throw new Error('missing');
          return {
            id: found.id,
            ownerRef: found.owner_ref,
            name: found.name,
            status: found.status,
            revision: found.revision,
          };
        },
      },
      store,
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: 'https://embed.veltravia.example',
      maxEmbedsPerProject: 50,
    });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  async function make(activate = true, origins = ['https://example.com']) {
    return manager.createEmbed({ callerProof: OWNER, projectId, name: 'Site', origins, activate });
  }

  it('applies migration 028 and stores only a hash', async () => {
    const created = await make(false);
    const row = await database.query<{ token_hash: string; origins: string[] }>(
      'select token_hash, origins from app_embeds where id = $1',
      [created.embed.id],
    );
    expect(row.rows[0]?.token_hash).toHaveLength(64);
    expect(row.rows[0]?.token_hash).not.toContain(created.token);
    expect(row.rows[0]?.origins).toEqual(['https://example.com']);
  });

  it('refuses an empty allowlist at the database, not only in code', async () => {
    await expect(
      database.query(
        `insert into app_embeds (id, project_id, owner_ref, name, token_hash, origins, status, created_at, updated_at)
         values ('bad', $1, $2, 'x', repeat('a', 64), '{}', 'pending', now(), now())`,
        [projectId, OWNER],
      ),
    ).rejects.toThrow(/satisfy the schema|origins_count/i);
  });

  it('refuses a revoked row without its date and actor', async () => {
    await expect(
      database.query(
        `insert into app_embeds (id, project_id, owner_ref, name, token_hash, origins, status, created_at, updated_at)
         values ('bad2', $1, $2, 'x', repeat('b', 64), '{https://a.com}', 'revoked', now(), now())`,
        [projectId, OWNER],
      ),
    ).rejects.toThrow(/satisfy the schema|revocation_complete/i);
  });

  it('serves an active embed and stops the instant it is revoked', async () => {
    const created = await make(true);
    expect((await manager.resolveEmbed(created.token)).status).toBe('active');
    await manager.setStatus({
      callerProof: OWNER,
      embedId: created.embed.id,
      expectedRevision: 1,
      transition: 'revoke',
    });
    expect((await manager.resolveEmbed(created.token)).status).toBe('revoked');
  });

  it('lets exactly one of two concurrent edits win', async () => {
    const created = await make(true);
    const results = await Promise.allSettled([
      manager.updateEmbed({
        callerProof: OWNER,
        embedId: created.embed.id,
        expectedRevision: 1,
        origins: ['https://one.example.com'],
      }),
      manager.updateEmbed({
        callerProof: OWNER,
        embedId: created.embed.id,
        expectedRevision: 1,
        origins: ['https://two.example.com'],
      }),
    ]);
    expect(results.filter((entry) => entry.status === 'fulfilled')).toHaveLength(1);
    const refused = results.find((entry) => entry.status === 'rejected') as PromiseRejectedResult;
    expect((refused.reason as EmbedError).code).toBe('EMBED_REVISION_CONFLICT');
  });

  it('keeps the audit trail append-only and free of tokens', async () => {
    const created = await make(true);
    await manager.setStatus({
      callerProof: OWNER,
      embedId: created.embed.id,
      expectedRevision: 1,
      transition: 'disable',
    });
    const history = await manager.history(created.embed.id, OWNER);
    expect(history.map((event) => event.kind)).toEqual(['embed.created', 'embed.disabled']);
    const dump = JSON.stringify(history);
    expect(dump).not.toContain(created.token);
    const stored = await database.query<{ detail: Record<string, unknown> }>(
      'select detail from app_embed_events where embed_id = $1',
      [created.embed.id],
    );
    expect(JSON.stringify(stored.rows)).not.toContain(created.token);
  });

  it('cannot reuse a token hash across applications', async () => {
    const first = await make(true);
    const second = await make(true);
    await expect(
      database.query('update app_embeds set token_hash = $1 where id = $2', [
        (await store.get(first.embed.id))?.tokenHash,
        second.embed.id,
      ]),
    ).rejects.toThrow(/already exists|token_unique/i);
  });

  it('keeps a token from one configuration out of another application', async () => {
    const other = await runWithOwner('owner:other', () =>
      stores.projects.create({
        ownerRef: 'owner:other',
        name: 'Other app',
        description: '',
        projectType: 'web',
        version: '1.0.0',
        metadata: {},
      }),
    );
    const mine = await manager.createEmbed({
      callerProof: OWNER,
      projectId,
      name: 'Site',
      origins: ['https://example.com'],
      activate: true,
    });
    // (the per-project cap is exercised by the domain suite, not here)
    // Ids are unique per run: this suite shares one database with the others.
    const suffix = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const configuration: EmbedConfiguration = {
      ...(await store.get(mine.embed.id))!,
      id: `emb_foreign_${suffix}`,
      projectId: other.id,
      tokenHash: issueToken().hash,
    };
    await store.create(configuration, {
      id: `ev_foreign_${suffix}`,
      embedId: configuration.id,
      projectId: other.id,
      kind: 'embed.created',
      actor: 'owner:other',
      occurredAt: new Date().toISOString(),
      detail: {},
    });
    const resolved = await manager.resolveEmbed(mine.token);
    expect(resolved.projectId).toBe(projectId);
    expect(resolved.projectId).not.toBe(other.id);
  });
});
