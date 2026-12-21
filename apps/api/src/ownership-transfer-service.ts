/**
 * Ownership transfers (Step 67), as this deployment can actually offer them.
 *
 * **The feature is closed here, on purpose.** A transfer needs two facts this
 * deployment cannot establish: that the caller is the account they claim to be,
 * and that the recipient account exists and has been verified. Today a caller is
 * whoever `x-veltravia-owner-ref` says, which is a development stand-in and not
 * proof of anything. Handing an application over on that basis would let anyone
 * who can set a header take someone else's application.
 *
 * So the wiring below is `unavailableIdentity()`: the manager refuses every
 * mutating call with `TRANSFER_IDENTITY_UNAVAILABLE`, and the settings page shows
 * why instead of a form that cannot work. Everything else - lifecycle, rules,
 * atomic move, durable audit - is built and proven by tests that inject a trusted
 * identity, so connecting real authentication later is a wiring change rather
 * than a rewrite.
 *
 * The proof handed to the identity port is the request object itself, opaque.
 * An implementation must derive the account from a server-side session or a
 * verified token. Reading an owner reference out of a header would defeat the
 * entire boundary.
 */

import type { FastifyRequest } from 'fastify';
import type { ProjectEngine } from '@veltravia/project-core';

import {
  createOwnershipTransferManager,
  OwnershipTransferError,
  unavailableIdentity,
  type OwnershipTransferManager,
  type TransferIdentityPort,
  type TransferStore,
} from '@veltravia/ownership-transfer-core';

export interface OwnershipTransferServiceOptions {
  readonly projects: ProjectEngine;
  readonly store?: TransferStore | undefined;
  /**
   * Only a deployment with real authentication supplies this. Tests supply a
   * double; nothing in production does.
   */
  readonly identity?: TransferIdentityPort | undefined;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly expiryDays?: number | undefined;
}

export interface OwnershipTransferService {
  readonly manager: OwnershipTransferManager;
  readonly identity: TransferIdentityPort;
  /** Opaque proof for the identity port. Never an owner name from a header. */
  proofFor(request: FastifyRequest): unknown;
  readonly persistent: boolean;
}

export function createOwnershipTransferService(
  options: OwnershipTransferServiceOptions,
): OwnershipTransferService {
  const identity = options.identity ?? unavailableIdentity();
  const store = options.store ?? new InProcessTransferStore();
  const manager = createOwnershipTransferManager({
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
    ...(options.expiryDays === undefined ? {} : { expiryDays: options.expiryDays }),
  });
  return {
    manager,
    identity,
    proofFor: (request) => ({ request }),
    persistent: options.store !== undefined,
  };
}

/**
 * A transfer store that keeps everything in this process.
 *
 * Used when no database is configured. It implements the same contract,
 * including the compare-and-set, so a deployment without Postgres refuses a
 * duplicate acceptance exactly as the durable one does.
 */
export class InProcessTransferStore implements TransferStore {
  readonly #transfers = new Map<string, import('@veltravia/ownership-transfer-core').AppTransfer>();
  readonly #events = new Map<
    string,
    import('@veltravia/ownership-transfer-core').TransferEvent[]
  >();

  async create(
    transfer: import('@veltravia/ownership-transfer-core').AppTransfer,
    event: import('@veltravia/ownership-transfer-core').TransferEvent,
  ) {
    this.#transfers.set(transfer.id, transfer);
    this.#events.set(transfer.id, [event]);
    return transfer;
  }
  async get(transferId: string) {
    return this.#transfers.get(transferId) ?? null;
  }
  async findOpenForProject(projectId: string) {
    for (const row of this.#transfers.values()) {
      if (row.projectId === projectId && row.status === 'pending') return row;
    }
    return null;
  }
  async listOutgoing(ownerRef: string) {
    return [...this.#transfers.values()].filter((row) => row.fromOwnerRef === ownerRef);
  }
  async listIncoming(ownerRef: string) {
    return [...this.#transfers.values()].filter((row) => row.toOwnerRef === ownerRef);
  }
  async listEvents(transferId: string) {
    return this.#events.get(transferId) ?? [];
  }
  async decide(input: {
    transferId: string;
    expectedRevision: number;
    status: import('@veltravia/ownership-transfer-core').TransferStatus;
    decidedBy: string | null;
    decidedAt: string | null;
    reason: string | null;
    event: import('@veltravia/ownership-transfer-core').TransferEvent;
  }) {
    const row = this.#transfers.get(input.transferId);
    if (row === undefined) {
      throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
    }
    if (row.status !== 'pending') {
      throw new OwnershipTransferError(
        'TRANSFER_NOT_PENDING',
        'This transfer has already been answered.',
      );
    }
    if (row.revision !== input.expectedRevision) {
      throw new OwnershipTransferError(
        'TRANSFER_REVISION_CONFLICT',
        'This transfer changed while you were answering it. Read it again.',
      );
    }
    const next = {
      ...row,
      status: input.status,
      revision: row.revision + 1,
      decidedAt: input.decidedAt,
      decidedBy: input.decidedBy,
      reason: input.reason,
    };
    this.#transfers.set(next.id, next);
    this.#events.set(next.id, [...(this.#events.get(next.id) ?? []), input.event]);
    return next;
  }
  async commitOwnershipChange(): Promise<never> {
    // Without a database there is nowhere to move a project, and moving one in
    // memory would be a claim the process cannot keep after a restart.
    throw new OwnershipTransferError(
      'TRANSFER_OWNERSHIP_CHANGE_FAILED',
      'Ownership cannot change without durable storage.',
    );
  }
  async recordEvent(event: import('@veltravia/ownership-transfer-core').TransferEvent) {
    const list = this.#events.get(event.transferId) ?? [];
    this.#events.set(event.transferId, [...list, event]);
  }
}
