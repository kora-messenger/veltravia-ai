/**
 * Redaction, in one place.
 *
 * A workflow stores what an action returned, and an action is written by us but
 * reads data we did not write. So every output and every error message passes
 * through here before it is persisted or logged: keys that name a credential lose
 * their value, and a string that looks like a credential is replaced entirely.
 *
 * The rule is deliberately blunt. Losing a field an owner wanted to see is a small
 * annoyance; writing a live key into an audit table is not recoverable.
 */
import { containsSecretShaped } from '@veltravia/orchestration-core';

const SENSITIVE_KEY =
  /(pass(word|wd|phrase)?|secret|token|api[_-]?key|private[_-]?key|credential|authorization|cookie|session[_-]?id|signature)/i;

export const REDACTED = '[redacted]';

/** Deep copy with credential-shaped keys and values replaced. */
export function redact(value: unknown, depth = 0): unknown {
  if (depth > 6) return REDACTED;
  if (typeof value === 'string') {
    return containsSecretShaped(value) ? REDACTED : value.slice(0, 2_000);
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) return value;
  if (Array.isArray(value)) return value.slice(0, 100).map((entry) => redact(entry, depth + 1));
  if (typeof value === 'object') {
    const source = value as Record<string, unknown>;
    const output: Record<string, unknown> = {};
    for (const key of Object.keys(source).slice(0, 100)) {
      output[key] = SENSITIVE_KEY.test(key) ? REDACTED : redact(source[key], depth + 1);
    }
    return output;
  }
  return REDACTED;
}

/** A redacted, bounded record, safe to store as a run output. */
export function redactedRecord(value: unknown): Record<string, unknown> {
  const redacted = redact(value);
  return typeof redacted === 'object' && redacted !== null && !Array.isArray(redacted)
    ? (redacted as Record<string, unknown>)
    : { value: redacted };
}

/** A single redacted sentence, safe to store as an error message. */
export function redactedMessage(error: unknown): string {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : 'The step failed.';
  const text = containsSecretShaped(raw)
    ? 'The step failed, and its message was withheld because it looked like it contained a credential.'
    : raw;
  return text.replace(/\s+/g, ' ').trim().slice(0, 500);
}

/**
 * A key-shaped assignment (`token=...`, `password: ...`) is a credential even when
 * the value itself is not a recognised vendor prefix, so it is caught here rather
 * than trusted to the vendor pattern list.
 */
const SECRET_ASSIGNMENT =
  /(?:pass(?:word|wd|phrase)?|secret|token|api[_-]?key|private[_-]?key|credential|authorization)\s*[:=]\s*\S{6,}/i;

/** True when a value an owner typed looks like a credential. */
export function looksLikeSecret(text: string): boolean {
  return containsSecretShaped(text) || SECRET_ASSIGNMENT.test(text);
}
