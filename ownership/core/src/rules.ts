/**
 * The rules, kept apart from the wiring so they can be read and tested alone.
 */

import { OwnershipTransferError } from './errors.js';
import {
  TRANSFER_BLOCKED_APP_STATES,
  TRANSFERABLE_APP_STATES,
  type AppTransfer,
  type TransferProject,
} from './types.js';

export const DEFAULT_EXPIRY_DAYS = 7;
export const MIN_EXPIRY_HOURS = 1;
export const MAX_EXPIRY_DAYS = 30;

/** A reason is a short note for the recipient, never a channel for markup. */
export function normaliseReason(raw: string | null | undefined): string | null {
  if (raw === null || raw === undefined) return null;
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  if (trimmed.length > 280) {
    throw new OwnershipTransferError(
      'TRANSFER_INVALID_REQUEST',
      'A note to the recipient can be at most 280 characters.',
    );
  }
  // Control characters and markup would travel into the recipient's inbox.
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(trimmed) || /[<>]/.test(trimmed)) {
    throw new OwnershipTransferError(
      'TRANSFER_INVALID_REQUEST',
      'That note contains characters that cannot be sent.',
    );
  }
  return trimmed;
}

/**
 * Whether this application may be handed over right now.
 *
 * Returns the reason rather than throwing, because the settings page shows the
 * reason next to a disabled control instead of an error after a click.
 */
export function assessEligibility(project: TransferProject): {
  eligible: boolean;
  reason: string | null;
} {
  if (TRANSFERABLE_APP_STATES.includes(project.status as never)) {
    return { eligible: true, reason: null };
  }
  const known = TRANSFER_BLOCKED_APP_STATES[project.status];
  return {
    eligible: false,
    reason: known ?? `An application in state "${project.status}" cannot be transferred.`,
  };
}

export function assertEligible(project: TransferProject): void {
  const verdict = assessEligibility(project);
  if (!verdict.eligible) {
    throw new OwnershipTransferError(
      'TRANSFER_APPLICATION_NOT_ELIGIBLE',
      verdict.reason ?? 'That application cannot be transferred.',
      { status: project.status },
    );
  }
}

/** The recipient reference, as an account reference rather than a header value. */
export function normaliseAccountRef(raw: unknown): string {
  if (typeof raw !== 'string') {
    throw new OwnershipTransferError(
      'TRANSFER_RECIPIENT_INVALID',
      'Name the account that should receive the application.',
    );
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    throw new OwnershipTransferError(
      'TRANSFER_RECIPIENT_INVALID',
      'Name the account that should receive the application.',
    );
  }
  // An account reference is an identifier, not a URL or a display name.
  if (!/^[A-Za-z0-9._:@-]+$/.test(trimmed)) {
    throw new OwnershipTransferError(
      'TRANSFER_RECIPIENT_INVALID',
      'That is not an account reference.',
    );
  }
  return trimmed;
}

export function expiryFrom(now: Date, days: number = DEFAULT_EXPIRY_DAYS): string {
  const clamped = Math.min(Math.max(days, MIN_EXPIRY_HOURS / 24), MAX_EXPIRY_DAYS);
  return new Date(now.getTime() + clamped * 24 * 60 * 60 * 1000).toISOString();
}

export function isExpired(transfer: AppTransfer, now: Date): boolean {
  return transfer.status === 'pending' && Date.parse(transfer.expiresAt) <= now.getTime();
}
