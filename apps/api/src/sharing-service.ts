/**
 * Sharing and workspace groups (Step 68), as this deployment can offer them.
 *
 * **The feature is closed here, on purpose.** Sharing an application needs three
 * facts this deployment cannot establish: that the caller is the account they
 * claim to be, that the invited account exists, and that it has verified its
 * address. A caller today is whoever `x-veltravia-owner-ref` says, which is a
 * development stand-in and not proof of anything. Granting access on that basis
 * would let anyone who can set a header read, and edit, someone else's work.
 *
 * So the wiring below passes no identity provider. The manager refuses every
 * mutating call with `SHARING_IDENTITY_UNAVAILABLE` before it reads a row, and
 * the screens show the reason instead of a control that cannot work. The domain
 * model, the durable tables, the transactional answers and the permission rules
 * are all built and proven by tests that inject a trusted identity, so
 * connecting real authentication is a wiring change rather than a rewrite.
 */

import type { FastifyRequest } from 'fastify';
import type { ProjectEngine } from '@veltravia/project-core';

import {
  createSharingManager,
  MemorySharingStore,
  unavailableSharingIdentity,
  type SharingIdentityPort,
  type SharingManager,
  type SharingStore,
} from '@veltravia/sharing-core';

export interface SharingServiceOptions {
  readonly projects: ProjectEngine;
  readonly store?: SharingStore | undefined;
  /** Only a deployment with real authentication supplies this. */
  readonly identity?: SharingIdentityPort | undefined;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly invitationExpiryDays?: number | undefined;
  readonly maxGroupMembers?: number | undefined;
}

export interface SharingService {
  readonly manager: SharingManager;
  readonly identity: SharingIdentityPort;
  /** The store Step 69 reuses, so an access approval writes a real share row. */
  readonly store: SharingStore;
  /** Opaque proof for the identity port. Never an owner name from a header. */
  proofFor(request: FastifyRequest): unknown;
  readonly persistent: boolean;
}

/**
 * A store that keeps everything in this process, used when no database is
 * configured. It enforces the same compare-and-set and the same single pending
 * invitation, so a deployment without Postgres refuses a duplicate acceptance
 * exactly as the durable one does - it simply forgets on restart.
 */
export class InProcessSharingStore extends MemorySharingStore {}

export function createSharingService(options: SharingServiceOptions): SharingService {
  const identity = options.identity ?? unavailableSharingIdentity();
  const store = options.store ?? new InProcessSharingStore();
  const manager = createSharingManager({
    projects: {
      async getProject(projectId: string) {
        const project = await options.projects.projects.getProject(projectId);
        return {
          id: project.id,
          ownerRef: project.ownerRef,
          name: project.name,
          status: project.status,
          revision: project.revision,
        };
      },
    },
    store,
    identity,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    ...(options.invitationExpiryDays === undefined
      ? {}
      : { invitationExpiryDays: options.invitationExpiryDays }),
    ...(options.maxGroupMembers === undefined ? {} : { maxGroupMembers: options.maxGroupMembers }),
  });
  return {
    manager,
    identity,
    store,
    proofFor: (request) => ({ request }),
    persistent: options.store !== undefined,
  };
}
