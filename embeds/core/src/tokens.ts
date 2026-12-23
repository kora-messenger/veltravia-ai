/**
 * Embed credentials.
 *
 * A token is 32 random bytes from the platform CSPRNG, encoded base64url. That is
 * 256 bits: not guessable, not enumerable, and not derived from anything an owner
 * could change. The database keeps only its SHA-256 hash, so a leaked dump does
 * not yield working embed URLs, and the raw value is returned exactly once, at
 * creation.
 *
 * SHA-256 without a salt is right here (and not for passwords): the input is
 * already high-entropy random, so there is nothing to brute-force, and an
 * unsalted digest is what allows a lookup by hash on every request.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

const TOKEN_BYTES = 32;

export interface IssuedToken {
  readonly token: string;
  readonly hash: string;
  /** First characters, for an owner to tell two tokens apart. Not a secret. */
  readonly hint: string;
}

export function issueToken(): IssuedToken {
  const token = randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, hash: hashToken(token), hint: `${token.slice(0, 6)}…` };
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex');
}

/** Length and shape gate, before any lookup happens. */
export function looksLikeToken(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
}

/** Constant-time comparison, for callers holding both values. */
export function tokensMatch(left: string, right: string): boolean {
  const a = Buffer.from(hashToken(left), 'hex');
  const b = Buffer.from(hashToken(right), 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}
