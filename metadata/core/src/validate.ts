/**
 * Reading, checking and merging the metadata document.
 *
 * Three rules govern this file.
 *
 *  1. TEXT IS TEXT. Nothing typed here is ever markup. Tag-like sequences are
 *     refused rather than escaped, because a description that contains `<script`
 *     is not a description someone meant to write, and refusing it is a clearer
 *     answer than quietly changing it.
 *  2. A REJECTION NAMES THE RULE, NEVER THE VALUE. The error text goes back to
 *     the caller and into the log; echoing the value is how a secret ends up in
 *     both.
 *  3. READING IS DEFENSIVE. A row written by an older build, or by a hand edit,
 *     must still produce a usable document. `readAppMetadata` never throws: an
 *     unreadable field falls back to its default, so one bad key cannot make an
 *     application unopenable.
 */

import { containsSecretShapedContent } from '@veltravia/project-core';

import { invalidField, limitExceeded, unsafeContent } from './errors.js';
import {
  BRAND_ASSET_TYPES,
  DEFAULT_BRANDING,
  DEFAULT_CATEGORY,
  DEFAULT_VISIBILITY,
  METADATA_LIMITS,
} from './limits.js';
import {
  APP_CATEGORIES,
  APP_VISIBILITIES,
  type AppBranding,
  type AppCategory,
  type AppMetadata,
  type AppMetadataPatch,
  type AppVisibility,
  type BrandAsset,
  type InheritableBranding,
} from './types.js';

/** Where the document lives inside `projects.metadata`. One key, so the project
 *  row keeps its other namespaces (remix provenance, lifecycle hints). */
export const METADATA_NAMESPACE = 'app';

/**
 * Characters that must never reach storage: C0/C1 controls, the bidi overrides
 * that can make a name read backwards, and the zero-width set that makes two
 * different names look identical.
 *
 * Tested by code point rather than by a regex: `no-control-regex` refuses a
 * control character inside a pattern, and a list of ranges says exactly which
 * characters are meant.
 */
function isForbidden(code: number): boolean {
  if (code <= 0x08) return true;
  if (code === 0x0b || code === 0x0c) return true;
  if (code >= 0x0e && code <= 0x1f) return true;
  if (code >= 0x7f && code <= 0x9f) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x202a && code <= 0x202e) return true;
  if (code >= 0x2066 && code <= 0x2069) return true;
  return code === 0xfeff;
}

function hasForbiddenChars(value: string): boolean {
  for (const character of value) {
    if (isForbidden(character.codePointAt(0) ?? 0)) return true;
  }
  return false;
}

/** Removes the same characters, for text read back out of storage. */
function stripForbiddenChars(value: string): string {
  let out = '';
  for (const character of value) {
    if (!isForbidden(character.codePointAt(0) ?? 0)) out += character;
  }
  return out;
}

/** `<` followed by a letter, `/`, `!` or `?` is a tag; anything else (a `<` in
 *  "5 < 6") is ordinary text and is allowed. */
const TAG_LIKE = /<[a-zA-Z/!?]/;

/** Schemes that turn a text field into a click target with behaviour. */
const ACTIVE_SCHEME = /(?:javascript|data|vbscript)\s*:/i;

const CUSTOM_KEY = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * Credential shapes, searched ANYWHERE in the text.
 *
 * `containsSecretShapedContent` from the project engine is anchored per whole
 * value, which is right for a settings value and wrong for a description: a key
 * pasted mid-sentence passes it. Each pattern below requires a long value after
 * the marker, so ordinary prose ("we issue tokens") does not trip it.
 */
const CREDENTIAL_SHAPES = [
  /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,}/,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bAIzaSy[A-Za-z0-9_-]{10,}/,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bBearer\s+[A-Za-z0-9._-]{15,}/,
  /\beyJhbGciOi[A-Za-z0-9._-]{20,}/,
  /\b(?:api[_-]?key|secret|password|token|credential)s?\s*[:=]\s*\S{8,}/i,
];

function looksLikeCredential(text: string): boolean {
  return CREDENTIAL_SHAPES.some((pattern) => pattern.test(text));
}

function checkText(field: string, value: string, max: number): string {
  if (typeof value !== 'string') throw invalidField(field, `${field} must be text`);
  if (hasForbiddenChars(value))
    throw unsafeContent(field, `${field} contains characters that are not allowed`);
  if (TAG_LIKE.test(value)) throw unsafeContent(field, `${field} must be plain text, not markup`);
  if (ACTIVE_SCHEME.test(value))
    throw unsafeContent(field, `${field} must not contain a link scheme`);
  if (containsSecretShapedContent(value) || looksLikeCredential(value))
    throw unsafeContent(field, `${field} looks like it contains a credential`);
  const trimmed = value.trim();
  if (trimmed.length > max)
    throw limitExceeded(field, `${field} must be at most ${max} characters`);
  return trimmed;
}

/** `#RGB` or `#RRGGBB`, normalised to six uppercase digits. */
export function normalizeColor(field: string, value: string): string {
  if (typeof value !== 'string') throw invalidField(field, `${field} must be a hex colour`);
  const raw = value.trim();
  const short = /^#([0-9a-fA-F]{3})$/.exec(raw);
  if (short?.[1] !== undefined) {
    const [r, g, b] = [...short[1]];
    return `#${r}${r}${g}${g}${b}${b}`.toUpperCase();
  }
  if (!/^#[0-9a-fA-F]{6}$/.test(raw))
    throw invalidField(field, `${field} must be a hex colour such as #3950E6`);
  return raw.toUpperCase();
}

/** Colour with a floor and a ceiling on luminance, so white-on-brand text stays
 *  readable. Pure white and pure black are refused: a brand colour that hides
 *  the badge is not a brand colour. */
function checkColor(field: string, value: string): string {
  const color = normalizeColor(field, value);
  const r = Number.parseInt(color.slice(1, 3), 16);
  const g = Number.parseInt(color.slice(3, 5), 16);
  const b = Number.parseInt(color.slice(5, 7), 16);
  const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
  if (luminance > 0.95) throw invalidField(field, `${field} is too light to read against`);
  if (luminance < 0.04) throw invalidField(field, `${field} is too dark to tell from the page`);
  return color;
}

function checkTags(value: readonly string[]): readonly string[] {
  if (!Array.isArray(value)) throw invalidField('tags', 'tags must be a list');
  if (value.length > METADATA_LIMITS.tagsMax)
    throw limitExceeded('tags', `tags must be at most ${METADATA_LIMITS.tagsMax}`);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of value) {
    const tag = checkText('tags', raw, METADATA_LIMITS.tagMax);
    if (tag === '') continue;
    const key = tag.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(tag);
  }
  return out;
}

function checkCustom(value: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw invalidField('custom', 'custom metadata must be an object of text values');
  const entries = Object.entries(value);
  if (entries.length > METADATA_LIMITS.customKeysMax)
    throw limitExceeded(
      'custom',
      `custom metadata must have at most ${METADATA_LIMITS.customKeysMax} keys`,
    );
  const out: Record<string, string> = {};
  for (const [rawKey, rawValue] of entries) {
    const key = rawKey.trim().toLowerCase();
    if (!CUSTOM_KEY.test(key) || key.length > METADATA_LIMITS.customKeyMax)
      throw invalidField(
        'custom',
        'custom metadata keys must be short lowercase identifiers (a-z, 0-9, -, _)',
      );
    if (typeof rawValue !== 'string')
      throw invalidField('custom', 'custom metadata values must be text');
    out[key] = checkText(`custom.${key}`, rawValue, METADATA_LIMITS.customValueMax);
  }
  return out;
}

function checkAsset(field: 'icon' | 'cover', asset: BrandAsset | null): BrandAsset | null {
  if (asset === null) return null;
  if (typeof asset !== 'object')
    throw invalidField(field, `${field} must be an uploaded image or null`);
  const { fileId, contentType, bytes, uploadedAt } = asset;
  if (typeof fileId !== 'string' || !/^[A-Za-z0-9_-]{6,64}$/.test(fileId))
    throw invalidField(field, `${field} must reference an uploaded file`);
  if (!(BRAND_ASSET_TYPES as readonly string[]).includes(contentType))
    throw invalidField(field, `${field} must be a PNG, JPEG or WebP image`);
  const limit = field === 'icon' ? METADATA_LIMITS.iconMaxBytes : METADATA_LIMITS.coverMaxBytes;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 1 || bytes > limit)
    throw limitExceeded(field, `${field} must be at most ${Math.floor(limit / 1024)} KiB`);
  if (typeof uploadedAt !== 'string' || uploadedAt === '')
    throw invalidField(field, `${field} must record when it was uploaded`);
  return { fileId, contentType, bytes, uploadedAt };
}

/**
 * Checks a patch and returns it normalised. Every key that is present in the
 * result was present in the input; nothing is invented, so a merge can tell
 * "leave this" from "set this".
 */
export function validateAppMetadataPatch(input: unknown): AppMetadataPatch {
  if (input === null || typeof input !== 'object' || Array.isArray(input))
    throw invalidField('patch', 'the metadata change must be an object');
  const raw = input as Record<string, unknown>;
  const patch: {
    -readonly [K in keyof AppMetadataPatch]: AppMetadataPatch[K];
  } = {};

  if ('name' in raw) {
    const name = checkText('name', raw.name as string, METADATA_LIMITS.nameMax);
    if (name.length < METADATA_LIMITS.nameMin) throw invalidField('name', 'name must not be empty');
    patch.name = name;
  }
  if ('shortDescription' in raw)
    patch.shortDescription = checkText(
      'shortDescription',
      raw.shortDescription as string,
      METADATA_LIMITS.shortDescriptionMax,
    );
  if ('fullDescription' in raw)
    patch.fullDescription = checkText(
      'fullDescription',
      raw.fullDescription as string,
      METADATA_LIMITS.fullDescriptionMax,
    );
  if ('category' in raw) {
    if (!(APP_CATEGORIES as readonly unknown[]).includes(raw.category))
      throw invalidField('category', `category must be one of ${APP_CATEGORIES.join(', ')}`);
    patch.category = raw.category as AppCategory;
  }
  if ('tags' in raw) patch.tags = checkTags(raw.tags as readonly string[]);
  if ('visibility' in raw) {
    if (!(APP_VISIBILITIES as readonly unknown[]).includes(raw.visibility))
      throw invalidField('visibility', `visibility must be one of ${APP_VISIBILITIES.join(', ')}`);
    patch.visibility = raw.visibility as AppVisibility;
  }
  if ('custom' in raw) patch.custom = checkCustom(raw.custom as Readonly<Record<string, string>>);
  if ('brandColor' in raw) patch.brandColor = checkColor('brandColor', raw.brandColor as string);
  if ('accentColor' in raw)
    patch.accentColor = checkColor('accentColor', raw.accentColor as string);
  if ('icon' in raw) patch.icon = checkAsset('icon', raw.icon as BrandAsset | null);
  if ('cover' in raw) patch.cover = checkAsset('cover', raw.cover as BrandAsset | null);

  const size = JSON.stringify(patch).length;
  if (size > METADATA_LIMITS.documentMaxBytes)
    throw limitExceeded('patch', 'the metadata change is too large');
  return patch;
}

export function defaultBranding(): AppBranding {
  return {
    brandColor: DEFAULT_BRANDING.brandColor,
    accentColor: DEFAULT_BRANDING.accentColor,
    icon: null,
    cover: null,
  };
}

/** The document an application has before anyone writes one. */
export function defaultAppMetadata(name: string, description = ''): AppMetadata {
  const short = description.trim().slice(0, METADATA_LIMITS.shortDescriptionMax);
  return {
    name,
    shortDescription: short,
    fullDescription: '',
    category: DEFAULT_CATEGORY,
    tags: [],
    visibility: DEFAULT_VISIBILITY,
    custom: {},
    branding: defaultBranding(),
    updatedAt: null,
    updatedBy: null,
  };
}

function asText(value: unknown, fallback: string, max: number): string {
  if (typeof value !== 'string') return fallback;
  const clean = stripForbiddenChars(value).trim();
  return clean.length > max ? clean.slice(0, max) : clean;
}

function asAsset(value: unknown): BrandAsset | null {
  if (value === null || typeof value !== 'object') return null;
  const record = value as Record<string, unknown>;
  const fileId = record.fileId;
  const contentType = record.contentType;
  const bytes = record.bytes;
  const uploadedAt = record.uploadedAt;
  if (typeof fileId !== 'string' || fileId === '') return null;
  if (typeof contentType !== 'string') return null;
  if (!(BRAND_ASSET_TYPES as readonly string[]).includes(contentType)) return null;
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 1) return null;
  if (typeof uploadedAt !== 'string' || uploadedAt === '') return null;
  return { fileId, contentType, bytes, uploadedAt };
}

/**
 * Reads the document out of a project row, whatever is there.
 *
 * Never throws. A missing namespace, a string where an object should be, a
 * category this build does not know: each falls back, and the application still
 * opens. The name and description fall back to the PROJECT's own columns,
 * because those existed before this feature and remain the truth for an
 * application nobody has branded yet.
 */
export function readAppMetadata(project: {
  readonly name: string;
  readonly description: string;
  readonly metadata?: unknown;
}): AppMetadata {
  const base = defaultAppMetadata(project.name, project.description);
  const metadata = project.metadata;
  if (metadata === null || typeof metadata !== 'object' || Array.isArray(metadata)) return base;
  const document = (metadata as Record<string, unknown>)[METADATA_NAMESPACE];
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return base;
  const record = document as Record<string, unknown>;

  const brandingRaw =
    record.branding !== null &&
    typeof record.branding === 'object' &&
    !Array.isArray(record.branding)
      ? (record.branding as Record<string, unknown>)
      : {};

  const colorOr = (value: unknown, fallback: string): string => {
    if (typeof value !== 'string') return fallback;
    try {
      return normalizeColor('color', value);
    } catch {
      return fallback;
    }
  };

  const tagsRaw = Array.isArray(record.tags) ? record.tags : [];
  const tags: string[] = [];
  for (const entry of tagsRaw) {
    if (typeof entry !== 'string') continue;
    const tag = asText(entry, '', METADATA_LIMITS.tagMax);
    if (tag !== '' && !tags.some((t) => t.toLowerCase() === tag.toLowerCase())) tags.push(tag);
    if (tags.length >= METADATA_LIMITS.tagsMax) break;
  }

  const customRaw =
    record.custom !== null && typeof record.custom === 'object' && !Array.isArray(record.custom)
      ? (record.custom as Record<string, unknown>)
      : {};
  const custom: Record<string, string> = {};
  for (const [key, value] of Object.entries(customRaw).slice(0, METADATA_LIMITS.customKeysMax)) {
    if (typeof value !== 'string') continue;
    custom[asText(key, '', METADATA_LIMITS.customKeyMax)] = asText(
      value,
      '',
      METADATA_LIMITS.customValueMax,
    );
  }

  return {
    name: asText(record.name, project.name, METADATA_LIMITS.nameMax) || project.name,
    shortDescription: asText(
      record.shortDescription,
      base.shortDescription,
      METADATA_LIMITS.shortDescriptionMax,
    ),
    fullDescription: asText(record.fullDescription, '', METADATA_LIMITS.fullDescriptionMax),
    category: (APP_CATEGORIES as readonly unknown[]).includes(record.category)
      ? (record.category as AppCategory)
      : DEFAULT_CATEGORY,
    tags,
    visibility: (APP_VISIBILITIES as readonly unknown[]).includes(record.visibility)
      ? (record.visibility as AppVisibility)
      : DEFAULT_VISIBILITY,
    custom,
    branding: {
      brandColor: colorOr(brandingRaw.brandColor, DEFAULT_BRANDING.brandColor),
      accentColor: colorOr(brandingRaw.accentColor, DEFAULT_BRANDING.accentColor),
      icon: asAsset(brandingRaw.icon),
      cover: asAsset(brandingRaw.cover),
    },
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : null,
    updatedBy: typeof record.updatedBy === 'string' ? asText(record.updatedBy, '', 80) : null,
  };
}

/**
 * Applies a validated patch. `null` clears; absent leaves alone.
 *
 * Returns the next document and the names of the fields that actually changed,
 * so the audit row can say what moved without storing what it moved to.
 */
export function mergeAppMetadata(
  current: AppMetadata,
  patch: AppMetadataPatch,
  stamp: { readonly at: string; readonly by: string | null },
): { readonly next: AppMetadata; readonly changed: readonly string[] } {
  const changed: string[] = [];
  const next: AppMetadata = {
    name: patch.name ?? current.name,
    shortDescription: patch.shortDescription ?? current.shortDescription,
    fullDescription: patch.fullDescription ?? current.fullDescription,
    category: patch.category ?? current.category,
    tags: patch.tags ?? current.tags,
    visibility: patch.visibility ?? current.visibility,
    custom: patch.custom ?? current.custom,
    branding: {
      brandColor: patch.brandColor ?? current.branding.brandColor,
      accentColor: patch.accentColor ?? current.branding.accentColor,
      icon: 'icon' in patch ? (patch.icon ?? null) : current.branding.icon,
      cover: 'cover' in patch ? (patch.cover ?? null) : current.branding.cover,
    },
    updatedAt: stamp.at,
    updatedBy: stamp.by,
  };

  const compare: [keyof AppMetadata, string][] = [
    ['name', 'name'],
    ['shortDescription', 'shortDescription'],
    ['fullDescription', 'fullDescription'],
    ['category', 'category'],
    ['tags', 'tags'],
    ['visibility', 'visibility'],
    ['custom', 'custom'],
  ];
  for (const [key, label] of compare) {
    if (JSON.stringify(current[key]) !== JSON.stringify(next[key])) changed.push(label);
  }
  if (current.branding.brandColor !== next.branding.brandColor) changed.push('brandColor');
  if (current.branding.accentColor !== next.branding.accentColor) changed.push('accentColor');
  if (current.branding.icon?.fileId !== next.branding.icon?.fileId) changed.push('icon');
  if (current.branding.cover?.fileId !== next.branding.cover?.fileId) changed.push('cover');

  return { next, changed };
}

/**
 * The document as it is written into `projects.metadata.app`.
 *
 * `updatedAt`/`updatedBy` are part of it on purpose: the row is the record, and
 * a view that had to reconstruct who changed what from a separate table would be
 * reading two truths.
 */
export function toStoredDocument(document: AppMetadata): Record<string, unknown> {
  return {
    name: document.name,
    shortDescription: document.shortDescription,
    fullDescription: document.fullDescription,
    category: document.category,
    tags: [...document.tags],
    visibility: document.visibility,
    custom: { ...document.custom },
    branding: {
      brandColor: document.branding.brandColor,
      accentColor: document.branding.accentColor,
      icon: document.branding.icon,
      cover: document.branding.cover,
    },
    updatedAt: document.updatedAt,
    updatedBy: document.updatedBy,
  };
}

/**
 * What a copy may inherit.
 *
 * Colours, category and tags: the author's design decision, and nothing that
 * belongs to a person. NOT the icon or cover, because those name files the
 * source owner uploaded - a copy that pointed at them would render another
 * owner's asset under a new owner's name, and would break the moment the
 * original was cleaned up.
 */
export function inheritableBranding(document: AppMetadata): InheritableBranding {
  return {
    brandColor: document.branding.brandColor,
    accentColor: document.branding.accentColor,
    category: document.category,
    tags: [...document.tags],
  };
}

/** Reads an inherited block out of a stored template manifest, defensively. */
export function readInheritableBranding(value: unknown): InheritableBranding | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const colorOr = (input: unknown, fallback: string): string => {
    if (typeof input !== 'string') return fallback;
    try {
      return normalizeColor('color', input);
    } catch {
      return fallback;
    }
  };
  const tags = Array.isArray(record.tags)
    ? record.tags
        .filter((tag): tag is string => typeof tag === 'string')
        .slice(0, METADATA_LIMITS.tagsMax)
    : [];
  return {
    brandColor: colorOr(record.brandColor, DEFAULT_BRANDING.brandColor),
    accentColor: colorOr(record.accentColor, DEFAULT_BRANDING.accentColor),
    category: (APP_CATEGORIES as readonly unknown[]).includes(record.category)
      ? (record.category as AppCategory)
      : DEFAULT_CATEGORY,
    tags,
  };
}

/** The `projects.metadata` value for a copy: the inherited branding, and the
 *  provenance the caller already had. Nothing else crosses over. */
export function metadataForCopy(
  existing: Readonly<Record<string, unknown>> | undefined,
  inherited: InheritableBranding | null,
  stamp: { readonly at: string; readonly by: string | null },
): Record<string, unknown> {
  const base = { ...(existing ?? {}) };
  if (inherited === null) return base;
  return {
    ...base,
    [METADATA_NAMESPACE]: {
      category: inherited.category,
      tags: [...inherited.tags],
      branding: {
        brandColor: inherited.brandColor,
        accentColor: inherited.accentColor,
        icon: null,
        cover: null,
      },
      updatedAt: stamp.at,
      updatedBy: stamp.by,
    },
  };
}
