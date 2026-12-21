/**
 * The transfer manager.
 *
 * Every public method takes the caller as this deployment resolved them
 * (`callerOwnerRef` plus the proof behind it) and re-resolves the proof through
 * the identity port. A caller cannot name themselves the recipient, cannot
 * accept on someone else's behalf, and cannot act at all while the deployment
 * has no trusted identity: the first thing each method asks is whether identity
 * verification exists.
 */

import { OwnershipTransferError } from './errors.js';
import {
  assertEligible,
  assessEligibility,
  DEFAULT_EXPIRY_DAYS,
  expiryFrom,
  isExpired,
  normaliseAccountRef,
  normaliseReason,
} from './rules.js';
import {
  TRANSFER_BLOCKED_APP_STATES,
  type AppTransfer,
  type CreateTransferInput,
  type DecideTransferInput,
  type TransferCapabilities,
  type TransferEvent,
  type TransferIdentityPort,
  type TransferProject,
  type TransferProjectsPort,
  type TransferStore,
  type TransferView,
  type VerifiedAccount,
} from './types.js';

export interface OwnershipTransferManagerOptions {
  readonly projects: TransferProjectsPort;
  readonly store: TransferStore;
  readonly identity: TransferIdentityPort;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
  readonly expiryDays?: number | undefined;
}

export interface TransferEligibilityView {
  readonly projectId: string;
  readonly applicationName: string;
  readonly currentOwnerRef: string;
  readonly status: string;
  readonly eligible: boolean;
  readonly reason: string | null;
  readonly capabilities: TransferCapabilities;
  readonly pending: AppTransfer | null;
  readonly history: readonly TransferView[];
}

const UNAVAILABLE_SENTENCE =
  'Ownership transfer needs a trusted account identity, and this deployment has none: a caller ' +
  'is currently identified by a request header, which is not proof that anyone owns an account. ' +
  'The feature is built and tested, and stays closed until authentication exists.';

export function createOwnershipTransferManager(options: OwnershipTransferManagerOptions) {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => globalThis.crypto.randomUUID());
  const expiryDays = options.expiryDays ?? DEFAULT_EXPIRY_DAYS;

  async function capabilities(): Promise<TransferCapabilities> {
    const verdict = await options.identity.capabilities();
    return {
      enabled: verdict.trusted,
      reason: verdict.trusted ? null : (verdict.reason ?? UNAVAILABLE_SENTENCE),
      verification: verdict.trusted ? 'trusted' : 'unavailable',
      expiryDays,
    };
  }

  /** Refuses before anything else when this deployment cannot verify accounts. */
  async function requireTrustedIdentity(): Promise<void> {
    const verdict = await options.identity.capabilities();
    if (!verdict.trusted) {
      throw new OwnershipTransferError(
        'TRANSFER_IDENTITY_UNAVAILABLE',
        verdict.reason ?? UNAVAILABLE_SENTENCE,
      );
    }
  }

  async function resolveCaller(proof: unknown): Promise<VerifiedAccount> {
    const account = await options.identity.resolveCaller(proof);
    if (account === null) {
      throw new OwnershipTransferError(
        'TRANSFER_ACTOR_UNVERIFIED',
        'This request could not be tied to a signed-in account.',
      );
    }
    return account;
  }

  /**
   * The project, only if the verified caller owns it.
   *
   * A project owned by someone else and a project that does not exist answer the
   * same way, so an id cannot be probed.
   */
  async function ownedProject(projectId: string, caller: string): Promise<TransferProject> {
    let project: TransferProject;
    try {
      project = await options.projects.getProject(projectId);
    } catch {
      throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That application was not found.');
    }
    if (project.ownerRef !== caller) {
      throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That application was not found.');
    }
    return project;
  }

  function eventFor(
    transfer: AppTransfer,
    kind: TransferEvent['kind'],
    actor: string,
    detail: Record<string, unknown> = {},
  ): TransferEvent {
    return {
      id: newId(),
      transferId: transfer.id,
      kind,
      actor,
      occurredAt: now().toISOString(),
      detail,
    };
  }

  return {
    capabilities,

    /** What the settings page needs in one call: eligibility, capability, pending, history. */
    async describe(projectId: string, callerOwnerRef: string): Promise<TransferEligibilityView> {
      const project = await ownedProject(projectId, callerOwnerRef);
      const verdict = assessEligibility(project);
      const caps = await capabilities();
      const pending = await options.store.findOpenForProject(projectId);
      const outgoing = await options.store.listOutgoing(callerOwnerRef);
      const history: TransferView[] = [];
      for (const transfer of outgoing.filter((t) => t.projectId === projectId)) {
        history.push({ transfer, events: await options.store.listEvents(transfer.id) });
      }
      return {
        projectId: project.id,
        applicationName: project.name,
        currentOwnerRef: project.ownerRef,
        status: project.status,
        eligible: verdict.eligible,
        reason: verdict.reason ?? (caps.enabled ? null : caps.reason),
        capabilities: caps,
        pending: pending ?? null,
        history,
      };
    },

    async create(input: CreateTransferInput): Promise<TransferView> {
      await requireTrustedIdentity();
      const caller = await resolveCaller(input.callerProof);
      if (caller.accountRef !== input.callerOwnerRef) {
        throw new OwnershipTransferError(
          'TRANSFER_ACTOR_UNVERIFIED',
          'This request could not be tied to a signed-in account.',
        );
      }
      const project = await ownedProject(input.projectId, caller.accountRef);
      assertEligible(project);

      const recipientRef = normaliseAccountRef(input.recipientAccountRef);
      if (recipientRef === caller.accountRef) {
        throw new OwnershipTransferError(
          'TRANSFER_RECIPIENT_IS_OWNER',
          'You already own this application.',
        );
      }
      const recipient = await options.identity.resolveRecipient(recipientRef);
      if (recipient === null) {
        throw new OwnershipTransferError(
          'TRANSFER_RECIPIENT_INVALID',
          'No Veltravia account matches that reference.',
        );
      }
      if (!recipient.verified) {
        throw new OwnershipTransferError(
          'TRANSFER_RECIPIENT_NOT_VERIFIED',
          'That account has not verified its email address yet.',
        );
      }
      const open = await options.store.findOpenForProject(project.id);
      if (open !== null) {
        throw new OwnershipTransferError(
          'TRANSFER_ALREADY_PENDING',
          'This application already has a transfer waiting for an answer.',
          { transferId: open.id, expiresAt: open.expiresAt },
        );
      }

      const createdAt = now();
      const transfer: AppTransfer = {
        id: newId(),
        projectId: project.id,
        applicationName: project.name,
        fromOwnerRef: caller.accountRef,
        toOwnerRef: recipient.accountRef,
        status: 'pending',
        revision: 1,
        createdAt: createdAt.toISOString(),
        expiresAt: expiryFrom(createdAt, expiryDays),
        decidedAt: null,
        decidedBy: null,
        reason: normaliseReason(input.reason),
        createdBy: caller.accountRef,
      };
      const event = eventFor(transfer, 'transfer.created', caller.accountRef, {
        toOwnerRef: recipient.accountRef,
        applicationName: project.name,
        expiresAt: transfer.expiresAt,
      });
      const saved = await options.store.create(transfer, event);
      return { transfer: saved, events: [event] };
    },

    async get(transferId: string, callerOwnerRef: string): Promise<TransferView> {
      const transfer = await options.store.get(transferId);
      if (
        transfer === null ||
        (transfer.fromOwnerRef !== callerOwnerRef && transfer.toOwnerRef !== callerOwnerRef)
      ) {
        throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
      }
      return { transfer, events: await options.store.listEvents(transfer.id) };
    },

    async listOutgoing(callerOwnerRef: string): Promise<TransferView[]> {
      const rows = await options.store.listOutgoing(callerOwnerRef);
      const views: TransferView[] = [];
      for (const transfer of rows) {
        views.push({ transfer, events: await options.store.listEvents(transfer.id) });
      }
      return views;
    },

    async listIncoming(callerOwnerRef: string): Promise<TransferView[]> {
      const rows = await options.store.listIncoming(callerOwnerRef);
      const views: TransferView[] = [];
      for (const transfer of rows) {
        views.push({ transfer, events: await options.store.listEvents(transfer.id) });
      }
      return views;
    },

    /**
     * Acceptance.
     *
     * The move itself happens inside the store's transaction, which locks the
     * transfer row and re-checks its status, revision and expiry there. Two
     * simultaneous acceptances therefore have exactly one winner; the loser
     * meets TRANSFER_NOT_PENDING and nothing moves.
     */
    async accept(input: DecideTransferInput): Promise<TransferView> {
      await requireTrustedIdentity();
      const caller = await resolveCaller(input.callerProof);
      if (caller.accountRef !== input.callerOwnerRef) {
        throw new OwnershipTransferError(
          'TRANSFER_ACTOR_UNVERIFIED',
          'This request could not be tied to a signed-in account.',
        );
      }
      const transfer = await options.store.get(input.transferId);
      if (
        transfer === null ||
        (transfer.fromOwnerRef !== caller.accountRef && transfer.toOwnerRef !== caller.accountRef)
      ) {
        throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
      }
      if (transfer.toOwnerRef !== caller.accountRef) {
        throw new OwnershipTransferError(
          'TRANSFER_NOT_RECIPIENT',
          'This transfer is addressed to another account.',
        );
      }
      if (transfer.status !== 'pending') {
        throw new OwnershipTransferError(
          'TRANSFER_NOT_PENDING',
          'This transfer has already been answered.',
          { status: transfer.status },
        );
      }
      if (isExpired(transfer, now())) {
        await expire(transfer, 'system');
        throw new OwnershipTransferError(
          'TRANSFER_EXPIRED',
          'This transfer expired before it was accepted.',
        );
      }
      try {
        await options.store.commitOwnershipChange({
          transferId: transfer.id,
          projectId: transfer.projectId,
          fromOwnerRef: transfer.fromOwnerRef,
          toOwnerRef: transfer.toOwnerRef,
          expectedRevision: transfer.revision,
          actor: caller.accountRef,
          occurredAt: now().toISOString(),
        });
      } catch (error) {
        if (error instanceof OwnershipTransferError) throw error;
        throw new OwnershipTransferError(
          'TRANSFER_OWNERSHIP_CHANGE_FAILED',
          'The ownership change did not complete, so nothing moved. Try again.',
        );
      }
      const updated = await options.store.get(transfer.id);
      return {
        transfer: updated ?? transfer,
        events: await options.store.listEvents(transfer.id),
      };
    },

    async decline(input: DecideTransferInput): Promise<TransferView> {
      await requireTrustedIdentity();
      const caller = await resolveCaller(input.callerProof);
      const transfer = await options.store.get(input.transferId);
      if (
        transfer === null ||
        (transfer.fromOwnerRef !== caller.accountRef && transfer.toOwnerRef !== caller.accountRef)
      ) {
        throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
      }
      if (transfer.toOwnerRef !== caller.accountRef) {
        throw new OwnershipTransferError(
          'TRANSFER_NOT_RECIPIENT',
          'Only the account this transfer is addressed to can decline it.',
        );
      }
      assertPending(transfer);
      const decidedAt = now().toISOString();
      const updated = await options.store.decide({
        transferId: transfer.id,
        expectedRevision: transfer.revision,
        status: 'declined',
        decidedBy: caller.accountRef,
        decidedAt,
        reason: normaliseReason(input.reason),
        event: eventFor(transfer, 'transfer.declined', caller.accountRef, {
          reason: normaliseReason(input.reason),
        }),
      });
      return { transfer: updated, events: await options.store.listEvents(transfer.id) };
    },

    async cancel(input: DecideTransferInput): Promise<TransferView> {
      await requireTrustedIdentity();
      const caller = await resolveCaller(input.callerProof);
      const transfer = await options.store.get(input.transferId);
      if (
        transfer === null ||
        (transfer.fromOwnerRef !== caller.accountRef && transfer.toOwnerRef !== caller.accountRef)
      ) {
        throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
      }
      if (transfer.fromOwnerRef !== caller.accountRef) {
        throw new OwnershipTransferError(
          'TRANSFER_NOT_INITIATOR',
          'Only the owner who sent this transfer can cancel it.',
        );
      }
      assertPending(transfer);
      const decidedAt = now().toISOString();
      const updated = await options.store.decide({
        transferId: transfer.id,
        expectedRevision: transfer.revision,
        status: 'cancelled',
        decidedBy: caller.accountRef,
        decidedAt,
        reason: normaliseReason(input.reason),
        event: eventFor(transfer, 'transfer.cancelled', caller.accountRef, {}),
      });
      return { transfer: updated, events: await options.store.listEvents(transfer.id) };
    },

    /** Marks a lapsed request expired. Safe to call repeatedly. */
    async expireDue(transferId: string): Promise<AppTransfer | null> {
      const transfer = await options.store.get(transferId);
      if (transfer === null || !isExpired(transfer, now())) return null;
      return expire(transfer, 'system');
    },
  };

  function assertPending(transfer: AppTransfer): void {
    if (transfer.status === 'expired') {
      throw new OwnershipTransferError(
        'TRANSFER_EXPIRED',
        'This transfer expired before it was answered.',
      );
    }
    if (transfer.status !== 'pending') {
      throw new OwnershipTransferError(
        'TRANSFER_NOT_PENDING',
        'This transfer has already been answered.',
        { status: transfer.status },
      );
    }
  }

  async function expire(transfer: AppTransfer, actor: string): Promise<AppTransfer> {
    return options.store.decide({
      transferId: transfer.id,
      expectedRevision: transfer.revision,
      status: 'expired',
      decidedBy: null,
      decidedAt: now().toISOString(),
      reason: null,
      event: eventFor(transfer, 'transfer.expired', actor, { expiresAt: transfer.expiresAt }),
    });
  }
}

export type OwnershipTransferManager = ReturnType<typeof createOwnershipTransferManager>;

/**
 * The identity a deployment without authentication gets.
 *
 * It reports that it cannot verify anyone and resolves nothing, so every
 * mutating call refuses with TRANSFER_IDENTITY_UNAVAILABLE. That refusal is the
 * security property: a header naming an owner is not proof of an account.
 */
export function unavailableIdentity(reason?: string): TransferIdentityPort {
  const sentence = reason ?? UNAVAILABLE_SENTENCE;
  return {
    async capabilities() {
      return { trusted: false, reason: sentence };
    },
    async resolveCaller() {
      return null;
    },
    async resolveRecipient() {
      return null;
    },
  };
}

export { TRANSFER_BLOCKED_APP_STATES };
