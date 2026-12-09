/**
 * Trash against a real PostgreSQL server (Step 64).
 *
 * What only a database can prove here:
 *  - the entry is written once even when two callers delete at the same time
 *    (the primary key does the work, not a check that could race);
 *  - the revision compare-and-set really is in the WHERE clause, so a stale
 *    restore or purge writes nothing;
 *  - another owner holding the exact project id sees neither the entry nor its
 *    history, because the owner predicate comes from the async scope;
 *  - the entry and its audit trail SURVIVE the deletion of the project row - the
 *    tombstone outlives the application it describes;
 *  - a purge removes the application's own rows (workspaces, files, lifecycle)
 *    through the cascade, and leaves another account's untouched;
 *  - the sweep finds what is due across accounts and nothing else.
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
import type { TrashEntry } from '@veltravia/app-lifecycle-core';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `trash-owner-${RUN}`;
const OTHER = `trash-other-${RUN}`;

function entry(over: Partial<TrashEntry> & { projectId: string; ownerRef: string }): TrashEntry {
  return {
    appName: 'Invoicing',
    appDescription: 'Invoices for studios',
    projectType: 'web',
    workspaceId: null,
    stateBeforeDeletion: 'active',
    lifecycleRevisionAtDeletion: 3,
    projectRevisionAtDeletion: 1,
    deletedAt: '2026-12-03T09:00:00.000Z',
    deletedBy: over.ownerRef,
    purgeAfter: '2027-01-02T09:00:00.000Z',
    status: 'in_trash',
    purgeAttempts: 0,
    lastPurgeAttemptAt: null,
    lastFailureCode: null,
    restoredAt: null,
    restoredBy: null,
    purgedAt: null,
    purgedBy: null,
    revision: 1,
    updatedAt: '2026-12-03T09:00:00.000Z',
    ...over,
  };
}

describeDb('app trash store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  const mine = `prj_trash_a_${RUN}`;
  const theirs = `prj_trash_b_${RUN}`;

  const insertProject = async (id: string, ownerRef: string) => {
    await runWithOwner(ownerRef, async () => {
      await database.query(
        `insert into projects (id, owner_ref, name, description, status, project_type, version, revision, metadata, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,$9,$10)`,
        [
          id,
          ownerRef,
          'Invoicing',
          'Invoices for studios',
          'active',
          'web',
          '0.1.0',
          1,
          '2026-12-03T08:00:00.000Z',
          '2026-12-03T08:00:00.000Z',
        ],
      );
    });
  };

  beforeAll(async () => {
    const url = await prepareIsolatedTestSchema(baseDatabaseUrl, 'app-trash');
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    await insertProject(mine, OWNER);
    await insertProject(theirs, OTHER);
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('writes one entry for one application, however many callers ask', async () => {
    const first = await runWithOwner(OWNER, () =>
      stores.appTrash.create(entry({ projectId: mine, ownerRef: OWNER })),
    );
    const second = await runWithOwner(OWNER, () =>
      stores.appTrash.create(
        entry({ projectId: mine, ownerRef: OWNER, appName: 'A different name' }),
      ),
    );
    expect(first.revision).toBe(1);
    // The existing entry wins: a retried delete does not start a second window.
    expect(second.appName).toBe('Invoicing');
  });

  it('keeps another owner out, even with the exact project id', async () => {
    const foreign = await runWithOwner(OTHER, () => stores.appTrash.get(mine));
    expect(foreign).toBeNull();
    const list = await runWithOwner(OTHER, () =>
      stores.appTrash.list({ ownerRef: OTHER, limit: 50 }),
    );
    expect(list).toEqual([]);
  });

  it('only writes when the revision still matches', async () => {
    const current = await runWithOwner(OWNER, () => stores.appTrash.get(mine));
    expect(current?.revision).toBe(1);
    const updated = await runWithOwner(OWNER, () =>
      stores.appTrash.update(mine, {
        status: 'in_trash',
        purgeAttempts: 1,
        lastPurgeAttemptAt: '2026-12-03T09:10:00.000Z',
        expectedRevision: 1,
        updatedAt: '2026-12-03T09:10:00.000Z',
      }),
    );
    expect(updated.revision).toBe(2);
    expect(updated.purgeAttempts).toBe(1);

    // A second writer holding the old revision is refused, not silently applied.
    await expect(
      runWithOwner(OWNER, () =>
        stores.appTrash.update(mine, {
          status: 'restored',
          expectedRevision: 1,
          updatedAt: '2026-12-03T09:11:00.000Z',
        }),
      ),
    ).rejects.toThrow();
    const after = await runWithOwner(OWNER, () => stores.appTrash.get(mine));
    expect(after?.status).toBe('in_trash');
  });

  it('finds what is due, for one account and across accounts', async () => {
    await runWithOwner(OTHER, () =>
      stores.appTrash.create(
        entry({
          projectId: theirs,
          ownerRef: OTHER,
          appName: 'Payroll',
          purgeAfter: '2026-12-20T09:00:00.000Z',
        }),
      ),
    );
    // Nothing is due yet.
    expect(await stores.appTrash.listDue('2026-12-10T00:00:00.000Z', 50)).toEqual([]);
    // One is due after its own deadline, and only that one.
    const due = await stores.appTrash.listDue('2026-12-25T00:00:00.000Z', 50);
    expect(due.map((row) => row.projectId)).toEqual([theirs]);
    expect(await stores.appTrash.listDueOwners('2026-12-25T00:00:00.000Z')).toEqual([OTHER]);
    // Scoped to the other account, nothing is due.
    expect(
      await runWithOwner(OWNER, () =>
        stores.appTrash.listDue('2026-12-25T00:00:00.000Z', 50, OWNER),
      ),
    ).toEqual([]);
  });

  it('searches, filters and sorts in SQL', async () => {
    await runWithOwner(OWNER, () =>
      stores.appTrash.create(
        entry({
          projectId: `prj_trash_c_${RUN}`,
          ownerRef: OWNER,
          appName: 'Ledger',
          deletedAt: '2026-12-04T09:00:00.000Z',
          purgeAfter: '2027-01-03T09:00:00.000Z',
        }),
      ),
    );
    const searched = await runWithOwner(OWNER, () =>
      stores.appTrash.list({ ownerRef: OWNER, search: 'ledg' }),
    );
    expect(searched.map((row) => row.appName)).toEqual(['Ledger']);

    const byName = await runWithOwner(OWNER, () =>
      stores.appTrash.list({ ownerRef: OWNER, sort: 'name', direction: 'asc' }),
    );
    expect(byName.map((row) => row.appName)).toEqual(['Invoicing', 'Ledger']);

    const byDeadline = await runWithOwner(OWNER, () =>
      stores.appTrash.list({ ownerRef: OWNER, sort: 'deadline', direction: 'asc' }),
    );
    expect(byDeadline.map((row) => row.appName)).toEqual(['Invoicing', 'Ledger']);

    const fromDecember4 = await runWithOwner(OWNER, () =>
      stores.appTrash.list({ ownerRef: OWNER, deletedFrom: '2026-12-04T00:00:00.000Z' }),
    );
    expect(fromDecember4.map((row) => row.appName)).toEqual(['Ledger']);

    const onlyPurged = await runWithOwner(OWNER, () =>
      stores.appTrash.list({ ownerRef: OWNER, statuses: ['purged'] }),
    );
    expect(onlyPurged).toEqual([]);
  });

  it('keeps the entry and its history after the project row is gone', async () => {
    // The tombstone is the whole point: purge the application, keep the record.
    await runWithOwner(OWNER, async () => {
      await database.query('delete from projects where id = $1 and owner_ref = $2', [mine, OWNER]);
    });

    const survived = await runWithOwner(OWNER, () => stores.appTrash.get(mine));
    expect(survived).not.toBeNull();
    expect(survived?.appName).toBe('Invoicing');

    await runWithOwner(OWNER, () =>
      stores.appTrash.appendEvent({
        id: `evt_${RUN}`,
        projectId: mine,
        ownerRef: OWNER,
        actor: OWNER,
        operation: 'trash.purge',
        result: 'applied',
        failureCode: null,
        detail: { unsupported: ['external_hosting'] },
        occurredAt: '2026-12-05T09:00:00.000Z',
      }),
    );
    const events = await runWithOwner(OWNER, () => stores.appTrash.listEvents(mine, 10));
    expect(events).toHaveLength(1);
    expect(events[0]?.operation).toBe('trash.purge');
    expect(events[0]?.detail['unsupported']).toEqual(['external_hosting']);

    // The other account still cannot read it.
    expect(await runWithOwner(OTHER, () => stores.appTrash.get(mine))).toBeNull();
    expect(await runWithOwner(OTHER, () => stores.appTrash.listEvents(mine, 10))).toEqual([]);
  });

  it('purges an application’s own rows and leaves another account’s alone', async () => {
    const target = `prj_purge_${RUN}`;
    await insertProject(target, OWNER);
    await runWithOwner(OWNER, async () => {
      await database.query(
        `insert into workspaces (id, project_id, owner_ref, name, status, root, revision, created_at, updated_at)
         values ($1,$2,$3,$4,'active',$5,1,$6,$7)`,
        [
          `ws_${RUN}`,
          target,
          OWNER,
          'main',
          `workspace://ws_${RUN}/`,
          '2026-12-03T08:00:00.000Z',
          '2026-12-03T08:00:00.000Z',
        ],
      );
    });

    const deleted = await runWithOwner(OWNER, () => stores.projects.delete(target, 1));
    expect(deleted).toBe(true);

    await runWithOwner(OWNER, async () => {
      const workspaces = await database.query('select id from workspaces where project_id = $1', [
        target,
      ]);
      expect(workspaces.rows).toEqual([]);
    });

    // The other account's project is untouched.
    const other = await runWithOwner(OTHER, () => stores.projects.get(theirs));
    expect(other).not.toBeNull();

    // A second purge of the same application deletes nothing and does not throw.
    expect(await runWithOwner(OWNER, () => stores.projects.delete(target, 1))).toBe(false);
  });
});
