/**
 * Ownership transfer against a real PostgreSQL server (Step 67).
 *
 * What only a database can prove:
 *  - the ownership change is one transaction: the project row and every
 *    project-scoped table move together, or none of them move;
 *  - the application keeps its id, its workspaces, its revisions, its
 *    checkpoints, its metadata and its recovery history;
 *  - what belongs to the account rather than the application - uploaded files,
 *    usage, charges, wallet and subscriptions - stays with the former owner;
 *  - connections authorised by the former owner are removed, not handed over;
 *  - a failure anywhere rolls the whole move back;
 *  - two simultaneous acceptances produce exactly one move;
 *  - a second process sees the same accepted transfer and the same audit trail.
 *
 * The manager is given a trusted identity here on purpose: this is the engine a
 * deployment with authentication will run. The deployment itself refuses, which
 * `apps/api/src/ownership-transfers.test.ts` asserts.
 *
 * Skipped without `VELTRAVIA_TEST_DATABASE_URL`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createOwnershipTransferManager,
  type TransferIdentityPort,
} from '@veltravia/ownership-transfer-core';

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
import { PostgresAppTransferStore } from './repositories/ownership-transfers.js';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `own-from-${RUN}`;
const RECIPIENT = `own-to-${RUN}`;
const STRANGER = `own-stranger-${RUN}`;

function identity(): TransferIdentityPort {
  return {
    async capabilities() {
      return { trusted: true, reason: null };
    },
    async resolveCaller(proof) {
      const ref = typeof proof === 'string' ? proof : '';
      return ref === '' ? null : { accountRef: ref, proof: 'session' };
    },
    async resolveRecipient(ref) {
      if (ref === RECIPIENT || ref === STRANGER) return { accountRef: ref, verified: true };
      return null;
    },
  };
}

describeDb('ownership transfer store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let transferStore: PostgresAppTransferStore;
  let ids = 0;
  let isolatedUrl = '';

  const nextId = () => `t-${RUN}-${++ids}`;

  function manager(store = transferStore) {
    return createOwnershipTransferManager({
      projects: {
        // Read straight from the table: the manager needs the row's real owner,
        // which is exactly what an owner-scoped repository would refuse to reveal
        // to anyone but that owner.
        async getProject(projectId: string) {
          const result = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where id = $1', [
            projectId,
          ]);
          const row = result.rows[0];
          if (row === undefined) throw new Error('not found');
          return {
            id: row.id,
            ownerRef: row.owner_ref,
            name: row.name,
            status: row.status,
            revision: Number(row.revision),
          };
        },
      },
      store,
      identity: identity(),
      newId: nextId,
    });
  }

  /** An application with one row in every table a transfer has to consider. */
  async function seedApplication(): Promise<string> {
    const seq = ++ids;
    const created = await runWithOwner(OWNER, () =>
      stores.projects.create({
        name: 'Ledger',
        description: 'Invoicing for studios',
        projectType: 'web',
        ownerRef: OWNER,
        version: '',
        metadata: {
          app: {
            name: 'Ledger',
            category: 'finance',
            icon: { fileId: 'file-icon', url: '/api/files/file-icon' },
            cover: { fileId: 'file-cover', url: '/api/files/file-cover' },
          },
        },
      }),
    );
    const projectId = created.id;
    const workspaceId = `ws-${RUN}-${seq}`;

    // Composite-key tables: moved by the cascade on projects.owner_ref.
    await database.query(
      `insert into workspaces (id, project_id, owner_ref, name, root, status, created_at, updated_at)
       values ($1, $2, $3, 'main', '/main', 'active', now(), now())`,
      [workspaceId, projectId, OWNER],
    );
    await database.query(
      `insert into revisions (id, project_id, workspace_id, owner_ref, revision_number, payload, snapshot, created_at)
       values ($1, $2, $3, $4, 1, '{}'::jsonb, '{"files":[]}'::jsonb, now())`,
      [`rev-${RUN}-${seq}`, projectId, workspaceId, OWNER],
    );
    await database.query(
      `insert into checkpoints (id, project_id, workspace_id, owner_ref, payload, created_at)
       values ($1, $2, $3, $4, '{}'::jsonb, now())`,
      [`cp-${RUN}-${seq}`, projectId, workspaceId, OWNER],
    );

    // Tables with a project id but no composite key: moved explicitly.
    await database.query(
      `insert into app_metadata_events (id, project_id, owner_ref, action, revision, occurred_at)
       values ($1, $2, $3, 'metadata.updated', 2, now())`,
      [`me-${RUN}-${seq}`, projectId, OWNER],
    );
    await database.query(
      `insert into change_sets (id, owner_ref, project_id, workspace_id, status, base_revision, record)
       values ($1, $2, $3, $4, 'proposed', 1, '{}'::jsonb)`,
      [`cs-${RUN}-${seq}`, OWNER, projectId, workspaceId],
    );
    await database.query(
      `insert into run_records (kind, id, owner_ref, project_id, status, payload, created_at, updated_at)
       values ('agent', $1, $2, $3, 'completed', '{}'::jsonb, now(), now())`,
      [`run-${RUN}-${seq}`, OWNER, projectId],
    );
    await database.query(
      `insert into app_trash_entries (project_id, owner_ref, app_name, project_type,
         state_before_deletion, lifecycle_revision_at_deletion, project_revision_at_deletion,
         deleted_at, deleted_by, purge_after, status, updated_at)
       values ($1, $2, 'Ledger', 'web', 'active', 1, 1, now(), $2, now() + interval '30 days', 'restored', now())`,
      [projectId, OWNER],
    );

    // Account-scoped rows: they must NOT move.
    await database.query(
      `insert into stored_objects (key, owner_ref, content_type, bytes, storage_ref, checksum, created_at)
       values ($1, $2, 'image/png', 10, 'local:file-icon', 'abc', now())`,
      [`file-icon-${RUN}-${seq}`, OWNER],
    );
    await database.query(
      `insert into usage_records (owner_ref, operation_key, id, project_id, category, operation, resource,
         quantity, unit, occurred_at, environment, cost_class, cost_bearer, cost_source, source, status)
       values ($1, $2, $3, $4, 'database_storage', 'project.store', 'project', 1, 'calls', now(),
         'production', 'infrastructure', 'veltravia', 'price_table', 'measured', 'recorded')`,
      [OWNER, `usage-${RUN}-${seq}`, `ur-${RUN}-${seq}`, projectId],
    );
    await database.query(
      `insert into message_charges (owner_ref, id, kind, state, basis, policy_id, idempotency_key, created_at)
       values ($1, $2, 'chat.message', 'committed', 'flat', 'default', $3, now())`,
      [OWNER, `mc-${RUN}-${seq}`, `mc-key-${RUN}-${seq}`],
    );

    // Connections authorised by the former owner: disconnected, not handed over.
    await database.query(
      `insert into sync_connections (project_id, owner_ref, payload, updated_at)
       values ($1, $2, '{"repo":"acme/ledger"}'::jsonb, now())`,
      [projectId, OWNER],
    );
    await database.query(
      `insert into integration_refs (project_id, integration_ref, owner_ref, payload, updated_at)
       values ($1, 'github', $2, '{}'::jsonb, now())`,
      [projectId, OWNER],
    );

    return projectId;
  }

  async function countFor(table: string, projectId: string, ownerRef: string): Promise<number> {
    const result = await database.query<{ n: string }>(
      `select count(*)::text as n from ${table} where project_id = $1 and owner_ref = $2`,
      [projectId, ownerRef],
    );
    return Number(result.rows[0]?.n ?? '0');
  }

  async function projectRow(projectId: string): Promise<{ id: string; ownerRef: string }> {
    const result = await database.query<{ id: string; owner_ref: string }>(
      'select id, owner_ref from projects where id = $1',
      [projectId],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('missing project');
    return { id: row.id, ownerRef: row.owner_ref };
  }

  beforeAll(async () => {
    isolatedUrl = await prepareIsolatedTestSchema(baseDatabaseUrl, 'ownership-transfer');
    database = createDatabase(parseDatabaseUrl(isolatedUrl, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    transferStore = new PostgresAppTransferStore(database);
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('moves the whole application and keeps its id, history and resources', async () => {
    const projectId = await seedApplication();
    const transfers = manager();
    const created = await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
      reason: 'Handing this to the team that runs it',
    });
    expect(created.transfer.status).toBe('pending');

    const accepted = await transfers.accept({
      transferId: created.transfer.id,
      callerOwnerRef: RECIPIENT,
      callerProof: RECIPIENT,
    });
    expect(accepted.transfer.status).toBe('accepted');

    const project = await projectRow(projectId);
    expect(project.id).toBe(projectId);
    expect(project.ownerRef).toBe(RECIPIENT);

    // Cascaded and explicitly moved rows now belong to the new owner.
    for (const table of [
      'workspaces',
      'revisions',
      'checkpoints',
      'app_metadata_events',
      'change_sets',
      'run_records',
      'app_trash_entries',
    ]) {
      expect(await countFor(table, projectId, RECIPIENT)).toBeGreaterThan(0);
      expect(await countFor(table, projectId, OWNER)).toBe(0);
    }

    // Account-scoped resources stayed behind.
    const files = await database.query<{ owner_ref: string }>(
      `select owner_ref from stored_objects where key like $1`,
      [`file-icon-${RUN}-%`],
    );
    expect(files.rows.length).toBeGreaterThan(0);
    expect(files.rows.every((row) => row.owner_ref === OWNER)).toBe(true);
    const usage = await database.query(
      `select owner_ref from usage_records where project_id = $1`,
      [projectId],
    );
    expect(usage.rows[0]?.owner_ref).toBe(OWNER);
    const charges = await database.query(
      `select owner_ref from message_charges where owner_ref = $1 limit 1`,
      [OWNER],
    );
    expect(charges.rows.length).toBe(1);

    // Connections were disconnected rather than carried over.
    expect(await countFor('sync_connections', projectId, RECIPIENT)).toBe(0);
    expect(await countFor('integration_refs', projectId, RECIPIENT)).toBe(0);

    // The branding pictures named the former owner's private files, so they go.
    const metadata = await database.query<{
      metadata: { app?: { icon?: unknown; cover?: unknown } };
    }>(`select metadata from projects where id = $1`, [projectId]);
    expect(metadata.rows[0]?.metadata.app?.icon).toBeNull();
    expect(metadata.rows[0]?.metadata.app?.cover).toBeNull();

    // The audit trail says what moved, without naming a single secret.
    const events = await transferStore.listEvents(created.transfer.id);
    expect(events.map((event) => event.kind)).toEqual([
      'transfer.created',
      'transfer.accepted',
      'ownership.changed',
    ]);
    const changed = events[2];
    expect(changed?.detail['toOwnerRef']).toBe(RECIPIENT);
    // The cascade carries the composite-key tables; the explicit moves are counted.
    expect((changed?.detail['moved'] as Record<string, number>)['app_metadata_events']).toBe(1);
    expect((changed?.detail['disconnected'] as Record<string, number>)['sync_connections']).toBe(1);
    expect(JSON.stringify(events)).not.toMatch(/file-icon|acme\/ledger/);
  });

  it('gives the former owner no access and the new owner full access', async () => {
    const projectId = await seedApplication();
    const transfers = manager();
    const created = await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
    });
    await transfers.accept({
      transferId: created.transfer.id,
      callerOwnerRef: RECIPIENT,
      callerProof: RECIPIENT,
    });

    // The project engine resolves by id and reports the new owner; the access
    // guard compares that against the caller, so the former owner is out.
    const project = await projectRow(projectId);
    expect(project.ownerRef).not.toBe(OWNER);
    expect(project.ownerRef).toBe(RECIPIENT);

    // And the transferred application is no longer in the former owner's list.
    const mine = await runWithOwner(OWNER, () => stores.projects.list());
    expect(mine.some((row) => row.id === projectId)).toBe(false);
    const theirs = await runWithOwner(RECIPIENT, () => stores.projects.list());
    expect(theirs.some((row) => row.id === projectId)).toBe(true);
  });

  it('rolls the whole move back when any step fails', async () => {
    const projectId = await seedApplication();
    const transfers = manager();
    const created = await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
    });

    // A constraint that refuses the row the move would write, added after the
    // project row has already been updated inside the transaction: this is the
    // partial state a naive implementation would leave behind.
    await database.query(
      `alter table app_trash_entries add constraint tmp_refuse_move
         check (not (project_id = '${projectId}' and owner_ref = '${RECIPIENT}'))`,
    );
    try {
      await expect(
        transfers.accept({
          transferId: created.transfer.id,
          callerOwnerRef: RECIPIENT,
          callerProof: RECIPIENT,
        }),
      ).rejects.toMatchObject({ code: 'TRANSFER_OWNERSHIP_CHANGE_FAILED' });

      const project = await projectRow(projectId);
      expect(project.ownerRef).toBe(OWNER);
      expect(await countFor('workspaces', projectId, OWNER)).toBe(1);
      expect(await countFor('app_trash_entries', projectId, OWNER)).toBe(1);
      const stillPending = await transferStore.get(created.transfer.id);
      expect(stillPending?.status).toBe('pending');
      expect(await transferStore.listEvents(created.transfer.id)).toHaveLength(1);
    } finally {
      await database.query(`alter table app_trash_entries drop constraint tmp_refuse_move`);
    }
  });

  it('moves exactly once when two acceptances race', async () => {
    const projectId = await seedApplication();
    const transfers = manager();
    const created = await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
    });
    const results = await Promise.allSettled([
      transfers.accept({
        transferId: created.transfer.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
      transfers.accept({
        transferId: created.transfer.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    const project = await projectRow(projectId);
    expect(project.ownerRef).toBe(RECIPIENT);
    const events = await transferStore.listEvents(created.transfer.id);
    expect(events.filter((event) => event.kind === 'ownership.changed')).toHaveLength(1);
  });

  it('refuses an expired request and leaves the application where it was', async () => {
    const projectId = await seedApplication();
    let clock = new Date('2026-12-21T10:00:00.000Z');
    const store = new PostgresAppTransferStore(database);
    const transfers = createOwnershipTransferManager({
      projects: {
        // Read straight from the table: the manager needs the row's real owner,
        // which is exactly what an owner-scoped repository would refuse to reveal
        // to anyone but that owner.
        async getProject(id: string) {
          const result = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where id = $1', [id]);
          const row = result.rows[0];
          if (row === undefined) throw new Error('not found');
          return {
            id: row.id,
            ownerRef: row.owner_ref,
            name: row.name,
            status: row.status,
            revision: Number(row.revision),
          };
        },
      },
      store,
      identity: identity(),
      newId: nextId,
      now: () => clock,
    });
    const created = await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
    });
    clock = new Date(Date.parse(created.transfer.expiresAt) + 60_000);
    await expect(
      transfers.accept({
        transferId: created.transfer.id,
        callerOwnerRef: RECIPIENT,
        callerProof: RECIPIENT,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_EXPIRED' });
    const project = await projectRow(projectId);
    expect(project.ownerRef).toBe(OWNER);
    const expired = await store.get(created.transfer.id);
    expect(expired?.status).toBe('expired');
  });

  it('allows only one open transfer per application in the schema itself', async () => {
    const projectId = await seedApplication();
    const transfers = manager();
    await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
    });
    await expect(
      transfers.create({
        projectId,
        callerOwnerRef: OWNER,
        callerProof: OWNER,
        recipientAccountRef: STRANGER,
      }),
    ).rejects.toMatchObject({ code: 'TRANSFER_ALREADY_PENDING' });
  });

  it('keeps the record across a restart and hides it from a stranger', async () => {
    const projectId = await seedApplication();
    const transfers = manager();
    const created = await transfers.create({
      projectId,
      callerOwnerRef: OWNER,
      callerProof: OWNER,
      recipientAccountRef: RECIPIENT,
    });
    await transfers.accept({
      transferId: created.transfer.id,
      callerOwnerRef: RECIPIENT,
      callerProof: RECIPIENT,
    });

    // A second store over a second connection pool: nothing in process memory.
    const secondDatabase = createDatabase(parseDatabaseUrl(isolatedUrl, { maxConnections: 2 }));
    try {
      const secondStore = new PostgresAppTransferStore(secondDatabase);
      const read = await secondStore.get(created.transfer.id);
      expect(read?.status).toBe('accepted');
      expect(read?.toOwnerRef).toBe(RECIPIENT);
      expect(await secondStore.listEvents(created.transfer.id)).toHaveLength(3);
      expect(await secondStore.listOutgoing(STRANGER)).toHaveLength(0);
      expect(await secondStore.listIncoming(STRANGER)).toHaveLength(0);
      const asStranger = await secondStore.get(created.transfer.id);
      expect(asStranger?.fromOwnerRef).toBe(OWNER);
    } finally {
      await secondDatabase.close();
    }

    const strangerView = manager();
    await expect(strangerView.get(created.transfer.id, STRANGER)).rejects.toMatchObject({
      code: 'TRANSFER_NOT_FOUND',
    });
  });
});
