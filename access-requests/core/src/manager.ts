/**
 * The access-request manager.
 *
 * Every public method asks the identity port the same question first: can this
 * deployment verify accounts at all? If not, the method refuses with
 * `ACCESS_IDENTITY_UNAVAILABLE` before it reads anything, because "who is
 * asking" is the whole question in a feature that hands out access. There is no
 * fallback path, no header read, and no way to name yourself in a body.
 *
 * The reviewer's authority comes from the Step 68 permission table, never from
 * the request: `manage_members` is what decides whether a caller may approve,
 * decline, cancel, change a role or remove somebody. An applicant holds nothing
 * until a decision writes a share row.
 */

import {
  can,
  strongestRole,
  type AppShare,
  type ShareRole,
  type SharingEvent,
} from '@veltravia/sharing-core';

import { AccessRequestError } from './errors.js';
import {
  clampExpiryDays,
  DEFAULT_LINK_EXPIRY_DAYS,
  DEFAULT_REQUEST_EXPIRY_DAYS,
  decisionRole,
  expiryFrom,
  isExpired,
  isRequestableState,
  MAX_DECISION_NOTE,
  MAX_EXPLANATION,
  normaliseAccountRef,
  normaliseCode,
  optionalText,
  requestableRole,
  requireRevision,
} from './rules.js';
import {
  REQUESTABLE_ROLES,
  type AccessNotificationPort,
  type AccessProject,
  type AccessRequest,
  type AccessRequestCapabilities,
  type AccessRequestEvent,
  type AccessRequestEventKind,
  type AccessRequestIdentityPort,
  type AccessRequestLink,
  type AccessRequestStore,
  type Collaborator,
  type CollaboratorSource,
  type CollaboratorView,
  type SharingPort,
} from './types.js';

export interface AccessRequestManagerOptions {
  readonly projects: {
    getProject(projectId: string): Promise<AccessProject | null>;
    listOwned(ownerRef: string): Promise<readonly AccessProject[]>;
  };
  readonly sharing: SharingPort;
  readonly store: AccessRequestStore;
  readonly identity: AccessRequestIdentityPort;
  readonly notifications?: AccessNotificationPort | undefined;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly requestExpiryDays?: number | undefined;
  readonly linkExpiryDays?: number | undefined;
}

export interface AccessRequestManager {
  capabilities(): Promise<AccessRequestCapabilities>;
  createLink(input: {
    projectId: string;
    callerProof: unknown;
    expiryDays?: number | undefined;
  }): Promise<{ link: AccessRequestLink; projectName: string }>;
  revokeLink(input: { projectId: string; callerProof: unknown; code: string }): Promise<void>;
  requestAccess(input: {
    code: string;
    callerProof: unknown;
    role: unknown;
    explanation?: unknown;
  }): Promise<AccessRequest>;
  describeProject(projectId: string, callerProof: unknown): Promise<CollaboratorView>;
  listForProject(projectId: string, callerProof: unknown): Promise<readonly AccessRequest[]>;
  listIncoming(
    callerProof: unknown,
    projectId?: string | undefined,
  ): Promise<readonly AccessRequest[]>;
  listOutgoing(callerProof: unknown): Promise<readonly AccessRequest[]>;
  getRequest(requestId: string, callerProof: unknown): Promise<AccessRequest>;
  approve(input: {
    requestId: string;
    callerProof: unknown;
    role: unknown;
    expectedRevision: unknown;
    note?: unknown;
  }): Promise<AccessRequest>;
  decline(input: {
    requestId: string;
    callerProof: unknown;
    expectedRevision: unknown;
    note?: unknown;
  }): Promise<AccessRequest>;
  withdraw(input: {
    requestId: string;
    callerProof: unknown;
    expectedRevision: unknown;
  }): Promise<AccessRequest>;
  cancel(input: {
    requestId: string;
    callerProof: unknown;
    expectedRevision: unknown;
    note?: unknown;
  }): Promise<AccessRequest>;
  changeCollaboratorRole(input: {
    projectId: string;
    memberRef: string;
    callerProof: unknown;
    role: unknown;
    expectedRevision: unknown;
  }): Promise<AppShare>;
  removeCollaborator(input: {
    projectId: string;
    memberRef: string;
    callerProof: unknown;
    expectedRevision: unknown;
  }): Promise<void>;
  history(
    projectId: string,
    callerProof: unknown,
    limit?: number,
  ): Promise<readonly AccessRequestEvent[]>;
}

const UNAVAILABLE_SENTENCE =
  'This deployment cannot verify who is calling, so asking for or granting access is closed.';

export function unavailableAccessIdentity(reason?: string): AccessRequestIdentityPort {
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

export function unavailableNotifications(): AccessNotificationPort {
  return {
    async notify() {
      return 'unavailable';
    },
  };
}

export function createAccessRequestManager(
  options: AccessRequestManagerOptions,
): AccessRequestManager {
  const { projects, sharing, store, identity } = options;
  const notifications = options.notifications ?? unavailableNotifications();
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => `arq_${globalThis.crypto.randomUUID()}`);
  const requestExpiryDays = clampExpiryDays(options.requestExpiryDays, DEFAULT_REQUEST_EXPIRY_DAYS);
  const linkExpiryDays = clampExpiryDays(options.linkExpiryDays, DEFAULT_LINK_EXPIRY_DAYS);

  const eventId = () => `are_${globalThis.crypto.randomUUID()}`;
  const codeFor = () =>
    Array.from(globalThis.crypto.getRandomValues(new Uint8Array(16)))
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join('');

  function event(
    requestId: string,
    projectId: string,
    kind: AccessRequestEventKind,
    actor: string,
    detail: Record<string, unknown> = {},
  ): AccessRequestEvent {
    return {
      id: eventId(),
      requestId,
      projectId,
      kind,
      actor,
      occurredAt: now().toISOString(),
      detail,
    };
  }

  async function capabilities(): Promise<AccessRequestCapabilities> {
    const caps = await identity.capabilities();
    const trusted = caps.trusted;
    return {
      enabled: trusted,
      reason: trusted ? null : (caps.reason ?? UNAVAILABLE_SENTENCE),
      verification: trusted ? 'trusted' : 'unavailable',
      requestableRoles: REQUESTABLE_ROLES,
      requestExpiryDays,
      linkExpiryDays,
      notifications: trusted ? await notificationsStatus() : 'unavailable',
    };
  }

  async function notificationsStatus(): Promise<'unavailable' | 'queued'> {
    // Asking the port is the only way to know. A deployment without a provider
    // answers 'unavailable', and nothing here reports delivery it cannot prove.
    try {
      const probe = await notifications.notify({
        kind: 'request.created',
        projectId: 'probe',
        requestId: 'probe',
        recipients: [],
      });
      return probe;
    } catch {
      return 'unavailable';
    }
  }

  async function actor(
    proof: unknown,
  ): Promise<{ accountRef: string; displayName: string | null }> {
    const caps = await identity.capabilities();
    if (!caps.trusted) {
      throw new AccessRequestError(
        'ACCESS_IDENTITY_UNAVAILABLE',
        caps.reason ?? UNAVAILABLE_SENTENCE,
      );
    }
    const resolved = await identity.resolveCaller(proof);
    if (resolved === null) {
      throw new AccessRequestError(
        'ACCESS_ACTOR_UNVERIFIED',
        'This deployment could not verify who is calling, so nothing was changed.',
      );
    }
    return resolved;
  }

  async function project(projectId: string): Promise<AccessProject> {
    const found = await projects.getProject(projectId);
    if (found === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That application was not found.');
    }
    return found;
  }

  async function sourcesFor(
    found: AccessProject,
    memberRef: string,
  ): Promise<CollaboratorSource[]> {
    if (found.ownerRef === memberRef) {
      return [{ kind: 'owner', role: 'owner', via: found.id, groupName: null }];
    }
    const sources: CollaboratorSource[] = [];
    const share = await sharing.getShare(found.id, memberRef);
    if (share !== null) {
      sources.push({ kind: 'share', role: share.role, via: share.id, groupName: null });
    }
    const grants = await sharing.listGrantsForProject(found.id);
    if (grants.length > 0) {
      const groups = await sharing.listGroupsForMember(memberRef);
      const active = new Map(groups.filter((g) => g.status === 'active').map((g) => [g.id, g]));
      for (const grant of grants) {
        const group = active.get(grant.groupId);
        if (group === undefined) continue;
        sources.push({ kind: 'group', role: grant.role, via: group.id, groupName: group.name });
      }
    }
    return sources;
  }

  async function roleOf(found: AccessProject, memberRef: string): Promise<ShareRole | null> {
    const sources = await sourcesFor(found, memberRef);
    return sources.reduce<ShareRole | null>(
      (best, source) => strongestRole(best, source.role),
      null,
    );
  }

  /** The reviewer's authority, and the project they may review. */
  async function requireManager(
    projectId: string,
    proof: unknown,
  ): Promise<{ accountRef: string; project: AccessProject; role: ShareRole }> {
    const account = await actor(proof);
    const found = await project(projectId);
    const role = await roleOf(found, account.accountRef);
    if (role === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That application was not found.');
    }
    if (!can(role, 'manage_members')) {
      throw new AccessRequestError(
        'ACCESS_FORBIDDEN',
        `Your role on this application (${role}) does not allow that.`,
      );
    }
    return { accountRef: account.accountRef, project: found, role };
  }

  async function visibleRequest(
    requestId: string,
    accountRef: string,
  ): Promise<{ request: AccessRequest; project: AccessProject }> {
    const request = await store.getRequest(requestId);
    if (request === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    const found = await projects.getProject(request.projectId);
    if (found === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (request.applicantRef !== accountRef) {
      const role = await roleOf(found, accountRef);
      if (role === null) {
        // Neither the applicant nor anyone who can see the application: the
        // request answers like one that does not exist.
        throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
      }
      if (!can(role, 'manage_members')) {
        throw new AccessRequestError(
          'ACCESS_FORBIDDEN',
          'You cannot see requests for this application.',
        );
      }
    }
    return { request, project: found };
  }

  async function createLink(input: {
    projectId: string;
    callerProof: unknown;
    expiryDays?: number | undefined;
  }): Promise<{ link: AccessRequestLink; projectName: string }> {
    const { accountRef, project: found } = await requireManager(input.projectId, input.callerProof);
    if (!isRequestableState(found.status)) {
      throw new AccessRequestError(
        'ACCESS_APPLICATION_NOT_ELIGIBLE',
        'This application is not in a state that accepts access requests.',
      );
    }
    const existing = await store.getLink(found.id);
    if (existing !== null && existing.revokedAt === null && !isExpired(existing.expiresAt, now())) {
      throw new AccessRequestError(
        'ACCESS_LINK_EXISTS',
        'This application already has an active access link. Revoke it first.',
      );
    }
    const days = clampExpiryDays(input.expiryDays, linkExpiryDays);
    const createdAt = now().toISOString();
    const link: AccessRequestLink = {
      id: `arl_${globalThis.crypto.randomUUID()}`,
      projectId: found.id,
      ownerRef: found.ownerRef,
      code: codeFor(),
      createdBy: accountRef,
      createdAt,
      expiresAt: expiryFrom(now(), days),
      revokedAt: null,
    };
    const saved = await store.createLink(
      link,
      event(link.id, found.id, 'access_link.created', accountRef, { expiresAt: link.expiresAt }),
    );
    return { link: saved, projectName: found.name };
  }

  async function revokeLink(input: {
    projectId: string;
    callerProof: unknown;
    code: string;
  }): Promise<void> {
    const { accountRef, project: found } = await requireManager(input.projectId, input.callerProof);
    const code = normaliseCode(input.code);
    await store.revokeLink({
      projectId: found.id,
      expectedCode: code,
      revokedAt: now().toISOString(),
      event: event(`link_${found.id}`, found.id, 'access_link.revoked', accountRef, {}),
    });
  }

  async function requestAccess(input: {
    code: string;
    callerProof: unknown;
    role: unknown;
    explanation?: unknown;
  }): Promise<AccessRequest> {
    const account = await actor(input.callerProof);
    const role = requestableRole(input.role);
    const explanation = optionalText(input.explanation, MAX_EXPLANATION, 'An explanation');

    // An unknown, revoked or expired link answers like a missing application: the
    // code is the only thing that reveals which application is being asked about.
    const code = normaliseCode(input.code);
    const link = await store.findLinkByCode(code);
    if (link === null || link.revokedAt !== null || isExpired(link.expiresAt, now())) {
      throw new AccessRequestError('ACCESS_LINK_NOT_FOUND', 'That access link is not valid.');
    }
    const found = await project(link.projectId);
    if (!isRequestableState(found.status)) {
      throw new AccessRequestError(
        'ACCESS_APPLICATION_NOT_ELIGIBLE',
        'This application is not accepting access requests.',
      );
    }
    if (found.ownerRef === account.accountRef) {
      throw new AccessRequestError(
        'ACCESS_SELF_REQUEST',
        'You already own this application, so there is nothing to request.',
      );
    }
    const current = await roleOf(found, account.accountRef);
    if (current !== null) {
      throw new AccessRequestError(
        'ACCESS_ALREADY_MEMBER',
        `You already have access to this application as ${current}.`,
      );
    }
    const pending = await store.findPending(found.id, account.accountRef);
    if (pending !== null && !isExpired(pending.expiresAt, now())) {
      throw new AccessRequestError(
        'ACCESS_ALREADY_PENDING',
        'You already have a request waiting on this application.',
      );
    }

    const createdAt = now().toISOString();
    const request: AccessRequest = {
      id: newId(),
      projectId: found.id,
      ownerRef: found.ownerRef,
      applicantRef: account.accountRef,
      requestedRole: role,
      approvedRole: null,
      status: 'pending',
      explanation,
      decisionNote: null,
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      expiresAt: expiryFrom(now(), requestExpiryDays),
      decidedAt: null,
      decidedBy: null,
      shareId: null,
    };
    const saved = await store.createRequest(
      request,
      event(request.id, found.id, 'access_request.created', account.accountRef, {
        requestedRole: role,
      }),
    );
    await notifications.notify({
      kind: 'request.created',
      projectId: found.id,
      requestId: saved.id,
      recipients: [found.ownerRef],
    });
    return saved;
  }

  async function approve(input: {
    requestId: string;
    callerProof: unknown;
    role: unknown;
    expectedRevision: unknown;
    note?: unknown;
  }): Promise<AccessRequest> {
    const account = await actor(input.callerProof);
    const request = await store.getRequest(input.requestId);
    if (request === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    const found = await project(request.projectId);
    const reviewerRole = await roleOf(found, account.accountRef);
    if (reviewerRole === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (!can(reviewerRole, 'manage_members')) {
      throw new AccessRequestError(
        'ACCESS_FORBIDDEN',
        'Your role does not allow approving access.',
      );
    }
    if (request.applicantRef === account.accountRef) {
      throw new AccessRequestError('ACCESS_FORBIDDEN', 'You cannot decide your own request.');
    }
    if (request.status !== 'pending') {
      throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request was already decided.');
    }
    if (isExpired(request.expiresAt, now())) {
      await store.decide({
        requestId: request.id,
        expectedRevision: request.revision,
        status: 'expired',
        decidedAt: now().toISOString(),
        decidedBy: account.accountRef,
        decisionNote: null,
        event: event(
          request.id,
          request.projectId,
          'access_request.expired',
          account.accountRef,
          {},
        ),
      });
      throw new AccessRequestError(
        'ACCESS_EXPIRED',
        'This request expired, so nothing was granted.',
      );
    }
    const revision = requireRevision(input.expectedRevision);
    const role = decisionRole(input.role);
    const note = optionalText(input.note, MAX_DECISION_NOTE, 'A note');

    if (request.applicantRef === found.ownerRef) {
      throw new AccessRequestError(
        'ACCESS_OWNER_PROTECTED',
        'The owner already holds this application.',
      );
    }
    const existing = await roleOf(found, request.applicantRef);
    if (existing !== null) {
      throw new AccessRequestError(
        'ACCESS_ALREADY_MEMBER',
        `That account already has access as ${existing}.`,
      );
    }

    const decidedAt = now().toISOString();
    const share: AppShare = {
      id: `shr_${globalThis.crypto.randomUUID()}`,
      projectId: found.id,
      ownerRef: found.ownerRef,
      memberRef: request.applicantRef,
      role,
      revision: 1,
      grantedBy: account.accountRef,
      createdAt: decidedAt,
      updatedAt: decidedAt,
    };
    const shareEvent: SharingEvent = {
      id: `she_${globalThis.crypto.randomUUID()}`,
      target: 'application',
      projectId: found.id,
      groupId: '',
      kind: 'member.added',
      actor: account.accountRef,
      occurredAt: decidedAt,
      detail: {
        memberRef: request.applicantRef,
        role,
        via: 'access_request',
        requestId: request.id,
      },
    };

    const approved = await store.approve({
      requestId: request.id,
      expectedRevision: revision,
      approvedRole: role,
      decidedAt,
      decidedBy: account.accountRef,
      share,
      requestEvent: event(request.id, found.id, 'access_request.approved', account.accountRef, {
        approvedRole: role,
        requestedRole: request.requestedRole,
        note,
      }),
      shareEvent,
    });
    await notifications.notify({
      kind: 'request.approved',
      projectId: found.id,
      requestId: approved.id,
      recipients: [request.applicantRef],
    });
    return approved;
  }

  async function decideByReviewer(
    input: { requestId: string; callerProof: unknown; expectedRevision: unknown; note?: unknown },
    status: 'declined' | 'cancelled',
  ): Promise<AccessRequest> {
    const account = await actor(input.callerProof);
    const request = await store.getRequest(input.requestId);
    if (request === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    const found = await project(request.projectId);
    const role = await roleOf(found, account.accountRef);
    if (role === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (!can(role, 'manage_members')) {
      throw new AccessRequestError('ACCESS_FORBIDDEN', 'Your role does not allow that.');
    }
    if (request.status !== 'pending') {
      throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request was already decided.');
    }
    const revision = requireRevision(input.expectedRevision);
    const note = optionalText(input.note, MAX_DECISION_NOTE, 'A note');
    const decidedAt = now().toISOString();
    const saved = await store.decide({
      requestId: request.id,
      expectedRevision: revision,
      status,
      decidedAt,
      decidedBy: account.accountRef,
      decisionNote: note,
      event: event(
        request.id,
        found.id,
        status === 'declined' ? 'access_request.declined' : 'access_request.cancelled',
        account.accountRef,
        { note },
      ),
    });
    await notifications.notify({
      kind: status === 'declined' ? 'request.declined' : 'request.withdrawn',
      projectId: found.id,
      requestId: saved.id,
      recipients: [request.applicantRef],
    });
    return saved;
  }

  async function withdraw(input: {
    requestId: string;
    callerProof: unknown;
    expectedRevision: unknown;
  }): Promise<AccessRequest> {
    const account = await actor(input.callerProof);
    const request = await store.getRequest(input.requestId);
    if (request === null) {
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (request.applicantRef !== account.accountRef) {
      // Not the applicant: answer like a missing request so ids cannot be probed.
      throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
    }
    if (request.status !== 'pending') {
      throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request is no longer waiting.');
    }
    const revision = requireRevision(input.expectedRevision);
    const saved = await store.decide({
      requestId: request.id,
      expectedRevision: revision,
      status: 'withdrawn',
      decidedAt: now().toISOString(),
      decidedBy: account.accountRef,
      decisionNote: null,
      event: event(
        request.id,
        request.projectId,
        'access_request.withdrawn',
        account.accountRef,
        {},
      ),
    });
    await notifications.notify({
      kind: 'request.withdrawn',
      projectId: request.projectId,
      requestId: saved.id,
      recipients: [request.ownerRef],
    });
    return saved;
  }

  async function describeProject(
    projectId: string,
    callerProof: unknown,
  ): Promise<CollaboratorView> {
    const { accountRef } = await requireManager(projectId, callerProof);
    const found = await project(projectId);
    const shares = await sharing.listShares(found.id);
    const grants = await sharing.listGrantsForProject(found.id);
    const invitations = await sharing.listInvitationsForTarget('application', found.id);
    const requests = await store.listForProject(found.id);
    const history = await store.listEvents(found.id, 100);
    const link = await store.getLink(found.id);

    const people = new Map<string, Collaborator>();
    const addSource = (memberRef: string, source: CollaboratorSource, since: string | null) => {
      const existing = people.get(memberRef);
      if (existing === undefined) {
        people.set(memberRef, {
          memberRef,
          role: source.role,
          kind: 'collaborator',
          sources: [source],
          since,
          inherited: source.kind === 'group',
          revision: source.kind === 'share' ? shareRevision(shares, memberRef) : null,
          pendingInvitation: null,
        });
        return;
      }
      const role = strongestRole(existing.role, source.role) ?? existing.role;
      const sources = [...existing.sources, source];
      people.set(memberRef, {
        ...existing,
        role,
        sources,
        since: existing.since ?? since,
        inherited: sources.every((entry) => entry.kind === 'group'),
        revision: source.kind === 'share' ? shareRevision(shares, memberRef) : existing.revision,
      });
    };

    people.set(found.ownerRef, {
      memberRef: found.ownerRef,
      role: 'owner',
      kind: 'owner',
      sources: [{ kind: 'owner', role: 'owner', via: found.id, groupName: null }],
      since: null,
      inherited: false,
      revision: null,
      pendingInvitation: null,
    });

    for (const share of shares) {
      addSource(
        share.memberRef,
        { kind: 'share', role: share.role, via: share.id, groupName: null },
        share.createdAt,
      );
    }
    for (const grant of grants) {
      const members = await sharing.listGroupMembers(grant.groupId);
      for (const memberRef of members) {
        addSource(
          memberRef,
          {
            kind: 'group',
            role: grant.role,
            via: grant.groupId,
            groupName: grant.groupName ?? null,
          },
          null,
        );
      }
    }

    for (const invitation of invitations) {
      if (invitation.status !== 'pending') continue;
      const existing = people.get(invitation.inviteeRef);
      const pendingInvitation = {
        id: invitation.id,
        role: invitation.role,
        expiresAt: invitation.expiresAt,
      };
      if (existing === undefined) {
        people.set(invitation.inviteeRef, {
          memberRef: invitation.inviteeRef,
          role: invitation.role,
          kind: 'collaborator',
          sources: [],
          since: null,
          inherited: false,
          revision: null,
          pendingInvitation,
        });
      } else {
        people.set(invitation.inviteeRef, { ...existing, pendingInvitation });
      }
    }

    const caps = await capabilities();
    return {
      projectId: found.id,
      applicationName: found.name,
      ownerRef: found.ownerRef,
      callerRole: await roleOf(found, accountRef),
      canManage: true,
      collaborators: [...people.values()].sort((a, b) => a.memberRef.localeCompare(b.memberRef)),
      pendingRequests: requests.filter((request) => request.status === 'pending'),
      invitations: invitations
        .filter((invitation) => invitation.status === 'pending')
        .map((invitation) => ({
          id: invitation.id,
          inviteeRef: invitation.inviteeRef,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
          revision: invitation.revision,
        })),
      accessLink:
        link !== null && link.revokedAt === null && !isExpired(link.expiresAt, now())
          ? { code: link.code, expiresAt: link.expiresAt, createdAt: link.createdAt }
          : null,
      history,
      capabilities: caps,
    };
  }

  function shareRevision(shares: readonly AppShare[], memberRef: string): number | null {
    const share = shares.find((entry) => entry.memberRef === memberRef);
    return share === undefined ? null : share.revision;
  }

  async function listForProject(
    projectId: string,
    callerProof: unknown,
  ): Promise<readonly AccessRequest[]> {
    await requireManager(projectId, callerProof);
    return store.listForProject(projectId);
  }

  async function listIncoming(
    callerProof: unknown,
    projectId?: string | undefined,
  ): Promise<readonly AccessRequest[]> {
    const account = await actor(callerProof);
    if (projectId !== undefined && projectId !== '') {
      await requireManager(projectId, callerProof);
      return store.listForProject(projectId);
    }
    const owned = await projects.listOwned(account.accountRef);
    const results: AccessRequest[] = [];
    for (const found of owned) {
      const role = await roleOf(found, account.accountRef);
      if (role === null || !can(role, 'manage_members')) continue;
      results.push(...(await store.listForProject(found.id)));
    }
    return results.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function listOutgoing(callerProof: unknown): Promise<readonly AccessRequest[]> {
    const account = await actor(callerProof);
    const requests = await store.listForApplicant(account.accountRef);
    return [...requests].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async function getRequest(requestId: string, callerProof: unknown): Promise<AccessRequest> {
    const account = await actor(callerProof);
    const { request } = await visibleRequest(requestId, account.accountRef);
    return request;
  }

  async function changeCollaboratorRole(input: {
    projectId: string;
    memberRef: string;
    callerProof: unknown;
    role: unknown;
    expectedRevision: unknown;
  }): Promise<AppShare> {
    const { accountRef, project: found } = await requireManager(input.projectId, input.callerProof);
    const memberRef = normaliseAccountRef(input.memberRef);
    if (memberRef === found.ownerRef) {
      throw new AccessRequestError(
        'ACCESS_OWNER_PROTECTED',
        'The owner’s role comes from the application itself and cannot be changed here.',
      );
    }
    const role = decisionRole(input.role);
    if (role === 'admin' && !can(await roleOf(found, accountRef), 'manage_sharing')) {
      throw new AccessRequestError('ACCESS_FORBIDDEN', 'Only the owner can make someone an admin.');
    }
    const revision = requireRevision(input.expectedRevision);
    const updatedAt = now().toISOString();
    return sharing.updateShareRole({
      projectId: found.id,
      memberRef,
      expectedRevision: revision,
      role,
      updatedAt,
      event: {
        id: `she_${globalThis.crypto.randomUUID()}`,
        target: 'application',
        projectId: found.id,
        groupId: '',
        kind: 'member.role_changed',
        actor: accountRef,
        occurredAt: updatedAt,
        detail: { memberRef, role },
      },
    });
  }

  async function removeCollaborator(input: {
    projectId: string;
    memberRef: string;
    callerProof: unknown;
    expectedRevision: unknown;
  }): Promise<void> {
    const { accountRef, project: found } = await requireManager(input.projectId, input.callerProof);
    const memberRef = normaliseAccountRef(input.memberRef);
    if (memberRef === found.ownerRef) {
      throw new AccessRequestError(
        'ACCESS_OWNER_PROTECTED',
        'The owner cannot be removed from their own application.',
      );
    }
    const revision = requireRevision(input.expectedRevision);
    await sharing.removeShare({
      projectId: found.id,
      memberRef,
      expectedRevision: revision,
      event: {
        id: `she_${globalThis.crypto.randomUUID()}`,
        target: 'application',
        projectId: found.id,
        groupId: '',
        kind: 'member.removed',
        actor: accountRef,
        occurredAt: now().toISOString(),
        detail: { memberRef },
      },
    });
  }

  async function history(
    projectId: string,
    callerProof: unknown,
    limit = 100,
  ): Promise<readonly AccessRequestEvent[]> {
    await requireManager(projectId, callerProof);
    return store.listEvents(projectId, Math.min(Math.max(limit, 1), 200));
  }

  return {
    capabilities,
    createLink,
    revokeLink,
    requestAccess,
    describeProject,
    listForProject,
    listIncoming,
    listOutgoing,
    getRequest,
    approve,
    decline: (input) => decideByReviewer(input, 'declined'),
    withdraw,
    cancel: (input) => decideByReviewer(input, 'cancelled'),
    changeCollaboratorRole,
    removeCollaborator,
    history,
  };
}
