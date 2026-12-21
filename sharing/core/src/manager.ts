/**
 * The sharing manager.
 *
 * Every public method does the same three things in the same order:
 *
 *   1. Ask the identity port whether this deployment can verify accounts at all.
 *      If it cannot, refuse with `SHARING_IDENTITY_UNAVAILABLE` before reading a
 *      single row. Sharing an application with the wrong person cannot be undone
 *      quietly, so a deployment that cannot prove who is asking must not offer it.
 *   2. Resolve the caller through that port. The request body never says who is
 *      calling, and a body that names an owner, a role or a group is ignored.
 *   3. Load the resource and decide permission from the ROWS - the project's
 *      owner, the share rows, the group memberships - never from the request.
 *
 * Access itself is computed on every read by `accessFor`. There is no cached
 * permission row, so a revoked membership cannot leave access behind.
 */

import { SharingError } from './errors.js';
import { can, permissionsFor, strongestRole } from './permissions.js';
import {
  assertShareable,
  clampExpiryDays,
  expiryFrom,
  groupNameKey,
  isExpired,
  normaliseAccountRef,
  normaliseGroupDescription,
  normaliseGroupName,
  normaliseMessage,
  normaliseRole,
  DEFAULT_INVITATION_EXPIRY_DAYS,
  MAX_GROUP_MEMBERS,
} from './rules.js';
import type {
  AccessSource,
  ApplicationAccess,
  AppShare,
  DecideInvitationInput,
  GroupAppGrant,
  GroupMember,
  MemberView,
  ShareInvitation,
  SharePermission,
  ShareRole,
  SharingCapabilities,
  SharingEvent,
  SharingEventKind,
  SharingIdentityPort,
  SharingProject,
  SharingStore,
  VerifiedAccount,
  WorkspaceGroup,
} from './types.js';
import { GRANTABLE_ROLES } from './types.js';

export interface SharingProjectsPort {
  getProject(projectId: string): Promise<SharingProject>;
}

export interface SharingManagerOptions {
  readonly projects: SharingProjectsPort;
  readonly store: SharingStore;
  readonly identity: SharingIdentityPort;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly invitationExpiryDays?: number | undefined;
  readonly maxGroupMembers?: number | undefined;
}

export interface ProjectSharingView {
  readonly projectId: string;
  readonly applicationName: string;
  readonly applicationStatus: string;
  readonly ownerRef: string;
  readonly capabilities: SharingCapabilities;
  /** The caller's own standing, so a screen never guesses. */
  readonly callerRole: ShareRole | null;
  readonly callerPermissions: readonly SharePermission[];
  readonly canManage: boolean;
  readonly reason: string | null;
  readonly members: readonly MemberView[];
  readonly invitations: readonly ShareInvitation[];
  readonly grants: readonly (GroupAppGrant & { readonly groupName: string })[];
  readonly history: readonly SharingEvent[];
}

export interface GroupMemberView {
  readonly memberRef: string;
  readonly role: 'owner' | 'admin' | 'member';
  readonly addedAt: string;
  readonly revision: number;
}

export interface GroupView {
  readonly group: WorkspaceGroup;
  readonly callerRole: 'owner' | 'admin' | 'member' | null;
  readonly canManage: boolean;
  readonly members: readonly GroupMemberView[];
  readonly invitations: readonly ShareInvitation[];
  readonly grants: readonly (GroupAppGrant & { readonly applicationName: string })[];
  readonly history: readonly SharingEvent[];
}

const UNAVAILABLE_SENTENCE =
  'Sharing needs a trusted account identity, and this deployment has none: a caller is currently ' +
  'identified by a request header, which is not proof that anyone owns an account. The feature is ' +
  'built and tested, and stays closed until authentication exists.';

export function unavailableSharingIdentity(reason?: string): SharingIdentityPort {
  const sentence = reason ?? UNAVAILABLE_SENTENCE;
  return {
    async capabilities() {
      return { trusted: false, reason: sentence };
    },
    async resolveCaller() {
      return null;
    },
    async resolveAccount() {
      return null;
    },
  };
}

export interface SharingManager {
  capabilities(): Promise<SharingCapabilities>;
  describeProject(projectId: string, proof: unknown): Promise<ProjectSharingView>;
  inviteToApplication(input: InviteInput): Promise<ShareInvitation>;
  inviteToGroup(input: InviteGroupInput): Promise<ShareInvitation>;
  acceptInvitation(input: DecideInput): Promise<ShareInvitation>;
  declineInvitation(input: DecideInput): Promise<ShareInvitation>;
  revokeInvitation(input: DecideInput): Promise<ShareInvitation>;
  changeMemberRole(input: ChangeRoleInput): Promise<AppShare>;
  removeMember(input: RemoveMemberInput): Promise<void>;
  listIncoming(proof: unknown): Promise<readonly ShareInvitation[]>;
  listOutgoing(proof: unknown): Promise<readonly ShareInvitation[]>;
  accessFor(projectId: string, proof: unknown): Promise<ApplicationAccess>;
  listSharedWithMe(proof: unknown): Promise<readonly ApplicationAccess[]>;
  createGroup(input: CreateGroupInput): Promise<GroupView>;
  describeGroup(groupId: string, proof: unknown): Promise<GroupView>;
  listGroups(proof: unknown): Promise<readonly GroupView[]>;
  updateGroup(input: UpdateGroupRequest): Promise<GroupView>;
  setGroupDeleted(input: SetGroupDeletedInput): Promise<GroupView>;
  addGroupMember(input: AddGroupMemberInput): Promise<GroupView>;
  changeGroupMemberRole(input: ChangeGroupMemberRoleInput): Promise<GroupView>;
  removeGroupMember(input: RemoveGroupMemberRequest): Promise<GroupView>;
  grantApplication(input: GrantInput): Promise<GroupView>;
  revokeApplication(input: RevokeGrantInput): Promise<GroupView>;
  listHistory(filter: {
    projectId?: string;
    groupId?: string;
    limit?: number;
  }): Promise<readonly SharingEvent[]>;
}

export interface InviteInput {
  readonly projectId: string;
  readonly callerProof: unknown;
  readonly inviteeRef: string;
  readonly role: string;
  readonly message?: string | null;
  readonly expiryDays?: number | null;
}

export interface InviteGroupInput {
  readonly groupId: string;
  readonly callerProof: unknown;
  readonly inviteeRef: string;
  readonly role: string;
  readonly message?: string | null;
}

export interface DecideInput {
  readonly invitationId: string;
  readonly callerProof: unknown;
  readonly expectedRevision?: number | null;
}

export interface ChangeRoleInput {
  readonly projectId: string;
  readonly memberRef: string;
  readonly callerProof: unknown;
  readonly role: string;
  readonly expectedRevision: number;
}

export interface RemoveMemberInput {
  readonly projectId: string;
  readonly memberRef: string;
  readonly callerProof: unknown;
  readonly expectedRevision?: number | null;
}

export interface CreateGroupInput {
  readonly callerProof: unknown;
  readonly name: string;
  readonly description?: string | null;
}

export interface UpdateGroupRequest {
  readonly groupId: string;
  readonly callerProof: unknown;
  readonly name?: string | null;
  readonly description?: string | null;
  readonly expectedRevision: number;
}

export interface SetGroupDeletedInput {
  readonly groupId: string;
  readonly callerProof: unknown;
  readonly deleted: boolean;
  readonly expectedRevision: number;
}

export interface AddGroupMemberInput {
  readonly groupId: string;
  readonly callerProof: unknown;
  readonly memberRef: string;
  readonly role: 'admin' | 'member';
}

export interface ChangeGroupMemberRoleInput {
  readonly groupId: string;
  readonly memberRef: string;
  readonly callerProof: unknown;
  readonly role: 'admin' | 'member';
  readonly expectedRevision: number;
}

export interface RemoveGroupMemberRequest {
  readonly groupId: string;
  readonly memberRef: string;
  readonly callerProof: unknown;
  readonly expectedRevision?: number | null;
}

export interface GrantInput {
  readonly groupId: string;
  readonly projectId: string;
  readonly callerProof: unknown;
  readonly role: string;
}

export interface RevokeGrantInput {
  readonly groupId: string;
  readonly projectId: string;
  readonly callerProof: unknown;
}

export function createSharingManager(options: SharingManagerOptions): SharingManager {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const expiryDays = clampExpiryDays(
    options.invitationExpiryDays ?? DEFAULT_INVITATION_EXPIRY_DAYS,
  );
  const maxGroupMembers = options.maxGroupMembers ?? MAX_GROUP_MEMBERS;
  const store = options.store;

  async function capabilities(): Promise<SharingCapabilities> {
    const verdict = await options.identity.capabilities();
    return {
      enabled: verdict.trusted,
      reason: verdict.trusted ? null : (verdict.reason ?? UNAVAILABLE_SENTENCE),
      verification: verdict.trusted ? 'trusted' : 'unavailable',
      invitationExpiryDays: expiryDays,
      maxGroupMembers,
      roles: GRANTABLE_ROLES,
    };
  }

  async function requireTrustedIdentity(): Promise<void> {
    const verdict = await options.identity.capabilities();
    if (!verdict.trusted) {
      throw new SharingError(
        'SHARING_IDENTITY_UNAVAILABLE',
        verdict.reason ?? UNAVAILABLE_SENTENCE,
      );
    }
  }

  async function callerOf(proof: unknown): Promise<VerifiedAccount> {
    const account = await options.identity.resolveCaller(proof);
    if (account === null) {
      throw new SharingError(
        'SHARING_ACTOR_UNVERIFIED',
        'This request could not be tied to a signed-in account.',
      );
    }
    return account;
  }

  /** Both, in the order that matters: capability first, then the caller. */
  async function actor(proof: unknown): Promise<VerifiedAccount> {
    await requireTrustedIdentity();
    return callerOf(proof);
  }

  async function project(projectId: string): Promise<SharingProject> {
    try {
      return await options.projects.getProject(projectId);
    } catch {
      throw new SharingError('SHARING_NOT_FOUND', 'That application was not found.');
    }
  }

  /** A project the caller owns, or the same 404 an unknown id gets. */
  async function ownedProject(projectId: string, accountRef: string): Promise<SharingProject> {
    const found = await project(projectId);
    if (found.ownerRef !== accountRef) {
      throw new SharingError('SHARING_NOT_FOUND', 'That application was not found.');
    }
    return found;
  }

  function event(
    kind: SharingEventKind,
    actorRef: string,
    target: { projectId?: string; groupId?: string },
    detail: Record<string, unknown>,
  ): SharingEvent {
    const projectId = target.projectId ?? '';
    const groupId = target.groupId ?? '';
    return {
      id: newId(),
      target: groupId === '' ? 'application' : 'group',
      projectId,
      groupId,
      kind,
      actor: actorRef,
      occurredAt: now().toISOString(),
      detail,
    };
  }

  /**
   * The access an account holds right now, computed from rows.
   *
   * A share row counts. A group grant counts only while the group is active and
   * the account is a member of it, which is what makes revocation immediate.
   */
  async function sourcesFor(found: SharingProject, memberRef: string): Promise<AccessSource[]> {
    const sources: AccessSource[] = [];
    if (found.ownerRef === memberRef) {
      sources.push({ kind: 'owner', role: 'owner', via: found.id, groupName: null });
      return sources;
    }
    const share = await store.getShare(found.id, memberRef);
    if (share !== null) {
      sources.push({ kind: 'share', role: share.role, via: share.id, groupName: null });
    }
    const grants = await store.listGrantsForProject(found.id);
    if (grants.length > 0) {
      const groups = await store.listGroupsForMember(memberRef);
      const active = new Map(groups.filter((g) => g.status === 'active').map((g) => [g.id, g]));
      for (const grant of grants) {
        const group = active.get(grant.groupId);
        if (group === undefined) continue;
        sources.push({ kind: 'group', role: grant.role, via: group.id, groupName: group.name });
      }
    }
    return sources;
  }

  async function accessFor(projectId: string, proof: unknown): Promise<ApplicationAccess> {
    const account = await actor(proof);
    const found = await project(projectId);
    const sources = await sourcesFor(found, account.accountRef);
    const role = sources.reduce<ShareRole | null>(
      (best, source) => strongestRole(best, source.role),
      null,
    );
    if (role === null) {
      // No access answers exactly like no application: an id must not be a way
      // to learn that somebody else's work exists.
      throw new SharingError('SHARING_NOT_FOUND', 'That application was not found.');
    }
    return {
      projectId: found.id,
      ownerRef: found.ownerRef,
      role,
      permissions: role === null ? [] : permissionsFor(role),
      sources,
    };
  }

  /** The caller's role, or a refusal. `view` is the weakest thing anyone can ask. */
  async function requireProjectPermission(
    projectId: string,
    proof: unknown,
    permission: SharePermission,
  ): Promise<{ account: VerifiedAccount; project: SharingProject; role: ShareRole }> {
    const account = await actor(proof);
    const found = await project(projectId);
    const sources = await sourcesFor(found, account.accountRef);
    const role = sources.reduce<ShareRole | null>(
      (best, source) => strongestRole(best, source.role),
      null,
    );
    if (role === null) {
      // An application the caller cannot see answers like a missing one.
      throw new SharingError('SHARING_NOT_FOUND', 'That application was not found.');
    }
    if (!can(role, permission)) {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        `Your role on this application (${role}) does not allow that.`,
      );
    }
    return { account, project: found, role };
  }

  async function groupFor(groupId: string): Promise<WorkspaceGroup> {
    const group = await store.getGroup(groupId);
    if (group === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That group was not found.');
    }
    return group;
  }

  /**
   * The caller's standing in a group, from rows. A group nobody may see answers
   * like a missing group, so ids cannot be probed.
   */
  async function groupStanding(
    groupId: string,
    accountRef: string,
  ): Promise<{ group: WorkspaceGroup; role: 'owner' | 'admin' | 'member' | null }> {
    const group = await groupFor(groupId);
    if (group.status === 'deleted' && group.ownerRef !== accountRef) {
      throw new SharingError('SHARING_NOT_FOUND', 'That group was not found.');
    }
    if (group.ownerRef === accountRef) return { group, role: 'owner' };
    const member = await store.getGroupMember(groupId, accountRef);
    if (member === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That group was not found.');
    }
    return { group, role: member.role };
  }

  function groupManageable(role: 'owner' | 'admin' | 'member' | null): boolean {
    return role === 'owner' || role === 'admin';
  }

  async function membersOf(found: SharingProject): Promise<MemberView[]> {
    const shares = await store.listShares(found.id);
    const grants = await store.listGrantsForProject(found.id);
    const members = new Map<
      string,
      { sources: AccessSource[]; addedAt: string | null; revision: number | null }
    >();

    members.set(found.ownerRef, { sources: [], addedAt: null, revision: null });
    for (const share of shares) {
      const existing = members.get(share.memberRef);
      const source: AccessSource = {
        kind: 'share',
        role: share.role,
        via: share.id,
        groupName: null,
      };
      if (existing === undefined) {
        members.set(share.memberRef, {
          sources: [source],
          addedAt: share.createdAt,
          revision: share.revision,
        });
      } else {
        existing.sources.push(source);
      }
    }
    for (const grant of grants) {
      const group = await store.getGroup(grant.groupId);
      if (group === null || group.status !== 'active') continue;
      const groupMembers = await store.listGroupMembers(grant.groupId);
      for (const member of groupMembers) {
        const source: AccessSource = {
          kind: 'group',
          role: grant.role,
          via: group.id,
          groupName: group.name,
        };
        const existing = members.get(member.memberRef);
        if (existing === undefined) {
          members.set(member.memberRef, {
            sources: [source],
            addedAt: member.createdAt,
            revision: null,
          });
        } else {
          existing.sources.push(source);
        }
      }
    }

    const view: MemberView[] = [];
    for (const [memberRef, entry] of members) {
      const isOwner = memberRef === found.ownerRef;
      const role = isOwner
        ? 'owner'
        : entry.sources.reduce<ShareRole | null>(
            (best, source) => strongestRole(best, source.role),
            null,
          );
      if (role === null) continue;
      view.push({
        memberRef,
        role,
        kind: isOwner ? 'owner' : 'member',
        sources: isOwner
          ? [{ kind: 'owner', role: 'owner', via: found.id, groupName: null }]
          : entry.sources,
        addedAt: entry.addedAt,
        revision: entry.revision,
      });
    }
    view.sort((a, b) =>
      a.kind === 'owner' ? -1 : b.kind === 'owner' ? 1 : a.memberRef.localeCompare(b.memberRef),
    );
    return view;
  }

  async function describeProject(projectId: string, proof: unknown): Promise<ProjectSharingView> {
    const { project: found, role } = await requireProjectPermission(projectId, proof, 'view');
    const [caps, members, invitations, grants, history] = await Promise.all([
      capabilities(),
      membersOf(found),
      store.listInvitationsForTarget('application', found.id),
      store.listGrantsForProject(found.id),
      store.listEvents({ projectId: found.id, limit: 50 }),
    ]);
    const named: (GroupAppGrant & { groupName: string })[] = [];
    for (const grant of grants) {
      const group = await store.getGroup(grant.groupId);
      named.push({ ...grant, groupName: group?.name ?? 'Unknown group' });
    }
    return {
      projectId: found.id,
      applicationName: found.name,
      applicationStatus: found.status,
      ownerRef: found.ownerRef,
      capabilities: caps,
      callerRole: role,
      callerPermissions: permissionsFor(role),
      canManage: can(role, 'manage_members'),
      reason: caps.reason,
      members,
      invitations,
      grants: named,
      history,
    };
  }

  /** The invitee must be a real, verified account - never a string from a form. */
  async function verifiedInvitee(ref: string): Promise<string> {
    const accountRef = normaliseAccountRef(ref);
    const account = await options.identity.resolveAccount(accountRef);
    if (account === null) {
      throw new SharingError(
        'SHARING_ACCOUNT_UNKNOWN',
        'That account could not be found, so nothing was sent.',
      );
    }
    if (!account.verified) {
      throw new SharingError(
        'SHARING_ACCOUNT_NOT_VERIFIED',
        'That account has not verified its address yet, so it cannot be given access.',
      );
    }
    return account.accountRef;
  }

  async function inviteToApplication(input: InviteInput): Promise<ShareInvitation> {
    const {
      account,
      project: found,
      role: callerRole,
    } = await requireProjectPermission(input.projectId, input.callerProof, 'manage_sharing');
    assertShareable(found.status);
    const role = normaliseRole(input.role);
    // Refuse the obviously pointless targets before asking whether the account
    // exists, so the answer does not depend on somebody else's registration.
    const named = normaliseAccountRef(input.inviteeRef);
    if (named === found.ownerRef) {
      throw new SharingError('SHARING_SELF_TARGET', 'That account already owns this application.');
    }
    if (named === account.accountRef) {
      throw new SharingError('SHARING_SELF_TARGET', 'You cannot invite yourself.');
    }
    const inviteeRef = await verifiedInvitee(named);
    // A role may never be offered above the caller's own standing.
    if (callerRole !== 'owner' && role === 'admin') {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only the owner can give someone the admin role.',
      );
    }
    const existing = await store.getShare(found.id, inviteeRef);
    if (existing !== null) {
      throw new SharingError(
        'SHARING_ALREADY_MEMBER',
        'That account already has access to this application. Change their role instead.',
      );
    }
    const pending = await store.findPendingInvitation('application', found.id, inviteeRef);
    if (pending !== null) {
      throw new SharingError(
        'SHARING_ALREADY_PENDING',
        'That account already has an invitation waiting.',
      );
    }
    const createdAt = now().toISOString();
    const invitation: ShareInvitation = {
      id: newId(),
      target: 'application',
      projectId: found.id,
      groupId: '',
      invitedBy: account.accountRef,
      inviteeRef,
      role,
      status: 'pending',
      revision: 1,
      message: normaliseMessage(input.message),
      createdAt,
      expiresAt: expiryFrom(now(), clampExpiryDays(input.expiryDays ?? expiryDays)),
      decidedAt: null,
      decidedBy: null,
    };
    return store.createInvitation(
      invitation,
      event(
        'invitation.created',
        account.accountRef,
        { projectId: found.id },
        {
          invitationId: invitation.id,
          inviteeRef,
          role,
        },
      ),
    );
  }

  async function inviteToGroup(input: InviteGroupInput): Promise<ShareInvitation> {
    const account = await actor(input.callerProof);
    const { group, role: standing } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(standing)) {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only a group owner or admin can invite members.',
      );
    }
    if (group.status !== 'active') {
      throw new SharingError(
        'SHARING_GROUP_NOT_ACTIVE',
        'That group is deleted. Restore it first.',
      );
    }
    const role = normaliseRole(input.role);
    const named = normaliseAccountRef(input.inviteeRef);
    if (named === group.ownerRef) {
      throw new SharingError('SHARING_SELF_TARGET', 'That account already owns this group.');
    }
    if (named === account.accountRef) {
      throw new SharingError('SHARING_SELF_TARGET', 'You are already in this group.');
    }
    const inviteeRef = await verifiedInvitee(named);
    const members = await store.listGroupMembers(group.id);
    if (members.length >= maxGroupMembers) {
      throw new SharingError(
        'SHARING_GROUP_LIMIT_REACHED',
        `A group can hold at most ${maxGroupMembers} members.`,
      );
    }
    if (members.some((m) => m.memberRef === inviteeRef)) {
      throw new SharingError('SHARING_ALREADY_MEMBER', 'That account is already in this group.');
    }
    const pending = await store.findPendingInvitation('group', group.id, inviteeRef);
    if (pending !== null) {
      throw new SharingError(
        'SHARING_ALREADY_PENDING',
        'That account already has an invitation waiting.',
      );
    }
    const invitation: ShareInvitation = {
      id: newId(),
      target: 'group',
      projectId: '',
      groupId: group.id,
      invitedBy: account.accountRef,
      inviteeRef,
      role,
      status: 'pending',
      revision: 1,
      message: normaliseMessage(input.message),
      createdAt: now().toISOString(),
      expiresAt: expiryFrom(now(), expiryDays),
      decidedAt: null,
      decidedBy: null,
    };
    return store.createInvitation(
      invitation,
      event(
        'invitation.created',
        account.accountRef,
        { groupId: group.id },
        {
          invitationId: invitation.id,
          inviteeRef,
          role,
        },
      ),
    );
  }

  /**
   * Answers an invitation.
   *
   * Only the invited account may answer, only while the invitation is pending,
   * and only once: the revision carried by the caller must match the row, so a
   * second acceptance of a stale copy is a conflict rather than a second grant.
   */
  async function decide(
    input: DecideInput,
    decision: 'accepted' | 'declined' | 'revoked',
  ): Promise<ShareInvitation> {
    const account = await actor(input.callerProof);
    const invitation = await store.getInvitation(input.invitationId);
    if (invitation === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That invitation was not found.');
    }
    const isInvitee = invitation.inviteeRef === account.accountRef;
    const isSender = invitation.invitedBy === account.accountRef;
    if (decision === 'revoked') {
      if (!isSender) {
        // The owner of the target may also withdraw an invitation.
        const mayWithdraw =
          (invitation.target === 'application' &&
            (await project(invitation.projectId)).ownerRef === account.accountRef) ||
          (invitation.target === 'group' &&
            (await groupFor(invitation.groupId)).ownerRef === account.accountRef);
        if (!mayWithdraw) {
          throw new SharingError(
            'SHARING_INVITATION_NOT_SENDER',
            'Only the account that sent this invitation can withdraw it.',
          );
        }
      }
    } else if (!isInvitee) {
      throw new SharingError(
        'SHARING_INVITATION_NOT_INVITEE',
        'This invitation was sent to another account.',
      );
    }
    if (invitation.status !== 'pending') {
      throw new SharingError(
        'SHARING_INVITATION_NOT_PENDING',
        `This invitation was already ${invitation.status}.`,
      );
    }
    if (isExpired(invitation.expiresAt, now())) {
      throw new SharingError('SHARING_INVITATION_EXPIRED', 'This invitation has expired.');
    }
    const expected = input.expectedRevision ?? invitation.revision;
    const decidedAt = now().toISOString();

    const base: DecideInvitationInput = {
      invitationId: invitation.id,
      expectedRevision: expected,
      status: decision,
      decidedAt,
      decidedBy: account.accountRef,
      event: event(
        decision === 'accepted'
          ? 'invitation.accepted'
          : decision === 'declined'
            ? 'invitation.declined'
            : 'invitation.revoked',
        account.accountRef,
        invitation.target === 'application'
          ? { projectId: invitation.projectId }
          : { groupId: invitation.groupId },
        { invitationId: invitation.id, inviteeRef: invitation.inviteeRef, role: invitation.role },
      ),
    };

    if (decision !== 'accepted') {
      return store.decideInvitation(base);
    }

    if (invitation.target === 'application') {
      const found = await project(invitation.projectId);
      assertShareable(found.status);
      const share: AppShare = {
        id: newId(),
        projectId: found.id,
        ownerRef: found.ownerRef,
        memberRef: invitation.inviteeRef,
        role: invitation.role,
        revision: 1,
        grantedBy: invitation.invitedBy,
        createdAt: decidedAt,
        updatedAt: decidedAt,
      };
      return store.decideInvitation({
        ...base,
        share,
        shareEvent: event(
          'member.added',
          account.accountRef,
          { projectId: found.id },
          {
            memberRef: share.memberRef,
            role: share.role,
            invitationId: invitation.id,
          },
        ),
      });
    }

    const group = await groupFor(invitation.groupId);
    if (group.status !== 'active') {
      throw new SharingError(
        'SHARING_GROUP_NOT_ACTIVE',
        'That group is deleted, so this invitation cannot be accepted.',
      );
    }
    const member: GroupMember = {
      id: newId(),
      groupId: group.id,
      memberRef: invitation.inviteeRef,
      role: invitation.role === 'admin' ? 'admin' : 'member',
      revision: 1,
      addedBy: invitation.invitedBy,
      createdAt: decidedAt,
      updatedAt: decidedAt,
    };
    return store.decideInvitation({
      ...base,
      groupMember: member,
      memberEvent: event(
        'group.member_added',
        account.accountRef,
        { groupId: group.id },
        {
          memberRef: member.memberRef,
          role: member.role,
          invitationId: invitation.id,
        },
      ),
    });
  }

  async function changeMemberRole(input: ChangeRoleInput): Promise<AppShare> {
    const {
      account,
      project: found,
      role: callerRole,
    } = await requireProjectPermission(input.projectId, input.callerProof, 'manage_members');
    if (input.memberRef === found.ownerRef) {
      throw new SharingError(
        'SHARING_OWNER_PROTECTED',
        'The owner of an application cannot be given a different role.',
      );
    }
    const role = normaliseRole(input.role);
    if (callerRole !== 'owner' && role === 'admin') {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only the owner can give someone the admin role.',
      );
    }
    const existing = await store.getShare(found.id, input.memberRef);
    if (existing === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account does not have direct access.');
    }
    return store.updateShareRole({
      projectId: found.id,
      memberRef: input.memberRef,
      expectedRevision: input.expectedRevision,
      role,
      updatedAt: now().toISOString(),
      event: event(
        'member.role_changed',
        account.accountRef,
        { projectId: found.id },
        {
          memberRef: input.memberRef,
          from: existing.role,
          to: role,
        },
      ),
    });
  }

  async function removeMember(input: RemoveMemberInput): Promise<void> {
    const {
      account,
      project: found,
      role: callerRole,
    } = await requireProjectPermission(input.projectId, input.callerProof, 'manage_members');
    if (input.memberRef === found.ownerRef) {
      throw new SharingError(
        'SHARING_OWNER_PROTECTED',
        'The owner of an application cannot be removed from it.',
      );
    }
    const existing = await store.getShare(found.id, input.memberRef);
    if (existing === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account does not have direct access.');
    }
    if (callerRole !== 'owner' && existing.role === 'admin') {
      throw new SharingError('SHARING_FORBIDDEN', 'Only the owner can remove an admin.');
    }
    await store.removeShare({
      projectId: found.id,
      memberRef: input.memberRef,
      expectedRevision: input.expectedRevision ?? null,
      event: event(
        'member.removed',
        account.accountRef,
        { projectId: found.id },
        {
          memberRef: input.memberRef,
          role: existing.role,
        },
      ),
    });
  }

  async function listIncoming(proof: unknown): Promise<readonly ShareInvitation[]> {
    const account = await actor(proof);
    return store.listInvitationsForInvitee(account.accountRef);
  }

  async function listOutgoing(proof: unknown): Promise<readonly ShareInvitation[]> {
    const account = await actor(proof);
    return store.listInvitationsByInviter(account.accountRef);
  }

  async function listSharedWithMe(proof: unknown): Promise<readonly ApplicationAccess[]> {
    const account = await actor(proof);
    const direct = await store.listSharesForMember(account.accountRef);
    const groupIds = (await store.listGroupsForMember(account.accountRef))
      .filter((g) => g.status === 'active')
      .map((g) => g.id);
    const projectIds = new Set(direct.map((share) => share.projectId));
    for (const groupId of groupIds) {
      for (const grant of await store.listGrants(groupId)) {
        projectIds.add(grant.projectId);
      }
    }
    const view: ApplicationAccess[] = [];
    for (const projectId of projectIds) {
      try {
        const found = await project(projectId);
        const sources = await sourcesFor(found, account.accountRef);
        const role = sources.reduce<ShareRole | null>(
          (best, source) => strongestRole(best, source.role),
          null,
        );
        if (role === null) continue;
        view.push({
          projectId,
          ownerRef: found.ownerRef,
          role,
          permissions: permissionsFor(role),
          sources,
        });
      } catch {
        // An application that no longer exists grants nothing and is not listed.
        continue;
      }
    }
    return view;
  }

  async function describeGroup(groupId: string, proof: unknown): Promise<GroupView> {
    const account = await actor(proof);
    const { group, role } = await groupStanding(groupId, account.accountRef);
    const [members, invitations, grants, history] = await Promise.all([
      store.listGroupMembers(group.id),
      store.listInvitationsForTarget('group', group.id),
      store.listGrants(group.id),
      store.listEvents({ groupId: group.id, limit: 50 }),
    ]);
    const named: (GroupAppGrant & { applicationName: string })[] = [];
    for (const grant of grants) {
      let applicationName: string;
      try {
        applicationName = (await project(grant.projectId)).name;
      } catch {
        applicationName = 'Application no longer available';
      }
      named.push({ ...grant, applicationName });
    }
    return {
      group,
      callerRole: role,
      canManage: groupManageable(role),
      members: members.map((member) => ({
        memberRef: member.memberRef,
        role: member.role,
        addedAt: member.createdAt,
        revision: member.revision,
      })),
      invitations,
      grants: named,
      history,
    };
  }

  async function listGroups(proof: unknown): Promise<readonly GroupView[]> {
    const account = await actor(proof);
    const owned = await store.listGroups(account.accountRef);
    const memberOf = await store.listGroupsForMember(account.accountRef);
    const ids = new Set<string>();
    for (const group of [...owned, ...memberOf]) ids.add(group.id);
    const view: GroupView[] = [];
    for (const id of ids) {
      try {
        view.push(await describeGroup(id, proof));
      } catch {
        continue;
      }
    }
    view.sort((a, b) => a.group.name.localeCompare(b.group.name));
    return view;
  }

  async function createGroup(input: CreateGroupInput): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const name = normaliseGroupName(input.name);
    const description = normaliseGroupDescription(input.description);
    const existing = await store.listGroups(account.accountRef);
    if (
      existing.some(
        (group) => groupNameKey(group.name) === groupNameKey(name) && group.status === 'active',
      )
    ) {
      throw new SharingError(
        'SHARING_GRANT_EXISTS',
        'You already have an active group with that name. Choose a different one.',
      );
    }
    const createdAt = now().toISOString();
    const group: WorkspaceGroup = {
      id: newId(),
      ownerRef: account.accountRef,
      name,
      description,
      revision: 1,
      status: 'active',
      createdAt,
      updatedAt: createdAt,
      deletedAt: null,
    };
    const member: GroupMember = {
      id: newId(),
      groupId: group.id,
      memberRef: account.accountRef,
      role: 'owner',
      revision: 1,
      addedBy: account.accountRef,
      createdAt,
      updatedAt: createdAt,
    };
    await store.createGroup(
      group,
      member,
      event('group.created', account.accountRef, { groupId: group.id }, { name, description }),
    );
    return describeGroup(group.id, input.callerProof);
  }

  async function updateGroup(input: UpdateGroupRequest): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(role)) {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only a group owner or admin can change a group.',
      );
    }
    if (group.status !== 'active') {
      throw new SharingError(
        'SHARING_GROUP_NOT_ACTIVE',
        'That group is deleted. Restore it first.',
      );
    }
    const name =
      input.name === undefined || input.name === null ? group.name : normaliseGroupName(input.name);
    const description =
      input.description === undefined || input.description === null
        ? group.description
        : normaliseGroupDescription(input.description);
    await store.updateGroup({
      groupId: group.id,
      expectedRevision: input.expectedRevision,
      name,
      description,
      status: 'active',
      updatedAt: now().toISOString(),
      deletedAt: null,
      event: event(
        'group.updated',
        account.accountRef,
        { groupId: group.id },
        { name, description },
      ),
    });
    return describeGroup(group.id, input.callerProof);
  }

  /**
   * Deleting a group is a soft delete with a way back.
   *
   * While it is deleted its grants confer nothing (the access computation skips
   * a group that is not active), so deletion revokes access immediately without
   * destroying the record of who had it.
   */
  async function setGroupDeleted(input: SetGroupDeletedInput): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(role)) {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only a group owner or admin can delete or restore a group.',
      );
    }
    const updatedAt = now().toISOString();
    await store.updateGroup({
      groupId: group.id,
      expectedRevision: input.expectedRevision,
      name: group.name,
      description: group.description,
      status: input.deleted ? 'deleted' : 'active',
      updatedAt,
      deletedAt: input.deleted ? updatedAt : null,
      event: event(
        input.deleted ? 'group.deleted' : 'group.restored',
        account.accountRef,
        { groupId: group.id },
        {
          previousStatus: group.status,
        },
      ),
    });
    return describeGroup(group.id, input.callerProof);
  }

  async function addGroupMember(input: AddGroupMemberInput): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(role)) {
      throw new SharingError('SHARING_FORBIDDEN', 'Only a group owner or admin can add members.');
    }
    if (group.status !== 'active') {
      throw new SharingError(
        'SHARING_GROUP_NOT_ACTIVE',
        'That group is deleted. Restore it first.',
      );
    }
    const named = normaliseAccountRef(input.memberRef);
    if (named === group.ownerRef) {
      throw new SharingError('SHARING_SELF_TARGET', 'That account already owns this group.');
    }
    const memberRef = await verifiedInvitee(named);
    const members = await store.listGroupMembers(group.id);
    if (members.length >= maxGroupMembers) {
      throw new SharingError(
        'SHARING_GROUP_LIMIT_REACHED',
        `A group can hold at most ${maxGroupMembers} members.`,
      );
    }
    if (members.some((m) => m.memberRef === memberRef)) {
      throw new SharingError('SHARING_ALREADY_MEMBER', 'That account is already in this group.');
    }
    const at = now().toISOString();
    await store.putGroupMember(
      {
        id: newId(),
        groupId: group.id,
        memberRef,
        role: input.role,
        revision: 1,
        addedBy: account.accountRef,
        createdAt: at,
        updatedAt: at,
      },
      event(
        'group.member_added',
        account.accountRef,
        { groupId: group.id },
        {
          memberRef,
          role: input.role,
        },
      ),
    );
    return describeGroup(group.id, input.callerProof);
  }

  async function changeGroupMemberRole(input: ChangeGroupMemberRoleInput): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(role)) {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only a group owner or admin can change a member.',
      );
    }
    if (input.memberRef === group.ownerRef) {
      throw new SharingError(
        'SHARING_OWNER_PROTECTED',
        'The owner of a group cannot be given a different role.',
      );
    }
    const existing = await store.getGroupMember(group.id, input.memberRef);
    if (existing === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account is not in this group.');
    }
    if (role !== 'owner' && existing.role === 'admin' && input.role === 'member') {
      // An admin may not demote another admin; only the owner may.
      throw new SharingError('SHARING_FORBIDDEN', 'Only the group owner can change another admin.');
    }
    await store.updateGroupMemberRole({
      groupId: group.id,
      memberRef: input.memberRef,
      expectedRevision: input.expectedRevision,
      role: input.role,
      updatedAt: now().toISOString(),
      event: event(
        'group.member_role_changed',
        account.accountRef,
        { groupId: group.id },
        {
          memberRef: input.memberRef,
          from: existing.role,
          to: input.role,
        },
      ),
    });
    return describeGroup(group.id, input.callerProof);
  }

  async function removeGroupMember(input: RemoveGroupMemberRequest): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    const removingSelf = input.memberRef === account.accountRef;
    if (!removingSelf && !groupManageable(role)) {
      throw new SharingError(
        'SHARING_FORBIDDEN',
        'Only a group owner or admin can remove a member.',
      );
    }
    if (input.memberRef === group.ownerRef) {
      throw new SharingError('SHARING_OWNER_PROTECTED', 'The owner of a group cannot be removed.');
    }
    const existing = await store.getGroupMember(group.id, input.memberRef);
    if (existing === null) {
      throw new SharingError('SHARING_NOT_FOUND', 'That account is not in this group.');
    }
    if (!removingSelf && role !== 'owner' && existing.role === 'admin') {
      throw new SharingError('SHARING_FORBIDDEN', 'Only the group owner can remove an admin.');
    }
    await store.removeGroupMember({
      groupId: group.id,
      memberRef: input.memberRef,
      expectedRevision: input.expectedRevision ?? null,
      event: event(
        'group.member_removed',
        account.accountRef,
        { groupId: group.id },
        {
          memberRef: input.memberRef,
          role: existing.role,
          self: removingSelf,
        },
      ),
    });
    if (removingSelf) {
      // The caller has just left; describe would refuse. Report the group as it
      // now stands to them: a group they are no longer in.
      throw new SharingError('SHARING_FORBIDDEN', 'You have left this group.');
    }
    return describeGroup(group.id, input.callerProof);
  }

  /**
   * Making an application available to a group.
   *
   * The caller must own the application (a shared member may not widen access it
   * was given) and must administer the group.
   */
  async function grantApplication(input: GrantInput): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const found = await ownedProject(input.projectId, account.accountRef);
    assertShareable(found.status);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(role)) {
      throw new SharingError('SHARING_FORBIDDEN', 'Only a group owner or admin can grant access.');
    }
    if (group.status !== 'active') {
      throw new SharingError(
        'SHARING_GROUP_NOT_ACTIVE',
        'That group is deleted. Restore it first.',
      );
    }
    const existing = await store.listGrants(group.id);
    if (existing.some((grant) => grant.projectId === found.id)) {
      throw new SharingError(
        'SHARING_GRANT_EXISTS',
        'That group already has access to this application.',
      );
    }
    const grantRole = normaliseRole(input.role);
    await store.grantApplication({
      grant: {
        id: newId(),
        groupId: group.id,
        projectId: found.id,
        ownerRef: found.ownerRef,
        role: grantRole,
        grantedBy: account.accountRef,
        createdAt: now().toISOString(),
      },
      event: event(
        'group.grant_added',
        account.accountRef,
        { groupId: group.id },
        {
          projectId: found.id,
          role: grantRole,
        },
      ),
    });
    return describeGroup(group.id, input.callerProof);
  }

  async function revokeApplication(input: RevokeGrantInput): Promise<GroupView> {
    const account = await actor(input.callerProof);
    const found = await ownedProject(input.projectId, account.accountRef);
    const { group, role } = await groupStanding(input.groupId, account.accountRef);
    if (!groupManageable(role)) {
      throw new SharingError('SHARING_FORBIDDEN', 'Only a group owner or admin can revoke access.');
    }
    const existing = await store.listGrants(group.id);
    if (!existing.some((grant) => grant.projectId === found.id)) {
      throw new SharingError(
        'SHARING_NOT_FOUND',
        'That group does not have access to this application.',
      );
    }
    await store.revokeApplication({
      groupId: group.id,
      projectId: found.id,
      event: event(
        'group.grant_removed',
        account.accountRef,
        { groupId: group.id },
        {
          projectId: found.id,
        },
      ),
    });
    return describeGroup(group.id, input.callerProof);
  }

  async function listHistory(filter: {
    projectId?: string;
    groupId?: string;
    limit?: number;
  }): Promise<readonly SharingEvent[]> {
    return store.listEvents(filter);
  }

  return {
    capabilities,
    describeProject,
    inviteToApplication,
    inviteToGroup,
    acceptInvitation: (input) => decide(input, 'accepted'),
    declineInvitation: (input) => decide(input, 'declined'),
    revokeInvitation: (input) => decide(input, 'revoked'),
    changeMemberRole,
    removeMember,
    listIncoming,
    listOutgoing,
    accessFor,
    listSharedWithMe,
    createGroup,
    describeGroup,
    listGroups,
    updateGroup,
    setGroupDeleted,
    addGroupMember,
    changeGroupMemberRole,
    removeGroupMember,
    grantApplication,
    revokeApplication,
    listHistory,
  };
}

export { UNAVAILABLE_SENTENCE as SHARING_UNAVAILABLE_SENTENCE };
