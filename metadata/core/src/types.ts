/**
 * What an application knows about itself.
 *
 * Two ideas live here and they are deliberately separate:
 *
 *  - the METADATA document: name, descriptions, category, tags, visibility and
 *    whatever a future step adds. Text a person typed, and nothing else.
 *  - the BRANDING: the two colours and the two pictures. Everything that makes
 *    an application look like itself, and the only part a copy may inherit.
 *
 * The split is not cosmetic. A remix may take the colours and the category,
 * because those are the template author's design decision. It may NOT take the
 * icon file id, because that id names a file another owner uploaded, and a
 * reference to it would be a file reference the new owner never earned.
 */

/** The closed category list. A free-text category cannot be filtered or shown
 *  consistently, so the list is the list. `other` is the honest default. */
export const APP_CATEGORIES = [
  'web-app',
  'mobile-app',
  'backend-api',
  'dashboard',
  'store',
  'content',
  'automation',
  'tool',
  'other',
] as const;

export type AppCategory = (typeof APP_CATEGORIES)[number];

/**
 * Visibility uses the values the platform already supports (templates carry the
 * same three words). `official` is not offered here: a user application cannot
 * declare itself official, and a field that accepts the value invites a lie.
 */
export const APP_VISIBILITIES = ['private', 'public'] as const;

export type AppVisibility = (typeof APP_VISIBILITIES)[number];

/** An uploaded picture, referenced by the file the file service already owns. */
export interface BrandAsset {
  readonly fileId: string;
  /** Detected content type, recorded at upload so a view never has to guess. */
  readonly contentType: string;
  readonly bytes: number;
  readonly uploadedAt: string;
}

export interface AppBranding {
  /** `#RRGGBB`, always six digits, always uppercase. */
  readonly brandColor: string;
  readonly accentColor: string;
  readonly icon: BrandAsset | null;
  readonly cover: BrandAsset | null;
}

/** The document as it is stored and as it is read back. Every field present. */
export interface AppMetadata {
  readonly name: string;
  readonly shortDescription: string;
  readonly fullDescription: string;
  readonly category: AppCategory;
  readonly tags: readonly string[];
  readonly visibility: AppVisibility;
  /** Free-form, bounded, and never rendered as markup. */
  readonly custom: Readonly<Record<string, string>>;
  readonly branding: AppBranding;
  /** ISO timestamp of the last metadata write; null until the first one. */
  readonly updatedAt: string | null;
  /** Who wrote it. A display string the caller supplied, never an authority. */
  readonly updatedBy: string | null;
}

/**
 * A patch. Absent means "leave it", `null` means "clear it", which is why every
 * field is optional AND nullable: the difference between the two is the whole
 * point of a reset.
 */
export interface AppMetadataPatch {
  readonly name?: string;
  readonly shortDescription?: string;
  readonly fullDescription?: string;
  readonly category?: AppCategory;
  readonly tags?: readonly string[];
  readonly visibility?: AppVisibility;
  readonly custom?: Readonly<Record<string, string>>;
  readonly brandColor?: string;
  readonly accentColor?: string;
  readonly icon?: BrandAsset | null;
  readonly cover?: BrandAsset | null;
}

/** The parts of branding a copy may take with it. Assets are absent by design. */
export interface InheritableBranding {
  readonly brandColor: string;
  readonly accentColor: string;
  readonly category: AppCategory;
  readonly tags: readonly string[];
}

export type AppMetadataErrorCode =
  | 'METADATA_INVALID_REQUEST'
  | 'METADATA_FIELD_INVALID'
  | 'METADATA_UNSAFE_CONTENT'
  | 'METADATA_LIMIT_EXCEEDED'
  | 'METADATA_REVISION_CONFLICT'
  | 'METADATA_ASSET_INVALID'
  | 'METADATA_ASSET_TOO_LARGE'
  | 'METADATA_ASSET_NOT_FOUND';

export interface MetadataActor {
  /** The owner ref resolved from the request. Authorization, not decoration. */
  readonly ownerRef: string;
  /** A name for the audit trail. Never used to decide anything. */
  readonly displayName?: string | null;
}

export type MetadataEventAction =
  | 'metadata.updated'
  | 'metadata.branding_reset'
  | 'metadata.icon_set'
  | 'metadata.icon_cleared'
  | 'metadata.cover_set'
  | 'metadata.cover_cleared';

/** One audit row. Field NAMES only: the values are the owner's words. */
export interface MetadataEvent {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly action: MetadataEventAction;
  readonly revision: number;
  readonly changedFields: readonly string[];
  readonly actor: string | null;
  readonly occurredAt: string;
}
