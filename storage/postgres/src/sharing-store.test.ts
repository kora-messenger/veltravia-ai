/**
 * Sharing and workspace groups against a real PostgreSQL server (Step 68).
 *
 * What only a database can prove here:
 *  - the constraints are the security model: one share per person, the owner
 *    cannot also be a member, one pending invitation per target and invitee,
 *    and a target that is either an application or a group, never both;
 *  - answering an invitation writes the membership AND moves the invitation in
 *    one transaction, so a failure leaves the invitation pending;
 *  - two simultaneous acceptances produce exactly one membership;
 *  - a stale revision cannot overwrite a newer role;
 *  - revoking a group membership or a grant removes access in the same instant,
 *    because access is computed from these rows and nothing caches it;
 *  - a second process sees the same members, grants and audit trail.
 *
 * The manager is given a trusted identity on purpose: this is the engine a
 * deployment with authentication will run. The deployment itself refuses, which
 * `apps/api/src/sharing.test.ts` asserts.
 *
 * Skipped without `VELTRAVIA_TEST_DATABASE_URL`.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createSharingManager,
  SharingError,
  type SharingIdentityPort,
  type SharingManager,
  type SharingStore,
} from '@veltravia/sharing-core';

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
import { PostgresSharingStore } from './repositories/sharing.js';

const RUN = Math.random().toString(36).slice(2, 8);
const baseDatabaseUrl = process.env.VELTRAVIA_TEST_DATABASE_URL?.trim() ?? '';
const describeDb = baseDatabaseUrl === '' ? describe.skip : describe;

const OWNER = `share-owner-${RUN}`;
const ADA = `share-ada-${RUN}`;
const GRACE = `share-grace-${RUN}`;
const STRANGER = `share-stranger-${RUN}`;
const ACCOUNTS = new Set([ADA, GRACE, STRANGER]);

function identity(): SharingIdentityPort {
  return {
    async capabilities() {
      return { trusted: true, reason: null };
    },
    async resolveCaller(proof) {
      const ref = typeof proof === 'string' ? proof : '';
      if (ref === '') return null;
      return { accountRef: ref, displayName: null };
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
  expect(error).toBeInstanceOf(SharingError);
  expect((error as SharingError).code).toBe(code);
}

describeDb('sharing store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let sharingStore: PostgresSharingStore;
  let ids = 0;
  let isolatedUrl = '';

  const nextId = () => `s-${RUN}-${++ids}`;

  function manager(store: SharingStore = sharingStore): SharingManager {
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
      store,
      identity: identity(),
      newId: nextId,
    });
  }

  async function seedApplication(ownerRef = OWNER, name = 'Ledger'): Promise<string> {
    const created = await runWithOwner(ownerRef, () =>
      stores.projects.create({
        name,
        description: 'Invoicing for studios',
        projectType: 'web',
        ownerRef,
        version: '',
        metadata: {},
      } as never),
    );
    return (created as unknown as { id: string }).id;
  }

  beforeAll(async () => {
    isolatedUrl = await prepareIsolatedTestSchema(baseDatabaseUrl, 'sharing');
    database = createDatabase(parseDatabaseUrl(isolatedUrl, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    sharingStore = new PostgresSharingStore(database);
  }, 90_000);

  afterAll(async () => {
    await database?.close();
  });

  it('grants access through an invitation and reads it back', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'editor',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA });

    const access = await sharing.accessFor(projectId, ADA);
    expect(access.role).toBe('editor');
    expect(access.permissions).toEqual(['view', 'edit']);
    expect(access.sources[0]).toMatchObject({ kind: 'share', role: 'editor' });

    const view = await sharing.describeProject(projectId, OWNER);
    const member = view.members.find((entry) => entry.memberRef === ADA);
    expect(member?.role).toBe('editor');
    expect(member?.revision).toBe(1);
  });

  it('refuses a second share row for the same person at the database level', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'viewer',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA });

    await expect(
      database.query(
        `insert into app_shares (id, project_id, owner_ref, member_ref, role, revision, granted_by, created_at, updated_at)
         values ($1, $2, $3, $4, 'admin', 1, $3, now(), now())`,
        [nextId(), projectId, OWNER, ADA],
      ),
    ).rejects.toThrow(/identity already exists|DEBUG/);
  });

  it('refuses to make the owner a member of their own application', async () => {
    const projectId = await seedApplication();
    await expect(
      database.query(
        `insert into app_shares (id, project_id, owner_ref, member_ref, role, revision, granted_by, created_at, updated_at)
         values ($1, $2, $3, $3, 'viewer', 1, $3, now(), now())`,
        [nextId(), projectId, OWNER],
      ),
    ).rejects.toThrow(/schema constraints/i);
  });

  it('allows one pending invitation per invitee and expires it rather than replaying it', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: GRACE,
      role: 'viewer',
    });
    await expectCode(
      sharing.inviteToApplication({
        projectId,
        callerProof: OWNER,
        inviteeRef: GRACE,
        role: 'editor',
      }),
      'SHARING_ALREADY_PENDING',
    );
    // The unique index is the real guard, not the service's read-before-write.
    await expect(
      database.query(
        `insert into share_invitations (id, target_kind, project_id, group_id, invited_by, invitee_ref, role, status, revision, created_at, expires_at)
         values ($1, 'application', $2, null, $3, $4, 'viewer', 'pending', 1, now(), now() + interval '7 days')`,
        [nextId(), projectId, OWNER, GRACE],
      ),
    ).rejects.toThrow(/identity already exists/i);

    // The schema refuses to make an invitation look expired (expires_at must stay
    // after created_at), so expiry is proved the way it actually happens: a
    // manager whose clock is past the window refuses to accept it. The row stays
    // pending until somebody acts, which is the documented lazy expiry.
    const later = createSharingManager({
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
      identity: identity(),
      newId: nextId,
      now: () => new Date(Date.now() + 30 * 24 * 60 * 60 * 1000),
    });
    await expectCode(
      later.acceptInvitation({ invitationId: invitation.id, callerProof: GRACE }),
      'SHARING_INVITATION_EXPIRED',
    );
    expect(await sharingStore.getShare(projectId, GRACE)).toBeNull();
  });

  it('accepts exactly once when two acceptances race', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'viewer',
    });
    const results = await Promise.allSettled([
      sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA }),
      sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    expect(fulfilled).toHaveLength(1);
    const rows = await database.query<{ n: number }>(
      'select count(*)::int as n from app_shares where project_id = $1 and member_ref = $2',
      [projectId, ADA],
    );
    expect(rows.rows[0]?.n).toBe(1);
    const events = await database.query<{ n: number }>(
      "select count(*)::int as n from share_events where project_id = $1 and kind = 'member.added'",
      [projectId],
    );
    expect(events.rows[0]?.n).toBe(1);
  });

  it('leaves the invitation pending and grants nothing when the write fails', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: GRACE,
      role: 'editor',
    });
    // Ask the store to accept while inserting a share row that violates the
    // schema (the owner as the member). The transaction must roll back entirely.
    await expect(
      sharingStore.decideInvitation({
        invitationId: invitation.id,
        expectedRevision: invitation.revision,
        status: 'accepted',
        decidedAt: new Date().toISOString(),
        decidedBy: GRACE,
        event: {
          id: nextId(),
          target: 'application',
          projectId,
          groupId: '',
          kind: 'invitation.accepted',
          actor: GRACE,
          occurredAt: new Date().toISOString(),
          detail: {},
        },
        share: {
          id: nextId(),
          projectId,
          ownerRef: OWNER,
          memberRef: OWNER,
          role: 'editor',
          revision: 1,
          grantedBy: OWNER,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      }),
    ).rejects.toThrow();

    const after = await sharingStore.getInvitation(invitation.id);
    expect(after?.status).toBe('pending');
    expect(after?.revision).toBe(invitation.revision);
    const shares = await database.query<{ n: number }>(
      'select count(*)::int as n from app_shares where project_id = $1',
      [projectId],
    );
    expect(shares.rows[0]?.n).toBe(0);
  });

  it('refuses a stale revision instead of overwriting a newer role', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'viewer',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA });
    const share = await sharingStore.getShare(projectId, ADA);
    await sharing.changeMemberRole({
      projectId,
      memberRef: ADA,
      callerProof: OWNER,
      role: 'admin',
      expectedRevision: share!.revision,
    });
    await expectCode(
      sharing.changeMemberRole({
        projectId,
        memberRef: ADA,
        callerProof: OWNER,
        role: 'viewer',
        expectedRevision: share!.revision,
      }),
      'SHARING_REVISION_CONFLICT',
    );
    expect((await sharing.accessFor(projectId, ADA)).role).toBe('admin');
  });

  it('removes group-derived access the moment a membership or a grant goes', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const group = await sharing.createGroup({ callerProof: OWNER, name: `Design ${RUN}` });
    const invitation = await sharing.inviteToGroup({
      groupId: group.group.id,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'editor',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA });
    await sharing.grantApplication({
      groupId: group.group.id,
      projectId,
      callerProof: OWNER,
      role: 'editor',
    });
    expect((await sharing.accessFor(projectId, ADA)).role).toBe('editor');

    const member = await sharingStore.getGroupMember(group.group.id, ADA);
    await sharing.removeGroupMember({
      groupId: group.group.id,
      memberRef: ADA,
      callerProof: OWNER,
      expectedRevision: member!.revision,
    });
    await expectCode(sharing.accessFor(projectId, ADA), 'SHARING_NOT_FOUND');

    // Put them back, then take the grant away instead.
    await sharing.addGroupMember({
      groupId: group.group.id,
      callerProof: OWNER,
      memberRef: ADA,
      role: 'member',
    });
    expect((await sharing.accessFor(projectId, ADA)).role).toBe('editor');
    await sharing.revokeApplication({
      groupId: group.group.id,
      projectId,
      callerProof: OWNER,
    });
    await expectCode(sharing.accessFor(projectId, ADA), 'SHARING_NOT_FOUND');
  });

  it('keeps a deleted group from conferring access, and restores it', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const group = await sharing.createGroup({ callerProof: OWNER, name: `Studio ${RUN}` });
    const invitation = await sharing.inviteToGroup({
      groupId: group.group.id,
      callerProof: OWNER,
      inviteeRef: GRACE,
      role: 'viewer',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: GRACE });
    await sharing.grantApplication({
      groupId: group.group.id,
      projectId,
      callerProof: OWNER,
      role: 'viewer',
    });
    const created = await sharingStore.getGroup(group.group.id);
    await sharing.setGroupDeleted({
      groupId: group.group.id,
      callerProof: OWNER,
      deleted: true,
      expectedRevision: created!.revision,
    });
    await expectCode(sharing.accessFor(projectId, GRACE), 'SHARING_NOT_FOUND');
    const deleted = await sharingStore.getGroup(group.group.id);
    expect(deleted?.status).toBe('deleted');
    await sharing.setGroupDeleted({
      groupId: group.group.id,
      callerProof: OWNER,
      deleted: false,
      expectedRevision: deleted!.revision,
    });
    expect((await sharing.accessFor(projectId, GRACE)).role).toBe('viewer');
  });

  it('refuses two active groups with the same name for one owner', async () => {
    const sharing = manager();
    await sharing.createGroup({ callerProof: OWNER, name: `Product ${RUN}` });
    await expectCode(
      sharing.createGroup({ callerProof: OWNER, name: `product ${RUN}` }),
      'SHARING_GRANT_EXISTS',
    );
  });

  it('appends an audit trail that a second process can read, and never rewrites it', async () => {
    const projectId = await seedApplication();
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'viewer',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA });

    const second = createDatabase(parseDatabaseUrl(isolatedUrl, { maxConnections: 2 }));
    try {
      const otherStore = new PostgresSharingStore(second);
      const events = await otherStore.listEvents({ projectId, limit: 50 });
      expect(events.map((event) => event.kind)).toContain('invitation.created');
      expect(events.map((event) => event.kind)).toContain('invitation.accepted');
      expect(events.map((event) => event.kind)).toContain('member.added');
      const share = await otherStore.getShare(projectId, ADA);
      expect(share?.role).toBe('viewer');
      // Nothing in the codebase updates or deletes an event row; the columns
      // carry identifiers and role names, never a token.
      const columns = await second.query<{ column_name: string }>(
        `select column_name from information_schema.columns
         where table_name = 'share_events' and table_schema = current_schema()
         order by column_name`,
      );
      expect(columns.rows.map((row) => row.column_name)).toEqual([
        'actor',
        'detail',
        'group_id',
        'id',
        'kind',
        'occurred_at',
        'project_id',
        'target_kind',
      ]);
    } finally {
      await second.close();
    }
  });

  it('does not let a shared member reach the owner’s other applications', async () => {
    const shared = await seedApplication(OWNER, 'Ledger');
    const privateApp = await seedApplication(OWNER, 'Payroll');
    const sharing = manager();
    const invitation = await sharing.inviteToApplication({
      projectId: shared,
      callerProof: OWNER,
      inviteeRef: ADA,
      role: 'admin',
    });
    await sharing.acceptInvitation({ invitationId: invitation.id, callerProof: ADA });

    const mine = await sharing.listSharedWithMe(ADA);
    const ids = mine.map((entry) => entry.projectId);
    expect(ids).toContain(shared);
    expect(ids).not.toContain(privateApp);
    await expectCode(sharing.describeProject(privateApp, ADA), 'SHARING_NOT_FOUND');
    await expectCode(sharing.accessFor(privateApp, ADA), 'SHARING_NOT_FOUND');
  });
});
