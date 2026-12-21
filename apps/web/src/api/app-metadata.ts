/**
 * The metadata API surface, and the safe UI model built from it.
 *
 * The same rule as the rest of this folder: a payload that does not look like
 * the thing this build understands becomes a typed error, not a half-filled
 * form. A settings screen showing a name it could not read would invite the
 * owner to "fix" a field that was never broken.
 */
import { apiRequest } from './client';

export type AppCategory =
  | 'web-app'
  | 'mobile-app'
  | 'backend-api'
  | 'dashboard'
  | 'store'
  | 'content'
  | 'automation'
  | 'tool'
  | 'other';

export type AppVisibility = 'private' | 'public';

export const APP_CATEGORY_OPTIONS: readonly { value: AppCategory; label: string }[] = [
  { value: 'web-app', label: 'Web app' },
  { value: 'mobile-app', label: 'Mobile app' },
  { value: 'backend-api', label: 'Backend API' },
  { value: 'dashboard', label: 'Dashboard' },
  { value: 'store', label: 'Store' },
  { value: 'content', label: 'Content' },
  { value: 'automation', label: 'Automation' },
  { value: 'tool', label: 'Tool' },
  { value: 'other', label: 'Other' },
];

export interface BrandAssetView {
  readonly fileId: string;
  readonly contentType: string;
  readonly bytes: number;
  readonly uploadedAt: string;
}

export interface AppMetadataView {
  readonly projectId: string;
  readonly revision: number;
  readonly updatedAt: string;
  readonly name: string;
  readonly shortDescription: string;
  readonly fullDescription: string;
  readonly category: AppCategory;
  readonly tags: readonly string[];
  readonly visibility: AppVisibility;
  readonly custom: Readonly<Record<string, string>>;
  readonly brandColor: string;
  readonly accentColor: string;
  readonly icon: BrandAssetView | null;
  readonly cover: BrandAssetView | null;
  /** Owner-authorized routes. Null when there is no picture. */
  readonly iconUrl: string | null;
  readonly coverUrl: string | null;
}

export interface AppMetadataPatch {
  readonly name?: string;
  readonly shortDescription?: string;
  readonly fullDescription?: string;
  readonly category?: AppCategory;
  readonly tags?: readonly string[];
  readonly visibility?: AppVisibility;
  readonly brandColor?: string;
  readonly accentColor?: string;
}

const CATEGORIES: readonly AppCategory[] = APP_CATEGORY_OPTIONS.map((option) => option.value);

function toAsset(raw: unknown): BrandAssetView | null {
  if (raw === null || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.fileId !== 'string' || typeof record.contentType !== 'string') return null;
  if (typeof record.bytes !== 'number' || typeof record.uploadedAt !== 'string') return null;
  return {
    fileId: record.fileId,
    contentType: record.contentType,
    bytes: record.bytes,
    uploadedAt: record.uploadedAt,
  };
}

function text(raw: unknown): string {
  return typeof raw === 'string' ? raw : '';
}

export function toAppMetadataView(raw: unknown): AppMetadataView {
  if (raw === null || typeof raw !== 'object') throw new Error('Invalid metadata payload');
  const record = raw as Record<string, unknown>;
  const metadata = record.metadata;
  if (metadata === null || typeof metadata !== 'object')
    throw new Error('Invalid metadata payload');
  const doc = metadata as Record<string, unknown>;
  const branding =
    doc.branding !== null && typeof doc.branding === 'object'
      ? (doc.branding as Record<string, unknown>)
      : {};
  const assets =
    record.assets !== null && typeof record.assets === 'object'
      ? (record.assets as Record<string, unknown>)
      : {};
  const category = doc.category;
  if (!CATEGORIES.includes(category as AppCategory)) throw new Error('Invalid metadata payload');
  const visibility = doc.visibility === 'public' ? 'public' : 'private';
  if (typeof record.projectId !== 'string') throw new Error('Invalid metadata payload');
  if (typeof record.revision !== 'number') throw new Error('Invalid metadata payload');

  const tags = Array.isArray(doc.tags)
    ? doc.tags.filter((tag): tag is string => typeof tag === 'string')
    : [];
  const custom: Record<string, string> = {};
  if (doc.custom !== null && typeof doc.custom === 'object' && !Array.isArray(doc.custom)) {
    for (const [key, value] of Object.entries(doc.custom as Record<string, unknown>)) {
      if (typeof value === 'string') custom[key] = value;
    }
  }

  return {
    projectId: record.projectId,
    revision: record.revision,
    updatedAt: text(record.updatedAt),
    name: text(doc.name),
    shortDescription: text(doc.shortDescription),
    fullDescription: text(doc.fullDescription),
    category: category as AppCategory,
    tags,
    visibility,
    custom,
    brandColor: text(branding.brandColor) || '#3950E6',
    accentColor: text(branding.accentColor) || '#FF773C',
    icon: toAsset(branding.icon),
    cover: toAsset(branding.cover),
    iconUrl: typeof assets.iconUrl === 'string' ? assets.iconUrl : null,
    coverUrl: typeof assets.coverUrl === 'string' ? assets.coverUrl : null,
  };
}

const base = (projectId: string): string =>
  `/api/projects/${encodeURIComponent(projectId)}/metadata`;

export async function getAppMetadata(projectId: string): Promise<AppMetadataView> {
  return toAppMetadataView(await apiRequest<unknown>(base(projectId)));
}

export async function updateAppMetadata(
  projectId: string,
  patch: AppMetadataPatch,
  expectedRevision: number,
): Promise<AppMetadataView> {
  const payload = await apiRequest<unknown>(base(projectId), {
    method: 'PATCH',
    body: { ...patch, expectedRevision },
  });
  return toAppMetadataView(payload);
}

/** Uploads a picture. Base64 in, a reference out: the bytes never come back. */
export async function uploadBrandAsset(
  projectId: string,
  kind: 'icon' | 'cover',
  file: File,
  expectedRevision: number,
): Promise<AppMetadataView> {
  const contentBase64 = await readAsBase64(file);
  const payload = await apiRequest<unknown>(`${base(projectId)}/${kind}`, {
    method: 'POST',
    body: {
      filename: file.name,
      mimeType: file.type,
      contentBase64,
      expectedRevision,
    },
  });
  return toAppMetadataView(payload);
}

export async function clearBrandAsset(
  projectId: string,
  kind: 'icon' | 'cover',
  expectedRevision: number,
): Promise<AppMetadataView> {
  const payload = await apiRequest<unknown>(`${base(projectId)}/${kind}`, {
    method: 'DELETE',
    body: { expectedRevision },
  });
  return toAppMetadataView(payload);
}

export async function resetBranding(
  projectId: string,
  expectedRevision: number,
): Promise<AppMetadataView> {
  const payload = await apiRequest<unknown>(`${base(projectId)}/reset-branding`, {
    method: 'POST',
    body: { expectedRevision },
  });
  return toAppMetadataView(payload);
}

function readAsBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('The image could not be read.'));
    reader.onload = () => {
      const result = reader.result;
      if (typeof result !== 'string') {
        reject(new Error('The image could not be read.'));
        return;
      }
      const comma = result.indexOf(',');
      resolve(comma === -1 ? result : result.slice(comma + 1));
    };
    reader.readAsDataURL(file);
  });
}
