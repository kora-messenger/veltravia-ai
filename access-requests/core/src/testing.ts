/**
 * An in-memory store and sharing view that keep the durable contracts.
 *
 * The revision compare-and-set, the single pending request per applicant, the
 * one-active-link rule and the all-or-nothing approval are all enforced here the
 * same way PostgreSQL enforces them, so a test that passes against this store is
 * a test of the manager rather than of a lenient fake. The database is still the
 * authority; `storage/postgres/src/access-request-store.test.ts` proves the same
 * rules against it.
 */

import type { AppShare, GrantableRole, SharingEvent } from '@veltravia/sharing-core';

import { AccessRequestError } from './errors.js';
import type {
  AccessRequest,
  AccessRequestEvent,
  AccessRequestLink,
  AccessRequestStore,
  ApproveAccessInput,
  DecideAccessInput,
  SharingPort,
} from './types.js';

export class MemoryAccessRequestStore implements AccessRequestStore {
  /**
   * The Step 68 view an approval writes its share into. Wired by the harness so an
   * approved request really does grant access, exactly as the database transaction
   * does; without it the store would be a fake that "approves" nothing.
   */
  sharing: MemorySharing | null = null;

  readonly requests = new Map<string, AccessRequest>();
  readonly links = new Map<string, AccessRequestLink>();
  readonly events: AccessRequestEvent[] = [];
  /** Set by a test to make the next approval fail after the share would be written. */
  failApprove: (() => boolean) | null = null;

  async createLink(link: AccessRequestLink, event: AccessRequestEvent): Promise<AccessRequestLink> {
    for (const existing of this.links.values()) {
      if (existing.projectId === link.projectId && existing.revokedAt === null) {
        throw new AccessRequestError(
          'ACCESS_LINK_EXISTS',
          'This application already has an active access link. Revoke it first.',
        );
      }
    }
    this.links.set(link.id, link);
    this.events.push(event);
    return link;
  }

  async getLink(projectId: string): Promise<AccessRequestLink | null> {
    for (const link of this.links.values()) {
      if (link.projectId === projectId && link.revokedAt === null) return link;
    }
    return null;
  }

  async findLinkByCode(code: string): Promise<AccessRequestLink | null> {
    for (const link of this.links.values()) {
      if (link.code === code) return link;
    }
    return null;
  }

  async revokeLink(input: {
    projectId: string;
    expectedCode: string;
    revokedAt: string;
    event: AccessRequestEvent;
  }): Promise<void> {
    const link = await this.getLink(input.projectId);
    if (link === null || link.code !== input.expectedCode) {
      throw new AccessRequestError('ACCESS_LINK_NOT_FOUND', 'That access link is not valid.');
    }
    this.links.set(link.id, { ...link, revokedAt: input.revokedAt });
    this.events.push(input.event);
  }

  async createRequest(request: AccessRequest, event: AccessRequestEvent): Promise<AccessRequest> {
    for (const existing of this.requests.values()) {
      if (
        existing.projectId === request.projectId &&
        existing.applicantRef === request.applicantRef &&
        existing.status === 'pending'
      ) {
        throw new AccessRequestError(
          'ACCESS_ALREADY_PENDING',
          'You already have a request waiting on this application.',
        );
      }
    }
    this.requests.set(request.id, request);
    this.events.push(event);
    return request;
  }

  async getRequest(requestId: string): Promise<AccessRequest | null> {
    return this.requests.get(requestId) ?? null;
  }

  async findPending(projectId: string, applicantRef: string): Promise<AccessRequest | null> {
    for (const request of this.requests.values()) {
      if (
        request.projectId === projectId &&
        request.applicantRef === applicantRef &&
        request.status === 'pending'
      ) {
        return request;
      }
    }
    return null;
  }

  async listForProject(projectId: string): Promise<readonly AccessRequest[]> {
    return [...this.requests.values()]
      .filter((request) => request.projectId === projectId)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listForApplicant(applicantRef: string): Promise<readonly AccessRequest[]> {
    return [...this.requests.values()]
      .filter((request) => request.applicantRef === applicantRef)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async approve(input: ApproveAccessInput): Promise<AccessRequest> {
    const request = this.requests.get(input.requestId);
    if (request === undefined) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (request.status !== 'pending') {
      throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request was already decided.');
    }
    if (request.revision !== input.expectedRevision) {
      throw new AccessRequestError(
        'ACCESS_REVISION_CONFLICT',
        'This request changed. Reload it before deciding.',
      );
    }
    if (this.failApprove?.() === true) {
      throw new AccessRequestError('ACCESS_DECISION_FAILED', 'The decision could not be saved.');
    }
    const approved: AccessRequest = {
      ...request,
      status: 'approved',
      approvedRole: input.approvedRole,
      revision: request.revision + 1,
      updatedAt: input.decidedAt,
      decidedAt: input.decidedAt,
      decidedBy: input.decidedBy,
      shareId: input.share.id,
    };
    this.sharing?.addShare(input.share);
    this.requests.set(approved.id, approved);
    this.events.push(input.requestEvent);
    return approved;
  }

  async decide(input: DecideAccessInput): Promise<AccessRequest> {
    const request = this.requests.get(input.requestId);
    if (request === undefined) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (request.revision !== input.expectedRevision) {
      throw new AccessRequestError(
        'ACCESS_REVISION_CONFLICT',
        'This request changed. Reload it before deciding.',
      );
    }
    if (request.status !== 'pending') {
      throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request was already decided.');
    }
    const decided: AccessRequest = {
      ...request,
      status: input.status,
      revision: request.revision + 1,
      updatedAt: input.decidedAt,
      decidedAt: input.decidedAt,
      decidedBy: input.decidedBy,
      decisionNote: input.decisionNote,
    };
    this.requests.set(decided.id, decided);
    this.events.push(input.event);
    return decided;
  }

  async listEvents(projectId: string, limit: number): Promise<readonly AccessRequestEvent[]> {
    return this.events
      .filter((event) => event.projectId === projectId)
      .slice(-limit)
      .reverse();
  }
}

/** A Step 68 view with just enough behaviour to be honest about roles. */
export class MemorySharing implements SharingPort {
  readonly shares = new Map<string, AppShare[]>();
  readonly grants = new Map<
    string,
    { groupId: string; projectId: string; role: GrantableRole; groupName: string }[]
  >();
  readonly groupMembers = new Map<string, { memberRef: string; status: 'active' | 'deleted' }[]>();
  readonly invitations = new Map<
    string,
    {
      id: string;
      inviteeRef: string;
      role: GrantableRole;
      status: string;
      expiresAt: string;
      revision: number;
    }[]
  >();

  async listShares(projectId: string): Promise<readonly AppShare[]> {
    return this.shares.get(projectId) ?? [];
  }

  async getShare(projectId: string, memberRef: string): Promise<AppShare | null> {
    return (
      (this.shares.get(projectId) ?? []).find((share) => share.memberRef === memberRef) ?? null
    );
  }

  async listGrantsForProject(projectId: string): Promise<
    readonly {
      groupId: string;
      projectId: string;
      role: GrantableRole;
      groupName?: string | null;
    }[]
  > {
    const result: { groupId: string; projectId: string; role: GrantableRole; groupName: string }[] =
      [];
    for (const list of this.grants.values()) {
      for (const grant of list) {
        if (grant.projectId === projectId) result.push(grant);
      }
    }
    return result;
  }

  async listGroupMembers(groupId: string): Promise<readonly string[]> {
    return (this.groupMembers.get(groupId) ?? [])
      .filter((member) => member.status === 'active')
      .map((member) => member.memberRef);
  }

  async listGroupsForMember(
    memberRef: string,
  ): Promise<readonly { id: string; name: string; status: 'active' | 'deleted' }[]> {
    const groups: { id: string; name: string; status: 'active' | 'deleted' }[] = [];
    for (const [groupId, members] of this.groupMembers) {
      const member = members.find((entry) => entry.memberRef === memberRef);
      if (member === undefined) continue;
      groups.push({ id: groupId, name: `group-${groupId}`, status: member.status });
    }
    return groups;
  }

  async listInvitationsForTarget(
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
  > {
    void target;
    return this.invitations.get(projectId) ?? [];
  }

  async updateShareRole(input: {
    projectId: string;
    memberRef: string;
    expectedRevision: number;
    role: GrantableRole;
    updatedAt: string;
    event: SharingEvent;
  }): Promise<AppShare> {
    const list = this.shares.get(input.projectId) ?? [];
    const share = list.find((entry) => entry.memberRef === input.memberRef);
    if (share === undefined) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That collaborator was not found.');
    }
    if (share.revision !== input.expectedRevision) {
      throw new AccessRequestError('ACCESS_REVISION_CONFLICT', 'This access changed. Reload it.');
    }
    const updated: AppShare = {
      ...share,
      role: input.role,
      revision: share.revision + 1,
      updatedAt: input.updatedAt,
    };
    this.shares.set(
      input.projectId,
      list.map((entry) => (entry.memberRef === input.memberRef ? updated : entry)),
    );
    return updated;
  }

  async removeShare(input: {
    projectId: string;
    memberRef: string;
    expectedRevision: number | null;
    event: SharingEvent;
  }): Promise<void> {
    const list = this.shares.get(input.projectId) ?? [];
    const share = list.find((entry) => entry.memberRef === input.memberRef);
    if (share === undefined) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That collaborator was not found.');
    }
    if (input.expectedRevision !== null && share.revision !== input.expectedRevision) {
      throw new AccessRequestError('ACCESS_REVISION_CONFLICT', 'This access changed. Reload it.');
    }
    this.shares.set(
      input.projectId,
      list.filter((entry) => entry.memberRef !== input.memberRef),
    );
  }

  /** Test helpers. */
  addShare(share: AppShare): void {
    this.shares.set(share.projectId, [...(this.shares.get(share.projectId) ?? []), share]);
  }

  addGrant(
    projectId: string,
    groupId: string,
    role: GrantableRole,
    groupName = `group-${groupId}`,
  ): void {
    this.grants.set(groupId, [{ groupId, projectId, role, groupName }]);
  }

  addGroupMember(
    groupId: string,
    memberRef: string,
    status: 'active' | 'deleted' = 'active',
  ): void {
    this.groupMembers.set(groupId, [
      ...(this.groupMembers.get(groupId) ?? []),
      { memberRef, status },
    ]);
  }
}
