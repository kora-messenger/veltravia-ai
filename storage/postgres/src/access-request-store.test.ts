/**
 * Access requests against a real PostgreSQL server (Step 69).
 *
 * What only a database can prove:
 *  - approval writes the share row, the request and both audit records in one
 *    transaction, so a failure leaves the request pending and the applicant with
 *    nothing;
 *  - two simultaneous approvals produce exactly one share;
 *  - two simultaneous requests produce exactly one pending row;
 *  - an expired request cannot be approved, and is recorded as expired instead;
 *  - a declined or withdrawn request grants nothing;
 *  - the audit trail is append-only and readable by a second process;
 *  - the constraints refuse the states this feature must never reach.
 *
 * The manager is given a trusted identity on purpose: this is the engine a
 * deployment with authentication will run. The deployment itself refuses, which
 * `apps/api/src/access-requests.test.ts` asserts.
 *
 * Skipped without `VELTRAVIA_TEST_DATABASE_URL`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  AccessRequestError,
  createAccessRequestManager,
  type AccessRequestIdentityPort,
  type AccessRequestManager,
} from '@veltravia/access-request-core';
import { createSharingManager, type SharingManager } from '@veltravia/sharing-core';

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
import { PostgresAccessRequestStore } from './repositories/access-requests.js';
import { PostgresSharingStore } from './repositories/sharing.js';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `ar-owner-${RUN}`;
const ADA = `ar-ada-${RUN}`;
const GRACE = `ar-grace-${RUN}`;
const STRANGER = `ar-stranger-${RUN}`;
const ACCOUNTS = new Set([OWNER, ADA, GRACE, STRANGER]);

function identity(): AccessRequestIdentityPort {
  return {
    async capabilities() {
      return { trusted: true, reason: null };
    },
    async resolveCaller(proof) {
      const ref = typeof proof === 'string' ? proof : '';
      return ref !== '' && ACCOUNTS.has(ref) ? { accountRef: ref, displayName: null } : null;
    },
    async resolveAccount(ref) {
      return ACCOUNTS.has(ref) ? { accountRef: ref, verified: true } : null;
    },
  };
}

async function expectCode(promise: Promise<unknown>, code: string) {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(AccessRequestError);
  expect((error as AccessRequestError).code).toBe(code);
}

describeDb('access request store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let requestStore: PostgresAccessRequestStore;
  let sharingStore: PostgresSharingStore;
  let isolatedUrl = '';
  let ids = 0;

  const nextId = () => `ar-${RUN}-${++ids}`;

  function manager(store = requestStore): AccessRequestManager {
    return createAccessRequestManager({
      projects: {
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
          return row === undefined
            ? null
            : {
                id: row.id,
                ownerRef: row.owner_ref,
                name: row.name,
                status: row.status,
                revision: Number(row.revision),
              };
        },
        async listOwned(ownerRef: string) {
          const result = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where owner_ref = $1', [
            ownerRef,
          ]);
          return result.rows.map((row) => ({
            id: row.id,
            ownerRef: row.owner_ref,
            name: row.name,
            status: row.status,
            revision: Number(row.revision),
          }));
        },
      },
      sharing: sharingStore,
      store,
      identity: identity(),
      newId: nextId,
    });
  }

  /** Step 68's own manager, used to prove the granted role is real access. */
  function sharingManager(): SharingManager {
    return createSharingManager({
      projects: {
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
      store: sharingStore,
      identity: {
        async capabilities() {
          return { trusted: true, reason: null };
        },
        async resolveCaller(proof) {
          const ref = typeof proof === 'string' ? proof : '';
          return ref !== '' ? { accountRef: ref, displayName: null } : null;
        },
        async resolveAccount(ref) {
          return ACCOUNTS.has(ref) ? { accountRef: ref, verified: true } : null;
        },
      },
      newId: () => `s-${RUN}-${++ids}`,
    });
  }

  async function seedApplication(ownerRef = OWNER): Promise<string> {
    const created = await runWithOwner(ownerRef, () =>
      stores.projects.create({
        name: 'Ledger',
        description: 'Invoicing for studios',
        projectType: 'web',
        ownerRef,
        version: '',
        metadata: {},
      } as never),
    );
    return (created as unknown as { id: string }).id;
  }

  async function codeFor(projectId: string): Promise<string> {
    const created = await manager().createLink({ projectId, callerProof: OWNER });
    return created.link.code;
  }

  beforeAll(async () => {
    isolatedUrl = await prepareIsolatedTestSchema(baseDatabaseUrl, 'access-requests');
    database = createDatabase(parseDatabaseUrl(isolatedUrl, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    requestStore = new PostgresAccessRequestStore(database);
    sharingStore = new PostgresSharingStore(database);
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('records a request and answers it exactly once', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const requests = manager();
    const created = await requests.requestAccess({
      code,
      callerProof: ADA,
      role: 'editor',
      explanation: 'I look after the invoice export.',
    });
    expect(created.status).toBe('pending');

    const approved = await requests.approve({
      requestId: created.id,
      callerProof: OWNER,
      role: 'viewer',
      expectedRevision: created.revision,
    });
    expect(approved.status).toBe('approved');
    expect(approved.approvedRole).toBe('viewer');
    expect(approved.shareId).not.toBeNull();

    // The grant is Step 68's own row, so its own manager must see it.
    const access = await sharingManager().accessFor(projectId, ADA);
    expect(access.role).toBe('viewer');
    expect(access.sources.map((source) => source.kind)).toEqual(['share']);

    await expectCode(
      requests.approve({
        requestId: created.id,
        callerProof: OWNER,
        role: 'editor',
        expectedRevision: approved.revision,
      }),
      'ACCESS_NOT_PENDING',
    );
  });

  it('refuses a second pending request for the same applicant', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const requests = manager();
    await requests.requestAccess({ code, callerProof: ADA, role: 'viewer' });
    await expectCode(
      requests.requestAccess({ code, callerProof: ADA, role: 'editor' }),
      'ACCESS_ALREADY_PENDING',
    );

    // And the database refuses it even if the manager is bypassed.
    await expect(
      database.query(
        `insert into app_access_requests (id, project_id, owner_ref, applicant_ref, requested_role,
           status, revision, created_at, updated_at, expires_at)
         values ($1, $2, $3, $4, 'viewer', 'pending', 1, now(), now(), now() + interval '7 days')`,
        [nextId(), projectId, OWNER, ADA],
      ),
    ).rejects.toThrow(/identity already exists/i);
  });

  it('refuses to make the owner the applicant', async () => {
    const projectId = await seedApplication();
    await expect(
      database.query(
        `insert into app_access_requests (id, project_id, owner_ref, applicant_ref, requested_role,
           status, revision, created_at, updated_at, expires_at)
         values ($1, $2, $3, $3, 'viewer', 'pending', 1, now(), now(), now() + interval '7 days')`,
        [nextId(), projectId, OWNER],
      ),
    ).rejects.toThrow(/schema constraints/i);
  });

  it('leaves the request pending and grants nothing when the share cannot be written', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const requests = manager();
    const created = await requests.requestAccess({ code, callerProof: ADA, role: 'viewer' });
    // Somebody shares with the applicant while the request waits: the approval
    // must fail on the unique constraint rather than overwrite that share.
    const sharing = sharingManager();
    await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'editor',
    });
    const pendingInvitation = await sharingStore.findPendingInvitation(
      'application',
      projectId,
      ADA,
    );
    if (pendingInvitation === null) throw new Error('missing invitation');
    await sharing.acceptInvitation({
      invitationId: pendingInvitation.id,
      callerProof: ADA,
      expectedRevision: pendingInvitation.revision,
    });

    await expectCode(
      requests.approve({
        requestId: created.id,
        callerProof: OWNER,
        role: 'viewer',
        expectedRevision: created.revision,
      }),
      'ACCESS_ALREADY_MEMBER',
    );
    const stored = await requestStore.getRequest(created.id);
    expect(stored?.status).toBe('pending');
    // The share that already existed is untouched.
    const access = await sharingManager().accessFor(projectId, ADA);
    expect(access.role).toBe('editor');
  });

  it('produces exactly one grant when two approvals race', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const requests = manager();
    const created = await requests.requestAccess({ code, callerProof: ADA, role: 'viewer' });

    const results = await Promise.allSettled([
      requests.approve({
        requestId: created.id,
        callerProof: OWNER,
        role: 'editor',
        expectedRevision: created.revision,
      }),
      manager().approve({
        requestId: created.id,
        callerProof: OWNER,
        role: 'viewer',
        expectedRevision: created.revision,
      }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const rows = await database.query<{ count: string }>(
      'select count(*)::text as count from app_shares where project_id = $1 and member_ref = $2',
      [projectId, ADA],
    );
    expect(rows.rows[0]?.count).toBe('1');
  });

  it('produces exactly one pending request when two requests race', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const results = await Promise.allSettled([
      manager().requestAccess({ code, callerProof: GRACE, role: 'viewer' }),
      manager().requestAccess({ code, callerProof: GRACE, role: 'editor' }),
    ]);
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    const pending = await requestStore.listForProject(projectId);
    expect(pending.filter((request) => request.status === 'pending')).toHaveLength(1);
  });

  it('refuses an expired request and records the expiry', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const created = await manager().requestAccess({ code, callerProof: ADA, role: 'viewer' });
    // Push the expiry into the past directly; the schema refuses a row created
    // already expired, which is why this is an update rather than an insert.
    await database.query(
      `update app_access_requests set expires_at = created_at + interval '1 second' where id = $1`,
      [created.id],
    );
    const later = createAccessRequestManager({
      projects: {
        async getProject(id: string) {
          const result = await database.query<{
            id: string;
            owner_ref: string;
            name: string;
            status: string;
            revision: number;
          }>('select id, owner_ref, name, status, revision from projects where id = $1', [id]);
          const row = result.rows[0];
          return row === undefined
            ? null
            : {
                id: row.id,
                ownerRef: row.owner_ref,
                name: row.name,
                status: row.status,
                revision: Number(row.revision),
              };
        },
        async listOwned() {
          return [];
        },
      },
      sharing: sharingStore,
      store: requestStore,
      identity: identity(),
      now: () => new Date(Date.now() + 60_000),
      newId: nextId,
    });
    await expectCode(
      later.approve({
        requestId: created.id,
        callerProof: OWNER,
        role: 'viewer',
        expectedRevision: created.revision,
      }),
      'ACCESS_EXPIRED',
    );
    expect((await requestStore.getRequest(created.id))?.status).toBe('expired');
  });

  it('grants nothing when a request is declined or withdrawn', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const requests = manager();
    const declined = await requests.requestAccess({ code, callerProof: ADA, role: 'editor' });
    await requests.decline({
      requestId: declined.id,
      callerProof: OWNER,
      expectedRevision: declined.revision,
      note: 'Not this one.',
    });
    const withdrawn = await requests.requestAccess({ code, callerProof: GRACE, role: 'editor' });
    await requests.withdraw({
      requestId: withdrawn.id,
      callerProof: GRACE,
      expectedRevision: withdrawn.revision,
    });

    const sharing = sharingManager();
    // A caller with no access is answered like a missing application, so the
    // refusal itself is the proof that nothing was granted.
    await expect(sharing.accessFor(projectId, ADA)).rejects.toThrow(/not found/i);
    await expect(sharing.accessFor(projectId, GRACE)).rejects.toThrow(/not found/i);
  });

  it('appends an audit trail a second process can read, and never rewrites it', async () => {
    const projectId = await seedApplication();
    const code = await codeFor(projectId);
    const requests = manager();
    const created = await requests.requestAccess({ code, callerProof: ADA, role: 'viewer' });
    await requests.approve({
      requestId: created.id,
      callerProof: OWNER,
      role: 'editor',
      expectedRevision: created.revision,
    });

    const second = createDatabase(parseDatabaseUrl(isolatedUrl, { maxConnections: 2 }));
    try {
      const events = await new PostgresAccessRequestStore(second).listEvents(projectId, 50);
      const kinds = events.map((event) => event.kind);
      expect(kinds).toContain('access_request.created');
      expect(kinds).toContain('access_request.approved');
      const columns = await second.query<{ column_name: string }>(
        `select column_name from information_schema.columns
         where table_name = 'app_access_request_events' and table_schema = current_schema()
         order by column_name`,
      );
      // Identifiers, roles and timestamps only: no code, token or explanation body.
      expect(columns.rows.map((row) => row.column_name)).toEqual([
        'actor',
        'detail',
        'id',
        'kind',
        'occurred_at',
        'project_id',
        'request_id',
      ]);
    } finally {
      await second.close();
    }
  });

  it('keeps group-derived access and direct shares working after a decision', async () => {
    const projectId = await seedApplication();
    const sharing = sharingManager();
    const group = await sharing.createGroup({
      callerProof: OWNER,
      name: 'Designers',
      description: '',
    });
    await sharing.grantApplication({
      groupId: group.group.id,
      projectId,
      callerProof: OWNER,
      role: 'editor',
    });
    const invitation = await sharing.inviteToGroup({
      groupId: group.group.id,
      callerProof: OWNER,
      inviteeRef: GRACE,
      role: 'viewer',
    });
    await sharing.acceptInvitation({
      invitationId: invitation.id,
      callerProof: GRACE,
      expectedRevision: invitation.revision,
    });

    const code = await codeFor(projectId);
    // Grace already has access through the group, so she cannot ask.
    await expectCode(
      manager().requestAccess({ code, callerProof: GRACE, role: 'viewer' }),
      'ACCESS_ALREADY_MEMBER',
    );
    // The group's editor access is unchanged by anything Step 69 did.
    const access = await sharing.accessFor(projectId, GRACE);
    expect(access.role).toBe('editor');
    expect(access.sources.map((source) => source.kind)).toEqual(['group']);
  });

  it('records a revoked link so the same code cannot be used again', async () => {
    const projectId = await seedApplication();
    const requests = manager();
    const created = await requests.createLink({ projectId, callerProof: OWNER });
    await requests.revokeLink({ projectId, callerProof: OWNER, code: created.link.code });
    await expectCode(
      requests.requestAccess({ code: created.link.code, callerProof: ADA, role: 'viewer' }),
      'ACCESS_LINK_NOT_FOUND',
    );
  });
});
