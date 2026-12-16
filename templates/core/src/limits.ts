/**
 * Bounds on every operation that touches a manifest.
 *
 * A template is a copy of somebody's application, so the resource question is
 * asked in both directions: a caller must not be able to exhaust the server by
 * publishing a huge template, and must not be able to exhaust it by asking for a
 * huge copy. The same numbers are enforced when a manifest is BUILT and again
 * when it is USED, because a stored manifest could predate a tightened limit.
 */
export const TEMPLATE_LIMITS = {
  /** Files in one manifest. */
  maxFiles: 400,
  /** Bytes in one file. */
  maxFileBytes: 262_144,
  /** Bytes across the whole manifest. */
  maxTotalBytes: 4 * 1024 * 1024,
  /** Path segments, so a 4000-segment path cannot be used to slow a walk down. */
  maxPathSegments: 32,
  /** Characters in a path. */
  maxPathLength: 512,
  /** Tags on a template. */
  maxTags: 12,
  /** Characters in one tag. */
  maxTagLength: 32,
  /** Characters in a name and a description. */
  maxNameLength: 120,
  maxDescriptionLength: 2_000,
  /** Revisions kept per template. Older ones are refused, not silently dropped. */
  maxRevisions: 50,
  /** Templates returned by one listing page. */
  maxPageSize: 60,
  defaultPageSize: 24,
  /** Applications that may be created from templates in one day, per account.
   *  A copy is cheap but not free, and an unbounded loop of them is an attack. */
  maxDailyCopies: 50,
} as const;

/**
 * Paths never copied into a manifest, whatever the application holds.
 *
 * Two different reasons live in this list and both matter:
 *  - credential and local-state files (`.env`, keys, npm tokens) must never leave
 *    the account that owns them;
 *  - build output and dependencies are regenerable, so copying them would bloat a
 *    template with content that is wrong for the new application anyway.
 */
export const EXCLUDED_PATHS: readonly { readonly pattern: RegExp; readonly reason: string }[] = [
  { pattern: /(^|\/)\.env(\.|$)/i, reason: 'environment file (credentials)' },
  { pattern: /(^|\/)\.env$/i, reason: 'environment file (credentials)' },
  { pattern: /\.(pem|key|p12|pfx|jks|keystore)$/i, reason: 'key material' },
  { pattern: /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.|$)/i, reason: 'private key' },
  { pattern: /(^|\/)\.npmrc$/i, reason: 'package registry token' },
  { pattern: /(^|\/)\.netrc$/i, reason: 'stored credentials' },
  { pattern: /(^|\/)\.git(\/|$)/i, reason: 'version-control internals' },
  { pattern: /(^|\/)node_modules(\/|$)/i, reason: 'dependencies (regenerated)' },
  {
    pattern: /(^|\/)(dist|build|out|coverage|\.next|\.turbo)(\/|$)/i,
    reason: 'build output (regenerated)',
  },
  { pattern: /(^|\/)(secrets?|credentials?)(\.|\/|$)/i, reason: 'credential file' },
  { pattern: /\.(log|sqlite|db|dump|sql\.gz)$/i, reason: 'local data or logs' },
  { pattern: /(^|\/)\.DS_Store$/i, reason: 'editor metadata' },
];

/** True when a path may not be copied, with the reason for the skip list. */
export function exclusionReason(path: string): string | null {
  for (const rule of EXCLUDED_PATHS) {
    if (rule.pattern.test(path)) return rule.reason;
  }
  return null;
}
