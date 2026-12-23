/**
 * The embed manager.
 *
 * Every owner-facing method asks the identity port the same question first: can
 * this deployment prove who the caller is? If not, the method refuses with
 * `EMBED_IDENTITY_UNAVAILABLE` **before it reads a row**, so no development
 * header can create, activate or revoke anything. `resolveEmbed` is the one
 * public method, and it answers from the token alone: no owner, no account, no
 * source, nothing but "may this serve, and which origins may frame it".
 */

import {
  EMBED_STATUSES,
  type CreateEmbedInput,
  type EmbedConfiguration,
  type EmbedEvent,
  type EmbedEventKind,
  type EmbedIdentityPort,
  type EmbedProject,
  type EmbedResolution,
  type EmbedStore,
  type SetStatusInput,
  type UpdateEmbedInput,
} from './types.js';
import { embedUrlFor, normaliseEmbedBaseUrl } from './public-url.js';
import { EmbedError } from './errors.js';
import { normaliseOrigins } from './origins.js';
import { embedFrameHeaders } from './csp.js';
import { hashToken, issueToken, looksLikeToken } from './tokens.js';

const UNAVAILABLE_SENTENCE =
  'Embedding needs a trusted account identity, and this deployment has none: a caller is currently ' +
  'identified by a request header, which is not proof that anyone owns an account. The feature is ' +
  'built and closed until real authentication is connected.';

export interface EmbedManagerOptions {
  readonly projects: {
    getProject(projectId: string): Promise<EmbedProject>;
  };
  readonly store: EmbedStore;
  readonly identity: EmbedIdentityPort;
  readonly now?: () => Date;
  readonly newId?: () => string;
  /** Production requires https origins. */
  readonly requireHttps?: boolean;
  /**
   * The absolute public base of the API that serves `/embed/:token`.
   *
   * Null means nobody configured one, and then no snippet is generated at all:
   * a relative `/embed/<token>` is not an external embed, and a guessed host is
   * worse than no snippet.
   */
  readonly publicEmbedBaseUrl?: string | null;
  readonly maxEmbedsPerProject?: number;
  readonly defaultExpiryDays?: number | null;
}

export interface EmbedCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly requireHttps: boolean;
  readonly maxEmbedsPerProject: number;
  readonly maxOrigins: number;
  readonly defaultExpiryDays: number | null;
  /** Whether an absolute public embed host is configured for snippets. */
  readonly publicUrlConfigured: boolean;
  readonly statuses: readonly string[];
}

export interface EmbedView {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly origins: readonly string[];
  readonly status: string;
  readonly revision: number;
  readonly tokenHint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly activatedAt: string | null;
}

export interface CreatedEmbed {
  readonly embed: EmbedView;
  /** Returned once, never stored in plaintext and never written to the audit. */
  readonly token: string;
  /** Absolute https URL on the configured embed host. Never relative. */
  readonly embedUrl: string;
  readonly iframeSnippet: string;
}

export interface EmbedManager {
  capabilities(): Promise<EmbedCapabilities>;
  createEmbed(input: CreateEmbedInput): Promise<CreatedEmbed>;
  listEmbeds(projectId: string, proof: unknown): Promise<readonly EmbedView[]>;
  getEmbed(embedId: string, proof: unknown): Promise<EmbedView>;
  updateEmbed(input: UpdateEmbedInput): Promise<EmbedView>;
  setStatus(input: SetStatusInput): Promise<EmbedView>;
  history(embedId: string, proof: unknown): Promise<readonly EmbedEvent[]>;
  resolveEmbed(token: unknown): Promise<EmbedResolution>;
}

export function viewOf(configuration: EmbedConfiguration): EmbedView {
  return {
    id: configuration.id,
    projectId: configuration.projectId,
    name: configuration.name,
    origins: configuration.origins,
    status: configuration.status,
    revision: configuration.revision,
    tokenHint: configuration.tokenHint,
    createdAt: configuration.createdAt,
    updatedAt: configuration.updatedAt,
    expiresAt: configuration.expiresAt,
    revokedAt: configuration.revokedAt,
    activatedAt: configuration.activatedAt,
  };
}

function nameOf(value: unknown): string {
  if (typeof value !== 'string') {
    throw new EmbedError('EMBED_INVALID_REQUEST', 'Give this embed a name.');
  }
  const name = value.trim();
  if (name.length === 0 || name.length > 80) {
    throw new EmbedError('EMBED_INVALID_REQUEST', 'An embed name must be 1 to 80 characters.');
  }
  return name;
}

function revisionOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new EmbedError(
      'EMBED_INVALID_REQUEST',
      'This change needs the revision you were shown, so two edits cannot overwrite each other.',
    );
  }
  return value;
}

export function createEmbedManager(options: EmbedManagerOptions): EmbedManager {
  const now = options.now ?? (() => new Date());
  const newId = options.newId ?? (() => `emb_${Math.random().toString(36).slice(2, 14)}`);
  const requireHttps = options.requireHttps ?? true;
  const maxEmbeds = options.maxEmbedsPerProject ?? 5;
  const defaultExpiryDays = options.defaultExpiryDays ?? null;
  const originOptions = { requireHttps };

  const stamp = (): string => now().toISOString();

  function eventOf(
    kind: EmbedEventKind,
    configuration: EmbedConfiguration,
    actor: string,
    detail: Readonly<Record<string, unknown>> = {},
  ): EmbedEvent {
    return {
      id: newId(),
      embedId: configuration.id,
      projectId: configuration.projectId,
      kind,
      actor,
      occurredAt: stamp(),
      detail,
    };
  }

  async function identityGate(): Promise<{ enabled: boolean; reason: string | null }> {
    const capabilities = await options.identity.capabilities();
    return { enabled: capabilities.enabled, reason: capabilities.reason };
  }

  async function actor(proof: unknown): Promise<string> {
    const gate = await identityGate();
    if (!gate.enabled) {
      throw new EmbedError('EMBED_IDENTITY_UNAVAILABLE', gate.reason ?? UNAVAILABLE_SENTENCE);
    }
    const caller = await options.identity.resolveCaller(proof);
    if (caller === null) {
      throw new EmbedError('EMBED_ACTOR_UNVERIFIED', 'This account could not be verified.');
    }
    return caller.accountRef;
  }

  /** Owner-only: an embed is an owner decision, not a collaborator one. */
  async function ownedProject(projectId: string, accountRef: string): Promise<EmbedProject> {
    const project = await options.projects.getProject(projectId).catch(() => null);
    if (project === null) {
      // A project that is not this caller's is answered exactly like a missing
      // one, so an id cannot be probed for existence.
      throw new EmbedError('EMBED_NOT_FOUND', 'That application was not found.');
    }
    if (project.ownerRef !== accountRef) {
      throw new EmbedError('EMBED_NOT_FOUND', 'That application was not found.');
    }
    if (project.status !== 'active') {
      throw new EmbedError(
        'EMBED_PROJECT_INELIGIBLE',
        'This application is not active, so it cannot be embedded.',
      );
    }
    return project;
  }

  async function ownedEmbed(embedId: string, accountRef: string): Promise<EmbedConfiguration> {
    const configuration = await options.store.get(embedId);
    if (configuration === null || configuration.ownerRef !== accountRef) {
      throw new EmbedError('EMBED_NOT_FOUND', 'That embed was not found.');
    }
    return configuration;
  }

  function effectiveStatus(configuration: EmbedConfiguration): EmbedConfiguration {
    if (configuration.status === 'revoked' || configuration.status === 'disabled') {
      return configuration;
    }
    if (configuration.expiresAt !== null && configuration.expiresAt <= stamp()) {
      return { ...configuration, status: 'expired' };
    }
    return configuration;
  }

  function expiryFrom(value: unknown): string | null {
    if (value === undefined || value === null) {
      if (defaultExpiryDays === null) return null;
      const date = new Date(now().getTime() + defaultExpiryDays * 86_400_000);
      return date.toISOString();
    }
    if (typeof value !== 'string') {
      throw new EmbedError('EMBED_INVALID_REQUEST', 'An expiry must be an ISO date.');
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime()) || parsed.getTime() <= now().getTime()) {
      throw new EmbedError('EMBED_INVALID_REQUEST', 'An expiry must be a date in the future.');
    }
    return parsed.toISOString();
  }

  function iframeSnippet(embedUrl: string): string {
    return (
      `<iframe src="${embedUrl}" title="Veltravia AI application" ` +
      'width="100%" height="640" style="border:0" loading="lazy" ' +
      'referrerpolicy="no-referrer" sandbox="allow-scripts allow-same-origin"></iframe>'
    );
  }

  async function capabilities(): Promise<EmbedCapabilities> {
    const gate = await identityGate();
    return {
      enabled: gate.enabled,
      reason: gate.enabled ? null : (gate.reason ?? UNAVAILABLE_SENTENCE),
      verification: gate.enabled ? 'trusted' : 'unavailable',
      requireHttps,
      maxEmbedsPerProject: maxEmbeds,
      maxOrigins: 10,
      defaultExpiryDays,
      publicUrlConfigured: publicBase() !== null,
      statuses: EMBED_STATUSES,
    };
  }

  /**
   * The base is resolved once, and a bad or missing value refuses creation
   * outright: no row is written for an embed that could never be framed, and no
   * relative or guessed URL is ever handed back.
   */
  /**
   * Resolved per call, never at construction: a bad value must reach the caller as
   * `EMBED_PUBLIC_URL_UNAVAILABLE` through the normal error path, not crash the
   * process that merely built the manager.
   */
  function publicBase(): string | null {
    try {
      return normaliseEmbedBaseUrl(options.publicEmbedBaseUrl ?? null, { requireHttps });
    } catch {
      return null;
    }
  }

  async function createEmbed(input: CreateEmbedInput): Promise<CreatedEmbed> {
    const accountRef = await actor(input.callerProof);
    const project = await ownedProject(input.projectId, accountRef);
    const name = nameOf(input.name);
    const origins = normaliseOrigins(input.origins, originOptions);
    if (origins.length === 0) {
      throw new EmbedError(
        'EMBED_ORIGINS_REQUIRED',
        'An embed needs at least one approved origin, so no other site can frame it.',
      );
    }
    const existing = await options.store.listForProject(project.id);
    const live = existing.filter((entry) => entry.status !== 'revoked');
    if (live.length >= maxEmbeds) {
      throw new EmbedError(
        'EMBED_INVALID_REQUEST',
        `This application already has ${String(maxEmbeds)} embeds. Revoke one before adding another.`,
      );
    }

    const base = publicBase();
    if (base === null) {
      throw new EmbedError(
        'EMBED_PUBLIC_URL_UNAVAILABLE',
        'No public embed host is configured for this deployment, so no embed URL or iframe ' +
          'snippet can be generated. Deploy the API, then set its public https address ' +
          '(VELTRAVIA_PUBLIC_EMBED_URL or VELTRAVIA_PUBLIC_API_URL) and try again.',
      );
    }

    const issued = issueToken();
    const createdAt = stamp();
    const activate = input.activate === true;
    const configuration: EmbedConfiguration = {
      id: newId(),
      projectId: project.id,
      ownerRef: accountRef,
      name,
      tokenHash: issued.hash,
      tokenHint: issued.hint,
      origins,
      status: activate ? 'active' : 'pending',
      revision: 1,
      createdAt,
      updatedAt: createdAt,
      expiresAt: expiryFrom(input.expiresAt),
      revokedAt: null,
      revokedBy: null,
      activatedAt: activate ? createdAt : null,
    };

    const saved = await options.store.create(
      configuration,
      eventOf('embed.created', configuration, accountRef, {
        origins,
        status: configuration.status,
        // The token and its hash stay out of the audit trail entirely.
      }),
    );
    const token = issued.token;
    return {
      embed: viewOf(saved),
      token,
      embedUrl: embedUrlFor(base, token),
      iframeSnippet: iframeSnippet(embedUrlFor(base, token)),
    };
  }

  async function listEmbeds(projectId: string, proof: unknown): Promise<readonly EmbedView[]> {
    const accountRef = await actor(proof);
    const project = await ownedProject(projectId, accountRef);
    const configurations = await options.store.listForProject(project.id);
    return configurations.map((entry) => viewOf(effectiveStatus(entry)));
  }

  async function getEmbed(embedId: string, proof: unknown): Promise<EmbedView> {
    const accountRef = await actor(proof);
    return viewOf(effectiveStatus(await ownedEmbed(embedId, accountRef)));
  }

  async function updateEmbed(input: UpdateEmbedInput): Promise<EmbedView> {
    const accountRef = await actor(input.callerProof);
    const revision = revisionOf(input.expectedRevision);
    const current = await ownedEmbed(input.embedId, accountRef);
    if (current.status === 'revoked') {
      throw new EmbedError('EMBED_REVOKED', 'This embed was revoked and cannot be changed.');
    }
    const name = input.name === undefined ? current.name : nameOf(input.name);
    const origins =
      input.origins === undefined
        ? current.origins
        : normaliseOrigins(input.origins, originOptions);
    if (origins.length === 0) {
      throw new EmbedError(
        'EMBED_ORIGINS_REQUIRED',
        'An embed needs at least one approved origin.',
      );
    }
    const expiresAt =
      input.expiresAt === undefined ? current.expiresAt : expiryFrom(input.expiresAt);
    const next: EmbedConfiguration = {
      ...current,
      name,
      origins,
      expiresAt,
      revision: current.revision + 1,
      updatedAt: stamp(),
    };
    const saved = await options.store.update(
      next,
      revision,
      eventOf('embed.updated', next, accountRef, {
        origins,
        name,
        originCount: origins.length,
      }),
    );
    return viewOf(effectiveStatus(saved));
  }

  async function setStatus(input: SetStatusInput): Promise<EmbedView> {
    const accountRef = await actor(input.callerProof);
    const revision = revisionOf(input.expectedRevision);
    const current = effectiveStatus(await ownedEmbed(input.embedId, accountRef));
    const at = stamp();

    if (current.status === 'revoked') {
      throw new EmbedError('EMBED_REVOKED', 'This embed was revoked permanently.');
    }
    if (current.status === 'expired' && input.transition !== 'revoke') {
      throw new EmbedError('EMBED_EXPIRED', 'This embed expired. Create a new one instead.');
    }

    let next: EmbedConfiguration;
    let kind: EmbedEventKind;
    switch (input.transition) {
      case 'activate':
        if (current.origins.length === 0) {
          throw new EmbedError(
            'EMBED_ORIGINS_REQUIRED',
            'Add an approved origin before activating.',
          );
        }
        next = {
          ...current,
          status: 'active',
          activatedAt: at,
          updatedAt: at,
          revision: current.revision + 1,
        };
        kind = 'embed.activated';
        break;
      case 'disable':
        next = { ...current, status: 'disabled', updatedAt: at, revision: current.revision + 1 };
        kind = 'embed.disabled';
        break;
      case 'enable':
        next = { ...current, status: 'active', updatedAt: at, revision: current.revision + 1 };
        kind = 'embed.enabled';
        break;
      case 'revoke':
        next = {
          ...current,
          status: 'revoked',
          revokedAt: at,
          revokedBy: accountRef,
          updatedAt: at,
          revision: current.revision + 1,
        };
        kind = 'embed.revoked';
        break;
      default:
        throw new EmbedError(
          'EMBED_TRANSITION_REFUSED',
          'That change is not one this embed accepts.',
        );
    }

    const saved = await options.store.update(
      next,
      revision,
      eventOf(kind, next, accountRef, { from: current.status, to: next.status }),
    );
    return viewOf(saved);
  }

  async function history(embedId: string, proof: unknown): Promise<readonly EmbedEvent[]> {
    const accountRef = await actor(proof);
    const configuration = await ownedEmbed(embedId, accountRef);
    return options.store.history(configuration.id);
  }

  /**
   * The public path. It takes the raw token, hashes it, and answers from the
   * stored row. A token that is unknown, disabled, revoked or expired resolves
   * to a status and **no** ancestors, so the browser is told to frame nothing.
   */
  async function resolveEmbed(token: unknown): Promise<EmbedResolution> {
    const miss = (status: EmbedResolution['status'], reason: string): EmbedResolution => ({
      status,
      projectId: null,
      applicationName: null,
      frameAncestors: null,
      reason,
    });
    if (!looksLikeToken(token)) return miss('not_found', 'That embed link is not valid.');
    const configuration = await options.store.findByTokenHash(hashToken(token));
    if (configuration === null) return miss('not_found', 'That embed link is not valid.');
    const effective = effectiveStatus(configuration);
    if (effective.status === 'revoked') return miss('revoked', 'This embed was revoked.');
    if (effective.status === 'expired') return miss('expired', 'This embed expired.');
    if (effective.status === 'disabled') return miss('disabled', 'This embed is switched off.');
    if (effective.status === 'pending') {
      return miss('pending', 'This embed has not been activated yet.');
    }
    const project = await options.projects.getProject(configuration.projectId).catch(() => null);
    if (project === null || project.status !== 'active') {
      return miss('unavailable', 'That application is not available.');
    }
    const policy = embedFrameHeaders(configuration.origins)['content-security-policy'];
    return {
      status: 'active',
      projectId: configuration.projectId,
      applicationName: project.name,
      frameAncestors: policy,
      reason: null,
    };
  }

  return {
    capabilities,
    createEmbed,
    listEmbeds,
    getEmbed,
    updateEmbed,
    setStatus,
    history,
    resolveEmbed,
  };
}
