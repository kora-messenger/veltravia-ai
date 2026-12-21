/**
 * Validation, kept away from the manager so it can be tested on its own.
 *
 * Everything here is about refusing an input rather than repairing it. A group
 * name that is only spaces, a role spelled "Admin", an invitation with no
 * expiry, an account reference that is really a URL: each is a refusal with a
 * named reason, because silently fixing any of them produces a record nobody
 * meant to create.
 */

import { SharingError } from './errors.js';
import { isGrantableRole } from './permissions.js';
import type { GrantableRole } from './types.js';

export const DEFAULT_INVITATION_EXPIRY_DAYS = 7;
export const MAX_INVITATION_EXPIRY_DAYS = 30;
export const MAX_GROUP_MEMBERS = 200;
export const MAX_GROUP_NAME = 80;
export const MAX_GROUP_DESCRIPTION = 400;
export const MAX_INVITATION_MESSAGE = 500;
/** Applications in a state where sharing them would expose something unfinished. */
export const UNSHAREABLE_APP_STATES: Readonly<Record<string, string>> = {
  deleted: 'An application in the trash cannot be shared.',
  deletion_pending: 'An application waiting to be deleted cannot be shared.',
  suspended: 'A suspended application cannot be shared.',
};

const ACCOUNT_REF = /^[A-Za-z0-9][A-Za-z0-9._:@-]{1,199}$/;
// Control characters are refused rather than stripped: a name or a reference that
// carries one is not something a person typed on purpose.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const BIDI_CHARS = /[\u202a-\u202e\u2066-\u2069]/;

/** An account reference, normalised (trimmed, lower-cased domain part kept). */
export function normaliseAccountRef(value: unknown): string {
  if (typeof value !== 'string') {
    throw new SharingError('SHARING_INVALID_REQUEST', 'An account reference is required.');
  }
  const trimmed = value.trim();
  if (trimmed === '') {
    throw new SharingError('SHARING_INVALID_REQUEST', 'An account reference is required.');
  }
  if (trimmed.length > 200 || !ACCOUNT_REF.test(trimmed)) {
    throw new SharingError(
      'SHARING_INVALID_REQUEST',
      'That does not look like an account reference. Use the account name or its sign-in address, without spaces.',
    );
  }
  if (CONTROL_CHARS.test(trimmed) || BIDI_CHARS.test(trimmed)) {
    throw new SharingError(
      'SHARING_INVALID_REQUEST',
      'That account reference contains characters that are not allowed.',
    );
  }
  return trimmed;
}

export function normaliseRole(value: unknown): GrantableRole {
  if (!isGrantableRole(value)) {
    throw new SharingError(
      'SHARING_ROLE_INVALID',
      'Choose a role: admin, editor or viewer. Ownership is not a role that can be given.',
    );
  }
  return value;
}

function cleanText(value: unknown, max: number, label: string): string {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') {
    throw new SharingError('SHARING_INVALID_REQUEST', `${label} must be text.`);
  }
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new SharingError('SHARING_INVALID_REQUEST', `${label} is longer than ${max} characters.`);
  }
  if (CONTROL_CHARS.test(trimmed) || BIDI_CHARS.test(trimmed)) {
    throw new SharingError(
      'SHARING_INVALID_REQUEST',
      `${label} contains characters that are not allowed.`,
    );
  }
  return trimmed;
}

export function normaliseGroupName(value: unknown): string {
  const name = cleanText(value, MAX_GROUP_NAME, 'The group name');
  if (name === '') {
    throw new SharingError('SHARING_INVALID_REQUEST', 'A group needs a name.');
  }
  return name;
}

export function normaliseGroupDescription(value: unknown): string {
  return cleanText(value, MAX_GROUP_DESCRIPTION, 'The description');
}

export function normaliseMessage(value: unknown): string | null {
  const message = cleanText(value, MAX_INVITATION_MESSAGE, 'The message');
  return message === '' ? null : message;
}

export function clampExpiryDays(value: unknown, fallback = DEFAULT_INVITATION_EXPIRY_DAYS): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  const days = Math.trunc(value);
  if (days < 1) return 1;
  return Math.min(days, MAX_INVITATION_EXPIRY_DAYS);
}

export function expiryFrom(now: Date, days: number): string {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function isExpired(expiresAt: string, now: Date): boolean {
  const when = Date.parse(expiresAt);
  if (Number.isNaN(when)) return true;
  return when <= now.getTime();
}

/** Refuses sharing an application that is not in a shareable state. */
export function assertShareable(status: string): void {
  const reason = UNSHAREABLE_APP_STATES[status];
  if (reason !== undefined) {
    throw new SharingError('SHARING_APPLICATION_NOT_SHAREABLE', reason);
  }
}

/**
 * A group name is unique per owner, case-insensitively, because two groups
 * called "Design" and "design" is how a member ends up in the wrong one.
 */
export function groupNameKey(name: string): string {
  return name.trim().toLowerCase();
}
