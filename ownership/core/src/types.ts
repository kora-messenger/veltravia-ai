/**
 * Ownership transfer: the shapes.
 *
 * A transfer is a *request* between two accounts, not a change of a field. It
 * carries its own id and revision, so accepting it twice, accepting it after it
 * expired, or accepting an older copy of it are all refusals rather than silent
 * double moves.
 */

export const TRANSFER_STATUSES = [
  'pending',
  'accepted',
  'declined',
  'cancelled',
  'expired',
] as const;

export type TransferStatus = (typeof TRANSFER_STATUSES)[number];

export const TRANSFER_EVENT_KINDS = [
  'transfer.created',
  'transfer.accepted',
  'transfer.declined',
  'transfer.cancelled',
  'transfer.expired',
  'ownership.changed',
] as const;

export type TransferEventKind = (typeof TRANSFER_EVENT_KINDS)[number];

/**
 * Application lifecycle states an application may be handed over from.
 *
 * Everything else is refused with a named reason. A state that is mid-flight
 * (`creating`, `deploying`, `deployment_pending`, `deletion_pending`) is refused
 * because a move during it would land between two writers; `suspended`,
 * `archived` and `deleted` are refused because the application is not in service
 * and its new owner would inherit a problem they did not create.
 */
export const TRANSFERABLE_APP_STATES = [
  'draft',
  'active',
  'development',
  'preview',
  'published',
  'deployment_failed',
] as const;

export const TRANSFER_BLOCKED_APP_STATES: Readonly<Record<string, string>> = {
  creating: 'The application is still being created. Wait for it to settle.',
  deployment_pending: 'A deployment is queued. Finish or cancel it first.',
  deploying: 'A deployment is running. Finish it first.',
  suspended: 'A suspended application cannot be transferred.',
  archived: 'Restore the application from the archive before transferring it.',
  deletion_pending: 'An application waiting to be deleted cannot be transferred.',
  deleted: 'An application in the trash cannot be transferred.',
};

export interface AppTransfer {
  readonly id: string;
  readonly projectId: string;
  /** The application's name when the transfer was created, kept for the record. */
  readonly applicationName: string;
  readonly fromOwnerRef: string;
  readonly toOwnerRef: string;
  readonly status: TransferStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly reason: string | null;
  readonly createdBy: string;
}

export interface TransferEvent {
  readonly id: string;
  readonly transferId: string;
  readonly kind: TransferEventKind;
  readonly actor: string;
  readonly occurredAt: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface TransferView {
  readonly transfer: AppTransfer;
  readonly events: readonly TransferEvent[];
}

/**
 * What this deployment can actually do.
 *
 * `enabled: false` is not a failure: it is the honest answer while no trusted
 * account identity exists. The API and the settings page both read it, so
 * neither can offer a transfer that would be authorised by a header.
 */
export interface TransferCapabilities {
  readonly enabled: boolean;
  /** Why it is disabled, in a sentence a person can act on. Null when enabled. */
  readonly reason: string | null;
  /** Which verification the deployment has: none, or a trusted identity provider. */
  readonly verification: 'unavailable' | 'trusted';
  /** How long a transfer request stays open before it expires. */
  readonly expiryDays: number;
}

export interface TransferProject {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly status: string;
  readonly revision: number;
}

/** The account a verified caller proved they are. Never built from a header. */
export interface VerifiedAccount {
  readonly accountRef: string;
  /** How the proof was obtained, for the audit trail: never a secret. */
  readonly proof: string;
}

export interface TransferProjectsPort {
  getProject(projectId: string): Promise<TransferProject>;
}

/**
 * Trusted identity.
 *
 * This port is the whole security boundary of the feature. The deployment that
 * has no authentication wires an implementation that reports `unavailable` and
 * resolves nothing, which is why no cross-account transfer can happen yet.
 */
export interface TransferIdentityPort {
  capabilities(): Promise<{ trusted: boolean; reason: string | null }>;
  /** The account behind a trusted server-side proof, or null. */
  resolveCaller(proof: unknown): Promise<VerifiedAccount | null>;
  /** The account a transfer would go to, if it exists and may receive one. */
  resolveRecipient(accountRef: string): Promise<{ accountRef: string; verified: boolean } | null>;
}

export interface CreateTransferInput {
  readonly projectId: string;
  /** The caller as this deployment resolved them. Compared with the project row. */
  readonly callerOwnerRef: string;
  readonly callerProof: unknown;
  readonly recipientAccountRef: string;
  readonly reason?: string | null;
}

export interface DecideTransferInput {
  readonly transferId: string;
  readonly callerOwnerRef: string;
  readonly callerProof: unknown;
  readonly reason?: string | null;
}

export interface TransferListFilter {
  readonly ownerRef: string;
}

export interface CommitOwnershipInput {
  readonly transferId: string;
  readonly projectId: string;
  readonly fromOwnerRef: string;
  readonly toOwnerRef: string;
  /** The transfer revision the caller acted on. */
  readonly expectedRevision: number;
  readonly actor: string;
  readonly occurredAt: string;
}

export interface OwnershipChangeResult {
  readonly projectRevision: number;
  /** Rows moved per table, so the record says what actually changed. */
  readonly moved: Readonly<Record<string, number>>;
  /** Connections removed because their credentials were the former owner's. */
  readonly disconnected: Readonly<Record<string, number>>;
}

/**
 * Storage contract.
 *
 * `commitOwnershipChange` is the only method allowed to move ownership, and an
 * implementation must do all of it in one database transaction: a partial move
 * is worse than a refused one.
 */
export interface TransferStore {
  create(transfer: AppTransfer, event: TransferEvent): Promise<AppTransfer>;
  get(transferId: string): Promise<AppTransfer | null>;
  findOpenForProject(projectId: string): Promise<AppTransfer | null>;
  listOutgoing(ownerRef: string): Promise<AppTransfer[]>;
  listIncoming(ownerRef: string): Promise<AppTransfer[]>;
  listEvents(transferId: string): Promise<TransferEvent[]>;
  /** Compare-and-set on revision, with the event written in the same transaction. */
  decide(input: {
    transferId: string;
    expectedRevision: number;
    status: TransferStatus;
    decidedBy: string | null;
    decidedAt: string | null;
    reason: string | null;
    event: TransferEvent;
  }): Promise<AppTransfer>;
  commitOwnershipChange(input: CommitOwnershipInput): Promise<OwnershipChangeResult>;
  /** Records an event with no status change (the ownership move itself). */
  recordEvent(event: TransferEvent): Promise<void>;
}
