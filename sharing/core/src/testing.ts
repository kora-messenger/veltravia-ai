/**
 * An in-memory SharingStore that keeps the contracts the durable one keeps.
 *
 * It is not a convenience: the revision compare-and-set, the single pending
 * invitation per target and invitee, the unique membership and the transactional
 * invitation answer are all enforced here, so a manager test cannot pass by
 * relying on something only Postgres would have refused.
 */
import { SharingError } from './errors.js';
import type {
  AppShare,
  DecideInvitationInput,
  EventFilter,
  GrantApplicationInput,
  GroupAppGrant,
  GroupMember,
  RemoveGroupMemberInput,
  RemoveShareInput,
  RevokeApplicationInput,
  ShareInvitation,
  SharingEvent,
  SharingStore,
  UpdateGroupInput,
  UpdateGroupMemberRoleInput,
  UpdateShareRoleInput,
  WorkspaceGroup,
} from './types.js';

export class MemorySharingStore implements SharingStore {
  readonly #invitations = new Map<string, ShareInvitation>();
  readonly #shares = new Map<string, AppShare>();
  readonly #groups = new Map<string, WorkspaceGroup>();
  readonly #members = new Map<string, GroupMember>();
  readonly #grants = new Map<string, GroupAppGrant>();
  readonly #events: SharingEvent[] = [];

  #shareKey(projectId: string, memberRef: string) {
    return `${projectId}::${memberRef}`;
  }

  #memberKey(groupId: string, memberRef: string) {
    return `${groupId}::${memberRef}`;
  }

  #grantKey(groupId: string, projectId: string) {
    return `${groupId}::${projectId}`;
  }

  async createInvitation(invitation: ShareInvitation, event: SharingEvent) {
    const targetId =
      invitation.target === 'application' ? invitation.projectId : invitation.groupId;
    for (const existing of this.#invitations.values()) {
      if (
        existing.status === 'pending' &&
        existing.target === invitation.target &&
        (existing.target === 'application' ? existing.projectId : existing.groupId) === targetId &&
        existing.inviteeRef === invitation.inviteeRef
      ) {
        throw new SharingError(
          'SHARING_ALREADY_PENDING',
          'That account already has an invitation waiting.',
        );
      }
    }
    this.#invitations.set(invitation.id, invitation);
    this.#events.push(event);
    return invitation;
  }

  async getInvitation(invitationId: string) {
    return this.#invitations.get(invitationId) ?? null;
  }

  async findPendingInvitation(
    target: 'application' | 'group',
    targetId: string,
    inviteeRef: string,
  ) {
    for (const invitation of this.#invitations.values()) {
      if (invitation.status !== 'pending' || invitation.target !== target) continue;
      const id = target === 'application' ? invitation.projectId : invitation.groupId;
      if (id === targetId && invitation.inviteeRef === inviteeRef) return invitation;
    }
    return null;
  }

  async listInvitationsForTarget(target: 'application' | 'group', targetId: string) {
    return [...this.#invitations.values()].filter((invitation) => {
      const id = invitation.target === 'application' ? invitation.projectId : invitation.groupId;
      return invitation.target === target && id === targetId;
    });
  }

  async listInvitationsForInvitee(inviteeRef: string) {
    return [...this.#invitations.values()].filter(
      (invitation) => invitation.inviteeRef === inviteeRef,
    );
  }

  async listInvitationsByInviter(invitedBy: string) {
    return [...this.#invitations.values()].filter(
      (invitation) => invitation.invitedBy === invitedBy,
    );
  }

  async decideInvitation(input: DecideInvitationInput) {
    const invitation = this.#invitations.get(input.invitationId);
    if (invitation === undefined) {
      throw new SharingError('SHARING_NOT_FOUND', 'That invitation was not found.');
    }
    if (invitation.status !== 'pending') {
      throw new SharingError(
        'SHARING_INVITATION_NOT_PENDING',
        `This invitation was already ${invitation.status}.`,
      );
    }
    if (invitation.revision !== input.expectedRevision) {
      throw new SharingError('SHARING_REVISION_CONFLICT', 'This invitation changed. Reload it.');
    }
    if (input.share !== undefined) {
      const key = this.#shareKey(input.share.projectId, input.share.memberRef);
      if (this.#shares.has(key)) {
        throw new SharingError('SHARING_ALREADY_MEMBER', 'That account already has access.');
      }
      this.#shares.set(key, input.share);
    }
    if (input.groupMember !== undefined) {
      const key = this.#memberKey(input.groupMember.groupId, input.groupMember.memberRef);
      if (this.#members.has(key)) {
        throw new SharingError('SHARING_ALREADY_MEMBER', 'That account is already in this group.');
      }
      this.#members.set(key, input.groupMember);
    }
    const next: ShareInvitation = {
      ...invitation,
      status: input.status,
      revision: invitation.revision + 1,
      decidedAt: input.decidedAt,
      decidedBy: input.decidedBy,
    };
    this.#invitations.set(next.id, next);
    this.#events.push(input.event);
    if (input.shareEvent !== undefined) this.#events.push(input.shareEvent);
    if (input.memberEvent !== undefined) this.#events.push(input.memberEvent);
    return next;
  }

  async listShares(projectId: string) {
    return [...this.#shares.values()].filter((share) => share.projectId === projectId);
  }

  async getShare(projectId: string, memberRef: string) {
    return this.#shares.get(this.#shareKey(projectId, memberRef)) ?? null;
  }

  async putShare(share: AppShare, event: SharingEvent) {
    this.#shares.set(this.#shareKey(share.projectId, share.memberRef), share);
    this.#events.push(event);
    return share;
  }

  async updateShareRole(input: UpdateShareRoleInput) {
    const key = this.#shareKey(input.projectId, input.memberRef);
    const share = this.#shares.get(key);
    if (share === undefined) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account does not have direct access.');
    }
    if (share.revision !== input.expectedRevision) {
      throw new SharingError('SHARING_REVISION_CONFLICT', 'This access changed. Reload it.');
    }
    const next: AppShare = {
      ...share,
      role: input.role,
      revision: share.revision + 1,
      updatedAt: input.updatedAt,
    };
    this.#shares.set(key, next);
    this.#events.push(input.event);
    return next;
  }

  async removeShare(input: RemoveShareInput) {
    const key = this.#shareKey(input.projectId, input.memberRef);
    const share = this.#shares.get(key);
    if (share === undefined) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account does not have direct access.');
    }
    if (input.expectedRevision !== null && share.revision !== input.expectedRevision) {
      throw new SharingError('SHARING_REVISION_CONFLICT', 'This access changed. Reload it.');
    }
    this.#shares.delete(key);
    this.#events.push(input.event);
  }

  async listSharesForMember(memberRef: string) {
    return [...this.#shares.values()].filter((share) => share.memberRef === memberRef);
  }

  async createGroup(group: WorkspaceGroup, member: GroupMember, event: SharingEvent) {
    for (const existing of this.#groups.values()) {
      if (
        existing.ownerRef === group.ownerRef &&
        existing.status === 'active' &&
        existing.name.trim().toLowerCase() === group.name.trim().toLowerCase()
      ) {
        throw new SharingError(
          'SHARING_GRANT_EXISTS',
          'You already have an active group with that name.',
        );
      }
    }
    this.#groups.set(group.id, group);
    this.#members.set(this.#memberKey(member.groupId, member.memberRef), member);
    this.#events.push(event);
    return group;
  }

  async getGroup(groupId: string) {
    return this.#groups.get(groupId) ?? null;
  }

  async listGroups(ownerRef: string) {
    return [...this.#groups.values()].filter((group) => group.ownerRef === ownerRef);
  }

  async updateGroup(input: UpdateGroupInput) {
    const group = this.#groups.get(input.groupId);
    if (group === undefined) {
      throw new SharingError('SHARING_NOT_FOUND', 'That group was not found.');
    }
    if (group.revision !== input.expectedRevision) {
      throw new SharingError('SHARING_REVISION_CONFLICT', 'This group changed. Reload it.');
    }
    const next: WorkspaceGroup = {
      ...group,
      name: input.name,
      description: input.description,
      status: input.status,
      revision: group.revision + 1,
      updatedAt: input.updatedAt,
      deletedAt: input.deletedAt,
    };
    this.#groups.set(next.id, next);
    this.#events.push(input.event);
    return next;
  }

  async listGroupMembers(groupId: string) {
    return [...this.#members.values()].filter((member) => member.groupId === groupId);
  }

  async getGroupMember(groupId: string, memberRef: string) {
    return this.#members.get(this.#memberKey(groupId, memberRef)) ?? null;
  }

  async putGroupMember(member: GroupMember, event: SharingEvent) {
    const key = this.#memberKey(member.groupId, member.memberRef);
    if (this.#members.has(key)) {
      throw new SharingError('SHARING_ALREADY_MEMBER', 'That account is already in this group.');
    }
    this.#members.set(key, member);
    this.#events.push(event);
    return member;
  }

  async updateGroupMemberRole(input: UpdateGroupMemberRoleInput) {
    const key = this.#memberKey(input.groupId, input.memberRef);
    const member = this.#members.get(key);
    if (member === undefined) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account is not in this group.');
    }
    if (member.revision !== input.expectedRevision) {
      throw new SharingError('SHARING_REVISION_CONFLICT', 'This membership changed. Reload it.');
    }
    const next: GroupMember = {
      ...member,
      role: input.role,
      revision: member.revision + 1,
      updatedAt: input.updatedAt,
    };
    this.#members.set(key, next);
    this.#events.push(input.event);
    return next;
  }

  async removeGroupMember(input: RemoveGroupMemberInput) {
    const key = this.#memberKey(input.groupId, input.memberRef);
    const member = this.#members.get(key);
    if (member === undefined) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account is not in this group.');
    }
    if (input.expectedRevision !== null && member.revision !== input.expectedRevision) {
      throw new SharingError('SHARING_REVISION_CONFLICT', 'This membership changed. Reload it.');
    }
    this.#members.delete(key);
    this.#events.push(input.event);
  }

  async listGroupsForMember(memberRef: string) {
    const ids = new Set(
      [...this.#members.values()]
        .filter((member) => member.memberRef === memberRef)
        .map((member) => member.groupId),
    );
    return [...this.#groups.values()].filter((group) => ids.has(group.id));
  }

  async grantApplication(input: GrantApplicationInput) {
    const key = this.#grantKey(input.grant.groupId, input.grant.projectId);
    if (this.#grants.has(key)) {
      throw new SharingError(
        'SHARING_GRANT_EXISTS',
        'That group already has access to this application.',
      );
    }
    this.#grants.set(key, input.grant);
    this.#events.push(input.event);
    return input.grant;
  }

  async revokeApplication(input: RevokeApplicationInput) {
    const key = this.#grantKey(input.groupId, input.projectId);
    if (!this.#grants.has(key)) {
      throw new SharingError(
        'SHARING_NOT_FOUND',
        'That group does not have access to this application.',
      );
    }
    this.#grants.delete(key);
    this.#events.push(input.event);
  }

  async listGrants(groupId: string) {
    return [...this.#grants.values()].filter((grant) => grant.groupId === groupId);
  }

  async listGrantsForProject(projectId: string) {
    return [...this.#grants.values()].filter((grant) => grant.projectId === projectId);
  }

  async listEvents(filter: EventFilter) {
    const limit = filter.limit ?? 100;
    return this.#events
      .filter((event) => {
        if (filter.projectId !== undefined && event.projectId !== filter.projectId) return false;
        if (filter.groupId !== undefined && event.groupId !== filter.groupId) return false;
        return true;
      })
      .slice(-limit);
  }
}
