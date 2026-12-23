/**
 * Access requests: the shapes.
 *
 * An access request is the reverse of an invitation. In Step 68 the owner reaches
 * out; here an account asks to be let in. Everything about the answer - who may
 * ask, who may decide, what a decision creates - is fixed by the Step 68
 * permission model, and this package owns none of it: roles, permission tables
 * and the `app_shares` row that an approval writes all come from
 * `@veltravia/sharing-core`, so there is exactly one way to hold access.
 *
 * Two rules are structural rather than procedural:
 *
 *  1. **A request is not a grant.** Until a decision lands, the applicant holds
 *     nothing; there is no "provisional" access and no row that a stale read can
 *     mistake for it.
 *  2. **The reference is the authorisation to ask.** This deployment has no
 *     public discovery, so an application id is not a permission to request
 *     anything. A request arrives with an access link code the owner generated,
 *     and an unknown code answers exactly like a missing application. That keeps
 *     a private application's existence out of reach of a guessing client.
 */

import type { AppShare, GrantableRole, ShareRole, SharingEvent } from '@veltravia/sharing-core';

export const ACCESS_REQUEST_STATUSES = [
  'pending',
  'approved',
  'declined',
  'withdrawn',
  'cancelled',
  'expired',
] as const;

export type AccessRequestStatus = (typeof ACCESS_REQUEST_STATUSES)[number];

/**
 * What an applicant may ask for.
 *
 * `admin` is deliberately absent: handing out membership management is the
 * owner's decision, not something a stranger can ask for. `owner` is not a
 * grantable role at all.
 */
export const REQUESTABLE_ROLES = ['viewer', 'editor'] as const;

export type RequestableRole = (typeof REQUESTABLE_ROLES)[number];

export const ACCESS_REQUEST_EVENT_KINDS = [
  'access_request.created',
  'access_request.approved',
  'access_request.declined',
  'access_request.withdrawn',
  'access_request.cancelled',
  'access_request.expired',
  'access_link.created',
  'access_link.revoked',
] as const;

export type AccessRequestEventKind = (typeof ACCESS_REQUEST_EVENT_KINDS)[number];

export interface AccessRequest {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly applicantRef: string;
  readonly requestedRole: RequestableRole;
  /** The role actually granted, chosen by the reviewer. Null until approved. */
  readonly approvedRole: GrantableRole | null;
  readonly status: AccessRequestStatus;
  readonly explanation: string | null;
  readonly decisionNote: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  /** The share row an approval created, so the decision is traceable. */
  readonly shareId: string | null;
}

/**
 * The owner-issued code that lets an account ask.
 *
 * One active link per application. The code is a random string with no meaning
 * of its own; it authorises asking, not entering.
 */
export interface AccessRequestLink {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly code: string;
  readonly createdBy: string;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly revokedAt: string | null;
}

export interface AccessRequestEvent {
  readonly id: string;
  readonly requestId: string;
  readonly projectId: string;
  readonly kind: AccessRequestEventKind;
  readonly actor: string;
  readonly occurredAt: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface AccessRequestIdentityPort {
  capabilities(): Promise<{ trusted: boolean; reason: string | null }>;
  /** The account behind a trusted server-side proof, or null. */
  resolveCaller(proof: unknown): Promise<{ accountRef: string; displayName: string | null } | null>;
  /** Whether an account reference names a real, verified account. */
  resolveAccount(accountRef: string): Promise<{ accountRef: string; verified: boolean } | null>;
}

/** The application, as much of it as a decision needs. */
export interface AccessProject {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly status: string;
  readonly revision: number;
}

/**
 * What this package reads from Step 68.
 *
 * It is a read view plus the two mutations a collaborator screen performs, all
 * implemented by the existing sharing store. Nothing here writes access by
 * itself: `updateShareRole` and `removeShare` are Step 68's own operations.
 */
export interface SharingPort {
  listShares(projectId: string): Promise<readonly AppShare[]>;
  getShare(projectId: string, memberRef: string): Promise<AppShare | null>;
  listGrantsForProject(projectId: string): Promise<
    readonly {
      groupId: string;
      projectId: string;
      role: GrantableRole;
      groupName?: string | null;
    }[]
  >;
  /** The accounts in a group, so a collaborator list can say who inherits access. */
  listGroupMembers(groupId: string): Promise<readonly string[]>;
  listGroupsForMember(
    memberRef: string,
  ): Promise<readonly { id: string; name: string; status: 'active' | 'deleted' }[]>;
  listInvitationsForTarget(
    target: 'application',
    projectId: string,
  ): Promise<
    readonly {
      id: string;
      inviteeRef: string;
      role: GrantableRole;
      status: string;
      expiresAt: string;
      revision: number;
    }[]
  >;
  updateShareRole(input: {
    projectId: string;
    memberRef: string;
    expectedRevision: number;
    role: GrantableRole;
    updatedAt: string;
    event: SharingEvent;
  }): Promise<AppShare>;
  removeShare(input: {
    projectId: string;
    memberRef: string;
    expectedRevision: number | null;
    event: SharingEvent;
  }): Promise<void>;
}

/** Where a collaborator's access comes from, in the caller's words. */
export interface CollaboratorSource {
  readonly kind: 'owner' | 'share' | 'group';
  readonly role: ShareRole;
  readonly via: string;
  readonly groupName: string | null;
}

export interface Collaborator {
  readonly memberRef: string;
  readonly role: ShareRole;
  readonly kind: 'owner' | 'collaborator';
  readonly sources: readonly CollaboratorSource[];
  /** When the direct share was created, or the group grant that reaches them. */
  readonly since: string | null;
  /** True when the only reason they have access is a group. */
  readonly inherited: boolean;
  /** The direct share revision, for a role change or removal. Null when inherited. */
  readonly revision: number | null;
  readonly pendingInvitation: { id: string; role: GrantableRole; expiresAt: string } | null;
}

export interface CollaboratorView {
  readonly projectId: string;
  readonly applicationName: string;
  readonly ownerRef: string;
  readonly callerRole: ShareRole | null;
  readonly canManage: boolean;
  readonly collaborators: readonly Collaborator[];
  readonly pendingRequests: readonly AccessRequest[];
  readonly invitations: readonly {
    id: string;
    inviteeRef: string;
    role: GrantableRole;
    expiresAt: string;
    revision: number;
  }[];
  readonly accessLink: { code: string; expiresAt: string; createdAt: string } | null;
  readonly history: readonly AccessRequestEvent[];
  readonly capabilities: AccessRequestCapabilities;
}

export interface AccessRequestCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly requestableRoles: readonly RequestableRole[];
  readonly requestExpiryDays: number;
  readonly linkExpiryDays: number;
  readonly notifications: 'unavailable' | 'queued';
}

export interface AccessRequestStore {
  createLink(link: AccessRequestLink, event: AccessRequestEvent): Promise<AccessRequestLink>;
  getLink(projectId: string): Promise<AccessRequestLink | null>;
  findLinkByCode(code: string): Promise<AccessRequestLink | null>;
  revokeLink(input: {
    projectId: string;
    expectedCode: string;
    revokedAt: string;
    event: AccessRequestEvent;
  }): Promise<void>;

  createRequest(request: AccessRequest, event: AccessRequestEvent): Promise<AccessRequest>;
  getRequest(requestId: string): Promise<AccessRequest | null>;
  findPending(projectId: string, applicantRef: string): Promise<AccessRequest | null>;
  listForProject(projectId: string): Promise<readonly AccessRequest[]>;
  listForApplicant(applicantRef: string): Promise<readonly AccessRequest[]>;
  /**
   * Approval in ONE transaction: the share row, the request, and both audit
   * records move together, or nothing does. The share is Step 68's own row; this
   * store does not invent a second way to grant access.
   */
  approve(input: ApproveAccessInput): Promise<AccessRequest>;
  decide(input: DecideAccessInput): Promise<AccessRequest>;
  listEvents(projectId: string, limit: number): Promise<readonly AccessRequestEvent[]>;
}

export interface ApproveAccessInput {
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly approvedRole: GrantableRole;
  readonly decidedAt: string;
  readonly decidedBy: string;
  readonly share: AppShare;
  readonly requestEvent: AccessRequestEvent;
  readonly shareEvent: SharingEvent;
}

export interface DecideAccessInput {
  readonly requestId: string;
  readonly expectedRevision: number;
  readonly status: AccessRequestStatus;
  readonly decidedAt: string;
  readonly decidedBy: string;
  readonly decisionNote: string | null;
  readonly event: AccessRequestEvent;
}

/**
 * Notification intent.
 *
 * There is no mail or push provider in this deployment, so the default port
 * records `unavailable` and nothing pretends otherwise. A deployment that has one
 * implements this interface; the domain never assumes delivery.
 */
export interface AccessNotificationPort {
  notify(input: {
    kind: 'request.created' | 'request.approved' | 'request.declined' | 'request.withdrawn';
    projectId: string;
    requestId: string;
    recipients: readonly string[];
  }): Promise<'queued' | 'unavailable'>;
}
