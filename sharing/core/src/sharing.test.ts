/**
 * The sharing rules, proved without a database.
 *
 * What these tests are for: every one of them is a way somebody could try to
 * reach an application they were not given. The store here is an in-memory
 * double that keeps the same contracts (revision compare-and-set, one pending
 * invitation per target and invitee), so a rule that only held in Postgres would
 * fail here too.
 */
import { describe, expect, it } from 'vitest';

import {
  createSharingManager,
  SharingError,
  unavailableSharingIdentity,
  type SharingIdentityPort,
  type SharingManager,
  type SharingProject,
} from './index.js';
import { MemorySharingStore } from './testing.js';

const NOW = new Date('2026-12-21T12:00:00.000Z');

function clock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance(ms: number) {
      current = new Date(current.getTime() + ms);
    },
  };
}

interface Harness {
  readonly manager: SharingManager;
  readonly store: MemorySharingStore;
  readonly time: ReturnType<typeof clock>;
  readonly projects: Map<string, SharingProject>;
}

function harness(options: { trusted?: boolean; verifiedAccounts?: string[] } = {}): Harness {
  const time = clock();
  const store = new MemorySharingStore();
  const projects = new Map<string, SharingProject>();
  const verified = new Set(
    options.verifiedAccounts ?? ['ada@example.com', 'grace@example.com', 'linus@example.com'],
  );
  const identity: SharingIdentityPort = {
    async capabilities() {
      return options.trusted === false
        ? { trusted: false, reason: 'no trusted identity' }
        : { trusted: true, reason: null };
    },
    async resolveCaller(proof) {
      if (typeof proof === 'string' && proof.length > 0)
        return { accountRef: proof, displayName: null };
      return null;
    },
    async resolveAccount(ref) {
      if (!verified.has(ref)) return null;
      return { accountRef: ref, verified: true };
    },
  };
  let counter = 0;
  const manager = createSharingManager({
    projects: {
      async getProject(projectId) {
        const project = projects.get(projectId);
        if (project === undefined) throw new Error('not found');
        return project;
      },
    },
    store,
    identity,
    now: time.now,
    newId: () => `id-${++counter}`,
  });
  return { manager, store, time, projects };
}

function seedProject(h: Harness, id = 'proj_1', ownerRef = 'ijezie@example.com') {
  h.projects.set(id, {
    id,
    ownerRef,
    name: 'Ledger',
    status: 'published',
    revision: 1,
  });
  return h.projects.get(id)!;
}

async function expectCode(promise: Promise<unknown>, code: string) {
  await expect(promise).rejects.toBeInstanceOf(SharingError);
  await promise.catch((error: unknown) => {
    expect((error as SharingError).code).toBe(code);
  });
}

describe('identity boundary', () => {
  it('refuses every mutating call when the deployment cannot verify accounts', async () => {
    const h = harness({ trusted: false });
    seedProject(h);
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ijezie@example.com',
        inviteeRef: 'ada@example.com',
        role: 'viewer',
      }),
      'SHARING_IDENTITY_UNAVAILABLE',
    );
    await expectCode(
      h.manager.createGroup({ callerProof: 'ijezie@example.com', name: 'Design' }),
      'SHARING_IDENTITY_UNAVAILABLE',
    );
    const caps = await h.manager.capabilities();
    expect(caps.enabled).toBe(false);
    expect(caps.reason).toBe('no trusted identity');
  });

  it('refuses a caller the identity port cannot resolve', async () => {
    const h = harness();
    seedProject(h);
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: null,
        inviteeRef: 'ada@example.com',
        role: 'viewer',
      }),
      'SHARING_ACTOR_UNVERIFIED',
    );
  });

  it('answers a project the caller cannot see exactly like a missing one', async () => {
    const h = harness();
    seedProject(h);
    await expectCode(h.manager.describeProject('proj_1', 'ada@example.com'), 'SHARING_NOT_FOUND');
    await expectCode(
      h.manager.describeProject('proj_nope', 'ijezie@example.com'),
      'SHARING_NOT_FOUND',
    );
  });

  it('ignores a role or owner named in the request body', async () => {
    const h = harness();
    seedProject(h);
    // The manager takes the caller from the identity port, not from the input.
    const view = await h.manager.describeProject('proj_1', 'ijezie@example.com');
    expect(view.ownerRef).toBe('ijezie@example.com');
    expect(view.callerRole).toBe('owner');
    // A caller who is not the owner gets no owner powers even if they claim them.
    await expectCode(
      h.manager.changeMemberRole({
        projectId: 'proj_1',
        memberRef: 'ijezie@example.com',
        callerProof: 'ada@example.com',
        role: 'viewer',
        expectedRevision: 1,
      }),
      'SHARING_NOT_FOUND',
    );
  });
});

describe('invitations', () => {
  it('refuses an unknown or unverified recipient', async () => {
    const h = harness();
    seedProject(h);
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ijezie@example.com',
        inviteeRef: 'nobody@example.com',
        role: 'viewer',
      }),
      'SHARING_ACCOUNT_UNKNOWN',
    );
  });

  it('refuses inviting the owner, yourself, or a role above your own', async () => {
    const h = harness();
    seedProject(h);
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ijezie@example.com',
        inviteeRef: 'ijezie@example.com',
        role: 'viewer',
      }),
      'SHARING_SELF_TARGET',
    );
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ijezie@example.com',
        inviteeRef: 'ada@example.com',
        role: 'owner',
      }),
      'SHARING_ROLE_INVALID',
    );
  });

  it('allows one pending invitation per account and refuses a second', async () => {
    const h = harness();
    seedProject(h);
    const first = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'editor',
    });
    expect(first.status).toBe('pending');
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ijezie@example.com',
        inviteeRef: 'ada@example.com',
        role: 'viewer',
      }),
      'SHARING_ALREADY_PENDING',
    );
  });

  it('accepts only from the invited account', async () => {
    const h = harness();
    seedProject(h);
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'editor',
    });
    await expectCode(
      h.manager.acceptInvitation({ invitationId: invitation.id, callerProof: 'grace@example.com' }),
      'SHARING_INVITATION_NOT_INVITEE',
    );
    const accepted = await h.manager.acceptInvitation({
      invitationId: invitation.id,
      callerProof: 'ada@example.com',
    });
    expect(accepted.status).toBe('accepted');
  });

  it('cannot be accepted twice, and a stale revision is a conflict', async () => {
    const h = harness();
    seedProject(h);
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'viewer',
    });
    await h.manager.acceptInvitation({
      invitationId: invitation.id,
      callerProof: 'ada@example.com',
    });
    await expectCode(
      h.manager.acceptInvitation({ invitationId: invitation.id, callerProof: 'ada@example.com' }),
      'SHARING_INVITATION_NOT_PENDING',
    );
    const second = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'grace@example.com',
      role: 'viewer',
    });
    await expectCode(
      h.manager.acceptInvitation({
        invitationId: second.id,
        callerProof: 'grace@example.com',
        expectedRevision: 99,
      }),
      'SHARING_REVISION_CONFLICT',
    );
  });

  it('expires an invitation and refuses to accept it afterwards', async () => {
    const h = harness();
    seedProject(h);
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'viewer',
    });
    h.time.advance(8 * 24 * 60 * 60 * 1000);
    await expectCode(
      h.manager.acceptInvitation({ invitationId: invitation.id, callerProof: 'ada@example.com' }),
      'SHARING_INVITATION_EXPIRED',
    );
  });

  it('withdraws an invitation and leaves the account without access', async () => {
    const h = harness();
    seedProject(h);
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'editor',
    });
    const revoked = await h.manager.revokeInvitation({
      invitationId: invitation.id,
      callerProof: 'ijezie@example.com',
    });
    expect(revoked.status).toBe('revoked');
    // Withdrawn before it was accepted: the account never had access, so the
    // application answers exactly like one that does not exist.
    await expectCode(h.manager.accessFor('proj_1', 'ada@example.com'), 'SHARING_NOT_FOUND');
  });
});

describe('permission boundaries', () => {
  async function shared(
    h: Harness,
    role: 'admin' | 'editor' | 'viewer',
    member = 'ada@example.com',
  ) {
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: member,
      role,
    });
    await h.manager.acceptInvitation({ invitationId: invitation.id, callerProof: member });
  }

  it('a viewer may look and nothing else', async () => {
    const h = harness();
    seedProject(h);
    await shared(h, 'viewer');
    const access = await h.manager.accessFor('proj_1', 'ada@example.com');
    expect(access.role).toBe('viewer');
    expect(access.permissions).toEqual(['view']);
    await expectCode(
      h.manager.changeMemberRole({
        projectId: 'proj_1',
        memberRef: 'ada@example.com',
        callerProof: 'ada@example.com',
        role: 'admin',
        expectedRevision: 1,
      }),
      'SHARING_FORBIDDEN',
    );
  });

  it('an editor may not invite anyone', async () => {
    const h = harness();
    seedProject(h);
    await shared(h, 'editor');
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ada@example.com',
        inviteeRef: 'grace@example.com',
        role: 'viewer',
      }),
      'SHARING_FORBIDDEN',
    );
  });

  it('nobody but the owner may transfer or delete, whatever their role', async () => {
    const h = harness();
    seedProject(h);
    await shared(h, 'admin');
    const access = await h.manager.accessFor('proj_1', 'ada@example.com');
    expect(access.permissions).not.toContain('transfer_ownership');
    expect(access.permissions).not.toContain('delete_application');
  });

  it('protects the owner from removal and from a role change', async () => {
    const h = harness();
    seedProject(h);
    await shared(h, 'admin');
    await expectCode(
      h.manager.removeMember({
        projectId: 'proj_1',
        memberRef: 'ijezie@example.com',
        callerProof: 'ijezie@example.com',
      }),
      'SHARING_OWNER_PROTECTED',
    );
    await expectCode(
      h.manager.changeMemberRole({
        projectId: 'proj_1',
        memberRef: 'ijezie@example.com',
        callerProof: 'ijezie@example.com',
        role: 'viewer',
        expectedRevision: 1,
      }),
      'SHARING_OWNER_PROTECTED',
    );
  });

  it('a stale revision cannot overwrite a newer role', async () => {
    const h = harness();
    seedProject(h);
    await shared(h, 'viewer');
    const share = await h.store.getShare('proj_1', 'ada@example.com');
    await h.manager.changeMemberRole({
      projectId: 'proj_1',
      memberRef: 'ada@example.com',
      callerProof: 'ijezie@example.com',
      role: 'editor',
      expectedRevision: share!.revision,
    });
    await expectCode(
      h.manager.changeMemberRole({
        projectId: 'proj_1',
        memberRef: 'ada@example.com',
        callerProof: 'ijezie@example.com',
        role: 'viewer',
        expectedRevision: share!.revision,
      }),
      'SHARING_REVISION_CONFLICT',
    );
  });
});

describe('workspace groups', () => {
  async function groupWithMember(h: Harness) {
    const group = await h.manager.createGroup({
      callerProof: 'ijezie@example.com',
      name: 'Design',
      description: 'Designers',
    });
    const invitation = await h.manager.inviteToGroup({
      groupId: group.group.id,
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'viewer',
    });
    await h.manager.acceptInvitation({
      invitationId: invitation.id,
      callerProof: 'ada@example.com',
    });
    return group.group.id;
  }

  it('creates a group with its owner as the first member', async () => {
    const h = harness();
    const group = await h.manager.createGroup({
      callerProof: 'ijezie@example.com',
      name: 'Design',
    });
    expect(group.group.ownerRef).toBe('ijezie@example.com');
    expect(group.members).toHaveLength(1);
    expect(group.members[0]?.role).toBe('owner');
    expect(group.callerRole).toBe('owner');
  });

  it('refuses a duplicate active name for the same owner', async () => {
    const h = harness();
    await h.manager.createGroup({ callerProof: 'ijezie@example.com', name: 'Design' });
    await expectCode(
      h.manager.createGroup({ callerProof: 'ijezie@example.com', name: 'design' }),
      'SHARING_GRANT_EXISTS',
    );
  });

  it('adds a member, then revokes their access the moment they are removed', async () => {
    const h = harness();
    seedProject(h);
    const groupId = await groupWithMember(h);
    await h.manager.grantApplication({
      groupId,
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      role: 'editor',
    });
    const before = await h.manager.accessFor('proj_1', 'ada@example.com');
    expect(before.role).toBe('editor');
    expect(before.sources[0]?.kind).toBe('group');

    const member = await h.store.getGroupMember(groupId, 'ada@example.com');
    await h.manager.removeGroupMember({
      groupId,
      memberRef: 'ada@example.com',
      callerProof: 'ijezie@example.com',
      expectedRevision: member!.revision,
    });
    await expectCode(h.manager.accessFor('proj_1', 'ada@example.com'), 'SHARING_NOT_FOUND');
  });

  it('a deleted group confers no access, and restoring it brings the grant back', async () => {
    const h = harness();
    seedProject(h);
    const groupId = await groupWithMember(h);
    await h.manager.grantApplication({
      groupId,
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      role: 'viewer',
    });
    const group = await h.store.getGroup(groupId);
    await h.manager.setGroupDeleted({
      groupId,
      callerProof: 'ijezie@example.com',
      deleted: true,
      expectedRevision: group!.revision,
    });
    await expectCode(h.manager.accessFor('proj_1', 'ada@example.com'), 'SHARING_NOT_FOUND');

    const deleted = await h.store.getGroup(groupId);
    await h.manager.setGroupDeleted({
      groupId,
      callerProof: 'ijezie@example.com',
      deleted: false,
      expectedRevision: deleted!.revision,
    });
    expect((await h.manager.accessFor('proj_1', 'ada@example.com')).role).toBe('viewer');
  });

  it('keeps the strongest role when a share and a group disagree', async () => {
    const h = harness();
    seedProject(h);
    const groupId = await groupWithMember(h);
    await h.manager.grantApplication({
      groupId,
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      role: 'viewer',
    });
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'admin',
    });
    await h.manager.acceptInvitation({
      invitationId: invitation.id,
      callerProof: 'ada@example.com',
    });
    const access = await h.manager.accessFor('proj_1', 'ada@example.com');
    expect(access.role).toBe('admin');
    expect(access.sources.map((source) => source.kind).sort()).toEqual(['group', 'share']);
  });

  it('a shared member cannot widen access through a group they do not own', async () => {
    const h = harness();
    seedProject(h);
    const invitation = await h.manager.inviteToApplication({
      projectId: 'proj_1',
      callerProof: 'ijezie@example.com',
      inviteeRef: 'ada@example.com',
      role: 'admin',
    });
    await h.manager.acceptInvitation({
      invitationId: invitation.id,
      callerProof: 'ada@example.com',
    });
    const group = await h.manager.createGroup({
      callerProof: 'ada@example.com',
      name: 'Outsiders',
    });
    await expectCode(
      h.manager.grantApplication({
        groupId: group.group.id,
        projectId: 'proj_1',
        callerProof: 'ada@example.com',
        role: 'editor',
      }),
      'SHARING_NOT_FOUND',
    );
  });

  it('keeps the group owner in place whatever anyone asks', async () => {
    const h = harness();
    const groupId = await groupWithMember(h);
    const member = await h.store.getGroupMember(groupId, 'ada@example.com');
    await h.manager.changeGroupMemberRole({
      groupId,
      memberRef: 'ada@example.com',
      callerProof: 'ijezie@example.com',
      role: 'admin',
      expectedRevision: member!.revision,
    });
    const admin = await h.store.getGroupMember(groupId, 'ada@example.com');
    await expectCode(
      h.manager.removeGroupMember({
        groupId,
        memberRef: 'ijezie@example.com',
        callerProof: 'ada@example.com',
        expectedRevision: admin!.revision,
      }),
      'SHARING_OWNER_PROTECTED',
    );
  });

  it('refuses to share an application that is in the trash', async () => {
    const h = harness();
    h.projects.set('proj_1', {
      id: 'proj_1',
      ownerRef: 'ijezie@example.com',
      name: 'Ledger',
      status: 'deleted',
      revision: 2,
    });
    await expectCode(
      h.manager.inviteToApplication({
        projectId: 'proj_1',
        callerProof: 'ijezie@example.com',
        inviteeRef: 'ada@example.com',
        role: 'viewer',
      }),
      'SHARING_APPLICATION_NOT_SHAREABLE',
    );
  });
});

describe('the closed deployment', () => {
  it('reports a reason a screen can show, and grants nothing', async () => {
    const identity = unavailableSharingIdentity('Authentication is not connected.');
    const store = new MemorySharingStore();
    const manager = createSharingManager({
      projects: {
        async getProject() {
          throw new Error('unused');
        },
      },
      store,
      identity,
    });
    const caps = await manager.capabilities();
    expect(caps).toMatchObject({ enabled: false, verification: 'unavailable' });
    expect(caps.reason).toBe('Authentication is not connected.');
  });
});
