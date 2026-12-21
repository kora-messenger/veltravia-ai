/**
 * App metadata audit trail against a real PostgreSQL server (Step 66).
 *
 * What only a database can prove here:
 *  - the owner predicate is in the SQL, so another account holding the exact
 *    project id reads nothing at all;
 *  - a call made outside an owner scope refuses before it reaches the database;
 *  - the trail is append-only in practice: the same event id cannot be written
 *    twice, and there is no update path;
 *  - the rows cascade with the application, so a purged application leaves no
 *    orphaned history;
 *  - reading is newest-first and bounded, so a long history cannot be pulled in
 *    one unbounded query.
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
import type { MetadataEvent } from '@veltravia/app-metadata-core';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `meta-owner-${RUN}`;
const OTHER = `meta-other-${RUN}`;

function event(
  over: Partial<MetadataEvent> & { id: string; projectId: string; ownerRef: string },
): MetadataEvent {
  return {
    action: 'metadata.updated',
    revision: 2,
    changedFields: ['name'],
    actor: 'Ijezie',
    occurredAt: '2026-12-20T09:00:00.000Z',
    ...over,
  };
}

describeDb('app metadata events store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let mine = '';
  let theirs = '';

  /** Creates an application and returns the id the repository assigned. The
   *  repository owns the id; a test that invented one would be writing audit rows
   *  against a project that does not exist - which is exactly what the foreign
   *  key refused. */
  async function makeProject(ownerRef: string): Promise<string> {
    const created = await runWithOwner(ownerRef, () =>
      stores.projects.create({
        name: 'Studio',
        description: 'A studio app',
        projectType: 'web',
        ownerRef,
        version: '',
        metadata: {},
      }),
    );
    return created.id;
  }

  beforeAll(async () => {
    const url = await prepareIsolatedTestSchema(baseDatabaseUrl, 'app-metadata');
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    mine = await makeProject(OWNER);
    theirs = await makeProject(OTHER);
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('writes an event and reads it back', async () => {
    await runWithOwner(OWNER, () =>
      stores.appMetadataEvents.append(
        event({ id: `evt_1_${RUN}`, projectId: mine, ownerRef: OWNER }),
      ),
    );
    const events = await runWithOwner(OWNER, () => stores.appMetadataEvents.list(mine, OWNER));
    expect(events).toHaveLength(1);
    expect(events[0]?.changedFields).toEqual(['name']);
    expect(events[0]?.actor).toBe('Ijezie');
    expect(events[0]?.action).toBe('metadata.updated');
  });

  it('keeps the owner predicate in the SQL', async () => {
    // The other account holds the exact project id and still reads nothing.
    const theirsRead = await runWithOwner(OTHER, () => stores.appMetadataEvents.list(mine, OTHER));
    expect(theirsRead).toEqual([]);

    // And an owner mismatch is refused, not quietly answered.
    await expect(
      runWithOwner(OTHER, () => stores.appMetadataEvents.list(mine, OWNER)),
    ).rejects.toBeTruthy();
  });

  it('refuses a write outside an owner scope', async () => {
    await expect(
      stores.appMetadataEvents.append(
        event({ id: `evt_unscoped_${RUN}`, projectId: mine, ownerRef: OWNER }),
      ),
    ).rejects.toBeTruthy();
  });

  it('refuses the same event id twice', async () => {
    await expect(
      runWithOwner(OWNER, () =>
        stores.appMetadataEvents.append(
          event({ id: `evt_1_${RUN}`, projectId: mine, ownerRef: OWNER }),
        ),
      ),
    ).rejects.toBeTruthy();
  });

  it('reads newest first and honours the limit', async () => {
    for (const [index, at] of [
      '2026-12-20T10:00:00.000Z',
      '2026-12-20T11:00:00.000Z',
      '2026-12-20T12:00:00.000Z',
    ].entries()) {
      await runWithOwner(OWNER, () =>
        stores.appMetadataEvents.append(
          event({
            id: `evt_late_${index}_${RUN}`,
            projectId: mine,
            ownerRef: OWNER,
            occurredAt: at,
            revision: 3 + index,
          }),
        ),
      );
    }
    const newest = await runWithOwner(OWNER, () => stores.appMetadataEvents.list(mine, OWNER, 2));
    expect(newest).toHaveLength(2);
    expect(newest[0]?.occurredAt).toBe('2026-12-20T12:00:00.000Z');
    expect(newest[1]?.occurredAt).toBe('2026-12-20T11:00:00.000Z');
  });

  it('cascades with the application', async () => {
    await runWithOwner(OTHER, () =>
      stores.appMetadataEvents.append(
        event({ id: `evt_theirs_${RUN}`, projectId: theirs, ownerRef: OTHER }),
      ),
    );
    const project = await runWithOwner(OTHER, () => stores.projects.get(theirs));
    expect(project).not.toBeNull();
    await runWithOwner(OTHER, () => stores.projects.delete(theirs, project?.revision ?? 1));
    expect(await runWithOwner(OTHER, () => stores.appMetadataEvents.list(theirs, OTHER))).toEqual(
      [],
    );
  });
});
