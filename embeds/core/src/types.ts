/**
 * Secure app embedding: the shapes.
 *
 * Three ideas, kept apart on purpose:
 *
 *  - A **configuration** is an owner's decision to let named parent websites
 *    frame one application. It holds no secret.
 *  - A **token** is the credential that names a configuration in a URL. Only its
 *    SHA-256 hash is stored, and the raw value is shown once, at creation.
 *  - A **resolution** is the answer the public embed route needs: whether this
 *    token may serve anything right now, and exactly which origins the browser
 *    should allow to frame it. It never carries owner data, source, or settings.
 */

export const EMBED_STATUSES = [
  'pending',
  'active',
  'disabled',
  'revoked',
  'expired',
  'unavailable',
] as const;

export type EmbedStatus = (typeof EMBED_STATUSES)[number];

/** Statuses an owner can ask for; `expired` and `unavailable` are derived. */
export const EMBED_TRANSITIONS = ['activate', 'disable', 'enable', 'revoke'] as const;
export type EmbedTransition = (typeof EMBED_TRANSITIONS)[number];

export interface EmbedConfiguration {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly tokenHash: string;
  /** Token prefix, kept so an owner can recognise a token without holding it. */
  readonly tokenHint: string;
  readonly origins: readonly string[];
  readonly status: EmbedStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly revokedBy: string | null;
  readonly activatedAt: string | null;
}

export const EMBED_EVENT_KINDS = [
  'embed.created',
  'embed.updated',
  'embed.activated',
  'embed.disabled',
  'embed.enabled',
  'embed.revoked',
  'embed.refused',
] as const;

export type EmbedEventKind = (typeof EMBED_EVENT_KINDS)[number];

export interface EmbedEvent {
  readonly id: string;
  readonly embedId: string;
  readonly projectId: string;
  readonly kind: EmbedEventKind;
  readonly actor: string;
  readonly occurredAt: string;
  /** Never carries a token, a token hash, source, or account data. */
  readonly detail: Readonly<Record<string, unknown>>;
}

/** What the public embed route is allowed to know. */
export interface EmbedResolution {
  readonly status: EmbedStatus | 'not_found';
  readonly projectId: string | null;
  readonly applicationName: string | null;
  readonly frameAncestors: string | null;
  readonly reason: string | null;
}

export interface EmbedProject {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly status: string;
  readonly revision: number;
}

export interface EmbedIdentityPort {
  /** Whether this deployment can prove who a caller is. */
  capabilities(): Promise<{
    readonly enabled: boolean;
    readonly reason: string | null;
    readonly verification: 'unavailable' | 'trusted';
  }>;
  resolveCaller(proof: unknown): Promise<{ readonly accountRef: string } | null>;
}

export interface CreateEmbedInput {
  readonly callerProof: unknown;
  readonly projectId: string;
  readonly name: string;
  readonly origins: readonly string[];
  readonly expiresAt?: string | null;
  /** Activate in the same step; still requires a valid origin list. */
  readonly activate?: boolean;
}

export interface UpdateEmbedInput {
  readonly callerProof: unknown;
  readonly embedId: string;
  readonly expectedRevision: number;
  readonly name?: string;
  readonly origins?: readonly string[];
  readonly expiresAt?: string | null;
}

export interface SetStatusInput {
  readonly callerProof: unknown;
  readonly embedId: string;
  readonly expectedRevision: number;
  readonly transition: EmbedTransition;
}

export interface EmbedStore {
  create(configuration: EmbedConfiguration, event: EmbedEvent): Promise<EmbedConfiguration>;
  get(embedId: string): Promise<EmbedConfiguration | null>;
  findByTokenHash(tokenHash: string): Promise<EmbedConfiguration | null>;
  listForProject(projectId: string): Promise<readonly EmbedConfiguration[]>;
  update(
    configuration: EmbedConfiguration,
    expectedRevision: number,
    event: EmbedEvent,
  ): Promise<EmbedConfiguration>;
  appendEvent(event: EmbedEvent): Promise<void>;
  history(embedId: string): Promise<readonly EmbedEvent[]>;
}
