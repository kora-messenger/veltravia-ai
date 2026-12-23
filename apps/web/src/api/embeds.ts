/**
 * The embed API surface.
 *
 * Same rule as the rest of this folder: a payload this build cannot read becomes
 * a typed error rather than a half-filled screen. That matters more here than
 * usual, because an embed screen that guessed at status would invite an owner to
 * believe an application is embeddable when it is not.
 */
import { apiRequest } from './client';

export type EmbedStatus = 'pending' | 'active' | 'disabled' | 'revoked' | 'expired' | 'unavailable';

export type EmbedTransition = 'activate' | 'disable' | 'enable' | 'revoke';

export interface EmbedCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly requireHttps: boolean;
  readonly maxEmbedsPerProject: number;
  readonly maxOrigins: number;
  readonly defaultExpiryDays: number | null;
  /** Whether an absolute public embed host is configured; without it no snippet exists. */
  readonly publicUrlConfigured: boolean;
  readonly statuses: readonly string[];
}

export interface EmbedRecord {
  readonly id: string;
  readonly projectId: string;
  readonly name: string;
  readonly origins: readonly string[];
  readonly status: EmbedStatus;
  readonly revision: number;
  readonly tokenHint: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string | null;
  readonly revokedAt: string | null;
  readonly activatedAt: string | null;
}

export interface EmbedEventRecord {
  readonly id: string;
  readonly embedId: string;
  readonly projectId: string;
  readonly kind: string;
  readonly actor: string;
  readonly occurredAt: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface CreatedEmbed {
  readonly embed: EmbedRecord;
  readonly token: string;
  /** Absolute https URL on the configured embed host. Never relative. */
  readonly embedUrl: string;
  readonly iframeSnippet: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function embedOf(value: unknown): EmbedRecord {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.status !== 'string') {
    throw new Error('The embed API returned a configuration this build cannot read.');
  }
  return value as unknown as EmbedRecord;
}

export async function getEmbedCapabilities(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<EmbedCapabilities> {
  const raw = await apiRequest<unknown>('/api/embed/capabilities', options);
  const capabilities = isRecord(raw) ? raw.capabilities : null;
  if (!isRecord(capabilities) || typeof capabilities.enabled !== 'boolean') {
    throw new Error('The embed API returned capabilities this build cannot read.');
  }
  return capabilities as unknown as EmbedCapabilities;
}

export async function listEmbeds(
  projectId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly EmbedRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/projects/${encodeURIComponent(projectId)}/embeds`,
    options,
  );
  const embeds = isRecord(raw) ? raw.embeds : null;
  if (!Array.isArray(embeds)) {
    throw new Error('The embed API returned a list this build cannot read.');
  }
  return embeds.map(embedOf);
}

export async function createEmbed(
  input: {
    projectId: string;
    name: string;
    origins: readonly string[];
    activate: boolean;
  },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<CreatedEmbed> {
  const raw = await apiRequest<unknown>(
    `/api/projects/${encodeURIComponent(input.projectId)}/embeds`,
    {
      ...options,
      method: 'POST',
      body: {
        name: input.name,
        origins: [...input.origins],
        activate: input.activate,
      },
    },
  );
  if (!isRecord(raw) || typeof raw.token !== 'string' || typeof raw.iframeSnippet !== 'string') {
    throw new Error('The embed API returned a configuration this build cannot read.');
  }
  const embedUrl = raw.embedUrl;
  // A relative or missing URL is refused here rather than copied into somebody's
  // page: a relative iframe source resolves against the parent's origin.
  if (typeof embedUrl !== 'string' || !/^https?:\/\//.test(embedUrl)) {
    throw new Error('The embed API did not return an absolute embed URL.');
  }
  return {
    embed: embedOf(raw.embed),
    token: raw.token,
    embedUrl,
    iframeSnippet: raw.iframeSnippet,
  };
}

export async function setEmbedTransition(
  input: { embedId: string; revision: number; transition: EmbedTransition },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<EmbedRecord> {
  const raw = await apiRequest<unknown>(
    `/api/embeds/${encodeURIComponent(input.embedId)}/${input.transition}`,
    { ...options, method: 'POST', body: { revision: input.revision } },
  );
  return embedOf(isRecord(raw) ? raw.embed : null);
}

export async function getEmbedHistory(
  embedId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly EmbedEventRecord[]> {
  const raw = await apiRequest<unknown>(
    `/api/embeds/${encodeURIComponent(embedId)}/history`,
    options,
  );
  const events = isRecord(raw) ? raw.events : null;
  if (!Array.isArray(events)) {
    throw new Error('The embed API returned a history this build cannot read.');
  }
  return events as unknown as readonly EmbedEventRecord[];
}
