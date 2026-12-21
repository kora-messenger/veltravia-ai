/**
 * Refusals a transfer can meet, each with a stable code.
 *
 * The codes are the API contract: a caller (and the settings page) reads the
 * code, not the sentence, because the sentence may be translated or reworded.
 */
export const TRANSFER_ERROR_CODES = [
  'TRANSFER_INVALID_REQUEST',
  'TRANSFER_IDENTITY_UNAVAILABLE',
  'TRANSFER_ACTOR_UNVERIFIED',
  'TRANSFER_RECIPIENT_INVALID',
  'TRANSFER_RECIPIENT_NOT_VERIFIED',
  'TRANSFER_RECIPIENT_IS_OWNER',
  'TRANSFER_APPLICATION_NOT_ELIGIBLE',
  'TRANSFER_NOT_FOUND',
  'TRANSFER_NOT_PENDING',
  'TRANSFER_EXPIRED',
  'TRANSFER_REVISION_CONFLICT',
  'TRANSFER_ALREADY_PENDING',
  'TRANSFER_NOT_RECIPIENT',
  'TRANSFER_NOT_INITIATOR',
  'TRANSFER_OWNERSHIP_CHANGE_FAILED',
] as const;

export type TransferErrorCode = (typeof TRANSFER_ERROR_CODES)[number];

export class OwnershipTransferError extends Error {
  readonly code: TransferErrorCode;
  readonly details: Readonly<Record<string, unknown>>;

  constructor(
    code: TransferErrorCode,
    message: string,
    details: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'OwnershipTransferError';
    this.code = code;
    this.details = details;
  }

  toJSON(): { code: TransferErrorCode; message: string; details: Record<string, unknown> } {
    return { code: this.code, message: this.message, details: { ...this.details } };
  }
}
