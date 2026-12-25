/**
 * Activity storage (Step 80).
 *
 * Append-only, owner-scoped, keyset-paginated. Every read carries `owner_ref = $1` in the SQL
 * predicate rather than filtering afterwards, so another owner's activity is not readable by
 * id or by cursor. Ingestion is idempotent on (owner, orchestration, sequence): a replayed
 * engine response inserts nothing.
 */

import type { ActivityEventRecord, ActivityEventType } from '@veltravia/multi-agent-core';

import { toDatabaseError } from '../errors.js';
import type { Queryable } from '../pool.js';

export interface ActivityFilter {
  readonly ownerRef: string;
  readonly orchestrationId?: string | null;
  readonly agentId?: string | null;
  readonly types?: readonly ActivityEventType[] | null;
  readonly since?: string | null;
  readonly until?: string | null;
  readonly errorsOnly?: boolean;
  readonly limit?: number;
  readonly cursor?: { readonly occurredAt: string; readonly id: string } | null;
}

export interface ActivityRow extends ActivityEventRecord {
  readonly ownerRef: string;
}

function rowOf(row: Record<string, unknown>): ActivityRow {
  return {
    id: String(row['id']),
    ownerRef: String(row['owner_ref']),
    orchestrationId: String(row['orchestration_id']),
    correlationId: String(row['correlation_id'] ?? row['orchestration_id']),
    sequence: Number(row['sequence'] ?? 0),
    type: String(row['type'] ?? row['kind']) as ActivityEventType,
    occurredAt: new Date(row['occurred_at'] as string).toISOString(),
    taskId: (row['task_id'] as string | null) ?? null,
    agentId: (row['agent_id'] as string | null) ?? null,
    durationMs: row['duration_ms'] === null ? null : Number(row['duration_ms']),
    errorCode: (row['error_code'] as string | null) ?? null,
    metadata: (row['metadata'] as Record<string, string | number | boolean>) ?? {},
    schemaVersion: String(row['schema_version'] ?? '1'),
  };
}

export class PostgresActivityStore {
  constructor(private readonly database: Queryable) {}

  /** Insert events, ignoring ones already stored. Returns how many were actually written. */
  async append(events: readonly ActivityEventRecord[]): Promise<number> {
    if (events.length === 0) return 0;
    try {
      const result = await this.database.query(
        `insert into agent_orchestration_events
           (id, owner_ref, orchestration_id, kind, detail, occurred_at,
            correlation_id, sequence, agent_id, schema_version, duration_ms, error_code, metadata)
         select t.id, t.owner_ref, t.orchestration_id, t.kind, '{}'::jsonb, t.occurred_at,
                t.correlation_id, t.sequence, t.agent_id, t.schema_version, t.duration_ms,
                t.error_code, t.metadata
           from unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::timestamptz[],
                       $6::text[], $7::int[], $8::text[], $9::text[], $10::int[],
                       $11::text[], $12::jsonb[])
                as t(id, owner_ref, orchestration_id, kind, occurred_at, correlation_id,
                     sequence, agent_id, schema_version, duration_ms, error_code, metadata)
         on conflict do nothing`,
        [
          events.map((event) => event.id),
          events.map((event) => event.ownerRef),
          events.map((event) => event.orchestrationId),
          events.map((event) => event.type),
          events.map((event) => event.occurredAt),
          events.map((event) => event.correlationId),
          events.map((event) => event.sequence),
          events.map((event) => event.agentId),
          events.map((event) => event.schemaVersion),
          events.map((event) => event.durationMs),
          events.map((event) => event.errorCode),
          events.map((event) => JSON.stringify(event.metadata)),
        ],
      );
      return result.rowCount ?? 0;
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  async list(filter: ActivityFilter): Promise<readonly ActivityRow[]> {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    try {
      const result = await this.database.query(
        `select id, owner_ref, orchestration_id, correlation_id, sequence, kind, occurred_at,
                task_id, agent_id, duration_ms, error_code, metadata, schema_version
           from (
             select e.*, e.kind as type,
                    e.detail->>'task_id' as task_id
               from agent_orchestration_events e
              where e.owner_ref = $1
                and ($2::text is null or e.orchestration_id = $2)
                and ($3::text is null or e.agent_id = $3)
                and ($4::text[] is null or e.kind = any($4::text[]))
                and ($5::timestamptz is null or e.occurred_at >= $5)
                and ($6::timestamptz is null or e.occurred_at < $6)
                and ($7::boolean is not true or e.error_code is not null)
                and ($8::timestamptz is null or (e.occurred_at, e.id) < ($8::timestamptz, $9::text))
           ) rows
          order by occurred_at desc, id desc
          limit $10`,
        [
          filter.ownerRef,
          filter.orchestrationId ?? null,
          filter.agentId ?? null,
          filter.types && filter.types.length > 0 ? [...filter.types] : null,
          filter.since ?? null,
          filter.until ?? null,
          filter.errorsOnly ?? false,
          filter.cursor?.occurredAt ?? null,
          filter.cursor?.id ?? null,
          limit,
        ],
      );
      return result.rows.map(rowOf);
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  /** Every event for one run, oldest first: the timeline reads this. */
  async timeline(ownerRef: string, orchestrationId: string): Promise<readonly ActivityRow[]> {
    try {
      const result = await this.database.query(
        `select id, owner_ref, orchestration_id, correlation_id, sequence, kind, occurred_at,
                agent_id, duration_ms, error_code, metadata, schema_version, kind as type,
                detail->>'task_id' as task_id
           from agent_orchestration_events
          where owner_ref = $1 and orchestration_id = $2
          order by sequence asc, occurred_at asc
          limit 1000`,
        [ownerRef, orchestrationId],
      );
      return result.rows.map(rowOf);
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  /** Retention policy per owner, with the platform default when none was set. */
  async retentionDays(ownerRef: string): Promise<number> {
    try {
      const result = await this.database.query(
        'select retention_days from agent_activity_retention where owner_ref = $1',
        [ownerRef],
      );
      return result.rows.length === 0 ? 90 : Number(result.rows[0]?.['retention_days'] ?? 90);
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  async setRetentionDays(ownerRef: string, days: number): Promise<number> {
    try {
      const result = await this.database.query(
        `insert into agent_activity_retention (owner_ref, retention_days, updated_at)
         values ($1, $2, now())
         on conflict (owner_ref) do update set retention_days = excluded.retention_days, updated_at = now()
         returning retention_days`,
        [ownerRef, days],
      );
      return Number(result.rows[0]?.['retention_days'] ?? days);
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  /** Audited purge. Returns the number of events removed. */
  async purge(
    ownerRef: string,
    before: string,
    performedBy: string,
    purgeId: string,
  ): Promise<number> {
    try {
      const result = await this.database.query(
        'select purge_agent_activity($1, $2::timestamptz, $3, $4) as deleted',
        [ownerRef, before, performedBy, purgeId],
      );
      return Number(result.rows[0]?.['deleted'] ?? 0);
    } catch (error) {
      throw toDatabaseError(error);
    }
  }

  async purges(ownerRef: string): Promise<readonly Record<string, unknown>[]> {
    try {
      const result = await this.database.query(
        `select id, before_at, deleted, performed_by, performed_at
           from agent_activity_purges where owner_ref = $1 order by performed_at desc limit 20`,
        [ownerRef],
      );
      return result.rows as readonly Record<string, unknown>[];
    } catch (error) {
      throw toDatabaseError(error);
    }
  }
}
