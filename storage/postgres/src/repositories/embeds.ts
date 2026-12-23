/**
 * Postgres storage for embed configurations (Step 71).
 *
 * Two properties this file owns, both enforced by the database rather than by the
 * caller remembering: the token hash is unique (so a token cannot name two
 * configurations), and every update is a compare-and-set on `revision`, so two
 * owners editing at once cannot overwrite each other's allowlist.
 */
import type { EmbedConfiguration, EmbedEvent, EmbedStore } from '@veltravia/embed-core';

import { EmbedError } from '@veltravia/embed-core';

import type { Database, Queryable } from '../index.js';

interface EmbedRow {
  id: string;
  project_id: string;
  owner_ref: string;
  name: string;
  token_hash: string;
  token_hint: string;
  origins: string[];
  status: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
  expires_at: Date | null;
  activated_at: Date | null;
  revoked_at: Date | null;
  revoked_by: string | null;
}

const COLUMNS = `id, project_id, owner_ref, name, token_hash, token_hint, origins, status,
  revision, created_at, updated_at, expires_at, activated_at, revoked_at, revoked_by`;

function configurationOf(row: EmbedRow): EmbedConfiguration {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    name: row.name,
    tokenHash: row.token_hash,
    tokenHint: row.token_hint,
    origins: row.origins,
    status: row.status as EmbedConfiguration['status'],
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    expiresAt: row.expires_at === null ? null : row.expires_at.toISOString(),
    revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
    revokedBy: row.revoked_by,
    activatedAt: row.activated_at === null ? null : row.activated_at.toISOString(),
  };
}

export class PostgresEmbedStore implements EmbedStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async #appendEvent(tx: Queryable, event: EmbedEvent): Promise<void> {
    await tx.query(
      `insert into app_embed_events (id, embed_id, project_id, kind, actor, occurred_at, detail)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        event.id,
        event.embedId,
        event.projectId,
        event.kind,
        event.actor,
        event.occurredAt,
        JSON.stringify(event.detail),
      ],
    );
  }

  async create(configuration: EmbedConfiguration, event: EmbedEvent): Promise<EmbedConfiguration> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<EmbedRow>(
        `insert into app_embeds (${COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)
         returning ${COLUMNS}`,
        [
          configuration.id,
          configuration.projectId,
          configuration.ownerRef,
          configuration.name,
          configuration.tokenHash,
          configuration.tokenHint,
          configuration.origins,
          configuration.status,
          configuration.revision,
          configuration.createdAt,
          configuration.updatedAt,
          configuration.expiresAt,
          configuration.activatedAt,
          configuration.revokedAt,
          configuration.revokedBy,
        ],
      );
      const row = result.rows[0];
      if (row === undefined)
        throw new EmbedError('EMBED_INVALID_REQUEST', 'The embed was not saved.');
      await this.#appendEvent(tx, event);
      return configurationOf(row);
    });
  }

  async get(embedId: string): Promise<EmbedConfiguration | null> {
    const result = await this.#db.query<EmbedRow>(
      `select ${COLUMNS} from app_embeds where id = $1`,
      [embedId],
    );
    const row = result.rows[0];
    return row === undefined ? null : configurationOf(row);
  }

  async findByTokenHash(tokenHash: string): Promise<EmbedConfiguration | null> {
    const result = await this.#db.query<EmbedRow>(
      `select ${COLUMNS} from app_embeds where token_hash = $1`,
      [tokenHash],
    );
    const row = result.rows[0];
    return row === undefined ? null : configurationOf(row);
  }

  async listForProject(projectId: string): Promise<readonly EmbedConfiguration[]> {
    const result = await this.#db.query<EmbedRow>(
      `select ${COLUMNS} from app_embeds where project_id = $1 order by created_at desc`,
      [projectId],
    );
    return result.rows.map(configurationOf);
  }

  async update(
    configuration: EmbedConfiguration,
    expectedRevision: number,
    event: EmbedEvent,
  ): Promise<EmbedConfiguration> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<EmbedRow>(
        `update app_embeds
         set name = $3, origins = $4, status = $5, revision = revision + 1, updated_at = $6,
             expires_at = $7, activated_at = $8, revoked_at = $9, revoked_by = $10
         where id = $1 and revision = $2
         returning ${COLUMNS}`,
        [
          configuration.id,
          expectedRevision,
          configuration.name,
          configuration.origins,
          configuration.status,
          configuration.updatedAt,
          configuration.expiresAt,
          configuration.activatedAt,
          configuration.revokedAt,
          configuration.revokedBy,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new EmbedError('EMBED_REVISION_CONFLICT', 'This embed changed. Reload it.');
      }
      await this.#appendEvent(tx, event);
      return configurationOf(row);
    });
  }

  async appendEvent(event: EmbedEvent): Promise<void> {
    await this.#appendEvent(this.#db, event);
  }

  async history(embedId: string): Promise<readonly EmbedEvent[]> {
    const result = await this.#db.query<{
      id: string;
      embed_id: string;
      project_id: string;
      kind: string;
      actor: string;
      occurred_at: Date;
      detail: Record<string, unknown>;
    }>(
      `select id, embed_id, project_id, kind, actor, occurred_at, detail
       from app_embed_events where embed_id = $1 order by occurred_at, id`,
      [embedId],
    );
    return result.rows.map((row) => ({
      id: row.id,
      embedId: row.embed_id,
      projectId: row.project_id,
      kind: row.kind as EmbedEvent['kind'],
      actor: row.actor,
      occurredAt: row.occurred_at.toISOString(),
      detail: row.detail,
    }));
  }
}
