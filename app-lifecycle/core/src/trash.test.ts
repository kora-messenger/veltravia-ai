import { describe, expect, it } from 'vitest';

import type { Project } from '@veltravia/project-core';

import {
  AppLifecycleError,
  AppLifecycleManager,
  InMemoryAppLifecycleStore,
  InMemoryAppTrashStore,
  MAX_TRASH_RETENTION_DAYS,
  canPurgeEntry,
  canRestoreEntry,
  purgeDeadline,
  purgeRetryAllowed,
  resolveTrashPolicy,
  sortTrashEntries,
  trashRemaining,
  type AppLifecycleProjectsPort,
  type AppTrashStore,
  type TrashEntry,
  type TrashPolicy,
} from './index.js';

const POLICY: TrashPolicy = { retentionDays: 30, maxPurgeAttempts: 3, retryBackoffMs: 300_000 };

function project(over: Partial<Project> = {}): Project {
  return {
    id: 'prj_1',
    name: 'Invoicing',
    description: 'Invoices for small studios',
    status: 'active',
    projectType: 'web',
    ownerRef: 'owner_a',
    workspaceId: null,
    version: '0.1.0',
    revision: 1,
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-01T09:00:00.000Z',
    metadata: {},
    ...over,
  };
}

interface Harness {
  readonly manager: AppLifecycleManager;
  readonly store: InMemoryAppLifecycleStore;
  readonly trash: InMemoryAppTrashStore;
  readonly rows: Map<string, Project>;
  /** Moves every clock in the harness forward. */
  advance(milliseconds: number): void;
  setPurgeFails(fails: boolean): void;
}

function harness(
  options: {
    readonly projects?: Project[];
    readonly trash?: AppTrashStore;
    readonly withPurge?: boolean;
  } = {},
): Harness {
  const rows = new Map((options.projects ?? [project()]).map((row) => [row.id, row]));
  const store = new InMemoryAppLifecycleStore();
  const trash = new InMemoryAppTrashStore();
  let clock = Date.UTC(2026, 11, 3, 9, 0, 0);
  let tick = 0;
  let purgeFails = false;

  const projects: AppLifecycleProjectsPort = {
    async getProject(projectId) {
      const row = rows.get(projectId);
      if (row === undefined) throw new Error('not found');
      return row;
    },
    async listProjects(query) {
      const all = [...rows.values()];
      if (query?.ownerRef !== undefined) return all.filter((r) => r.ownerRef === query.ownerRef);
      return all;
    },
    async updateProject(projectId, patch, expectedRevision) {
      const row = rows.get(projectId);
      if (row === undefined) throw new Error('not found');
      if (row.revision !== expectedRevision) throw new Error('stale');
      const next: Project = {
        ...row,
        ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.description === undefined ? {} : { description: patch.description }),
        revision: row.revision + 1,
      };
      rows.set(projectId, next);
      return next;
    },
    async setProjectStatus(projectId, status, expectedRevision) {
      const row = rows.get(projectId);
      if (row === undefined) throw new Error('not found');
      if (row.revision !== expectedRevision) throw new Error('stale');
      const next: Project = { ...row, status, revision: row.revision + 1 };
      rows.set(projectId, next);
      return next;
    },
    ...(options.withPurge === false
      ? {}
      : {
          async purgeProject(projectId: string) {
            if (purgeFails) throw new Error('storage_unavailable');
            const existed = rows.delete(projectId);
            return { deleted: existed, unsupported: ['external_hosting'] as const };
          },
        }),
  };

  const manager = new AppLifecycleManager({
    store,
    projects,
    trash: options.trash ?? trash,
    policy: POLICY,
    generateId: () => `id_${++tick}`,
    now: () => new Date(clock + tick++),
  });

  return {
    manager,
    store,
    trash,
    rows,
    advance(milliseconds) {
      clock += milliseconds;
    },
    setPurgeFails(fails) {
      purgeFails = fails;
    },
  };
}

/** Puts the application into Trash the way the product does: two confirmed steps. */
async function deleteToTrash(h: Harness, projectId = 'prj_1'): Promise<void> {
  const detail = await h.manager.get(projectId, 'owner_a');
  await h.manager.transition({
    projectId,
    actor: 'owner_a',
    role: 'owner',
    to: 'deletion_pending',
    expectedRevision: detail.revision,
    confirmed: true,
  });
  const pending = await h.manager.get(projectId, 'owner_a');
  await h.manager.transition({
    projectId,
    actor: 'owner_a',
    role: 'owner',
    to: 'deleted',
    expectedRevision: pending.revision,
    confirmed: true,
  });
}

describe('the retention policy', () => {
  it('defaults to thirty days and is configurable inside its bounds', () => {
    expect(resolveTrashPolicy({}).retentionDays).toBe(30);
    expect(resolveTrashPolicy({ VELTRAVIA_TRASH_RETENTION_DAYS: '7' }).retentionDays).toBe(7);
    // Out of range values are clamped rather than accepted.
    expect(resolveTrashPolicy({ VELTRAVIA_TRASH_RETENTION_DAYS: '0' }).retentionDays).toBe(1);
    expect(resolveTrashPolicy({ VELTRAVIA_TRASH_RETENTION_DAYS: '9999' }).retentionDays).toBe(
      MAX_TRASH_RETENTION_DAYS,
    );
    // Nonsense falls back to the documented default instead of "delete now".
    expect(resolveTrashPolicy({ VELTRAVIA_TRASH_RETENTION_DAYS: 'soon' }).retentionDays).toBe(30);
    expect(resolveTrashPolicy({}).maxPurgeAttempts).toBe(3);
  });

  it('puts the deadline exactly one retention window after the deletion', () => {
    const deletedAt = new Date('2026-12-03T09:00:00.000Z');
    expect(purgeDeadline(deletedAt, POLICY)).toBe('2027-01-02T09:00:00.000Z');
  });

  it('measures what is left from the deadline, and reports expiry honestly', () => {
    const entry = { purgeAfter: '2026-12-10T00:00:00.000Z' };
    expect(trashRemaining(entry, new Date('2026-12-09T00:00:00.000Z'))).toEqual({
      remainingMs: 86_400_000,
      expired: false,
    });
    expect(trashRemaining(entry, new Date('2026-12-10T00:00:00.000Z')).expired).toBe(true);
    expect(trashRemaining(entry, new Date('2026-12-11T00:00:00.000Z')).remainingMs).toBe(0);
  });
});

describe('the restore rules', () => {
  const entry = { status: 'in_trash' as const, purgeAfter: '2026-12-10T00:00:00.000Z' };

  it('allows a restore inside the window', () => {
    expect(canRestoreEntry(entry, new Date('2026-12-05T00:00:00.000Z')).allowed).toBe(true);
  });

  it('refuses once the window has closed, even if the purge has not run yet', () => {
    const verdict = canRestoreEntry(entry, new Date('2026-12-10T00:00:01.000Z'));
    expect(verdict.allowed).toBe(false);
    expect(verdict.reason).toContain('recovery period');
  });

  it('refuses a purged entry, a restored one and one being restored', () => {
    expect(canRestoreEntry({ ...entry, status: 'purged' }, new Date()).allowed).toBe(false);
    expect(canRestoreEntry({ ...entry, status: 'restored' }, new Date()).allowed).toBe(false);
    expect(canRestoreEntry({ ...entry, status: 'restoring' }, new Date()).allowed).toBe(false);
  });
});

describe('the purge rules', () => {
  const entry = { status: 'in_trash' as const, purgeAttempts: 0 };

  it('allows a manual purge and stops after the attempt ceiling', () => {
    expect(canPurgeEntry(entry, { automatic: false, maxAttempts: 3 }).allowed).toBe(true);
    const spent = canPurgeEntry(
      { ...entry, purgeAttempts: 3 },
      { automatic: false, maxAttempts: 3 },
    );
    expect(spent.allowed).toBe(false);
    expect(spent.reason).toContain('3 times');
  });

  it('never purges something that was restored or is already gone', () => {
    expect(
      canPurgeEntry({ ...entry, status: 'restored' }, { automatic: true, maxAttempts: 3 }).allowed,
    ).toBe(false);
    expect(
      canPurgeEntry({ ...entry, status: 'purged' }, { automatic: false, maxAttempts: 3 }).allowed,
    ).toBe(false);
  });

  it('waits out the backoff between attempts', () => {
    expect(
      purgeRetryAllowed({ lastPurgeAttemptAt: null }, POLICY, new Date('2026-12-03T09:00:00Z')),
    ).toBe(true);
    expect(
      purgeRetryAllowed(
        { lastPurgeAttemptAt: '2026-12-03T09:00:00.000Z' },
        POLICY,
        new Date('2026-12-03T09:01:00.000Z'),
      ),
    ).toBe(false);
    expect(
      purgeRetryAllowed(
        { lastPurgeAttemptAt: '2026-12-03T09:00:00.000Z' },
        POLICY,
        new Date('2026-12-03T09:06:00.000Z'),
      ),
    ).toBe(true);
  });
});

describe('sorting the Trash list', () => {
  const row = (over: Partial<TrashEntry>): TrashEntry => ({
    projectId: 'prj',
    ownerRef: 'owner_a',
    appName: 'App',
    appDescription: '',
    projectType: 'web',
    workspaceId: null,
    stateBeforeDeletion: 'active',
    lifecycleRevisionAtDeletion: 3,
    projectRevisionAtDeletion: 2,
    deletedAt: '2026-12-01T00:00:00.000Z',
    deletedBy: 'owner_a',
    purgeAfter: '2026-12-31T00:00:00.000Z',
    status: 'in_trash',
    purgeAttempts: 0,
    lastPurgeAttemptAt: null,
    lastFailureCode: null,
    restoredAt: null,
    restoredBy: null,
    purgedAt: null,
    purgedBy: null,
    revision: 1,
    updatedAt: '2026-12-01T00:00:00.000Z',
    ...over,
  });

  it('sorts by name, deletion date and deadline, in both directions', () => {
    const alpha = row({ projectId: 'a', appName: 'Alpha', deletedAt: '2026-12-02T00:00:00.000Z' });
    const beta = row({ projectId: 'b', appName: 'beta', deletedAt: '2026-12-01T00:00:00.000Z' });
    expect(sortTrashEntries([beta, alpha], 'name', 'asc').map((e) => e.projectId)).toEqual([
      'a',
      'b',
    ]);
    expect(sortTrashEntries([alpha, beta], 'deleted', 'desc').map((e) => e.projectId)).toEqual([
      'a',
      'b',
    ]);
    expect(sortTrashEntries([alpha, beta], 'deleted', 'asc').map((e) => e.projectId)).toEqual([
      'b',
      'a',
    ]);
  });
});

describe('deleting an application', () => {
  it('moves it into Trash instead of destroying it, and keeps what recovery needs', async () => {
    const h = harness();
    await deleteToTrash(h);

    const entry = await h.trash.get('prj_1');
    expect(entry).not.toBeNull();
    expect(entry?.status).toBe('in_trash');
    expect(entry?.appName).toBe('Invoicing');
    expect(entry?.deletedBy).toBe('owner_a');
    expect(entry?.stateBeforeDeletion).toBe('active');
    expect(entry?.lifecycleRevisionAtDeletion).toBeGreaterThan(0);
    // The deadline is the policy's window, not a number typed by a caller.
    expect(Date.parse(entry?.purgeAfter ?? '')).toBe(
      Date.parse(entry?.deletedAt ?? '') + 30 * 86_400_000,
    );

    // The application's own row is untouched apart from its status: the files,
    // workspaces and history it owns are still there.
    expect(h.rows.get('prj_1')?.status).toBe('deleted');
    expect(h.rows.get('prj_1')?.name).toBe('Invoicing');

    // It is out of the ordinary listing and in the Trash listing.
    expect(await h.manager.list({ ownerRef: 'owner_a' })).toHaveLength(0);
    const trash = await h.manager.listTrash({ ownerRef: 'owner_a' });
    expect(trash).toHaveLength(1);
    expect(trash[0]?.actions).toEqual({ restore: true, purge: true });
    // The countdown is measured from the deadline at read time, so it is a few
    // milliseconds under the full window by the time it is asked for.
    expect(trash[0]?.remainingMs).toBeGreaterThan(30 * 86_400_000 - 1000);
    expect(trash[0]?.retentionDays).toBe(30);
    expect(trash[0]?.expired).toBe(false);
  });

  it('keeps another account out of the Trash entry entirely', async () => {
    const h = harness();
    await deleteToTrash(h);
    await expect(h.manager.trashDetail('prj_1', 'owner_b')).rejects.toMatchObject({
      code: 'TRASH_NOT_FOUND',
    });
    expect(await h.manager.listTrash({ ownerRef: 'owner_b' })).toEqual([]);
  });

  it('refuses a delete it cannot make safe, rather than half-deleting', async () => {
    // A deployment with no project-status writer must not enter Trash at all.
    const rows = new Map([['prj_1', project()]]);
    const manager = new AppLifecycleManager({
      store: new InMemoryAppLifecycleStore(),
      projects: {
        async getProject(id) {
          const row = rows.get(id);
          if (row === undefined) throw new Error('not found');
          return row;
        },
        async listProjects() {
          return [...rows.values()];
        },
        async updateProject(id) {
          return rows.get(id) as Project;
        },
      },
      policy: POLICY,
    });
    const detail = await manager.get('prj_1', 'owner_a');
    await manager.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'deletion_pending',
      expectedRevision: detail.revision,
      confirmed: true,
    });
    const pending = await manager.get('prj_1', 'owner_a');
    await expect(
      manager.transition({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        to: 'deleted',
        expectedRevision: pending.revision,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'TRASH_PURGE_BLOCKED' });
  });
});

describe('restoring an application', () => {
  it('brings it back archived, with its identity and its Trash record kept', async () => {
    const h = harness();
    await deleteToTrash(h);

    const restored = await h.manager.restoreFromTrash({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
    });
    expect(restored.app.state).toBe('archived');
    expect(restored.app.name).toBe('Invoicing');
    expect(restored.trash.status).toBe('restored');
    expect(restored.trash.restoredBy).toBe('owner_a');
    // The project is usable again: status archived, not deleted.
    expect(h.rows.get('prj_1')?.status).toBe('archived');
    // And it is back in the ordinary listing.
    expect(await h.manager.list({ ownerRef: 'owner_a' })).toHaveLength(1);

    const history = await h.trash.listEvents('prj_1', 20);
    expect(history.map((event) => `${event.operation}:${event.result}`)).toEqual([
      'trash.restore:applied',
      'trash.enter:applied',
    ]);
  });

  it('refuses after the recovery period has ended', async () => {
    const h = harness();
    await deleteToTrash(h);
    h.advance(31 * 86_400_000);
    await expect(
      h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'owner' }),
    ).rejects.toMatchObject({ code: 'TRASH_RETENTION_EXPIRED' });
  });

  it('refuses after a permanent deletion, and says why', async () => {
    const h = harness();
    await deleteToTrash(h);
    await h.manager.purgeFromTrash({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      confirmed: true,
      confirmationName: 'Invoicing',
    });
    await expect(
      h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'owner' }),
    ).rejects.toMatchObject({ code: 'TRASH_ALREADY_PURGED' });
  });

  it('lets only one of two simultaneous restores win', async () => {
    const h = harness();
    await deleteToTrash(h);
    const [first, second] = await Promise.allSettled([
      h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'owner' }),
      h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'owner' }),
    ]);
    expect(first.status).toBe('fulfilled');
    expect(second.status).toBe('rejected');
    const entry = await h.trash.get('prj_1');
    expect(entry?.status).toBe('restored');
  });

  it('refuses a restore by someone who does not own the application', async () => {
    const h = harness();
    await deleteToTrash(h);
    await expect(
      h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_b', role: 'member' }),
    ).rejects.toMatchObject({ code: 'TRASH_NOT_FOUND' });
  });

  it('records a refused restore attempt by a member', async () => {
    const h = harness();
    await deleteToTrash(h);
    await expect(
      h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'member' }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_FORBIDDEN_ROLE' });
    const history = await h.trash.listEvents('prj_1', 10);
    expect(history[0]?.operation).toBe('trash.denied');
    expect(history[0]?.failureCode).toBe('FORBIDDEN_ROLE');
  });
});

describe('permanently deleting an application', () => {
  it('needs a confirmation and the application name typed exactly', async () => {
    const h = harness();
    await deleteToTrash(h);
    await expect(
      h.manager.purgeFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'owner' }),
    ).rejects.toMatchObject({ code: 'TRASH_CONFIRMATION_REQUIRED' });
    await expect(
      h.manager.purgeFromTrash({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        confirmed: true,
        confirmationName: 'invoicing ',
      }),
    ).resolves.toMatchObject({ purged: true });
  });

  it('refuses a name that does not match, and changes nothing', async () => {
    const h = harness();
    await deleteToTrash(h);
    await expect(
      h.manager.purgeFromTrash({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        confirmed: true,
        confirmationName: 'Payroll',
      }),
    ).rejects.toMatchObject({ code: 'TRASH_CONFIRMATION_MISMATCH' });
    expect((await h.trash.get('prj_1'))?.status).toBe('in_trash');
    expect(h.rows.has('prj_1')).toBe(true);
  });

  it('removes the application and leaves an auditable tombstone', async () => {
    const h = harness();
    await deleteToTrash(h);
    const result = await h.manager.purgeFromTrash({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      confirmed: true,
      confirmationName: 'Invoicing',
    });
    expect(result.purged).toBe(true);
    expect(result.unsupported).toEqual(['external_hosting']);
    expect(h.rows.has('prj_1')).toBe(false);

    const entry = await h.trash.get('prj_1');
    expect(entry?.status).toBe('purged');
    expect(entry?.purgedBy).toBe('owner_a');
    const history = await h.trash.listEvents('prj_1', 10);
    expect(history.map((event) => `${event.operation}:${event.result}`)).toEqual([
      'trash.purge:applied',
      'trash.purge_attempt:applied',
      'trash.enter:applied',
    ]);
    // The tombstone names what could not be cleaned up, instead of claiming it was.
    expect(history[0]?.detail['unsupported']).toEqual(['external_hosting']);
  });

  it('is idempotent: a second purge reports that it was already done', async () => {
    const h = harness();
    await deleteToTrash(h);
    await h.manager.purgeFromTrash({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      confirmed: true,
      confirmationName: 'Invoicing',
    });
    const again = await h.manager.purgeFromTrash({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      confirmed: true,
      confirmationName: 'Invoicing',
    });
    expect(again).toMatchObject({ purged: true, alreadyPurged: true });
  });

  it('keeps the entry recoverable when the deletion itself fails', async () => {
    const h = harness();
    await deleteToTrash(h);
    h.setPurgeFails(true);
    await expect(
      h.manager.purgeFromTrash({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        confirmed: true,
        confirmationName: 'Invoicing',
      }),
    ).rejects.toMatchObject({ code: 'TRASH_PURGE_FAILED' });

    const entry = await h.trash.get('prj_1');
    expect(entry?.status).toBe('purge_failed');
    expect(entry?.purgeAttempts).toBe(1);
    expect(entry?.lastFailureCode).toContain('storage_unavailable');
    // The application is still there, and still restorable.
    expect(h.rows.has('prj_1')).toBe(true);
    expect(
      (await h.manager.restoreFromTrash({ projectId: 'prj_1', actor: 'owner_a', role: 'owner' }))
        .app.state,
    ).toBe('archived');
  });

  it('refuses once the attempt ceiling is reached', async () => {
    const h = harness();
    await deleteToTrash(h);
    h.setPurgeFails(true);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      h.advance(6 * 60_000);
      await expect(
        h.manager.purgeFromTrash({
          projectId: 'prj_1',
          actor: 'owner_a',
          role: 'owner',
          confirmed: true,
          confirmationName: 'Invoicing',
        }),
      ).rejects.toBeInstanceOf(AppLifecycleError);
    }
    const entry = await h.trash.get('prj_1');
    expect(entry?.purgeAttempts).toBe(3);
    await expect(
      h.manager.purgeFromTrash({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        confirmed: true,
        confirmationName: 'Invoicing',
      }),
    ).rejects.toMatchObject({ code: 'TRASH_PURGE_BLOCKED' });
  });

  it('refuses to purge for a deployment with no deletion adapter, and says so', async () => {
    const h = harness({ withPurge: false });
    await deleteToTrash(h);
    await expect(
      h.manager.purgeFromTrash({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        confirmed: true,
        confirmationName: 'Invoicing',
      }),
    ).rejects.toMatchObject({ code: 'TRASH_PURGE_BLOCKED' });
    const history = await h.trash.listEvents('prj_1', 5);
    expect(history[0]).toMatchObject({
      operation: 'trash.purge',
      result: 'refused',
      failureCode: 'NO_DELETION_ADAPTER',
    });
  });
});

describe('the automatic sweep', () => {
  it('only takes entries whose deadline has passed', async () => {
    const h = harness();
    await deleteToTrash(h);
    expect(await h.manager.sweepTrash()).toMatchObject({ examined: 0, purged: 0 });

    h.advance(31 * 86_400_000);
    expect(await h.manager.sweepTrash()).toMatchObject({ examined: 1, purged: 1 });
    expect((await h.trash.get('prj_1'))?.status).toBe('purged');
    expect(h.rows.has('prj_1')).toBe(false);
  });

  it('does not purge an application a restore has claimed', async () => {
    const h = harness();
    await deleteToTrash(h);
    const entry = (await h.trash.get('prj_1')) as TrashEntry;
    // A restore in flight, left behind by an interrupted process.
    await h.trash.update('prj_1', {
      status: 'restoring',
      expectedRevision: entry.revision,
      updatedAt: new Date().toISOString(),
    });
    h.advance(31 * 86_400_000);
    expect(await h.manager.sweepTrash()).toMatchObject({ examined: 1, purged: 0, deferred: 1 });
    expect(h.rows.has('prj_1')).toBe(true);
  });

  it('leaves a failed entry alone until its backoff has passed', async () => {
    const h = harness();
    await deleteToTrash(h);
    h.advance(31 * 86_400_000);
    h.setPurgeFails(true);
    expect(await h.manager.sweepTrash()).toMatchObject({ purged: 0, failed: 1 });

    // Immediately afterwards the backoff defers it rather than hammering storage.
    expect(await h.manager.sweepTrash()).toMatchObject({ purged: 0, deferred: 1 });

    h.setPurgeFails(false);
    h.advance(6 * 60_000);
    expect(await h.manager.sweepTrash()).toMatchObject({ purged: 1 });
  });

  it('sweeps one account when asked to', async () => {
    const h = harness({
      projects: [
        project({ id: 'prj_1', ownerRef: 'owner_a' }),
        project({ id: 'prj_2', ownerRef: 'owner_b', name: 'Payroll' }),
      ],
    });
    await deleteToTrash(h, 'prj_1');
    await deleteToTrash(h, 'prj_2');
    h.advance(31 * 86_400_000);
    expect(await h.manager.sweepTrash({ ownerRef: 'owner_a' })).toMatchObject({ purged: 1 });
    expect(h.rows.has('prj_2')).toBe(true);
    expect(
      await h.trash.listDueOwners(new Date(Date.now() + 40 * 86_400_000).toISOString()),
    ).toEqual(['owner_b']);
  });
});
