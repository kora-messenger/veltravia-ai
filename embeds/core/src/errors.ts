/** The refusal vocabulary. Each code maps to one HTTP status in the routes. */
export type EmbedErrorCode =
  | 'EMBED_INVALID_REQUEST'
  | 'EMBED_ACTOR_UNVERIFIED'
  | 'EMBED_IDENTITY_UNAVAILABLE'
  | 'EMBED_FORBIDDEN'
  | 'EMBED_NOT_FOUND'
  | 'EMBED_REVISION_CONFLICT'
  | 'EMBED_ORIGIN_INVALID'
  | 'EMBED_ORIGIN_SCHEME'
  | 'EMBED_ORIGIN_INSECURE'
  | 'EMBED_ORIGIN_WILDCARD'
  | 'EMBED_ORIGIN_CREDENTIALS'
  | 'EMBED_ORIGIN_PATH'
  | 'EMBED_ORIGIN_LIMIT'
  | 'EMBED_ORIGINS_REQUIRED'
  | 'EMBED_TRANSITION_REFUSED'
  | 'EMBED_REVOKED'
  | 'EMBED_EXPIRED'
  | 'EMBED_PROJECT_INELIGIBLE'
  | 'EMBED_RATE_LIMITED'
  | 'EMBED_PUBLIC_URL_UNAVAILABLE';

export class EmbedError extends Error {
  constructor(
    readonly code: EmbedErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'EmbedError';
  }

  toJSON(): { code: EmbedErrorCode; message: string } {
    return { code: this.code, message: this.message };
  }
}
