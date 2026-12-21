/**
 * The bounds, in one place.
 *
 * Every number here is a refusal waiting to happen, and each one has a reason
 * beyond "a limit": a name that fits a card, a description that fits a details
 * page, a tag list short enough to read, a picture small enough to serve from
 * the same process that serves the API.
 */

export const METADATA_LIMITS = {
  /** Long enough for a real product name, short enough for a 300dp card. */
  nameMax: 80,
  nameMin: 1,
  shortDescriptionMax: 160,
  fullDescriptionMax: 4000,
  tagsMax: 8,
  tagMax: 24,
  customKeysMax: 8,
  customKeyMax: 32,
  customValueMax: 200,
  /** The whole document, serialized. Keeps the projects.metadata bound safe. */
  documentMaxBytes: 8 * 1024,
  iconMaxBytes: 2 * 1024 * 1024,
  coverMaxBytes: 5 * 1024 * 1024,
} as const;

/** The image types an icon or cover may be. SVG is NOT here: an SVG is a
 *  document that can carry script, and it is served from our own origin. */
export const BRAND_ASSET_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const;

export type BrandAssetType = (typeof BRAND_ASSET_TYPES)[number];

/** The defaults an application has before anyone brands it. These are the
 *  platform's own tokens, so an unbranded application still looks deliberate. */
export const DEFAULT_BRANDING = {
  brandColor: '#3950E6',
  accentColor: '#FF773C',
} as const;

export const DEFAULT_CATEGORY = 'other' as const;
export const DEFAULT_VISIBILITY = 'private' as const;
