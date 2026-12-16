/**
 * The template catalogue: what may be created, who may see it, and who may
 * change it.
 *
 * The visibility rules are the security core of Step 65 and are written as one
 * function (`visibleTo`) that every read goes through. A private template that
 * another account asks for by id is answered with "not found", not "forbidden":
 * a 403 would confirm that the id exists, which is a disclosure in itself.
 *
 * Nothing here copies an application. The manager decides WHICH revision a copy
 * uses and whether the caller may have it; the service that owns the project
 * engine performs the copy.
 */

import { randomUUID } from 'node:crypto';

import { TemplateError } from './errors.js';
import { TEMPLATE_LIMITS } from './limits.js';
import { assertManifestUsable } from './manifest.js';
import type {
  InstantiationStore,
  TemplateEvent,
  TemplateEventStore,
  TemplateStore,
} from './store.js';
import {
  TEMPLATE_CATEGORIES,
  type AppInstantiation,
  type AppTemplate,
  type AppTemplateRevision,
  type InstantiationKind,
  type TemplateCategory,
  type TemplateCompatibility,
  type TemplateListEntry,
  type TemplateListPage,
  type TemplateManifest,
  type TemplateQuery,
  type TemplateSort,
  type TemplateVisibility,
} from './types.js';

export interface TemplateManagerOptions {
  readonly templates: TemplateStore;
  readonly instantiations?: InstantiationStore | undefined;
  readonly events?: TemplateEventStore | undefined;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
}

export interface CreateTemplateInput {
  readonly ownerRef: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly category?: TemplateCategory | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly visibility?: TemplateVisibility | undefined;
  readonly authorName?: string | undefined;
  readonly sourceProjectId?: string | null | undefined;
  readonly compatibility: TemplateCompatibility;
  /** The first revision's content. Omitted for a template created empty. */
  readonly manifest?: TemplateManifest | undefined;
  readonly createdBy?: string | undefined;
}

export interface UpdateTemplateInput {
  readonly ownerRef: string;
  readonly expectedRevision: number;
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly category?: TemplateCategory | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly visibility?: TemplateVisibility | undefined;
}

/** What a caller may do with a template, decided server-side. */
export interface TemplateActions {
  readonly update: boolean;
  readonly addRevision: boolean;
  readonly publish: boolean;
  readonly unpublish: boolean;
  readonly archive: boolean;
  readonly use: boolean;
}

const NAME_MIN = 2;

function cleanText(value: string, field: string, max: number): string {
  const text = typeof value === 'string' ? value.trim() : '';
  if (text.length > max) {
    throw new TemplateError('TEMPLATE_INVALID_REQUEST', `${field} is too long`, { max });
  }
  return text;
}

function cleanTags(tags: readonly string[] | undefined): string[] {
  if (tags === undefined) return [];
  const cleaned: string[] = [];
  for (const raw of tags) {
    const tag = String(raw).trim().toLowerCase();
    if (tag === '') continue;
    if (tag.length > TEMPLATE_LIMITS.maxTagLength) {
      throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'a tag is too long', {
        max: TEMPLATE_LIMITS.maxTagLength,
      });
    }
    if (!/^[a-z0-9][a-z0-9 +._-]*$/.test(tag)) {
      throw new TemplateError(
        'TEMPLATE_INVALID_REQUEST',
        'a tag contains characters that are not allowed',
        {
          tag,
        },
      );
    }
    if (!cleaned.includes(tag)) cleaned.push(tag);
  }
  if (cleaned.length > TEMPLATE_LIMITS.maxTags) {
    throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'too many tags', {
      max: TEMPLATE_LIMITS.maxTags,
    });
  }
  return cleaned;
}

function cleanCategory(value: TemplateCategory | undefined): TemplateCategory {
  if (value === undefined) return 'other';
  if (!TEMPLATE_CATEGORIES.includes(value)) {
    throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'unknown template category', {
      category: value,
    });
  }
  return value;
}

/**
 * Whether this viewer may see this template at all.
 *
 * `official` and `public` are the catalogue; a draft is only ever its owner's,
 * and an archived template drops out of every listing but stays readable to the
 * owner so the provenance of applications already built from it still resolves.
 */
export function visibleTo(template: AppTemplate, viewerOwnerRef: string): boolean {
  if (template.ownerRef === viewerOwnerRef) return true;
  if (template.status === 'archived') return false;
  if (template.status === 'draft') return false;
  return template.visibility === 'public' || template.visibility === 'official';
}

/** Whether a new application may be started from it. */
export function usableBy(
  template: AppTemplate,
  viewerOwnerRef: string,
): {
  readonly usable: boolean;
  readonly reason: string | null;
} {
  if (!visibleTo(template, viewerOwnerRef)) return { usable: false, reason: 'not available' };
  if (template.status === 'archived') return { usable: false, reason: 'this template is archived' };
  if (template.status === 'draft') {
    return template.ownerRef === viewerOwnerRef
      ? { usable: false, reason: 'publish this template before using it' }
      : { usable: false, reason: 'not available' };
  }
  if (template.latestRevision === null) {
    return { usable: false, reason: 'this template has no content yet' };
  }
  return { usable: true, reason: null };
}

export class TemplateManager {
  readonly #templates: TemplateStore;
  readonly #instantiations: InstantiationStore | undefined;
  readonly #events: TemplateEventStore | undefined;
  readonly #now: () => Date;
  readonly #newId: () => string;

  constructor(options: TemplateManagerOptions) {
    this.#templates = options.templates;
    this.#instantiations = options.instantiations;
    this.#events = options.events;
    this.#now = options.now ?? (() => new Date());
    this.#newId = options.newId ?? (() => randomUUID());
  }

  async #record(event: Omit<TemplateEvent, 'id' | 'occurredAt'>): Promise<void> {
    if (this.#events === undefined) return;
    await this.#events.append({
      ...event,
      id: this.#newId(),
      occurredAt: this.#now().toISOString(),
    });
  }

  async #requireOwned(templateId: string, ownerRef: string): Promise<AppTemplate> {
    const template = await this.#templates.get(templateId);
    if (template === null) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
    }
    if (template.ownerRef !== ownerRef) {
      await this.#record({
        ownerRef,
        templateId,
        projectId: null,
        action: 'authorization.denied',
        detail: { reason: 'template is not owned by this account' },
      });
      // Deliberately the same answer as "no such template": a 403 would confirm
      // the id belongs to somebody.
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
    }
    return template;
  }

  async create(input: CreateTemplateInput): Promise<AppTemplate> {
    const name = cleanText(input.name, 'name', TEMPLATE_LIMITS.maxNameLength);
    if (name.length < NAME_MIN) {
      throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'a template needs a name');
    }
    const description = cleanText(
      input.description ?? '',
      'description',
      TEMPLATE_LIMITS.maxDescriptionLength,
    );
    const tags = cleanTags(input.tags);
    const category = cleanCategory(input.category);
    const at = this.#now().toISOString();

    // A name is unique per account: two templates with one name are a listing
    // problem the user cannot untangle later.
    const existing = await this.#templates.list({ ownerRef: input.ownerRef, limit: 500 });
    if (existing.some((item) => item.name.toLowerCase() === name.toLowerCase())) {
      throw new TemplateError('TEMPLATE_NAME_TAKEN', 'you already have a template with that name', {
        name,
      });
    }

    let template: AppTemplate = {
      id: this.#newId(),
      ownerRef: input.ownerRef,
      name,
      description,
      category,
      tags,
      visibility: input.visibility ?? 'private',
      status: 'draft',
      sourceProjectId: input.sourceProjectId ?? null,
      authorName: input.authorName ?? input.ownerRef,
      latestRevision: null,
      revisionCount: 0,
      revision: 1,
      compatibility: input.compatibility,
      useCount: 0,
      createdAt: at,
      updatedAt: at,
    };
    template = await this.#templates.create(template);

    if (input.manifest !== undefined) {
      return await this.addRevision(template.id, {
        ownerRef: input.ownerRef,
        manifest: input.manifest,
        createdBy: input.createdBy ?? input.ownerRef,
      });
    }

    await this.#record({
      ownerRef: input.ownerRef,
      templateId: template.id,
      projectId: input.sourceProjectId ?? null,
      action: 'template.created',
      detail: { name, visibility: template.visibility },
    });
    return template;
  }

  /**
   * Adds a revision and points the template at it.
   *
   * The manifest is re-validated here even though it was built from a real tree:
   * this is the last point before it becomes permanent, and a stored manifest is
   * exactly what a later copy trusts.
   */
  async addRevision(
    templateId: string,
    input: {
      readonly ownerRef: string;
      readonly manifest: TemplateManifest;
      readonly createdBy: string;
    },
  ): Promise<AppTemplate> {
    const template = await this.#requireOwned(templateId, input.ownerRef);
    if (template.status === 'archived') {
      throw new TemplateError('TEMPLATE_ARCHIVED', 'this template is archived', {
        templateId,
      });
    }
    assertManifestUsable(input.manifest);

    const revisions = await this.#templates.listRevisions(templateId);
    if (revisions.length >= TEMPLATE_LIMITS.maxRevisions) {
      throw new TemplateError(
        'TEMPLATE_TOO_LARGE',
        'this template has as many revisions as it may keep',
        {
          max: TEMPLATE_LIMITS.maxRevisions,
        },
      );
    }
    const nextRevision = revisions.reduce((max, item) => Math.max(max, item.revision), 0) + 1;
    const at = this.#now().toISOString();
    const revision: AppTemplateRevision = {
      id: this.#newId(),
      templateId,
      revision: nextRevision,
      manifest: input.manifest,
      createdBy: input.createdBy,
      createdAt: at,
    };
    await this.#templates.appendRevision(revision);

    const updated = await this.#templates.update(
      templateId,
      template.revision,
      {
        latestRevision: nextRevision,
        compatibility: {
          projectType: input.manifest.projectType,
          requires: [...input.manifest.requires],
        },
      },
      at,
    );
    await this.#record({
      ownerRef: input.ownerRef,
      templateId,
      projectId: template.sourceProjectId,
      action: 'template.revision.added',
      detail: {
        revision: nextRevision,
        files: input.manifest.fileCount,
        bytes: input.manifest.totalBytes,
      },
    });
    return updated;
  }

  async update(templateId: string, input: UpdateTemplateInput): Promise<AppTemplate> {
    const template = await this.#requireOwned(templateId, input.ownerRef);
    if (template.status === 'archived') {
      throw new TemplateError('TEMPLATE_ARCHIVED', 'this template is archived');
    }
    const patch: {
      name?: string;
      description?: string;
      category?: TemplateCategory;
      tags?: readonly string[];
      visibility?: TemplateVisibility;
    } = {};
    if (input.name !== undefined) {
      const name = cleanText(input.name, 'name', TEMPLATE_LIMITS.maxNameLength);
      if (name.length < NAME_MIN) {
        throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'a template needs a name');
      }
      patch.name = name;
    }
    if (input.description !== undefined) {
      patch.description = cleanText(
        input.description,
        'description',
        TEMPLATE_LIMITS.maxDescriptionLength,
      );
    }
    if (input.category !== undefined) patch.category = cleanCategory(input.category);
    if (input.tags !== undefined) patch.tags = cleanTags(input.tags);
    if (input.visibility !== undefined) patch.visibility = input.visibility;

    const updated = await this.#templates.update(
      templateId,
      input.expectedRevision,
      patch,
      this.#now().toISOString(),
    );
    await this.#record({
      ownerRef: input.ownerRef,
      templateId,
      projectId: template.sourceProjectId,
      action: 'template.updated',
      detail: { fields: Object.keys(patch).join(',') },
    });
    return updated;
  }

  /**
   * Publishing is the only way a template reaches anybody else.
   *
   * It refuses a template with no content, and it re-validates the manifest it is
   * about to publish: the moment a template becomes visible is the moment an
   * unsafe one would leak, so that is where the check belongs.
   */
  async publish(
    templateId: string,
    input: { readonly ownerRef: string; readonly expectedRevision: number },
  ): Promise<AppTemplate> {
    const template = await this.#requireOwned(templateId, input.ownerRef);
    if (template.status === 'published') return template;
    if (template.status === 'archived') {
      throw new TemplateError('TEMPLATE_ARCHIVED', 'this template is archived');
    }
    if (template.latestRevision === null) {
      throw new TemplateError(
        'TEMPLATE_PUBLISH_REFUSED',
        'this template has no content to publish',
      );
    }
    const revision = await this.#templates.getRevision(templateId, template.latestRevision);
    if (revision === null) {
      throw new TemplateError('TEMPLATE_PUBLISH_REFUSED', 'the template revision is missing');
    }
    assertManifestUsable(revision.manifest);

    const updated = await this.#templates.update(
      templateId,
      input.expectedRevision,
      { status: 'published' },
      this.#now().toISOString(),
    );
    await this.#record({
      ownerRef: input.ownerRef,
      templateId,
      projectId: template.sourceProjectId,
      action: 'template.published',
      detail: { visibility: updated.visibility, revision: updated.latestRevision },
    });
    return updated;
  }

  async unpublish(
    templateId: string,
    input: { readonly ownerRef: string; readonly expectedRevision: number },
  ): Promise<AppTemplate> {
    const template = await this.#requireOwned(templateId, input.ownerRef);
    if (template.status === 'archived') {
      throw new TemplateError('TEMPLATE_ARCHIVED', 'this template is archived');
    }
    const updated = await this.#templates.update(
      templateId,
      input.expectedRevision,
      { status: 'draft' },
      this.#now().toISOString(),
    );
    await this.#record({
      ownerRef: input.ownerRef,
      templateId,
      projectId: template.sourceProjectId,
      action: 'template.unpublished',
      detail: {},
    });
    return updated;
  }

  async archive(
    templateId: string,
    input: { readonly ownerRef: string; readonly expectedRevision: number },
  ): Promise<AppTemplate> {
    const template = await this.#requireOwned(templateId, input.ownerRef);
    const updated = await this.#templates.update(
      templateId,
      input.expectedRevision,
      { status: 'archived' },
      this.#now().toISOString(),
    );
    await this.#record({
      ownerRef: input.ownerRef,
      templateId,
      projectId: template.sourceProjectId,
      action: 'template.archived',
      detail: {},
    });
    return updated;
  }

  /** Reads one template as this viewer, refusing to confirm what they may not see. */
  async get(viewerOwnerRef: string, templateId: string): Promise<AppTemplate | null> {
    const own = await this.#templates.get(templateId);
    if (own !== null && own.ownerRef === viewerOwnerRef) return own;
    // Not theirs, or not there: the only other way in is the catalogue, which
    // cannot return a draft or a private row.
    const catalogue = await this.#templates.getCatalogueEntry(templateId);
    if (catalogue === null) return null;
    return visibleTo(catalogue, viewerOwnerRef) ? catalogue : null;
  }

  actionsFor(template: AppTemplate, viewerOwnerRef: string): TemplateActions {
    const owner = template.ownerRef === viewerOwnerRef;
    const usable = usableBy(template, viewerOwnerRef).usable;
    return {
      update: owner && template.status !== 'archived',
      addRevision: owner && template.status !== 'archived',
      publish: owner && template.status === 'draft' && template.latestRevision !== null,
      unpublish: owner && template.status === 'published',
      archive: owner && template.status !== 'archived',
      use: usable,
    };
  }

  /**
   * The revision a copy should use, after every rule has passed.
   *
   * This is the single gate every copy goes through, template or not, so the
   * visibility, status and manifest checks cannot drift between the two paths.
   */
  async resolveForCopy(
    viewerOwnerRef: string,
    templateId: string,
  ): Promise<{ readonly template: AppTemplate; readonly revision: AppTemplateRevision }> {
    const own = await this.#templates.get(templateId);
    const template =
      own !== null && own.ownerRef === viewerOwnerRef
        ? own
        : await this.#templates.getCatalogueEntry(templateId);
    if (template === null || !visibleTo(template, viewerOwnerRef)) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
    }
    const verdict = usableBy(template, viewerOwnerRef);
    if (!verdict.usable) {
      throw new TemplateError(
        template.status === 'archived' ? 'TEMPLATE_ARCHIVED' : 'TEMPLATE_NOT_PUBLISHED',
        verdict.reason ?? 'this template cannot be used',
        { templateId },
      );
    }
    const revision = await this.#templates.getRevision(templateId, template.latestRevision ?? 0);
    if (revision === null) {
      throw new TemplateError('TEMPLATE_NOT_PUBLISHED', 'this template has no content to copy');
    }
    assertManifestUsable(revision.manifest);
    return { template, revision };
  }

  /**
   * The catalogue, scoped to one viewer.
   *
   * Filters are applied over what the viewer may see, never over everything: a
   * search that counted another account's private drafts would leak their names
   * through the counts.
   */
  async list(viewerOwnerRef: string, query: TemplateQuery = {}): Promise<TemplateListPage> {
    const limit = Math.min(
      Math.max(query.limit ?? TEMPLATE_LIMITS.defaultPageSize, 1),
      TEMPLATE_LIMITS.maxPageSize,
    );
    const includeDrafts = query.includeDrafts === true;
    const offset = query.cursor === undefined ? 0 : Number.parseInt(query.cursor, 10) || 0;

    const visible: AppTemplate[] = [];
    // Two reads, not one: the caller's own templates through the owner-scoped
    // port, and the public catalogue through the one read that is allowed to
    // cross owners. Neither can express the other's query by mistake.
    let cursor = 0;
    for (;;) {
      const batch = await this.#templates.list({
        ownerRef: viewerOwnerRef,
        limit: 200,
        offset: cursor,
      });
      if (batch.length === 0) break;
      cursor += batch.length;
      for (const template of batch) {
        if (template.status === 'draft' && !includeDrafts) continue;
        visible.push(template);
      }
      if (batch.length < 200) break;
    }
    cursor = 0;
    for (;;) {
      const batch = await this.#templates.listCatalogue({
        ownerRef: viewerOwnerRef,
        limit: 200,
        offset: cursor,
      });
      if (batch.length === 0) break;
      cursor += batch.length;
      for (const template of batch) {
        if (!visibleTo(template, viewerOwnerRef)) continue;
        visible.push(template);
      }
      if (batch.length < 200) break;
    }

    const search = query.search?.trim().toLowerCase() ?? '';
    const filtered = visible.filter((template) => {
      if (query.category !== undefined && template.category !== query.category) return false;
      if (query.tags !== undefined && query.tags.length > 0) {
        if (!query.tags.every((tag) => template.tags.includes(tag))) return false;
      }
      if (query.visibility !== undefined && template.visibility !== query.visibility) return false;
      if (search !== '') {
        const haystack =
          `${template.name} ${template.description} ${template.tags.join(' ')}`.toLowerCase();
        if (!haystack.includes(search)) return false;
      }
      return true;
    });

    const sort: TemplateSort = query.sort ?? 'recent';
    const sorted = [...filtered].sort((left, right) => {
      if (sort === 'name') return left.name.localeCompare(right.name);
      if (sort === 'popular') {
        if (right.useCount !== left.useCount) return right.useCount - left.useCount;
        return right.updatedAt.localeCompare(left.updatedAt);
      }
      return right.updatedAt.localeCompare(left.updatedAt);
    });

    const categories = TEMPLATE_CATEGORIES.map((id) => ({
      id,
      count: filtered.filter((template) => template.category === id).length,
    })).filter((entry) => entry.count > 0);

    const tagCounts = new Map<string, number>();
    for (const template of filtered) {
      for (const tag of template.tags) tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
    const tags = [...tagCounts.entries()]
      .map(([id, count]) => ({ id, count }))
      .sort((left, right) => right.count - left.count || left.id.localeCompare(right.id))
      .slice(0, 24);

    const page = sorted.slice(offset, offset + limit);
    const entries: TemplateListEntry[] = page.map((template) => {
      const verdict = usableBy(template, viewerOwnerRef);
      return { ...template, usable: verdict.usable, unusableReason: verdict.reason };
    });

    return {
      entries,
      total: filtered.length,
      nextCursor: offset + limit < filtered.length ? String(offset + limit) : null,
      categories,
      tags,
    };
  }

  async listRevisions(
    viewerOwnerRef: string,
    templateId: string,
  ): Promise<readonly AppTemplateRevision[]> {
    const template = await this.get(viewerOwnerRef, templateId);
    if (template === null) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
    }
    return await this.#templates.listRevisions(templateId);
  }

  /** Opens a copy record. Idempotency is decided here so both entry points share it. */
  async beginCopy(input: {
    readonly ownerRef: string;
    readonly kind: InstantiationKind;
    readonly idempotencyKey: string;
    readonly templateId: string | null;
    readonly templateRevision: number | null;
    readonly sourceProjectId: string | null;
  }): Promise<{ readonly record: AppInstantiation; readonly replayed: boolean }> {
    if (this.#instantiations === undefined) {
      throw new TemplateError('TEMPLATE_COPY_FAILED', 'copy records are not configured');
    }
    const existing = await this.#instantiations.findByIdempotencyKey(
      input.ownerRef,
      input.idempotencyKey,
    );
    if (existing !== null) {
      // The same key returns the same answer. Asking again is not an error unless
      // the first attempt failed, in which case the caller may retry deliberately
      // with a new key.
      if (existing.status === 'failed') {
        throw new TemplateError(
          'TEMPLATE_IDEMPOTENCY_REUSED',
          'that request already failed; retry with a new request key',
          { idempotencyKey: input.idempotencyKey, failureCode: existing.failureCode },
        );
      }
      return { record: existing, replayed: true };
    }
    const record = await this.#instantiations.create({
      id: this.#newId(),
      ownerRef: input.ownerRef,
      kind: input.kind,
      templateId: input.templateId,
      templateRevision: input.templateRevision,
      sourceProjectId: input.sourceProjectId,
      projectId: null,
      workspaceId: null,
      idempotencyKey: input.idempotencyKey,
      status: 'completed',
      failureCode: null,
      fileCount: 0,
      createdAt: this.#now().toISOString(),
      completedAt: null,
    });
    return { record, replayed: false };
  }

  async completeCopy(
    recordId: string,
    outcome: {
      readonly projectId: string;
      readonly workspaceId: string;
      readonly fileCount: number;
    },
    audit: {
      readonly ownerRef: string;
      readonly templateId: string | null;
      readonly sourceProjectId: string | null;
      readonly kind: InstantiationKind;
    },
  ): Promise<AppInstantiation> {
    if (this.#instantiations === undefined) {
      throw new TemplateError('TEMPLATE_COPY_FAILED', 'copy records are not configured');
    }
    const record = await this.#instantiations.complete(recordId, {
      ...outcome,
      completedAt: this.#now().toISOString(),
    });
    if (audit.templateId !== null) await this.#templates.incrementUse(audit.templateId);
    await this.#record({
      ownerRef: audit.ownerRef,
      templateId: audit.templateId,
      projectId: outcome.projectId,
      action: audit.kind === 'remix' ? 'application.remixed' : 'application.from_template',
      detail: {
        files: outcome.fileCount,
        sourceProjectId: audit.sourceProjectId,
      },
    });
    return record;
  }

  async failCopy(
    recordId: string,
    failureCode: string,
    audit: {
      readonly ownerRef: string;
      readonly templateId: string | null;
      readonly projectId: string | null;
    },
  ): Promise<void> {
    if (this.#instantiations === undefined) return;
    await this.#instantiations.fail(recordId, failureCode, this.#now().toISOString());
    await this.#record({
      ownerRef: audit.ownerRef,
      templateId: audit.templateId,
      projectId: audit.projectId,
      action: 'remix.failed',
      detail: { code: failureCode },
    });
  }

  /** Copies started today by this account, against the daily ceiling. */
  async copiesToday(ownerRef: string): Promise<number> {
    if (this.#instantiations === undefined) return 0;
    const start = new Date(this.#now().getTime() - 24 * 60 * 60 * 1000).toISOString();
    return await this.#instantiations.countSince(ownerRef, start);
  }

  async history(ownerRef: string, limit = 20): Promise<readonly AppInstantiation[]> {
    if (this.#instantiations === undefined) return [];
    return await this.#instantiations.listByOwner(ownerRef, limit);
  }
}
