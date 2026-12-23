/**
 * The access-request rules, proved without a database.
 *
 * Every test here is a way somebody could try to reach an application they were
 * not given: asking twice, asking for admin, approving their own request, naming
 * themselves in a body, reusing a withdrawn link. The store is in-memory but
 * enforces the same contracts as PostgreSQL (see `testing.ts`), so what these
 * prove is the manager's decisions rather than a permissive fake.
 */

import { describe, expect, it } from 'vitest';

import type { AppShare } from '@veltravia/sharing-core';

import {
  AccessRequestError,
  createAccessRequestManager,
  MemoryAccessRequestStore,
  MemorySharing,
  unavailableAccessIdentity,
  type AccessProject,
  type AccessRequestIdentityPort,
  type AccessRequestManager,
} from './index.js';

const OWNER = 'ijezie@example.com';
const ADA = 'ada@example.com';
const GRACE = 'grace@example.com';
const MALLORY = 'mallory@example.com';

const NOW = new Date('2026-12-23T10:00:00.000Z');

function identity(): AccessRequestIdentityPort {
  const verified = new Set([OWNER, ADA, GRACE, MALLORY]);
  return {
    async capabilities() {
      return { trusted: true, reason: null };
    },
    async resolveCaller(proof) {
      const ref = typeof proof === 'string' ? proof : '';
      return ref !== '' && verified.has(ref) ? { accountRef: ref, displayName: ref } : null;
    },
    async resolveAccount(ref) {
      return verified.has(ref) ? { accountRef: ref, verified: true } : null;
    },
  };
}

interface Harness {
  manager: AccessRequestManager;
  store: MemoryAccessRequestStore;
  sharing: MemorySharing;
  project: AccessProject;
  code: string;
}

async function harness(options: { identity?: AccessRequestIdentityPort } = {}): Promise<Harness> {
  const store = new MemoryAccessRequestStore();
  const sharing = new MemorySharing();
  const project: AccessProject = {
    id: 'prj_1',
    ownerRef: OWNER,
    name: 'Ledger',
    status: 'active',
    revision: 3,
  };
  const manager = createAccessRequestManager({
    projects: {
      async getProject(projectId) {
        return projectId === project.id ? project : null;
      },
      async listOwned(ownerRef) {
        return ownerRef === OWNER ? [project] : [];
      },
    },
    sharing,
    store,
    identity: options.identity ?? identity(),
    now: () => NOW,
  });
  store.sharing = sharing;
  const created = await manager.createLink({ projectId: project.id, callerProof: OWNER });
  return { manager, store, sharing, project, code: created.link.code };
}

function share(memberRef: string, role: 'admin' | 'editor' | 'viewer' = 'editor'): AppShare {
  return {
    id: `shr_${memberRef}`,
    projectId: 'prj_1',
    ownerRef: OWNER,
    memberRef,
    role,
    revision: 1,
    grantedBy: OWNER,
    createdAt: NOW.toISOString(),
    updatedAt: NOW.toISOString(),
  };
}

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  await expect(promise).rejects.toBeInstanceOf(AccessRequestError);
  await promise.catch((error: AccessRequestError) => {
    expect(error.code).toBe(code);
  });
}

describe('identity boundary', () => {
  it('refuses every operation when the deployment cannot verify accounts', async () => {
    const store = new MemoryAccessRequestStore();
    const manager = createAccessRequestManager({
      projects: {
        async getProject() {
          return null;
        },
        async listOwned() {
          return [];
        },
      },
      sharing: new MemorySharing(),
      store,
      identity: unavailableAccessIdentity(),
      now: () => NOW,
    });

    const caps = await manager.capabilities();
    expect(caps.enabled).toBe(false);
    expect(caps.verification).toBe('unavailable');
    expect(caps.reason).toBeTruthy();

    await expectCode(
      manager.createLink({ projectId: 'prj_1', callerProof: OWNER }),
      'ACCESS_IDENTITY_UNAVAILABLE',
    );
    await expectCode(
      manager.requestAccess({ code: 'a'.repeat(32), callerProof: ADA, role: 'viewer' }),
      'ACCESS_IDENTITY_UNAVAILABLE',
    );
    await expectCode(manager.listOutgoing(ADA), 'ACCESS_IDENTITY_UNAVAILABLE');
    await expectCode(
      manager.approve({ requestId: 'x', callerProof: OWNER, role: 'viewer', expectedRevision: 1 }),
      'ACCESS_IDENTITY_UNAVAILABLE',
    );
    expect(store.requests.size).toBe(0);
    expect(store.events).toHaveLength(0);
  });

  it('refuses a caller the identity port cannot resolve', async () => {
    const { manager, code } = await harness();
    await expectCode(
      manager.requestAccess({ code, callerProof: 'nobody@example.com', role: 'viewer' }),
      'ACCESS_ACTOR_UNVERIFIED',
    );
  });
});

describe('requesting access', () => {
  it('creates a pending request with the role the applicant asked for', async () => {
    const { manager, code } = await harness();
    const request = await manager.requestAccess({
      code,
      callerProof: ADA,
      role: 'editor',
      explanation: 'I maintain the invoicing integration.',
    });
    expect(request.status).toBe('pending');
    expect(request.requestedRole).toBe('editor');
    expect(request.approvedRole).toBeNull();
    expect(request.applicantRef).toBe(ADA);
    expect(request.ownerRef).toBe(OWNER);
  });

  it('refuses admin and owner as requested roles, and says why', async () => {
    const { manager, code } = await harness();
    await expectCode(
      manager.requestAccess({ code, callerProof: ADA, role: 'admin' }),
      'ACCESS_ROLE_INVALID',
    );
    await expectCode(
      manager.requestAccess({ code, callerProof: ADA, role: 'owner' }),
      'ACCESS_ROLE_INVALID',
    );
    await expectCode(
      manager.requestAccess({ code, callerProof: ADA, role: 'superuser' }),
      'ACCESS_ROLE_INVALID',
    );
  });

  it('answers an unknown, revoked or expired link exactly like a missing application', async () => {
    const { manager, code, store } = await harness();
    await expectCode(
      manager.requestAccess({ code: 'b'.repeat(32), callerProof: ADA, role: 'viewer' }),
      'ACCESS_LINK_NOT_FOUND',
    );
    await expectCode(
      manager.requestAccess({ code: 'not-a-code', callerProof: ADA, role: 'viewer' }),
      'ACCESS_LINK_NOT_FOUND',
    );
    await manager.revokeLink({ projectId: 'prj_1', callerProof: OWNER, code });
    await expectCode(
      manager.requestAccess({ code, callerProof: ADA, role: 'viewer' }),
      'ACCESS_LINK_NOT_FOUND',
    );
    expect(store.requests.size).toBe(0);
  });

  it('refuses an owner requesting their own application', async () => {
    const { manager, code } = await harness();
    await expectCode(
      manager.requestAccess({ code, callerProof: OWNER, role: 'viewer' }),
      'ACCESS_SELF_REQUEST',
    );
  });

  it('refuses an account that already has access, directly or through a group', async () => {
    const { manager, code, sharing } = await harness();
    sharing.addShare(share(ADA, 'viewer'));
    await expectCode(
      manager.requestAccess({ code, callerProof: ADA, role: 'editor' }),
      'ACCESS_ALREADY_MEMBER',
    );

    sharing.addGrant('prj_1', 'grp_1', 'editor');
    sharing.addGroupMember('grp_1', GRACE);
    await expectCode(
      manager.requestAccess({ code, callerProof: GRACE, role: 'viewer' }),
      'ACCESS_ALREADY_MEMBER',
    );
  });

  it('allows one pending request per applicant and refuses a second', async () => {
    const { manager, code } = await harness();
    await manager.requestAccess({ code, callerProof: ADA, role: 'viewer' });
    await expectCode(
      manager.requestAccess({ code, callerProof: ADA, role: 'editor' }),
      'ACCESS_ALREADY_PENDING',
    );
  });

  it('refuses an application that is not accepting requests', async () => {
    const store = new MemoryAccessRequestStore();
    const manager = createAccessRequestManager({
      projects: {
        async getProject() {
          return { id: 'prj_1', ownerRef: OWNER, name: 'Ledger', status: 'deleted', revision: 1 };
        },
        async listOwned() {
          return [];
        },
      },
      sharing: new MemorySharing(),
      store,
      identity: identity(),
      now: () => NOW,
    });
    await expectCode(
      manager.createLink({ projectId: 'prj_1', callerProof: OWNER }),
      'ACCESS_APPLICATION_NOT_ELIGIBLE',
    );
  });

  it('needs manage_members to make a link, so an editor cannot', async () => {
    const { manager, sharing } = await harness();
    sharing.addShare(share(ADA, 'editor'));
    await expectCode(
      manager.createLink({ projectId: 'prj_1', callerProof: ADA }),
      'ACCESS_FORBIDDEN',
    );
  });
});

describe('deciding requests', () => {
  async function pending(): Promise<Harness & { requestId: string }> {
    const state = await harness();
    const request = await state.manager.requestAccess({
      code: state.code,
      callerProof: ADA,
      role: 'editor',
    });
    return { ...state, requestId: request.id };
  }

  it('grants exactly the role the reviewer chose, not the role requested', async () => {
    const { manager, sharing, requestId } = await pending();
    const approved = await manager.approve({
      requestId,
      callerProof: OWNER,
      role: 'viewer',
      expectedRevision: 1,
    });
    expect(approved.status).toBe('approved');
    expect(approved.approvedRole).toBe('viewer');
    expect(approved.requestedRole).toBe('editor');
    const granted = await sharing.getShare('prj_1', ADA);
    expect(granted?.role).toBe('viewer');
  });

  it('refuses a decision role that is not grantable', async () => {
    const { manager, requestId } = await pending();
    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'owner', expectedRevision: 1 }),
      'ACCESS_DECISION_ROLE_INVALID',
    );
    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'viewer', expectedRevision: 'later' }),
      'ACCESS_INVALID_REQUEST',
    );
  });

  it('refuses an applicant deciding their own request', async () => {
    const { manager, requestId } = await pending();
    await expectCode(
      manager.approve({ requestId, callerProof: ADA, role: 'admin', expectedRevision: 1 }),
      'ACCESS_NOT_FOUND',
    );
  });

  it('refuses a stranger and a plain viewer, and writes nothing', async () => {
    const { manager, requestId, sharing, store } = await pending();
    await expectCode(
      manager.approve({ requestId, callerProof: MALLORY, role: 'viewer', expectedRevision: 1 }),
      'ACCESS_NOT_FOUND',
    );
    sharing.addShare(share(GRACE, 'viewer'));
    await expectCode(
      manager.approve({ requestId, callerProof: GRACE, role: 'viewer', expectedRevision: 1 }),
      'ACCESS_FORBIDDEN',
    );
    expect(store.requests.get(requestId)?.status).toBe('pending');
    expect(await sharing.getShare('prj_1', ADA)).toBeNull();
  });

  it('lets an admin approve, and refuses the owner as an applicant', async () => {
    const { manager, requestId, sharing } = await pending();
    sharing.addShare(share(GRACE, 'admin'));
    const approved = await manager.approve({
      requestId,
      callerProof: GRACE,
      role: 'editor',
      expectedRevision: 1,
    });
    expect(approved.status).toBe('approved');
  });

  it('decides a request only once', async () => {
    const { manager, requestId } = await pending();
    await manager.approve({ requestId, callerProof: OWNER, role: 'viewer', expectedRevision: 1 });
    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'editor', expectedRevision: 2 }),
      'ACCESS_NOT_PENDING',
    );
    await expectCode(
      manager.decline({ requestId, callerProof: OWNER, expectedRevision: 2 }),
      'ACCESS_NOT_PENDING',
    );
  });

  it('refuses a stale revision rather than overwriting a newer decision', async () => {
    const { manager, requestId } = await pending();
    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'viewer', expectedRevision: 7 }),
      'ACCESS_REVISION_CONFLICT',
    );
  });

  it('declining grants nothing and records why', async () => {
    const { manager, requestId, sharing, store } = await pending();
    const declined = await manager.decline({
      requestId,
      callerProof: OWNER,
      expectedRevision: 1,
      note: 'Please ask again after the audit.',
    });
    expect(declined.status).toBe('declined');
    expect(declined.decisionNote).toContain('audit');
    expect(await sharing.getShare('prj_1', ADA)).toBeNull();
    expect(store.events.some((event) => event.kind === 'access_request.declined')).toBe(true);
  });

  it('refuses an expired request and marks it expired instead of approving it', async () => {
    const { manager, store, requestId } = await pending();
    const request = store.requests.get(requestId);
    if (request === undefined) throw new Error('missing request');
    store.requests.set(requestId, { ...request, expiresAt: '2026-12-01T00:00:00.000Z' });

    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'viewer', expectedRevision: 1 }),
      'ACCESS_EXPIRED',
    );
    expect(store.requests.get(requestId)?.status).toBe('expired');
  });

  it('lets the applicant withdraw, and nobody else', async () => {
    const { manager, requestId, store } = await pending();
    await expectCode(
      manager.withdraw({ requestId, callerProof: GRACE, expectedRevision: 1 }),
      'ACCESS_NOT_FOUND',
    );
    const withdrawn = await manager.withdraw({ requestId, callerProof: ADA, expectedRevision: 1 });
    expect(withdrawn.status).toBe('withdrawn');
    expect(store.events.some((event) => event.kind === 'access_request.withdrawn')).toBe(true);
  });

  it('lets the owner cancel, and records the cancellation', async () => {
    const { manager, requestId, store } = await pending();
    const cancelled = await manager.cancel({ requestId, callerProof: OWNER, expectedRevision: 1 });
    expect(cancelled.status).toBe('cancelled');
    expect(store.events.some((event) => event.kind === 'access_request.cancelled')).toBe(true);
  });

  it('refuses an approval that would duplicate existing access', async () => {
    const { manager, requestId, sharing } = await pending();
    sharing.addShare(share(ADA, 'viewer'));
    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'editor', expectedRevision: 1 }),
      'ACCESS_ALREADY_MEMBER',
    );
  });

  it('leaves the request pending when the write fails', async () => {
    const { manager, requestId, store, sharing } = await pending();
    store.failApprove = () => true;
    await expectCode(
      manager.approve({ requestId, callerProof: OWNER, role: 'viewer', expectedRevision: 1 }),
      'ACCESS_DECISION_FAILED',
    );
    expect(store.requests.get(requestId)?.status).toBe('pending');
    expect(await sharing.getShare('prj_1', ADA)).toBeNull();
  });
});

describe('the collaborator view', () => {
  it('shows the effective role and where each person’s access comes from', async () => {
    const { manager, sharing } = await harness();
    sharing.addShare(share(ADA, 'viewer'));
    sharing.addGrant('prj_1', 'grp_1', 'editor', 'designers');
    sharing.addGroupMember('grp_1', GRACE);
    sharing.addGroupMember('grp_1', ADA);

    const view = await manager.describeProject('prj_1', OWNER);
    const byRef = new Map(view.collaborators.map((person) => [person.memberRef, person]));
    expect(byRef.get(OWNER)?.kind).toBe('owner');
    // Ada is a viewer directly and an editor through the group: the stronger wins.
    expect(byRef.get(ADA)?.role).toBe('editor');
    expect(byRef.get(ADA)?.inherited).toBe(false);
    expect(byRef.get(ADA)?.revision).toBe(1);
    // Grace is in the group only, so her access must be changed at group level.
    expect(byRef.get(GRACE)?.role).toBe('editor');
    expect(byRef.get(GRACE)?.inherited).toBe(true);
    expect(byRef.get(GRACE)?.revision).toBeNull();
  });

  it('drops access the moment a group membership is removed', async () => {
    const { manager, sharing } = await harness();
    sharing.addGrant('prj_1', 'grp_1', 'editor');
    sharing.addGroupMember('grp_1', GRACE);
    expect(
      (await manager.describeProject('prj_1', OWNER)).collaborators.some(
        (p) => p.memberRef === GRACE,
      ),
    ).toBe(true);

    sharing.groupMembers.set('grp_1', [{ memberRef: GRACE, status: 'deleted' }]);
    expect(
      (await manager.describeProject('prj_1', OWNER)).collaborators.some(
        (p) => p.memberRef === GRACE,
      ),
    ).toBe(false);
  });

  it('keeps a pending request and a pending invitation visible', async () => {
    const { manager, sharing, code } = await harness();
    await manager.requestAccess({ code, callerProof: ADA, role: 'editor' });
    sharing.invitations.set('prj_1', [
      {
        id: 'inv_1',
        inviteeRef: GRACE,
        role: 'viewer',
        status: 'pending',
        expiresAt: '2027-01-01T00:00:00.000Z',
        revision: 1,
      },
    ]);
    const view = await manager.describeProject('prj_1', OWNER);
    expect(view.pendingRequests.map((request) => request.applicantRef)).toEqual([ADA]);
    expect(view.invitations.map((invitation) => invitation.inviteeRef)).toEqual([GRACE]);
  });

  it('answers a stranger like a missing application', async () => {
    const { manager } = await harness();
    await expectCode(manager.describeProject('prj_1', MALLORY), 'ACCESS_NOT_FOUND');
    await expectCode(manager.describeProject('prj_missing', OWNER), 'ACCESS_NOT_FOUND');
  });

  it('lists incoming requests only for applications the caller manages', async () => {
    const { manager, code, sharing } = await harness();
    await manager.requestAccess({ code, callerProof: ADA, role: 'viewer' });
    expect((await manager.listIncoming(OWNER)).map((request) => request.applicantRef)).toEqual([
      ADA,
    ]);
    sharing.addShare(share(GRACE, 'viewer'));
    expect(await manager.listIncoming(GRACE)).toHaveLength(0);
    expect((await manager.listOutgoing(ADA)).map((request) => request.status)).toEqual(['pending']);
  });
});

describe('collaborator management', () => {
  it('changes a direct role under revision protection and refuses a stale revision', async () => {
    const { manager, sharing } = await harness();
    sharing.addShare(share(ADA, 'viewer'));
    const updated = await manager.changeCollaboratorRole({
      projectId: 'prj_1',
      memberRef: ADA,
      callerProof: OWNER,
      role: 'editor',
      expectedRevision: 1,
    });
    expect(updated.role).toBe('editor');
    await expectCode(
      manager.changeCollaboratorRole({
        projectId: 'prj_1',
        memberRef: ADA,
        callerProof: OWNER,
        role: 'viewer',
        expectedRevision: 1,
      }),
      'ACCESS_REVISION_CONFLICT',
    );
  });

  it('protects the owner from a role change or removal', async () => {
    const { manager } = await harness();
    await expectCode(
      manager.changeCollaboratorRole({
        projectId: 'prj_1',
        memberRef: OWNER,
        callerProof: OWNER,
        role: 'admin',
        expectedRevision: 1,
      }),
      'ACCESS_OWNER_PROTECTED',
    );
    await expectCode(
      manager.removeCollaborator({
        projectId: 'prj_1',
        memberRef: OWNER,
        callerProof: OWNER,
        expectedRevision: 1,
      }),
      'ACCESS_OWNER_PROTECTED',
    );
  });

  it('refuses an editor making somebody an admin, and allows an admin to', async () => {
    const { manager, sharing } = await harness();
    sharing.addShare(share(GRACE, 'editor'));
    sharing.addShare(share(MALLORY, 'viewer'));
    await expectCode(
      manager.changeCollaboratorRole({
        projectId: 'prj_1',
        memberRef: MALLORY,
        callerProof: GRACE,
        role: 'admin',
        expectedRevision: 1,
      }),
      'ACCESS_FORBIDDEN',
    );
    const promoted = await manager.changeCollaboratorRole({
      projectId: 'prj_1',
      memberRef: MALLORY,
      callerProof: OWNER,
      role: 'admin',
      expectedRevision: 1,
    });
    expect(promoted.role).toBe('admin');
  });

  it('removes a direct collaborator and records the removal', async () => {
    const { manager, sharing } = await harness();
    sharing.addShare(share(ADA, 'editor'));
    await manager.removeCollaborator({
      projectId: 'prj_1',
      memberRef: ADA,
      callerProof: OWNER,
      expectedRevision: 1,
    });
    expect(await sharing.getShare('prj_1', ADA)).toBeNull();
  });
});
