/**
 * The frame security headers, decided in one place.
 *
 * The rule the whole feature rests on: a browser decides whether a page may be
 * framed, from a policy the **server** wrote from the **stored** allowlist. The
 * `Origin` and `Referer` headers a parent sends are evidence, never proof, so
 * nothing here reads them.
 */

import { frameAncestorsDirective } from './origins.js';

export interface FrameHeaders {
  readonly 'content-security-policy': string;
  readonly 'x-frame-options'?: string;
}

/**
 * For an ordinary page: refuse framing outright. This mirrors the global
 * baseline, and exists so a caller cannot accidentally publish an embed
 * document with the wrong policy.
 */
export function refusedFramingHeaders(): FrameHeaders {
  return {
    'content-security-policy': "frame-ancestors 'none'",
    'x-frame-options': 'DENY',
  };
}

/**
 * For an embed document: allow exactly the stored origins.
 *
 * `X-Frame-Options` is deliberately **absent**. It has no way to express a list
 * (ALLOW-FROM is ignored by modern browsers), and sending DENY alongside a
 * permissive CSP would block the very embed being served. One mechanism, one
 * answer.
 */
export function embedFrameHeaders(origins: readonly string[]): FrameHeaders {
  return {
    'content-security-policy': [
      frameAncestorsDirective(origins),
      "default-src 'none'",
      "style-src 'unsafe-inline'",
      'img-src data:',
      "base-uri 'none'",
      "form-action 'none'",
    ].join('; '),
  };
}
