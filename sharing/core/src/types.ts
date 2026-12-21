/**
 * Sharing and workspace groups: the shapes.
 *
 * Two ideas live here and they must not be confused with each other.
 *
 *  - A **grant** is access given to one account (a direct share) or to a group
 *    (every current member of it). Grants are rows, and they are the only thing
 *    that gives access.
 *  - A **membership** is the answer to "what may this account do with this
 *    application right now". It is COMPUTED from live grants and live group
 *    membership every time it is asked for, and never stored. That is the whole
 *    defence against stale access: there is nothing to go stale. Removing someone
 *    from a group, revoking a group's grant or deleting the group removes their
 *    access in the same instant, because the next read finds no row that grants
 *    it.
 */

/** Roles, strongest first. `owner` is not assignable - see `permissions.ts`. */
export const SHARE_ROLES = ['owner', 'admin', 'editor', 'viewer'] as const;

export type ShareRole = (typeof SHARE_ROLES)[number];

/** Roles a person can be given. Ownership is never granted by sharing. */
export const GRANTABLE_ROLES = ['admin', 'editor', 'viewer'] as const;

export type GrantableRole = (typeof GRANTABLE_ROLES)[number];

export const SHARE_PERMISSIONS = [
  'view',
  'edit',
  'manage_members',
  'manage_sharing',
  'delete_application',
  'transfer_ownership',
] as const;

export type SharePermission = (typeof SHARE_PERMISSIONS)[number];

export const INVITATION_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'revoked',
  'expired',
] as const;

export type InvitationStatus = (typeof INVITATION_STATUSES)[number];

/** What an invitation is for. One table, two targets, one lifecycle. */
export const INVITATION_TARGETS = ['application', 'group'] as const;

export type InvitationTarget = (typeof INVITATION_TARGETS)[number];

export const SHARING_EVENT_KINDS = [
  'invitation.created',
  'invitation.accepted',
  'invitation.declined',
  'invitation.revoked',
  'invitation.expired',
  'member.added',
  'member.role_changed',
  'member.removed',
  'group.created',
  'group.updated',
  'group.deleted',
  'group.restored',
  'group.member_added',
  'group.member_role_changed',
  'group.member_removed',
  'group.grant_added',
  'group.grant_removed',
] as const;

export type SharingEventKind = (typeof SHARING_EVENT_KINDS)[number];

export interface ShareInvitation {
  readonly id: string;
  readonly target: InvitationTarget;
  /** The application id when `target` is `application`, else ''. */
  readonly projectId: string;
  /** The group id when `target` is `group`, else ''. */
  readonly groupId: string;
  /** Who sent it, as this deployment verified them. */
  readonly invitedBy: string;
  /** The account invited. Compared with the verified caller on acceptance. */
  readonly inviteeRef: string;
  readonly role: GrantableRole;
  readonly status: InvitationStatus;
  readonly revision: number;
  readonly message: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

export interface AppShare {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly memberRef: string;
  readonly role: GrantableRole;
  readonly revision: number;
  readonly grantedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkspaceGroup {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly description: string;
  readonly revision: number;
  readonly status: 'active' | 'deleted';
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly deletedAt: string | null;
}

export interface GroupMember {
  readonly id: string;
  readonly groupId: string;
  readonly memberRef: string;
  readonly role: 'owner' | 'admin' | 'member';
  readonly revision: number;
  readonly addedBy: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** An application made available to everyone in a group. */
export interface GroupAppGrant {
  readonly id: string;
  readonly groupId: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly role: GrantableRole;
  readonly grantedBy: string;
  readonly createdAt: string;
}

export interface SharingEvent {
  readonly id: string;
  readonly target: InvitationTarget;
  readonly projectId: string;
  readonly groupId: string;
  readonly kind: SharingEventKind;
  readonly actor: string;
  readonly occurredAt: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

/** How an account reaches an application, and with what role. */
export interface AccessSource {
  readonly kind: 'owner' | 'share' | 'group';
  readonly role: ShareRole;
  /** The share row or group id that granted it. */
  readonly via: string;
  readonly groupName: string | null;
}

export interface ApplicationAccess {
  readonly projectId: string;
  readonly ownerRef: string;
  readonly role: ShareRole | null;
  readonly permissions: readonly SharePermission[];
  readonly sources: readonly AccessSource[];
}

export interface MemberView {
  readonly memberRef: string;
  readonly role: ShareRole;
  readonly kind: 'owner' | 'member';
  readonly sources: readonly AccessSource[];
  readonly addedAt: string | null;
  readonly revision: number | null;
}

/**
 * The identity boundary.
 *
 * Nothing in this package reads a header. A caller arrives as whatever proof the
 * deployment chose, and this port either turns that into a verified account or
 * says it cannot. `capabilities()` answering `trusted: false` closes every
 * mutating path, because sharing an application with the wrong person is not a
 * mistake that can be undone quietly.
 */
export interface SharingIdentityPort {
  capabilities(): Promise<{ trusted: boolean; reason: string | null }>;
  resolveCaller(proof: unknown): Promise<VerifiedAccount | null>;
  /**
   * Whether an account reference names a real account that may be shared with.
   * A deployment without trusted identity cannot answer, and says so by
   * returning null.
   */
  resolveAccount(accountRef: string): Promise<{ accountRef: string; verified: boolean } | null>;
}

export interface VerifiedAccount {
  readonly accountRef: string;
  readonly displayName: string | null;
}

export interface SharingProject {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly status: string;
  readonly revision: number;
}

export interface SharingCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly invitationExpiryDays: number;
  readonly maxGroupMembers: number;
  readonly roles: readonly GrantableRole[];
}

/** The store contract. Every mutation carries the events it must record. */
export interface SharingStore {
  createInvitation(invitation: ShareInvitation, event: SharingEvent): Promise<ShareInvitation>;
  getInvitation(invitationId: string): Promise<ShareInvitation | null>;
  findPendingInvitation(
    target: InvitationTarget,
    targetId: string,
    inviteeRef: string,
  ): Promise<ShareInvitation | null>;
  listInvitationsForTarget(
    target: InvitationTarget,
    targetId: string,
  ): Promise<readonly ShareInvitation[]>;
  listInvitationsForInvitee(inviteeRef: string): Promise<readonly ShareInvitation[]>;
  listInvitationsByInviter(invitedBy: string): Promise<readonly ShareInvitation[]>;
  /**
   * Answers an invitation and applies its effect in ONE transaction: accepting an
   * application invitation writes the share row, accepting a group invitation
   * writes the membership row, and either way the invitation and the event move
   * together or not at all.
   */
  decideInvitation(input: DecideInvitationInput): Promise<ShareInvitation>;

  listShares(projectId: string): Promise<readonly AppShare[]>;
  getShare(projectId: string, memberRef: string): Promise<AppShare | null>;
  putShare(share: AppShare, event: SharingEvent): Promise<AppShare>;
  updateShareRole(input: UpdateShareRoleInput): Promise<AppShare>;
  removeShare(input: RemoveShareInput): Promise<void>;
  listSharesForMember(memberRef: string): Promise<readonly AppShare[]>;

  createGroup(
    group: WorkspaceGroup,
    member: GroupMember,
    event: SharingEvent,
  ): Promise<WorkspaceGroup>;
  getGroup(groupId: string): Promise<WorkspaceGroup | null>;
  listGroups(ownerRef: string): Promise<readonly WorkspaceGroup[]>;
  updateGroup(input: UpdateGroupInput): Promise<WorkspaceGroup>;
  listGroupMembers(groupId: string): Promise<readonly GroupMember[]>;
  getGroupMember(groupId: string, memberRef: string): Promise<GroupMember | null>;
  putGroupMember(member: GroupMember, event: SharingEvent): Promise<GroupMember>;
  updateGroupMemberRole(input: UpdateGroupMemberRoleInput): Promise<GroupMember>;
  removeGroupMember(input: RemoveGroupMemberInput): Promise<void>;
  listGroupsForMember(memberRef: string): Promise<readonly WorkspaceGroup[]>;

  grantApplication(input: GrantApplicationInput): Promise<GroupAppGrant>;
  revokeApplication(input: RevokeApplicationInput): Promise<void>;
  listGrants(groupId: string): Promise<readonly GroupAppGrant[]>;
  listGrantsForProject(projectId: string): Promise<readonly GroupAppGrant[]>;

  listEvents(filter: EventFilter): Promise<readonly SharingEvent[]>;
}

export interface DecideInvitationInput {
  readonly invitationId: string;
  readonly expectedRevision: number;
  readonly status: InvitationStatus;
  readonly decidedAt: string;
  readonly decidedBy: string;
  readonly event: SharingEvent;
  /** Written in the same transaction when the invitation is accepted. */
  readonly share?: AppShare | undefined;
  readonly groupMember?: GroupMember | undefined;
  readonly shareEvent?: SharingEvent | undefined;
  readonly memberEvent?: SharingEvent | undefined;
}

export interface UpdateShareRoleInput {
  readonly projectId: string;
  readonly memberRef: string;
  readonly expectedRevision: number;
  readonly role: GrantableRole;
  readonly updatedAt: string;
  readonly event: SharingEvent;
}

export interface RemoveShareInput {
  readonly projectId: string;
  readonly memberRef: string;
  readonly expectedRevision: number | null;
  readonly event: SharingEvent;
}

export interface UpdateGroupInput {
  readonly groupId: string;
  readonly expectedRevision: number;
  readonly name: string;
  readonly description: string;
  readonly status: 'active' | 'deleted';
  readonly updatedAt: string;
  readonly deletedAt: string | null;
  readonly event: SharingEvent;
}

export interface UpdateGroupMemberRoleInput {
  readonly groupId: string;
  readonly memberRef: string;
  readonly expectedRevision: number;
  readonly role: 'admin' | 'member';
  readonly updatedAt: string;
  readonly event: SharingEvent;
}

export interface RemoveGroupMemberInput {
  readonly groupId: string;
  readonly memberRef: string;
  readonly expectedRevision: number | null;
  readonly event: SharingEvent;
}

export interface GrantApplicationInput {
  readonly grant: GroupAppGrant;
  readonly event: SharingEvent;
}

export interface RevokeApplicationInput {
  readonly groupId: string;
  readonly projectId: string;
  readonly event: SharingEvent;
}

export interface EventFilter {
  readonly projectId?: string | undefined;
  readonly groupId?: string | undefined;
  readonly limit?: number | undefined;
}

/** What the caller brings. Never a role, never a permission, never an owner id. */
export interface CallerProof {
  readonly callerProof: unknown;
}
