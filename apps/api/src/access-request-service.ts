/**
 * Access requests and collaborators (Step 69), as this deployment can offer them.
 *
 * **Closed here, on purpose, and for the same reason as Step 67 and Step 68.**
 * Letting an account ask for access to someone's application, and letting an
 * owner grant it, needs three facts this deployment cannot establish: that the
 * caller is the account they claim, that the applicant is a verified account, and
 * that a decision is being taken by somebody who really holds the reviewer role.
 * A caller today is whoever `x-veltravia-owner-ref` says. If this feature were
 * open, setting that header would be enough to request access to any application
 * whose link you had seen, and to approve your own request by claiming to be the
 * owner. So the wiring below passes no identity provider.
 *
 * The manager refuses every operation with `ACCESS_IDENTITY_UNAVAILABLE` before
 * it reads a row. The domain, the migration, the transactional approval and the
 * permission rules are built and proven by tests that inject a trusted identity,
 * so connecting real authentication later is a wiring change, not a rewrite.
 *
 * Sharing data comes from the SAME store Step 68 uses, so a role granted by an
 * approval is an ordinary `app_shares` row and there is no second way to hold
 * access.
 */

import type { FastifyRequest } from 'fastify';
import type { ProjectEngine } from '@veltravia/project-core';

import {
  createAccessRequestManager,
  MemoryAccessRequestStore,
  unavailableAccessIdentity,
  unavailableNotifications,
  type AccessNotificationPort,
  type AccessRequestIdentityPort,
  type AccessRequestManager,
  type AccessRequestStore,
} from '@veltravia/access-request-core';
import type { SharingStore } from '@veltravia/sharing-core';

export interface AccessRequestServiceOptions {
  readonly projects: ProjectEngine;
  /** Step 68's store, so a decision writes a real `app_shares` row. */
  readonly sharing: SharingStore;
  readonly store?: AccessRequestStore | undefined;
  /** Only a deployment with real authentication supplies this. */
  readonly identity?: AccessRequestIdentityPort | undefined;
  readonly notifications?: AccessNotificationPort | undefined;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly requestExpiryDays?: number | undefined;
  readonly linkExpiryDays?: number | undefined;
}

export interface AccessRequestService {
  readonly manager: AccessRequestManager;
  readonly identity: AccessRequestIdentityPort;
  /** Opaque proof for the identity port. Never an owner name from a header. */
  proofFor(request: FastifyRequest): unknown;
  readonly persistent: boolean;
}

/** Used when no database is configured: same contracts, forgotten on restart. */
export class InProcessAccessRequestStore extends MemoryAccessRequestStore {}

export function createAccessRequestService(
  options: AccessRequestServiceOptions,
): AccessRequestService {
  const identity = options.identity ?? unavailableAccessIdentity();
  const store = options.store ?? new InProcessAccessRequestStore();
  const manager = createAccessRequestManager({
    projects: {
      async getProject(projectId: string) {
        try {
          const project = await options.projects.projects.getProject(projectId);
          return {
            id: project.id,
            ownerRef: project.ownerRef,
            name: project.name,
            status: project.status,
            revision: project.revision,
          };
        } catch {
          return null;
        }
      },
      async listOwned(ownerRef: string) {
        const items = await options.projects.projects.listProjects({ ownerRef });
        return items.map((project) => {
          return {
            id: project.id,
            ownerRef: project.ownerRef,
            name: project.name,
            status: project.status,
            revision: project.revision,
          };
        });
      },
    },
    sharing: {
      listShares: (projectId) => options.sharing.listShares(projectId),
      getShare: (projectId, memberRef) => options.sharing.getShare(projectId, memberRef),
      listGrantsForProject: (projectId) => options.sharing.listGrantsForProject(projectId),
      listGroupsForMember: (memberRef) => options.sharing.listGroupsForMember(memberRef),
      listInvitationsForTarget: (target, projectId) =>
        options.sharing.listInvitationsForTarget(target, projectId),
      listGroupMembers: async (groupId) => {
        const members = await options.sharing.listGroupMembers(groupId);
        return members.map((member) => member.memberRef);
      },
      updateShareRole: (input) => options.sharing.updateShareRole(input),
      removeShare: (input) => options.sharing.removeShare(input),
    },
    store,
    identity,
    notifications: options.notifications ?? unavailableNotifications(),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    ...(options.requestExpiryDays === undefined
      ? {}
      : { requestExpiryDays: options.requestExpiryDays }),
    ...(options.linkExpiryDays === undefined ? {} : { linkExpiryDays: options.linkExpiryDays }),
  });
  return {
    manager,
    identity,
    proofFor: (request) => ({ request }),
    persistent: options.store !== undefined,
  };
}
