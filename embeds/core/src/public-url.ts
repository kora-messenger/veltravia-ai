/**
 * The absolute public base of the API that serves `/embed/:token`.
 *
 * Two mistakes are worse than having no snippet at all, and this module exists to
 * make both impossible:
 *
 * 1. **A relative source.** `/embed/<token>` pasted into somebody else's page
 *    resolves against *their* origin, so the iframe either 404s or points at a
 *    host that is not ours. A relative value is never an external embed.
 * 2. **A guessed host.** Assuming `veltraviaai.com` because it is the domain in
 *    the README would produce a snippet that looks authoritative and frames
 *    nothing. The host is configuration, or it is absent.
 *
 * So this returns a normalised absolute origin (optionally with a path prefix) or
 * it returns `null`, and the caller must fail with `EMBED_PUBLIC_URL_UNAVAILABLE`
 * rather than invent a URL.
 */
import { EmbedError } from './errors.js';

/** Loopback is the only place an unencrypted embed base is tolerable. */
function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname === '127.0.0.1' ||
    hostname === '[::1]' ||
    hostname === '::1'
  );
}

/**
 * @param value raw configuration, as read from the environment
 * @returns the absolute base with no trailing slash, or `null` when unset
 * @throws EmbedError `EMBED_PUBLIC_URL_UNAVAILABLE` when the value cannot be used
 */
export function normaliseEmbedBaseUrl(
  value: string | null | undefined,
  options: { readonly requireHttps?: boolean } = {},
): string | null {
  if (value === null || value === undefined) return null;
  const raw = value.trim();
  if (raw === '') return null;

  const unavailable = (detail: string): never => {
    throw new EmbedError(
      'EMBED_PUBLIC_URL_UNAVAILABLE',
      `No usable public embed host is configured: ${detail}. Deploy the API and set its public https address first.`,
    );
  };

  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return unavailable('the configured value is not an absolute URL');
  }

  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return unavailable('only http and https are usable for an embed host');
  }
  if (url.protocol === 'http:' && (options.requireHttps === true || !isLoopback(url.hostname))) {
    return unavailable('the embed host must be https');
  }
  if (url.username !== '' || url.password !== '') {
    return unavailable('the embed host must not carry credentials');
  }
  if (url.search !== '' || url.hash !== '') {
    return unavailable('the embed host must not carry a query or a fragment');
  }
  if (url.hostname === '' || url.hostname.includes('*')) {
    return unavailable('the embed host must name one real host');
  }

  const path = url.pathname.replace(/\/+$/, '');
  return `${url.protocol}//${url.host}${path}`;
}

/** The absolute embed URL. The token is the only variable part. */
export function embedUrlFor(base: string, token: string): string {
  if (!base.startsWith('https://') && !base.startsWith('http://')) {
    throw new EmbedError(
      'EMBED_PUBLIC_URL_UNAVAILABLE',
      'No usable public embed host is configured, so no embed URL can be generated.',
    );
  }
  return `${base}/embed/${token}`;
}
