/**
 * Postgres storage for the app metadata audit trail (Step 66).
 *
 * The same owner rule as the rest of this package: the owner comes from the
 * async scope, never from a request body, and a call made outside a scope
 * refuses before it reaches the database. A listing is scoped to one project
 * AND one owner, so a project id guessed from somewhere else returns nothing
 * rather than another account's history.
 *
 * The document itself is not here. It lives in `projects.metadata.app` and is
 * written through the project engine, which is what keeps the compare-and-set on
 * the project revision meaningful. This table only records what changed.
 */

import type {
  AppMetadataEventStore,
  MetadataEvent,
  MetadataEventAction,
} from '@veltravia/app-metadata-core';

import { assertOwnerMatch, requireOwner } from '../owner-scope.js';
import type { Queryable } from '../pool.js';

interface EventRow {
  id: string;
  project_id: string;
  owner_ref: string;
  action: string;
  revision: number;
  changed_fields: string[] | null;
  actor: string | null;
  occurred_at: Date;
}

function toEvent(row: EventRow): MetadataEvent {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    action: row.action as MetadataEventAction,
    revision: Number(row.revision),
    changedFields: row.changed_fields ?? [],
    actor: row.actor,
    occurredAt: row.occurred_at.toISOString(),
  };
}

export class PostgresAppMetadataEventStore implements AppMetadataEventStore {
  readonly #db: Queryable;

  constructor(db: Queryable) {
    this.#db = db;
  }

  async append(event: MetadataEvent): Promise<void> {
    const owner = requireOwner();
    assertOwnerMatch(event.ownerRef);
    await this.#db.query(
      `insert into app_metadata_events (
         id, project_id, owner_ref, action, revision, changed_fields, actor, occurred_at
       ) values ($1,$2,$3,$4,$5,$6::jsonb,$7,$8)`,
      [
        event.id,
        event.projectId,
        owner,
        event.action,
        event.revision,
        JSON.stringify(event.changedFields),
        event.actor,
        event.occurredAt,
      ],
    );
  }

  async list(projectId: string, ownerRef: string, limit = 50): Promise<MetadataEvent[]> {
    assertOwnerMatch(ownerRef);
    const bounded = Math.max(1, Math.min(limit, 200));
    const result = await this.#db.query<EventRow>(
      `select * from app_metadata_events
        where project_id = $1 and owner_ref = $2
        order by occurred_at desc, id desc
        limit $3`,
      [projectId, ownerRef, bounded],
    );
    return result.rows.map(toEvent);
  }
}
