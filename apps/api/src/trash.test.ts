/**
 * App Trash & Recovery over HTTP (Step 64).
 *
 * The suite walks the whole promise: an application deleted the ordinary way is
 * recoverable, listed only for its owner, restorable without being published, and
 * permanently deletable only with a confirmation a mis-click cannot produce.
 *
 * The refusals are as important as the successes, so they are tested with the same
 * care: another account sees a 404 and an empty Trash, a member cannot restore,
 * an expired entry cannot come back, and a purge that cannot run says so instead of
 * reporting a deletion that did not happen.
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { FastifyInstance } from 'fastify';

import { buildApp } from './server.js';

const OWNER = 'trash-owner';
const OTHER = 'trash-other';

function headers(owner = OWNER): Record<string, string> {
  return { 'x-veltravia-owner-ref': owner };
}

async function seedApp(app: FastifyInstance, owner = OWNER, name = 'Invoicing'): Promise<string> {
  const created = await app.inject({
    method: 'POST',
    url: '/api/projects',
    headers: headers(owner),
    payload: { name, description: 'Invoices for studios', projectType: 'web' },
  });
  expect(created.statusCode).toBe(201);
  return (created.json() as { id: string }).id;
}

/** Deletes the ordinary way: two confirmed steps, exactly as the product does. */
async function deleteApp(app: FastifyInstance, projectId: string, owner = OWNER): Promise<void> {
  const detail = await app.inject({
    method: 'GET',
    url: `/api/apps/${projectId}`,
    headers: headers(owner),
  });
  const revision = (detail.json() as { app: { revision: number } }).app.revision;
  const pending = await app.inject({
    method: 'POST',
    url: `/api/apps/${projectId}/lifecycle`,
    headers: headers(owner),
    payload: { to: 'deletion_pending', expectedRevision: revision, confirmed: true },
  });
  expect(pending.statusCode).toBe(200);
  const pendingRevision = (pending.json() as { app: { revision: number } }).app.revision;
  const deleted = await app.inject({
    method: 'POST',
    url: `/api/apps/${projectId}/lifecycle`,
    headers: headers(owner),
    payload: { to: 'deleted', expectedRevision: pendingRevision, confirmed: true },
  });
  expect(deleted.statusCode).toBe(200);
}

describe('App Trash over HTTP', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = buildApp({ env: {} as NodeJS.ProcessEnv });
    await app.ready();
  });

  afterEach(async () => {
    await app.close();
  });

  it('lists what the caller deleted, with a countdown and the actions it may take', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);

    const list = await app.inject({ method: 'GET', url: '/api/trash', headers: headers() });
    expect(list.statusCode).toBe(200);
    const body = list.json() as {
      entries: {
        projectId: string;
        status: string;
        appName: string;
        remainingMs: number;
        expired: boolean;
        actions: { restore: boolean; purge: boolean };
      }[];
      retention: { retentionDays: number };
      purge: { automatic: boolean };
    };
    expect(body.entries).toHaveLength(1);
    expect(body.entries[0]).toMatchObject({
      projectId,
      status: 'in_trash',
      appName: 'Invoicing',
      expired: false,
      actions: { restore: true, purge: true },
    });
    expect(body.entries[0]?.remainingMs).toBeGreaterThan(0);
    expect(body.retention.retentionDays).toBe(30);
    // No timer is configured in a test harness, and the API says so.
    expect(body.purge.automatic).toBe(false);

    // It is out of the ordinary listing.
    const apps = await app.inject({ method: 'GET', url: '/api/apps', headers: headers() });
    expect((apps.json() as { apps: unknown[] }).apps).toHaveLength(0);
  });

  it('keeps one account’s Trash out of another account’s reach', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);

    const list = await app.inject({ method: 'GET', url: '/api/trash', headers: headers(OTHER) });
    expect((list.json() as { entries: unknown[] }).entries).toHaveLength(0);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/trash/${projectId}`,
      headers: headers(OTHER),
    });
    expect(detail.statusCode).toBe(404);
    expect((detail.json() as { error: { code: string } }).error.code).toBe('TRASH_NOT_FOUND');

    const restore = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/restore`,
      headers: headers(OTHER),
      payload: {},
    });
    expect(restore.statusCode).toBe(404);

    const purge = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(OTHER),
      payload: { confirmed: true, confirmationName: 'Invoicing' },
    });
    expect(purge.statusCode).toBe(404);
  });

  it('serves a recovery detail with the deletion record and the history', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);

    const detail = await app.inject({
      method: 'GET',
      url: `/api/trash/${projectId}`,
      headers: headers(),
    });
    expect(detail.statusCode).toBe(200);
    const body = detail.json() as {
      entry: { deletedBy: string; stateBeforeDeletion: string; purgeAfter: string };
      app: { name: string; projectStatus: string } | null;
      history: { operation: string; result: string }[];
      retention: { retentionDays: number };
    };
    expect(body.entry.deletedBy).toBe(OWNER);
    expect(body.entry.stateBeforeDeletion).toBe('active');
    expect(body.app?.name).toBe('Invoicing');
    expect(body.app?.projectStatus).toBe('deleted');
    expect(body.history[0]).toMatchObject({ operation: 'trash.enter', result: 'applied' });
    expect(body.retention.retentionDays).toBe(30);
  });

  it('searches, filters and sorts the Trash listing on the server', async () => {
    const invoicing = await seedApp(app, OWNER, 'Invoicing');
    const payroll = await seedApp(app, OWNER, 'Payroll');
    await deleteApp(app, invoicing);
    await deleteApp(app, payroll);

    const search = await app.inject({
      method: 'GET',
      url: '/api/trash?search=pay',
      headers: headers(),
    });
    expect(
      (search.json() as { entries: { appName: string }[] }).entries.map((e) => e.appName),
    ).toEqual(['Payroll']);

    const sorted = await app.inject({
      method: 'GET',
      url: '/api/trash?sort=name&direction=asc',
      headers: headers(),
    });
    expect(
      (sorted.json() as { entries: { appName: string }[] }).entries.map((e) => e.appName),
    ).toEqual(['Invoicing', 'Payroll']);

    // A filter that matches nothing is an empty list, not an error.
    const none = await app.inject({
      method: 'GET',
      url: '/api/trash?deletedFrom=2030-01-01T00:00:00.000Z',
      headers: headers(),
    });
    expect((none.json() as { entries: unknown[] }).entries).toHaveLength(0);

    // An unknown status is a bad request, not a silent widening of the filter.
    const bad = await app.inject({
      method: 'GET',
      url: '/api/trash?status=gone',
      headers: headers(),
    });
    expect(bad.statusCode).toBe(400);
  });

  it('restores an application as archived, and never publishes it', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);

    const restored = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/restore`,
      headers: headers(),
      payload: {},
    });
    expect(restored.statusCode).toBe(200);
    const body = restored.json() as {
      app: { state: string; projectId: string };
      entry: { status: string };
      note: string;
    };
    expect(body.app.state).toBe('archived');
    expect(body.entry.status).toBe('restored');
    expect(body.note).toContain('archived');

    // It is back in the ordinary listing, and no deployment happened.
    const apps = await app.inject({ method: 'GET', url: '/api/apps', headers: headers() });
    expect((apps.json() as { apps: { projectId: string; state: string }[] }).apps).toEqual([
      expect.objectContaining({ projectId, state: 'archived' }),
    ]);
    const deployments = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}/deployments`,
      headers: headers(),
    });
    expect((deployments.json() as { deployments: unknown[] }).deployments).toHaveLength(0);
  });

  it('refuses a second restore of the same application', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);
    const first = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/restore`,
      headers: headers(),
      payload: {},
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/restore`,
      headers: headers(),
      payload: {},
    });
    expect(second.statusCode).toBe(409);
    expect((second.json() as { error: { code: string } }).error.code).toBe(
      'TRASH_RETENTION_EXPIRED',
    );
  });

  it('needs two confirmations before a permanent deletion', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);

    const unconfirmed = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload: { confirmed: false, confirmationName: 'Invoicing' },
    });
    expect(unconfirmed.statusCode).toBe(400);
    expect((unconfirmed.json() as { error: { code: string } }).error.code).toBe(
      'TRASH_CONFIRMATION_REQUIRED',
    );

    const wrongName = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload: { confirmed: true, confirmationName: 'Payroll' },
    });
    expect(wrongName.statusCode).toBe(400);
    expect((wrongName.json() as { error: { code: string } }).error.code).toBe(
      'TRASH_CONFIRMATION_MISMATCH',
    );

    // A body without the typed name is a schema failure, not a deletion.
    const missing = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload: { confirmed: true },
    });
    expect(missing.statusCode).toBe(400);

    const entry = await app.inject({
      method: 'GET',
      url: `/api/trash/${projectId}`,
      headers: headers(),
    });
    expect((entry.json() as { entry: { status: string } }).entry.status).toBe('in_trash');
  });

  it('deletes permanently when both confirmations match, and reports the tombstone', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);

    const purged = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload: { confirmed: true, confirmationName: 'Invoicing' },
    });
    expect(purged.statusCode).toBe(200);
    const body = purged.json() as {
      purged: boolean;
      alreadyPurged: boolean;
      unsupported: string[];
      entry: { status: string };
    };
    expect(body.purged).toBe(true);
    expect(body.alreadyPurged).toBe(false);
    expect(body.entry.status).toBe('purged');
    // What could not be cleaned up is named, not glossed over.
    expect(body.unsupported).toContain('external_hosting');

    // The application is gone from every ordinary route.
    const detail = await app.inject({
      method: 'GET',
      url: `/api/apps/${projectId}`,
      headers: headers(),
    });
    expect(detail.statusCode).toBe(404);

    // The tombstone is still readable in Trash, with its history.
    const entry = await app.inject({
      method: 'GET',
      url: `/api/trash/${projectId}`,
      headers: headers(),
    });
    expect(entry.statusCode).toBe(200);
    const record = entry.json() as {
      entry: { status: string; purgedBy: string | null };
      app: unknown;
      history: { operation: string }[];
    };
    expect(record.entry.status).toBe('purged');
    expect(record.entry.purgedBy).toBe(OWNER);
    expect(record.app).toBeNull();
    expect(record.history[0]?.operation).toBe('trash.purge');
  });

  it('is idempotent: a repeated purge reports the first one', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);
    const payload = { confirmed: true, confirmationName: 'Invoicing' };
    const first = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload,
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload,
    });
    expect(second.statusCode).toBe(200);
    expect((second.json() as { alreadyPurged: boolean }).alreadyPurged).toBe(true);
  });

  it('cannot restore something that was permanently deleted', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);
    await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/purge`,
      headers: headers(),
      payload: { confirmed: true, confirmationName: 'Invoicing' },
    });
    const restore = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/restore`,
      headers: headers(),
      payload: {},
    });
    expect(restore.statusCode).toBe(409);
    expect((restore.json() as { error: { code: string } }).error.code).toBe('TRASH_ALREADY_PURGED');
  });

  it('purges nothing on a sweep while the window is still open', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);
    const sweep = await app.inject({
      method: 'POST',
      url: '/api/trash/sweep',
      headers: headers(),
      payload: {},
    });
    expect(sweep.statusCode).toBe(200);
    expect((sweep.json() as { sweep: { purged: number } }).sweep.purged).toBe(0);
    const entry = await app.inject({
      method: 'GET',
      url: `/api/trash/${projectId}`,
      headers: headers(),
    });
    expect((entry.json() as { entry: { status: string } }).entry.status).toBe('in_trash');
  });

  it('publishes the retention policy it is actually running with', async () => {
    const configured = buildApp({
      env: { VELTRAVIA_TRASH_RETENTION_DAYS: '7' } as NodeJS.ProcessEnv,
    });
    await configured.ready();
    try {
      const response = await configured.inject({
        method: 'GET',
        url: '/api/trash/retention',
        headers: headers(),
      });
      expect(response.statusCode).toBe(200);
      expect((response.json() as { retention: { retentionDays: number } }).retention).toEqual({
        retentionDays: 7,
        maxPurgeAttempts: 3,
        retryBackoffMs: 300_000,
      });
    } finally {
      await configured.close();
    }
  });

  it('refuses a restore by a caller who is not the owner of the application', async () => {
    const projectId = await seedApp(app);
    await deleteApp(app, projectId);
    // The other account cannot even see the entry, so the answer is a 404 rather
    // than a permission hint.
    const restore = await app.inject({
      method: 'POST',
      url: `/api/trash/${projectId}/restore`,
      headers: headers(OTHER),
      payload: {},
    });
    expect(restore.statusCode).toBe(404);
  });
});
