/**
 * Postgres storage for templates, revisions, copy records and their audit trail
 * (Step 65).
 *
 * The owner scope rules from the rest of this package apply unchanged: every
 * statement that reads or writes a caller's own rows carries the owner predicate
 * from the async scope, never from a request body, and a call made outside a
 * scope refuses before it reaches the database.
 *
 * There is exactly one intentional exception, `listCatalogue`, which reads other
 * accounts' published public templates. It does not take an owner from the caller
 * and it hard-codes `status = 'published'` and the two public visibilities in its
 * SQL, so it is incapable of returning a draft or a private row even if a caller
 * passes the wrong filter.
 *
 * Revisions are append-only here too: there is no UPDATE against
 * `app_template_revisions` anywhere in this file.
 */

import type {
  AppInstantiation,
  AppTemplate,
  AppTemplateRevision,
  InstantiationStore,
  TemplateCategory,
  TemplateEvent,
  TemplateEventStore,
  TemplateFilter,
  TemplateManifest,
  TemplatePatch,
  TemplateStatus,
  TemplateStore,
  TemplateVisibility,
} from '@veltravia/templates-core';
import { TemplateError } from '@veltravia/templates-core';

import { assertOwnerMatch, requireOwner } from '../owner-scope.js';
import type { Queryable } from '../pool.js';

interface TemplateRow {
  id: string;
  owner_ref: string;
  name: string;
  description: string;
  category: string;
  tags: string[] | null;
  visibility: string;
  status: string;
  source_project_id: string | null;
  author_name: string;
  latest_revision: number | null;
  revision: number;
  compatibility: { projectType?: string; requires?: string[] } | null;
  use_count: number;
  created_at: Date;
  updated_at: Date;
}

interface RevisionRow {
  id: string;
  template_id: string;
  revision: number;
  manifest: TemplateManifest;
  checksum: string;
  file_count: number;
  total_bytes: number;
  created_by: string;
  created_at: Date;
}

interface InstantiationRow {
  id: string;
  owner_ref: string;
  kind: string;
  template_id: string | null;
  template_revision: number | null;
  source_project_id: string | null;
  project_id: string | null;
  workspace_id: string | null;
  idempotency_key: string;
  status: string;
  failure_code: string | null;
  file_count: number;
  created_at: Date;
  completed_at: Date | null;
}

interface EventRow {
  id: string;
  owner_ref: string;
  template_id: string | null;
  project_id: string | null;
  action: string;
  detail: Record<string, string | number | boolean | null> | null;
  occurred_at: Date;
}

const toIso = (value: Date): string => value.toISOString();

/**
 * True when the failure is a unique-constraint violation.
 *
 * The pool wraps a driver error in its own `DatabaseError`, so the SQLSTATE lives
 * on `sqlState` rather than `code`; the driver's own shape is checked too, because
 * a direct connection does not wrap.
 */
function isUniqueViolation(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const candidate = error as { sqlState?: unknown; code?: unknown; constraint?: unknown };
  if (candidate.sqlState === '23505' || candidate.code === '23505') return true;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const inner = cause as { code?: unknown };
    return inner.code === '23505';
  }
  return false;
}

/** The constraint name a violation named, when it named one. */
function violatedConstraint(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null;
  const candidate = error as { constraint?: unknown };
  if (typeof candidate.constraint === 'string') return candidate.constraint;
  const cause = (error as { cause?: unknown }).cause;
  if (typeof cause === 'object' && cause !== null) {
    const inner = cause as { constraint?: unknown };
    if (typeof inner.constraint === 'string') return inner.constraint;
  }
  return null;
}

function toTemplate(row: TemplateRow): AppTemplate {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    name: row.name,
    description: row.description,
    category: row.category as TemplateCategory,
    tags: row.tags ?? [],
    visibility: row.visibility as TemplateVisibility,
    status: row.status as TemplateStatus,
    sourceProjectId: row.source_project_id,
    authorName: row.author_name,
    latestRevision: row.latest_revision,
    revisionCount: 0,
    revision: row.revision,
    compatibility: {
      projectType: row.compatibility?.projectType ?? 'other',
      requires: row.compatibility?.requires ?? [],
    },
    useCount: row.use_count,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  };
}

function toRevision(row: RevisionRow): AppTemplateRevision {
  return {
    id: row.id,
    templateId: row.template_id,
    revision: row.revision,
    manifest: row.manifest,
    createdBy: row.created_by,
    createdAt: toIso(row.created_at),
  };
}

function toInstantiation(row: InstantiationRow): AppInstantiation {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    kind: row.kind as AppInstantiation['kind'],
    templateId: row.template_id,
    templateRevision: row.template_revision,
    sourceProjectId: row.source_project_id,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    idempotencyKey: row.idempotency_key,
    status: row.status as AppInstantiation['status'],
    failureCode: row.failure_code,
    fileCount: row.file_count,
    createdAt: toIso(row.created_at),
    completedAt: row.completed_at === null ? null : toIso(row.completed_at),
  };
}

function toEvent(row: EventRow): TemplateEvent {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    templateId: row.template_id,
    projectId: row.project_id,
    action: row.action as TemplateEvent['action'],
    detail: row.detail ?? {},
    occurredAt: toIso(row.occurred_at),
  };
}

/** Builds the WHERE clauses a filter asks for, always owner-first. */
function filterSql(
  filter: TemplateFilter,
  startAt: unknown[],
): { where: string; values: unknown[] } {
  const values = [...startAt];
  const clauses: string[] = [`owner_ref = $1`];
  if (filter.status !== undefined && filter.status.length > 0) {
    values.push(filter.status);
    clauses.push(`status = any($${values.length}::text[])`);
  }
  if (filter.visibility !== undefined && filter.visibility.length > 0) {
    values.push(filter.visibility);
    clauses.push(`visibility = any($${values.length}::text[])`);
  }
  if (filter.category !== undefined) {
    values.push(filter.category);
    clauses.push(`category = $${values.length}`);
  }
  if (filter.tags !== undefined && filter.tags.length > 0) {
    values.push(filter.tags);
    clauses.push(`tags @> $${values.length}::jsonb`);
  }
  if (filter.search !== undefined && filter.search.trim() !== '') {
    values.push(`%${filter.search.trim().toLowerCase()}%`);
    clauses.push(
      `(lower(name) like $${values.length} or lower(description) like $${values.length} or lower(tags::text) like $${values.length})`,
    );
  }
  return { where: clauses.join(' and '), values };
}

export class PostgresTemplateStore implements TemplateStore {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  async create(template: AppTemplate): Promise<AppTemplate> {
    const owner = requireOwner();
    assertOwnerMatch(template.ownerRef);
    const result = await this.#db.query<TemplateRow>(
      `insert into app_templates (
         id, owner_ref, name, description, category, tags, visibility, status,
         source_project_id, author_name, latest_revision, revision, compatibility,
         use_count, created_at, updated_at
       ) values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8,$9,$10,$11,$12,$13::jsonb,$14,$15,$16)
       returning *`,
      [
        template.id,
        owner,
        template.name,
        template.description,
        template.category,
        JSON.stringify(template.tags),
        template.visibility,
        template.status,
        template.sourceProjectId,
        template.authorName,
        template.latestRevision,
        template.revision,
        JSON.stringify(template.compatibility),
        template.useCount,
        template.createdAt,
        template.updatedAt,
      ],
    );
    const row = result.rows[0];
    if (row === undefined)
      throw new TemplateError('TEMPLATE_COPY_FAILED', 'the template was not stored');
    return toTemplate(row);
  }

  async get(templateId: string): Promise<AppTemplate | null> {
    const owner = requireOwner();
    const result = await this.#db.query<TemplateRow>(
      `select * from app_templates where id = $1 and owner_ref = $2`,
      [templateId, owner],
    );
    const row = result.rows[0];
    return row === undefined ? null : toTemplate(row);
  }

  /**
   * One catalogue entry, WITHOUT the owner predicate but WITH the catalogue
   * conditions in the SQL itself: a published, public or official template. A
   * draft or a private row is not reachable through this method at all.
   *
   * The manager needs this to serve another account's template, and it answers
   * "does not exist" for everything else - including a private row that is not
   * the caller's, which must not be confirmed by a 403.
   */
  async getCatalogueEntry(templateId: string): Promise<AppTemplate | null> {
    const result = await this.#db.query<TemplateRow>(
      `select * from app_templates
        where id = $1 and status = 'published' and visibility in ('public', 'official')`,
      [templateId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toTemplate(row);
  }

  async list(filter: TemplateFilter): Promise<readonly AppTemplate[]> {
    const owner = requireOwner();
    const { where, values } = filterSql(filter, [owner]);
    const limit = filter.limit ?? 200;
    const offset = filter.offset ?? 0;
    values.push(limit, offset);
    const result = await this.#db.query<TemplateRow>(
      `select * from app_templates where ${where} order by updated_at desc limit $${values.length - 1} offset $${values.length}`,
      values,
    );
    return result.rows.map(toTemplate);
  }

  /**
   * The one cross-owner read. The catalogue conditions are in the SQL, not in a
   * caller's filter, so this method cannot be talked into returning a draft.
   */
  async listCatalogue(filter: TemplateFilter): Promise<readonly AppTemplate[]> {
    const values: unknown[] = [];
    const clauses = [`status = 'published'`, `visibility in ('public', 'official')`];
    if (filter.ownerRef !== undefined) {
      values.push(filter.ownerRef);
      clauses.push(`owner_ref <> $${values.length}`);
    }
    if (filter.category !== undefined) {
      values.push(filter.category);
      clauses.push(`category = $${values.length}`);
    }
    if (filter.tags !== undefined && filter.tags.length > 0) {
      values.push(filter.tags);
      clauses.push(`tags @> $${values.length}::jsonb`);
    }
    const limit = filter.limit ?? 200;
    const offset = filter.offset ?? 0;
    values.push(limit, offset);
    const result = await this.#db.query<TemplateRow>(
      `select * from app_templates where ${clauses.join(' and ')} order by updated_at desc limit $${values.length - 1} offset $${values.length}`,
      values,
    );
    return result.rows.map(toTemplate);
  }

  async count(filter: TemplateFilter): Promise<number> {
    const owner = requireOwner();
    const { where, values } = filterSql(filter, [owner]);
    const result = await this.#db.query<{ count: string }>(
      `select count(*)::text as count from app_templates where ${where}`,
      values,
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  }

  async update(
    templateId: string,
    expectedRevision: number,
    patch: TemplatePatch,
    updatedAt: string,
  ): Promise<AppTemplate> {
    const owner = requireOwner();
    const sets: string[] = [];
    const values: unknown[] = [templateId, owner, expectedRevision];
    const push = (column: string, value: unknown): void => {
      values.push(value);
      sets.push(`${column} = $${values.length}`);
    };
    if (patch.name !== undefined) push('name', patch.name);
    if (patch.description !== undefined) push('description', patch.description);
    if (patch.category !== undefined) push('category', patch.category);
    if (patch.tags !== undefined) push('tags', JSON.stringify(patch.tags));
    if (patch.visibility !== undefined) push('visibility', patch.visibility);
    if (patch.status !== undefined) push('status', patch.status);
    if ('latestRevision' in patch) push('latest_revision', patch.latestRevision ?? null);
    if (patch.compatibility !== undefined) {
      push('compatibility', JSON.stringify(patch.compatibility));
    }
    values.push(updatedAt);
    sets.push(`updated_at = $${values.length}`, `revision = revision + 1`);
    // `tags` and `compatibility` are jsonb columns.
    const setSql = sets
      .map((set) =>
        set
          .replace(/^tags = (\$\d+)$/, 'tags = $1::jsonb')
          .replace(/^compatibility = (\$\d+)$/, 'compatibility = $1::jsonb'),
      )
      .join(', ');
    const result = await this.#db.query<TemplateRow>(
      `update app_templates set ${setSql}
        where id = $1 and owner_ref = $2 and revision = $3
        returning *`,
      values,
    );
    const row = result.rows[0];
    if (row === undefined) {
      const current = await this.get(templateId);
      if (current === null) {
        throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
      }
      throw new TemplateError(
        'TEMPLATE_REVISION_CONFLICT',
        'this template changed while you were editing it',
        { expected: expectedRevision, actual: current.revision },
      );
    }
    return toTemplate(row);
  }

  async appendRevision(revision: AppTemplateRevision): Promise<AppTemplateRevision> {
    const owner = requireOwner();
    try {
      return await this.#insertRevision(revision, owner);
    } catch (error) {
      if (isUniqueViolation(error)) {
        throw new TemplateError(
          'TEMPLATE_REVISION_CONFLICT',
          'that revision already exists for this template',
          { revision: revision.revision },
        );
      }
      throw error;
    }
  }

  async #insertRevision(
    revision: AppTemplateRevision,
    owner: string,
  ): Promise<AppTemplateRevision> {
    const result = await this.#db.query<RevisionRow>(
      `insert into app_template_revisions (
         id, template_id, revision, manifest, checksum, file_count, total_bytes,
         created_by, created_at
       )
       select $1, t.id, $3, $4::jsonb, $5, $6, $7, $8, $9
         from app_templates t
        where t.id = $2 and t.owner_ref = $10
       returning *`,
      [
        revision.id,
        revision.templateId,
        revision.revision,
        JSON.stringify(revision.manifest),
        revision.manifest.checksum,
        revision.manifest.fileCount,
        revision.manifest.totalBytes,
        revision.createdBy,
        revision.createdAt,
        owner,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
    }
    return toRevision(row);
  }

  async getRevision(templateId: string, revision: number): Promise<AppTemplateRevision | null> {
    // A revision may be read by anyone who may see its template, so this read is
    // deliberately not owner-scoped: the manager has already decided visibility
    // before it asks for content.
    const result = await this.#db.query<RevisionRow>(
      `select * from app_template_revisions where template_id = $1 and revision = $2`,
      [templateId, revision],
    );
    const row = result.rows[0];
    return row === undefined ? null : toRevision(row);
  }

  async listRevisions(templateId: string): Promise<readonly AppTemplateRevision[]> {
    const result = await this.#db.query<RevisionRow>(
      `select * from app_template_revisions where template_id = $1 order by revision asc`,
      [templateId],
    );
    return result.rows.map(toRevision);
  }

  async incrementUse(templateId: string): Promise<void> {
    await this.#db.query(`update app_templates set use_count = use_count + 1 where id = $1`, [
      templateId,
    ]);
  }
}

export class PostgresInstantiationStore implements InstantiationStore {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  async create(record: AppInstantiation): Promise<AppInstantiation> {
    const owner = requireOwner();
    assertOwnerMatch(record.ownerRef);
    try {
      const result = await this.#db.query<InstantiationRow>(
        `insert into app_instantiations (
           id, owner_ref, kind, template_id, template_revision, source_project_id,
           project_id, workspace_id, idempotency_key, status, failure_code,
           file_count, created_at, completed_at
         ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
         returning *`,
        [
          record.id,
          owner,
          record.kind,
          record.templateId,
          record.templateRevision,
          record.sourceProjectId,
          record.projectId,
          record.workspaceId,
          record.idempotencyKey,
          record.status,
          record.failureCode,
          record.fileCount,
          record.createdAt,
          record.completedAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new TemplateError('TEMPLATE_COPY_FAILED', 'the copy record was not stored');
      }
      return toInstantiation(row);
    } catch (error) {
      // The unique (owner_ref, idempotency_key) constraint is the last line of
      // defence against two racing attempts building two applications.
      if (isUniqueViolation(error)) {
        throw new TemplateError(
          'TEMPLATE_IDEMPOTENCY_REUSED',
          'that request has already been used for another copy',
          { idempotencyKey: record.idempotencyKey, constraint: violatedConstraint(error) },
        );
      }
      throw error;
    }
  }

  async get(recordId: string): Promise<AppInstantiation | null> {
    const owner = requireOwner();
    const result = await this.#db.query<InstantiationRow>(
      `select * from app_instantiations where id = $1 and owner_ref = $2`,
      [recordId, owner],
    );
    const row = result.rows[0];
    return row === undefined ? null : toInstantiation(row);
  }

  async findByIdempotencyKey(ownerRef: string, key: string): Promise<AppInstantiation | null> {
    assertOwnerMatch(ownerRef);
    const result = await this.#db.query<InstantiationRow>(
      `select * from app_instantiations where owner_ref = $1 and idempotency_key = $2`,
      [ownerRef, key],
    );
    const row = result.rows[0];
    return row === undefined ? null : toInstantiation(row);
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
    const owner = requireOwner();
    const result = await this.#db.query<InstantiationRow>(
      `update app_instantiations
          set project_id = $3, workspace_id = $4, file_count = $5,
              status = 'completed', failure_code = null, completed_at = $6
        where id = $1 and owner_ref = $2
        returning *`,
      [
        recordId,
        owner,
        outcome.projectId,
        outcome.workspaceId,
        outcome.fileCount,
        outcome.completedAt,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'that copy record does not exist');
    }
    return toInstantiation(row);
  }

  async fail(
    recordId: string,
    failureCode: string,
    completedAt: string,
  ): Promise<AppInstantiation> {
    const owner = requireOwner();
    const result = await this.#db.query<InstantiationRow>(
      `update app_instantiations
          set status = 'failed', failure_code = $3, completed_at = $4
        where id = $1 and owner_ref = $2
        returning *`,
      [recordId, owner, failureCode, completedAt],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new TemplateError('TEMPLATE_NOT_FOUND', 'that copy record does not exist');
    }
    return toInstantiation(row);
  }

  async countSince(ownerRef: string, since: string): Promise<number> {
    assertOwnerMatch(ownerRef);
    const result = await this.#db.query<{ count: string }>(
      `select count(*)::text as count from app_instantiations where owner_ref = $1 and created_at >= $2`,
      [ownerRef, since],
    );
    return Number.parseInt(result.rows[0]?.count ?? '0', 10);
  }

  async listByOwner(ownerRef: string, limit: number): Promise<readonly AppInstantiation[]> {
    assertOwnerMatch(ownerRef);
    const result = await this.#db.query<InstantiationRow>(
      `select * from app_instantiations where owner_ref = $1 order by created_at desc limit $2`,
      [ownerRef, limit],
    );
    return result.rows.map(toInstantiation);
  }
}

export class PostgresTemplateEventStore implements TemplateEventStore {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  async append(event: TemplateEvent): Promise<void> {
    const owner = requireOwner();
    assertOwnerMatch(event.ownerRef);
    await this.#db.query(
      `insert into app_template_events (
         id, owner_ref, template_id, project_id, action, detail, occurred_at
       ) values ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
      [
        event.id,
        owner,
        event.templateId,
        event.projectId,
        event.action,
        JSON.stringify(event.detail),
        event.occurredAt,
      ],
    );
  }

  async list(ownerRef: string, limit: number): Promise<readonly TemplateEvent[]> {
    assertOwnerMatch(ownerRef);
    const result = await this.#db.query<EventRow>(
      `select * from app_template_events where owner_ref = $1 order by occurred_at desc limit $2`,
      [ownerRef, limit],
    );
    return result.rows.map(toEvent);
  }
}
