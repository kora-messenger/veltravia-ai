/**
 * Parent-origin validation.
 *
 * Every rule here exists because the obvious version of it is exploitable:
 *
 *  - **Exact match, never a suffix.** `https://example.com` must not authorise
 *    `https://evil-example.com`, and comparing `hostname.endsWith('example.com')`
 *    does exactly that. So the value is normalised to an origin string and
 *    compared for equality, nothing else.
 *  - **No implicit subdomains.** `https://sub.example.com` is a different origin
 *    and has to be listed on its own.
 *  - **Scheme and port are part of the identity.** `http://example.com` and
 *    `https://example.com:8443` are not `https://example.com`.
 *  - **Origins only.** A path, query, fragment or embedded credential means the
 *    caller misunderstands the field, and guessing which part they meant is how
 *    a path-scoped allowance becomes a site-wide one.
 */

import { EmbedError } from './errors.js';

export interface OriginOptions {
  /** Production requires HTTPS; a development deployment may allow HTTP. */
  readonly requireHttps: boolean;
}

export function normaliseOrigin(value: unknown, options: OriginOptions): string {
  if (typeof value !== 'string') {
    throw new EmbedError(
      'EMBED_ORIGIN_INVALID',
      'An allowed origin must be a URL such as https://example.com.',
    );
  }
  const raw = value.trim();
  if (raw === '') {
    throw new EmbedError('EMBED_ORIGIN_INVALID', 'An allowed origin cannot be empty.');
  }
  if (raw.includes('*')) {
    throw new EmbedError(
      'EMBED_ORIGIN_WILDCARD',
      'Wildcards are not allowed. List each exact origin, such as https://example.com.',
    );
  }
  if (raw.includes('?') || raw.includes('#')) {
    throw new EmbedError(
      'EMBED_ORIGIN_PATH',
      'Give the origin only, without a query or a fragment.',
    );
  }
  if (/^[a-z][a-z0-9+.-]*:\/\/[^/]*@/i.test(raw) || raw.includes('@')) {
    throw new EmbedError(
      'EMBED_ORIGIN_CREDENTIALS',
      'An origin cannot carry a username or password.',
    );
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new EmbedError(
      'EMBED_ORIGIN_INVALID',
      'That is not a valid origin. Use https://example.com.',
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new EmbedError('EMBED_ORIGIN_SCHEME', 'Only http and https origins can be allowed.');
  }
  if (options.requireHttps && parsed.protocol !== 'https:') {
    throw new EmbedError(
      'EMBED_ORIGIN_INSECURE',
      'This deployment requires https origins. An http origin would let the embed be read on the network.',
    );
  }
  if (parsed.pathname !== '/' || parsed.search !== '' || parsed.hash !== '') {
    throw new EmbedError(
      'EMBED_ORIGIN_PATH',
      'Give the origin only, without a path, query or fragment.',
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new EmbedError(
      'EMBED_ORIGIN_CREDENTIALS',
      'An origin cannot carry a username or password.',
    );
  }
  const host = parsed.hostname;
  if (host === '' || host.startsWith('.') || host.endsWith('.') || host.includes('..')) {
    throw new EmbedError('EMBED_ORIGIN_INVALID', 'That hostname is not valid.');
  }
  // `localhost` is a development convenience, and only when this deployment is
  // not requiring https: a production allowlist has no business naming it.
  if (!host.includes('.') && !(host === 'localhost' && !options.requireHttps)) {
    throw new EmbedError(
      'EMBED_ORIGIN_INVALID',
      'A hostname needs a dot, such as https://example.com.',
    );
  }

  // `URL.origin` lowercases the host and drops a default port, which is exactly
  // the normalisation the comparison needs.
  return parsed.origin;
}

/** Normalise a list, refuse duplicates, and keep the owner's order. */
export function normaliseOrigins(values: unknown, options: OriginOptions): string[] {
  if (!Array.isArray(values)) {
    throw new EmbedError(
      'EMBED_ORIGIN_INVALID',
      'Give the allowed origins as a list, such as ["https://example.com"].',
    );
  }
  if (values.length > 10) {
    throw new EmbedError('EMBED_ORIGIN_LIMIT', 'An embed can allow at most 10 origins.');
  }
  const seen = new Set<string>();
  const origins: string[] = [];
  for (const value of values) {
    const origin = normaliseOrigin(value, options);
    if (seen.has(origin)) continue;
    seen.add(origin);
    origins.push(origin);
  }
  return origins;
}

/**
 * The exact-origin comparison. It is deliberately an equality test on the
 * normalised origin, so nothing about it can match a suffix.
 */
export function originAllowed(approved: readonly string[], candidate: string): boolean {
  return approved.some((origin) => origin === candidate);
}

/**
 * The browser-enforced ancestor list. It is built only from validated origins,
 * never from a request header, and never contains a wildcard.
 */
export function frameAncestorsDirective(origins: readonly string[]): string {
  if (origins.length === 0) return "frame-ancestors 'none'";
  for (const origin of origins) {
    if (origin.includes('*') || origin === 'null') {
      throw new EmbedError(
        'EMBED_ORIGIN_WILDCARD',
        'A frame-ancestors list cannot contain a wildcard.',
      );
    }
  }
  return `frame-ancestors ${origins.join(' ')}`;
}
