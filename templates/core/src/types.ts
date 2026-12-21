/**
 * App remixing and templates (Step 65): the vocabulary.
 *
 * A TEMPLATE is a named, versioned snapshot of an application's reusable parts.
 * It is not a live link: a revision is frozen when it is written, so editing the
 * application afterwards cannot change what a template hands out. That is the
 * difference between a template and a shared project, and it is the whole reason
 * this package exists rather than a `copyProject()` helper.
 *
 * A REMIX is the same copy operation with a different origin: instead of a
 * published template revision, the source is the caller's own application, read
 * at the moment they ask. It produces a separate application that shares nothing
 * mutable with the original.
 *
 * Nothing in this vocabulary carries credentials. A manifest holds file text and
 * a short list of settings; the credential-shaped content that a real application
 * accumulates (`.env` files, keys, tokens, connections, deployment records) is
 * excluded by path and refused by content before a manifest is ever stored.
 */

import type { InheritableBranding } from '@veltravia/app-metadata-core';

/** Who may see a template. `official` is the platform's own catalogue. */
export const TEMPLATE_VISIBILITIES = ['private', 'public', 'official'] as const;
export type TemplateVisibility = (typeof TEMPLATE_VISIBILITIES)[number];

/**
 * Lifecycle of the template itself, separate from the application it came from.
 *  - `draft` is editable: revisions may still be added.
 *  - `published` is listed wherever its visibility allows, and its latest
 *    revision is what a new application is built from.
 *  - `archived` is withdrawn from listings but stays readable to its owner, so
 *    applications already started from it keep their provenance resolvable.
 */
export const TEMPLATE_STATUSES = ['draft', 'published', 'archived'] as const;
export type TemplateStatus = (typeof TEMPLATE_STATUSES)[number];

/** The catalogue's fixed categories. A free-text category would split "ecommerce"
 *  across a dozen spellings and make filtering useless. */
export const TEMPLATE_CATEGORIES = [
  'starter',
  'web-app',
  'mobile-app',
  'backend-api',
  'dashboard',
  'store',
  'content',
  'automation',
  'other',
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const TEMPLATE_SORTS = ['recent', 'name', 'popular'] as const;
export type TemplateSort = (typeof TEMPLATE_SORTS)[number];

/** A file as it is frozen inside a revision. `content` is the file's text. */
export interface ManifestFile {
  readonly path: string;
  readonly content: string;
  readonly bytes: number;
  readonly hash: string;
}

/**
 * What a revision actually contains. `directories` is kept explicitly because an
 * empty directory is part of an application's shape, and recreating files without
 * their parents would silently drop it.
 */
export interface TemplateManifest {
  readonly files: readonly ManifestFile[];
  readonly directories: readonly string[];
  readonly projectType: string;
  readonly description: string;
  /** Capabilities the template needs before it can be used (see `compatibility`). */
  readonly requires: readonly string[];
  /** sha256 over the sorted file hashes + directories: one value that identifies
   *  this exact snapshot, so two identical templates can be recognised and a
   *  tampered manifest is detectable. */
  readonly checksum: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  /**
   * The author's look, as far as a copy may take it (Step 66).
   *
   * Colours, category and tags only. The icon and cover are absent on purpose:
   * they name files the source owner uploaded, and a copy that pointed at them
   * would render another owner's asset. Optional, because every manifest written
   * before Step 66 has no such block and must still be copyable.
   */
  readonly branding?: InheritableBranding;
}

/** Why a template may not be used on this deployment. Published, never enforced
 *  silently: a caller sees the reason rather than a generic refusal. */
export interface TemplateCompatibility {
  readonly projectType: string;
  readonly requires: readonly string[];
}

export interface AppTemplate {
  readonly id: string;
  readonly ownerRef: string;
  readonly name: string;
  readonly description: string;
  readonly category: TemplateCategory;
  readonly tags: readonly string[];
  readonly visibility: TemplateVisibility;
  readonly status: TemplateStatus;
  /** The application this was taken from, when it came from one. */
  readonly sourceProjectId: string | null;
  readonly authorName: string;
  /** The revision a new application is built from. Null until a revision exists. */
  readonly latestRevision: number | null;
  /** Every revision ever written, newest last. */
  readonly revisionCount: number;
  /** Optimistic-concurrency counter for the template's own row. */
  readonly revision: number;
  readonly compatibility: TemplateCompatibility;
  /** How many applications have been started from this template. */
  readonly useCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** An immutable snapshot. Once written it is never edited; a new one is added. */
export interface AppTemplateRevision {
  readonly id: string;
  readonly templateId: string;
  readonly revision: number;
  readonly manifest: TemplateManifest;
  readonly createdBy: string;
  readonly createdAt: string;
}

/**
 * Provenance for one copy operation. This is the audit record AND the
 * idempotency record: one key may produce one application, and asking twice with
 * the same key returns the first answer instead of building a second.
 */
export const INSTANTIATION_KINDS = ['template', 'remix'] as const;
export type InstantiationKind = (typeof INSTANTIATION_KINDS)[number];

export const INSTANTIATION_STATUSES = ['completed', 'failed'] as const;
export type InstantiationStatus = (typeof INSTANTIATION_STATUSES)[number];

export interface AppInstantiation {
  readonly id: string;
  readonly ownerRef: string;
  readonly kind: InstantiationKind;
  readonly templateId: string | null;
  readonly templateRevision: number | null;
  readonly sourceProjectId: string | null;
  /** The application this operation produced. Null when it failed. */
  readonly projectId: string | null;
  readonly workspaceId: string | null;
  readonly idempotencyKey: string;
  readonly status: InstantiationStatus;
  readonly failureCode: string | null;
  readonly fileCount: number;
  readonly createdAt: string;
  readonly completedAt: string | null;
}

/** The template catalogue as one caller may see it. */
export interface TemplateQuery {
  readonly search?: string | undefined;
  readonly category?: TemplateCategory | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly visibility?: TemplateVisibility | undefined;
  /** Include the caller's own drafts. Off by default: a listing is a catalogue. */
  readonly includeDrafts?: boolean | undefined;
  readonly sort?: TemplateSort | undefined;
  readonly limit?: number | undefined;
  readonly cursor?: string | undefined;
}

export interface TemplateListEntry extends AppTemplate {
  /** Whether this caller may start an application from it right now. */
  readonly usable: boolean;
  /** Why not, when `usable` is false. */
  readonly unusableReason: string | null;
}

export interface TemplateListPage {
  readonly entries: readonly TemplateListEntry[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly categories: readonly { readonly id: TemplateCategory; readonly count: number }[];
  readonly tags: readonly { readonly id: string; readonly count: number }[];
}

/** What a copy operation actually did, so a caller can report it honestly. */
export interface CopyOutcome {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly fileCount: number;
  readonly directoryCount: number;
  readonly totalBytes: number;
  /** Paths that were left out and why, e.g. `.env` (credential file). */
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  readonly provenance: {
    readonly kind: InstantiationKind;
    readonly templateId: string | null;
    readonly templateRevision: number | null;
    readonly sourceProjectId: string | null;
  };
}
