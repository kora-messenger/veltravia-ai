/**
 * Storage ports for templates, and in-memory implementations for development.
 *
 * Two rules the interfaces make visible:
 *
 *  - Every write that changes a template carries the revision the caller last
 *    saw. A concurrent update is a conflict, never a last-writer-wins overwrite.
 *  - A revision is append-only. There is no `updateRevision` in the port at all,
 *    so a later change cannot quietly rewrite what a template handed out.
 *
 * The in-memory stores are the development answer, exactly like the project
 * engine's: the same calls run against PostgreSQL when a database is configured.
 */

import { TemplateError } from './errors.js';
import type {
  AppInstantiation,
  AppTemplate,
  AppTemplateRevision,
  InstantiationKind,
  TemplateCategory,
  TemplateStatus,
  TemplateVisibility,
} from './types.js';

/** Fields a caller may change on a template's own row. */
export interface TemplatePatch {
  readonly name?: string | undefined;
  readonly description?: string | undefined;
  readonly category?: TemplateCategory | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly visibility?: TemplateVisibility | undefined;
  readonly status?: TemplateStatus | undefined;
  readonly latestRevision?: number | null | undefined;
  readonly compatibility?: AppTemplate['compatibility'] | undefined;
}

export interface TemplateFilter {
  readonly ownerRef?: string | undefined;
  readonly visibility?: readonly TemplateVisibility[] | undefined;
  readonly status?: readonly TemplateStatus[] | undefined;
  readonly category?: TemplateCategory | undefined;
  readonly tags?: readonly string[] | undefined;
  readonly search?: string | undefined;
  readonly limit?: number | undefined;
  readonly offset?: number | undefined;
}

export interface TemplateStore {
  create(template: AppTemplate): Promise<AppTemplate>;
  /** One of the caller's OWN templates. */
  get(templateId: string): Promise<AppTemplate | null>;
  /**
   * A catalogue entry: another account's template, returned only when it is
   * published AND public or official.
   *
   * Like `listCatalogue`, the conditions live in the implementation (in SQL, for
   * the Postgres store) rather than in a caller's filter, so this read cannot be
   * widened into "give me any row by id".
   */
  getCatalogueEntry(templateId: string): Promise<AppTemplate | null>;
  /** The caller's OWN templates. Always owner-scoped: this is the read that must
   *  never be able to see another account's row. */
  list(filter: TemplateFilter): Promise<readonly AppTemplate[]>;
  /**
   * The public catalogue: other accounts' published templates.
   *
   * This is the ONE cross-owner read in this package, and it is deliberately
   * narrow: an implementation must hard-code `status = 'published'` and
   * `visibility in ('public','official')` in the query itself, so a mistake in
   * the caller cannot turn it into a general read. A draft or a private template
   * is not expressible through this port at all.
   */
  listCatalogue(filter: TemplateFilter): Promise<readonly AppTemplate[]>;
  count(filter: TemplateFilter): Promise<number>;
  /** Compare-and-set on `revision`; a stale revision throws a conflict. */
  update(
    templateId: string,
    expectedRevision: number,
    patch: TemplatePatch,
    updatedAt: string,
  ): Promise<AppTemplate>;
  /** Adds a revision. The revision number is assigned by the store, so two
   *  writers cannot claim the same one. */
  appendRevision(revision: AppTemplateRevision): Promise<AppTemplateRevision>;
  getRevision(templateId: string, revision: number): Promise<AppTemplateRevision | null>;
  listRevisions(templateId: string): Promise<readonly AppTemplateRevision[]>;
  incrementUse(templateId: string): Promise<void>;
}

export interface InstantiationStore {
  create(record: AppInstantiation): Promise<AppInstantiation>;
  get(recordId: string): Promise<AppInstantiation | null>;
  findByIdempotencyKey(ownerRef: string, key: string): Promise<AppInstantiation | null>;
  complete(
    recordId: string,
    outcome: {
      readonly projectId: string;
      readonly workspaceId: string;
      readonly fileCount: number;
      readonly completedAt: string;
    },
  ): Promise<AppInstantiation>;
  fail(recordId: string, failureCode: string, completedAt: string): Promise<AppInstantiation>;
  /** Copies started by an account since a timestamp, for the daily ceiling. */
  countSince(ownerRef: string, since: string): Promise<number>;
  listByOwner(ownerRef: string, limit: number): Promise<readonly AppInstantiation[]>;
}

/** Audit events. Never carries file content or a credential value. */
export interface TemplateEvent {
  readonly id: string;
  readonly ownerRef: string;
  readonly templateId: string | null;
  readonly projectId: string | null;
  readonly action:
    | 'template.created'
    | 'template.updated'
    | 'template.published'
    | 'template.unpublished'
    | 'template.archived'
    | 'template.revision.added'
    | 'application.from_template'
    | 'application.remixed'
    | 'remix.failed'
    | 'authorization.denied';
  readonly detail: Record<string, string | number | boolean | null>;
  readonly occurredAt: string;
}

export interface TemplateEventStore {
  append(event: TemplateEvent): Promise<void>;
  list(ownerRef: string, limit: number): Promise<readonly TemplateEvent[]>;
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

function matches(template: AppTemplate, filter: TemplateFilter): boolean {
  if (filter.ownerRef !== undefined && template.ownerRef !== filter.ownerRef) return false;
  if (filter.visibility !== undefined && !filter.visibility.includes(template.visibility)) {
    return false;
  }
  if (filter.status !== undefined && !filter.status.includes(template.status)) return false;
  if (filter.category !== undefined && template.category !== filter.category) return false;
  if (filter.tags !== undefined && filter.tags.length > 0) {
    if (!filter.tags.every((tag) => template.tags.includes(tag))) return false;
  }
  if (filter.search !== undefined && filter.search.trim() !== '') {
    const needle = filter.search.trim().toLowerCase();
    const haystack = `${template.name} ${template.description} ${template.tags.join(' ')}`;
    if (!haystack.toLowerCase().includes(needle)) return false;
  }
  return true;
}

export class InMemoryTemplateStore implements TemplateStore {
  readonly #templates = new Map<string, AppTemplate>();
  readonly #revisions = new Map<string, AppTemplateRevision[]>();

  async create(template: AppTemplate): Promise<AppTemplate> {
    this.#templates.set(template.id, clone(template));
    return clone(template);
  }

  async get(templateId: string): Promise<AppTemplate | null> {
    const found = this.#templates.get(templateId);
    return found === undefined ? null : clone(found);
  }

  async getCatalogueEntry(templateId: string): Promise<AppTemplate | null> {
    const found = this.#templates.get(templateId);
    if (found === undefined) return null;
    if (found.status !== 'published') return null;
    if (found.visibility !== 'public' && found.visibility !== 'official') return null;
    return clone(found);
  }

  async list(filter: TemplateFilter): Promise<readonly AppTemplate[]> {
    const all = [...this.#templates.values()].filter((item) => matches(item, filter));
    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? all.length;
    return all.slice(offset, offset + limit).map(clone);
  }

  async listCatalogue(filter: TemplateFilter): Promise<readonly AppTemplate[]> {
    const all = [...this.#templates.values()].filter(
      (item) =>
        item.status === 'published' &&
        (item.visibility === 'public' || item.visibility === 'official') &&
        (filter.ownerRef === undefined || item.ownerRef !== filter.ownerRef) &&
        matches(item, { ...filter, ownerRef: undefined, status: undefined, visibility: undefined }),
    );
    const offset = filter.offset ?? 0;
    const limit = filter.limit ?? all.length;
    return all.slice(offset, offset + limit).map(clone);
  }

  async count(filter: TemplateFilter): Promise<number> {
    return [...this.#templates.values()].filter((item) => matches(item, filter)).length;
  }

  async update(
    templateId: string,
    expectedRevision: number,
    patch: TemplatePatch,
    updatedAt: string,
  ): Promise<AppTemplate> {
    const current = this.#templates.get(templateId);
    if (current === undefined) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
    }
    if (current.revision !== expectedRevision) {
      throw new TemplateError(
        'TEMPLATE_REVISION_CONFLICT',
        'this template changed while you were editing it',
        { expected: expectedRevision, actual: current.revision },
      );
    }
    const next: AppTemplate = {
      ...current,
      ...('name' in patch && patch.name !== undefined ? { name: patch.name } : {}),
      ...('description' in patch && patch.description !== undefined
        ? { description: patch.description }
        : {}),
      ...('category' in patch && patch.category !== undefined ? { category: patch.category } : {}),
      ...('tags' in patch && patch.tags !== undefined ? { tags: [...patch.tags] } : {}),
      ...('visibility' in patch && patch.visibility !== undefined
        ? { visibility: patch.visibility }
        : {}),
      ...('status' in patch && patch.status !== undefined ? { status: patch.status } : {}),
      ...('latestRevision' in patch ? { latestRevision: patch.latestRevision ?? null } : {}),
      ...('compatibility' in patch && patch.compatibility !== undefined
        ? { compatibility: patch.compatibility }
        : {}),
      revision: current.revision + 1,
      updatedAt,
    };
    this.#templates.set(templateId, next);
    return clone(next);
  }

  async appendRevision(revision: AppTemplateRevision): Promise<AppTemplateRevision> {
    const list = this.#revisions.get(revision.templateId) ?? [];
    if (list.some((item) => item.revision === revision.revision)) {
      throw new TemplateError('TEMPLATE_REVISION_CONFLICT', 'that revision already exists', {
        revision: revision.revision,
      });
    }
    list.push(clone(revision));
    this.#revisions.set(revision.templateId, list);
    return clone(revision);
  }

  async getRevision(templateId: string, revision: number): Promise<AppTemplateRevision | null> {
    const found = (this.#revisions.get(templateId) ?? []).find(
      (item) => item.revision === revision,
    );
    return found === undefined ? null : clone(found);
  }

  async listRevisions(templateId: string): Promise<readonly AppTemplateRevision[]> {
    return (this.#revisions.get(templateId) ?? []).map(clone);
  }

  async incrementUse(templateId: string): Promise<void> {
    const current = this.#templates.get(templateId);
    if (current === undefined) return;
    this.#templates.set(templateId, { ...current, useCount: current.useCount + 1 });
  }
}

export class InMemoryInstantiationStore implements InstantiationStore {
  readonly #records = new Map<string, AppInstantiation>();

  async create(record: AppInstantiation): Promise<AppInstantiation> {
    for (const existing of this.#records.values()) {
      if (
        existing.ownerRef === record.ownerRef &&
        existing.idempotencyKey === record.idempotencyKey
      ) {
        throw new TemplateError(
          'TEMPLATE_IDEMPOTENCY_REUSED',
          'that request has already been used for another copy',
          { idempotencyKey: record.idempotencyKey },
        );
      }
    }
    this.#records.set(record.id, clone(record));
    return clone(record);
  }

  async get(recordId: string): Promise<AppInstantiation | null> {
    const found = this.#records.get(recordId);
    return found === undefined ? null : clone(found);
  }

  async findByIdempotencyKey(ownerRef: string, key: string): Promise<AppInstantiation | null> {
    for (const record of this.#records.values()) {
      if (record.ownerRef === ownerRef && record.idempotencyKey === key) return clone(record);
    }
    return null;
  }

  async complete(
    recordId: string,
    outcome: {
      readonly projectId: string;
      readonly workspaceId: string;
      readonly fileCount: number;
      readonly completedAt: string;
    },
  ): Promise<AppInstantiation> {
    const current = this.#records.get(recordId);
    if (current === undefined) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'that copy record does not exist');
    }
    const next: AppInstantiation = {
      ...current,
      projectId: outcome.projectId,
      workspaceId: outcome.workspaceId,
      fileCount: outcome.fileCount,
      status: 'completed',
      failureCode: null,
      completedAt: outcome.completedAt,
    };
    this.#records.set(recordId, next);
    return clone(next);
  }

  async fail(
    recordId: string,
    failureCode: string,
    completedAt: string,
  ): Promise<AppInstantiation> {
    const current = this.#records.get(recordId);
    if (current === undefined) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'that copy record does not exist');
    }
    const next: AppInstantiation = {
      ...current,
      status: 'failed',
      failureCode,
      completedAt,
    };
    this.#records.set(recordId, next);
    return clone(next);
  }

  async countSince(ownerRef: string, since: string): Promise<number> {
    return [...this.#records.values()].filter(
      (record) => record.ownerRef === ownerRef && record.createdAt >= since,
    ).length;
  }

  async listByOwner(ownerRef: string, limit: number): Promise<readonly AppInstantiation[]> {
    return [...this.#records.values()]
      .filter((record) => record.ownerRef === ownerRef)
      .sort((left, right) => right.createdAt.localeCompare(left.createdAt))
      .slice(0, limit)
      .map(clone);
  }
}

export class InMemoryTemplateEventStore implements TemplateEventStore {
  readonly #events: TemplateEvent[] = [];

  async append(event: TemplateEvent): Promise<void> {
    this.#events.push(clone(event));
  }

  async list(ownerRef: string, limit: number): Promise<readonly TemplateEvent[]> {
    return this.#events
      .filter((event) => event.ownerRef === ownerRef)
      .sort((left, right) => right.occurredAt.localeCompare(left.occurredAt))
      .slice(0, limit)
      .map(clone);
  }
}

/** A copy record that has not finished yet. Used by the daily ceiling, which
 *  counts attempts rather than successes. */
export function isOpen(record: AppInstantiation): boolean {
  return record.status === 'completed' && record.projectId === null;
}

export type { InstantiationKind };
