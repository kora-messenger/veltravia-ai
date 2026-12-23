/**
 * Validation and the small decisions, kept apart from the manager.
 *
 * Everything here refuses rather than repairs. A role spelled "Admin", an
 * explanation that is really a novel, an expiry in the past: each is an error the
 * caller can act on, not something to quietly normalise into a different request
 * than the one they made.
 */

import { GRANTABLE_ROLES, isGrantableRole, type GrantableRole } from '@veltravia/sharing-core';

import { AccessRequestError } from './errors.js';
import { REQUESTABLE_ROLES, type RequestableRole } from './types.js';

export const MAX_EXPLANATION = 500;
export const MAX_DECISION_NOTE = 500;
export const DEFAULT_REQUEST_EXPIRY_DAYS = 14;
export const DEFAULT_LINK_EXPIRY_DAYS = 30;
export const MIN_EXPIRY_DAYS = 1;
export const MAX_EXPIRY_DAYS = 90;

/** Application states an access request may be made against. */
export const REQUESTABLE_APP_STATES = [
  'draft',
  'active',
  'development',
  'preview',
  'published',
  'deployment_failed',
] as const;

// Control characters are refused rather than stripped: a reference or a note that
// carries one is not something a person typed on purpose.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;

export function isRequestableRole(value: unknown): value is RequestableRole {
  return typeof value === 'string' && (REQUESTABLE_ROLES as readonly string[]).includes(value);
}

/**
 * The role an applicant asked for.
 *
 * `admin` is refused with its own sentence rather than silently reduced to
 * `editor`, because a request that means something other than what it says is
 * exactly the kind of quiet surprise this feature must not produce.
 */
export function requestableRole(value: unknown): RequestableRole {
  if (value === 'admin') {
    throw new AccessRequestError(
      'ACCESS_ROLE_INVALID',
      'You can ask to view or edit. Managing other people is the owner’s decision.',
    );
  }
  if (value === 'owner') {
    throw new AccessRequestError('ACCESS_ROLE_INVALID', 'Ownership is never given out by request.');
  }
  if (!isRequestableRole(value)) {
    throw new AccessRequestError('ACCESS_ROLE_INVALID', 'Ask for either viewer or editor.');
  }
  return value;
}

/** The role a reviewer decided on. The reviewer names it; nothing is inferred. */
export function decisionRole(value: unknown): GrantableRole {
  if (value === 'owner') {
    throw new AccessRequestError(
      'ACCESS_DECISION_ROLE_INVALID',
      'Ownership cannot be granted here.',
    );
  }
  if (!isGrantableRole(value)) {
    throw new AccessRequestError(
      'ACCESS_DECISION_ROLE_INVALID',
      `Choose one of ${GRANTABLE_ROLES.join(', ')}.`,
    );
  }
  return value;
}

export function normaliseAccountRef(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AccessRequestError('ACCESS_INVALID_REQUEST', 'An account reference is required.');
  }
  const trimmed = value.trim();
  if (trimmed === '' || trimmed.length > 320 || CONTROL_CHARS.test(trimmed)) {
    throw new AccessRequestError('ACCESS_INVALID_REQUEST', 'That account reference is not valid.');
  }
  return trimmed;
}

/** Free text, refused if it is not text or carries control characters. */
export function optionalText(value: unknown, limit: number, label: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new AccessRequestError('ACCESS_INVALID_REQUEST', `${label} must be text.`);
  }
  const trimmed = value.trim();
  if (trimmed === '') return null;
  if (trimmed.length > limit) {
    throw new AccessRequestError(
      'ACCESS_INVALID_REQUEST',
      `${label} must be ${limit} characters or fewer.`,
    );
  }
  if (CONTROL_CHARS.test(trimmed)) {
    throw new AccessRequestError('ACCESS_INVALID_REQUEST', `${label} contains invalid characters.`);
  }
  return trimmed;
}

/** A link code: 32 hex characters, nothing else. Compared exactly. */
export function normaliseCode(value: unknown): string {
  if (typeof value !== 'string') {
    throw new AccessRequestError('ACCESS_LINK_NOT_FOUND', 'That access link is not valid.');
  }
  const trimmed = value.trim().toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(trimmed)) {
    throw new AccessRequestError('ACCESS_LINK_NOT_FOUND', 'That access link is not valid.');
  }
  return trimmed;
}

export function clampExpiryDays(value: unknown, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(MAX_EXPIRY_DAYS, Math.max(MIN_EXPIRY_DAYS, Math.trunc(value)));
}

export function expiryFrom(now: Date, days: number): string {
  return new Date(now.getTime() + days * 24 * 60 * 60 * 1000).toISOString();
}

export function isExpired(expiresAt: string, now: Date): boolean {
  const when = Date.parse(expiresAt);
  if (Number.isNaN(when)) return true;
  return when <= now.getTime();
}

/** A decision needs the revision the reviewer was shown. */
export function requireRevision(value: unknown): number {
  const parsed =
    typeof value === 'number' && Number.isFinite(value)
      ? Math.trunc(value)
      : typeof value === 'string' && value.trim() !== ''
        ? Math.trunc(Number(value))
        : Number.NaN;
  if (!Number.isFinite(parsed) || parsed < 1) {
    throw new AccessRequestError(
      'ACCESS_INVALID_REQUEST',
      'This change needs the revision you were shown, so two decisions cannot overwrite each other.',
    );
  }
  return parsed;
}

/** True when the application is in a state a request may be made against. */
export function isRequestableState(status: string): boolean {
  return (REQUESTABLE_APP_STATES as readonly string[]).includes(status);
}
