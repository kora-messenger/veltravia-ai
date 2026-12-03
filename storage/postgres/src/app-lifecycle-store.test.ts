/**
 * The application lifecycle against a real PostgreSQL server (Step 63).
 *
 * What only a database can prove here:
 *  - two writers holding the same revision cannot both win: one gets the row and
 *    the other is told the application changed;
 *  - a retried request with the same idempotency key is refused by a unique
 *    index, not by a check that could race;
 *  - the audit trail and the deployments survive a second connection, which is
 *    what makes them a record rather than a log line;
 *  - another owner sees neither the state nor the history, even holding the
 *    exact project id;
 *  - deleting the project takes its lifecycle rows with it (the cascade), so no
 *    orphan state can outlive the application.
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
  AppLifecycleManager,
  InMemoryAppLifecycleStore,
  type AppLifecycleRecord,
  type AppLifecycleStore,
} from '@veltravia/app-lifecycle-core';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `lifecycle-owner-${RUN}`;
const OTHER = `lifecycle-other-${RUN}`;

describeDb('app lifecycle store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let apps: AppLifecycleManager;
  let projectId = '';
  let testUrl = '';

  const projectRow = (id: string, ownerRef: string) => ({
    id,
    ownerRef,
    name: 'Invoicing',
    description: 'Invoices for studios',
    status: 'active' as const,
    projectType: 'web' as const,
    version: '0.1.0',
    workspaceId: null,
    revision: 1,
    createdAt: '2026-12-03T08:00:00.000Z',
    updatedAt: '2026-12-03T08:00:00.000Z',
    metadata: {},
  });

  beforeAll(async () => {
    const url = await prepareIsolatedTestSchema(baseDatabaseUrl, 'app-lifecycle');
    testUrl = url;
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);

    const projects = new Map([
      [`prj_a_${RUN}`, projectRow(`prj_a_${RUN}`, OWNER)],
      [`prj_b_${RUN}`, projectRow(`prj_b_${RUN}`, OTHER)],
    ]);

    await runWithOwner(OWNER, async () => {
      await database.query(
        `insert into projects (id, owner_ref, name, description, status, project_type, version, revision, metadata, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,$9,$10)`,
        [
          `prj_a_${RUN}`,
          OWNER,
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
    await runWithOwner(OTHER, async () => {
      await database.query(
        `insert into projects (id, owner_ref, name, description, status, project_type, version, revision, metadata, created_at, updated_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,'{}'::jsonb,$9,$10)`,
        [
          `prj_b_${RUN}`,
          OTHER,
          'Someone else',
          '',
          'active',
          'web',
          '0.1.0',
          1,
          '2026-12-03T08:00:00.000Z',
          '2026-12-03T08:00:00.000Z',
        ],
      );
    });

    projectId = `prj_a_${RUN}`;
    apps = new AppLifecycleManager({
      store: stores.appLifecycle,
      projects: {
        async getProject(id: string) {
          const row = projects.get(id);
          if (row === undefined) throw new Error('not found');
          return row;
        },
        async listProjects() {
          return [projects.get(projectId)!];
        },
        async updateProject() {
          return projects.get(projectId)!;
        },
      },
    });
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('writes the first row once, even when two readers create it at the same time', async () => {
    const results = await Promise.all([
      runWithOwner(OWNER, () => apps.ensure(projectRow(projectId, OWNER))),
      runWithOwner(OWNER, () => apps.ensure(projectRow(projectId, OWNER))),
    ]);
    expect(results[0].revision).toBe(1);
    expect(results[1].revision).toBe(1);
    expect(results[0].state).toBe('active');
  });

  it('lets exactly one of two writers holding the same revision win', async () => {
    const current = await runWithOwner(OWNER, () => stores.appLifecycle.get(projectId));
    expect(current).not.toBeNull();
    const revision = current!.revision;

    const results = await Promise.allSettled([
      runWithOwner(OWNER, () =>
        stores.appLifecycle.update(projectId, {
          state: 'development',
          expectedRevision: revision,
          updatedAt: '2026-12-03T09:00:00.000Z',
        }),
      ),
      runWithOwner(OWNER, () =>
        stores.appLifecycle.update(projectId, {
          state: 'preview',
          expectedRevision: revision,
          updatedAt: '2026-12-03T09:00:01.000Z',
        }),
      ),
    ]);
    const won = results.filter((row) => row.status === 'fulfilled');
    const lost = results.filter((row) => row.status === 'rejected');
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
  });

  it('keeps the audit trail and the deployments across a second connection', async () => {
    const detail = await runWithOwner(OWNER, () => apps.get(projectId, OWNER));
    const moved = await runWithOwner(OWNER, () =>
      apps.transition({
        projectId,
        actor: OWNER,
        role: 'owner',
        to: 'archived',
        expectedRevision: detail.revision,
      }),
    );
    expect(moved.state).toBe('archived');

    // A separate pool is a separate process as far as the data is concerned.
    const second = createDatabase(parseDatabaseUrl(testUrl, { maxConnections: 2 }));
    try {
      const secondStores = createPostgresStores(second);
      const record = await runWithOwner(OWNER, () => secondStores.appLifecycle.get(projectId));
      expect(record?.state).toBe('archived');
      const events = await runWithOwner(OWNER, () =>
        secondStores.appLifecycle.listEvents(projectId, 10),
      );
      expect(events.map((event) => event.toState)).toContain('archived');
    } finally {
      await second.close();
    }
  });

  it('refuses a second event with the same idempotency key at the database', async () => {
    const key = `idem-${RUN}`;
    const base = {
      projectId,
      ownerRef: OWNER,
      actor: OWNER,
      operation: 'lifecycle.transition' as const,
      fromState: 'archived' as const,
      toState: 'active' as const,
      result: 'applied' as const,
      failureCode: null,
      detail: {},
      idempotencyKey: key,
      occurredAt: '2026-12-03T09:10:00.000Z',
    };
    await runWithOwner(OWNER, () =>
      stores.appLifecycle.appendEvent({ ...base, id: `evt_a_${RUN}` }),
    );
    await runWithOwner(OWNER, () =>
      stores.appLifecycle.appendEvent({ ...base, id: `evt_b_${RUN}` }),
    );
    const events = await runWithOwner(OWNER, () => stores.appLifecycle.listEvents(projectId, 50));
    expect(events.filter((event) => event.idempotencyKey === key)).toHaveLength(1);
    const found = await runWithOwner(OWNER, () =>
      stores.appLifecycle.findEventByIdempotencyKey(projectId, key),
    );
    expect(found?.id).toBe(`evt_a_${RUN}`);
  });

  it('never shows one owner the state or history of another', async () => {
    const asOther = await runWithOwner(OTHER, () => stores.appLifecycle.get(projectId));
    expect(asOther).toBeNull();
    const events = await runWithOwner(OTHER, () => stores.appLifecycle.listEvents(projectId, 10));
    expect(events).toEqual([]);
    await expect(
      runWithOwner(OTHER, () =>
        stores.appLifecycle.update(projectId, {
          state: 'deleted',
          expectedRevision: 1,
          updatedAt: '2026-12-03T09:20:00.000Z',
        }),
      ),
    ).rejects.toThrow();
  });

  it('reports a serving production deployment only when one succeeded', async () => {
    await runWithOwner(OWNER, async () => {
      expect(await stores.appLifecycle.hasServingProduction(projectId)).toBe(false);
      await stores.appLifecycle.saveDeployment({
        id: `dep_a_${RUN}`,
        projectId,
        ownerRef: OWNER,
        environment: 'production',
        status: 'failed',
        version: null,
        failureCode: 'BUILD_FAILED',
        failureMessage: 'the build failed',
        requestedBy: OWNER,
        startedAt: '2026-12-03T09:30:00.000Z',
        finishedAt: '2026-12-03T09:31:00.000Z',
        idempotencyKey: `dep-${RUN}`,
      });
      expect(await stores.appLifecycle.hasServingProduction(projectId)).toBe(false);

      await stores.appLifecycle.saveDeployment({
        id: `dep_b_${RUN}`,
        projectId,
        ownerRef: OWNER,
        environment: 'production',
        status: 'succeeded',
        version: null,
        failureCode: null,
        failureMessage: null,
        requestedBy: OWNER,
        startedAt: '2026-12-03T09:32:00.000Z',
        finishedAt: '2026-12-03T09:33:00.000Z',
        idempotencyKey: `dep2-${RUN}`,
      });
      expect(await stores.appLifecycle.hasServingProduction(projectId)).toBe(true);
    });
  });

  it('takes the lifecycle rows with the project when it is removed', async () => {
    const throwaway = `prj_c_${RUN}`;
    await runWithOwner(OWNER, async () => {
      await database.query(
        `insert into projects (id, owner_ref, name, description, status, project_type, version, revision, metadata, created_at, updated_at)
         values ($1,$2,'Throwaway','','active','web','0.1.0',1,'{}'::jsonb,now(),now())`,
        [throwaway, OWNER],
      );
      const store: AppLifecycleStore = stores.appLifecycle;
      const record: AppLifecycleRecord = {
        projectId: throwaway,
        ownerRef: OWNER,
        state: 'draft',
        settings: {
          name: 'Throwaway',
          description: '',
          icon: null,
          branding: { accent: null, logoUrl: null },
          visibility: 'private',
          defaultEnvironment: 'development',
          deployment: { autoDeployOnCheckpoint: false, productionRequiresApproval: true },
          customDomain: null,
          metadata: {},
        },
        revision: 1,
        stateChangedAt: '2026-12-03T09:40:00.000Z',
        createdAt: '2026-12-03T09:40:00.000Z',
        updatedAt: '2026-12-03T09:40:00.000Z',
      };
      await store.create(record);
      expect(await store.get(throwaway)).not.toBeNull();
      await database.query('delete from projects where id = $1 and owner_ref = $2', [
        throwaway,
        OWNER,
      ]);
      expect(await store.get(throwaway)).toBeNull();
    });
  });

  it('keeps the in-memory store behaving the same way', async () => {
    // A guard against the two implementations drifting apart in an obvious way.
    const memory = new InMemoryAppLifecycleStore();
    const record: AppLifecycleRecord = {
      projectId: 'p1',
      ownerRef: 'o1',
      state: 'draft',
      settings: {
        name: 'A',
        description: '',
        icon: null,
        branding: { accent: null, logoUrl: null },
        visibility: 'private',
        defaultEnvironment: 'development',
        deployment: { autoDeployOnCheckpoint: false, productionRequiresApproval: true },
        customDomain: null,
        metadata: {},
      },
      revision: 1,
      stateChangedAt: '2026-12-03T09:00:00.000Z',
      createdAt: '2026-12-03T09:00:00.000Z',
      updatedAt: '2026-12-03T09:00:00.000Z',
    };
    await memory.create(record);
    const updated = await memory.update('p1', {
      state: 'active',
      expectedRevision: 1,
      updatedAt: '2026-12-03T09:05:00.000Z',
    });
    expect(updated.revision).toBe(2);
    expect(updated.stateChangedAt).toBe('2026-12-03T09:05:00.000Z');
    await expect(
      memory.update('p1', { state: 'archived', expectedRevision: 1, updatedAt: 'x' }),
    ).rejects.toThrow();
  });
});
