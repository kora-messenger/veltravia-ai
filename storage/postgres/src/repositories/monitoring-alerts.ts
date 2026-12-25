/**
 * Alert persistence (Step 80).
 *
 * One row per dedupe key, so raising the same condition twice updates the existing row instead
 * of adding a second one. Every raise and acknowledgement also appends to an append-only
 * history table, because "who acknowledged that, and when" is the part people ask about later.
 */
import type { Database } from '../pool.js';

export interface AlertRow {
  readonly id: string;
  readonly ownerRef: string;
  readonly type: string;
  readonly dedupeKey: string;
  readonly severity: string;
  readonly message: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly status: string;
  readonly occurrences: number;
  readonly firstSeenAt: string;
  readonly lastSeenAt: string;
  readonly acknowledgedAt: string | null;
}

function rowOf(row: Record<string, unknown>): AlertRow {
  return {
    id: String(row['id']),
    ownerRef: String(row['owner_ref']),
    type: String(row['type']),
    dedupeKey: String(row['dedupe_key']),
    severity: String(row['severity']),
    message: String(row['message']),
    metadata: (row['metadata'] as Record<string, unknown>) ?? {},
    status: String(row['status']),
    occurrences: Number(row['occurrences']),
    firstSeenAt: new Date(row['first_seen_at'] as string).toISOString(),
    lastSeenAt: new Date(row['last_seen_at'] as string).toISOString(),
    acknowledgedAt:
      row['acknowledged_at'] === null
        ? null
        : new Date(row['acknowledged_at'] as string).toISOString(),
  };
}

export interface AlertCandidateInput {
  readonly type: string;
  readonly severity: string;
  readonly dedupeKey: string;
  readonly message: string;
  readonly metadata: Readonly<Record<string, unknown>>;
}

export class PostgresAlertStore {
  constructor(private readonly database: Database) {}

  /** Raise candidates: an existing key is updated in place, a new one is inserted. */
  async raise(
    ownerRef: string,
    candidates: readonly AlertCandidateInput[],
    now: string,
  ): Promise<readonly AlertRow[]> {
    if (candidates.length === 0) return [];
    const raised: AlertRow[] = [];
    await this.database.withTransaction(async (tx) => {
      for (const candidate of candidates) {
        const result = await tx.query(
          `insert into agent_monitoring_alerts
             (id, owner_ref, type, dedupe_key, severity, message, metadata, status,
              occurrences, first_seen_at, last_seen_at)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, 'open', 1, $8::timestamptz, $8::timestamptz)
           on conflict (owner_ref, dedupe_key) do update
             set occurrences = agent_monitoring_alerts.occurrences + 1,
                 last_seen_at = excluded.last_seen_at,
                 message = excluded.message,
                 severity = excluded.severity,
                 metadata = excluded.metadata,
                 status = 'open',
                 acknowledged_at = null,
                 acknowledged_by = null
           returning *`,
          [
            `alert_${candidate.dedupeKey}_${Date.parse(now)}`,
            ownerRef,
            candidate.type,
            candidate.dedupeKey,
            candidate.severity,
            candidate.message.slice(0, 400),
            JSON.stringify(candidate.metadata),
            now,
          ],
        );
        const row = rowOf(result.rows[0] as Record<string, unknown>);
        raised.push(row);
        await tx.query(
          `insert into agent_monitoring_alert_events (id, owner_ref, alert_id, action, detail, occurred_at)
           values ($1, $2, $3, 'raised', $4::jsonb, $5::timestamptz)`,
          [
            `alev_${row.id}_${Date.parse(now)}_${row.occurrences}`,
            ownerRef,
            row.id,
            JSON.stringify({ type: row.type, severity: row.severity }),
            now,
          ],
        );
      }
    });
    return raised;
  }

  async list(
    ownerRef: string,
    filter: { readonly status?: string | null; readonly limit?: number } = {},
  ): Promise<readonly AlertRow[]> {
    const result = await this.database.query(
      `select * from agent_monitoring_alerts
        where owner_ref = $1
          and ($2::text is null or status = $2)
        order by last_seen_at desc
        limit $3`,
      [ownerRef, filter.status ?? null, Math.min(filter.limit ?? 50, 200)],
    );
    return result.rows.map((row) => rowOf(row as Record<string, unknown>));
  }

  /** Acknowledge one alert. Returns null when it does not belong to this owner. */
  async acknowledge(
    ownerRef: string,
    id: string,
    actor: string,
    now: string,
  ): Promise<AlertRow | null> {
    return this.database.withTransaction(async (tx) => {
      const result = await tx.query(
        `update agent_monitoring_alerts
            set status = 'acknowledged', acknowledged_at = $3::timestamptz, acknowledged_by = $4
          where owner_ref = $1 and id = $2
          returning *`,
        [ownerRef, id, now, actor.slice(0, 120)],
      );
      if (result.rows.length === 0) return null;
      const row = rowOf(result.rows[0] as Record<string, unknown>);
      await tx.query(
        `insert into agent_monitoring_alert_events (id, owner_ref, alert_id, action, detail, occurred_at)
         values ($1, $2, $3, 'acknowledged', $4::jsonb, $5::timestamptz)`,
        [`alev_${row.id}_ack_${Date.parse(now)}`, ownerRef, row.id, JSON.stringify({ actor }), now],
      );
      return row;
    });
  }

  async history(
    ownerRef: string,
    limit = 50,
  ): Promise<readonly { action: string; alertId: string; occurredAt: string }[]> {
    const result = await this.database.query(
      `select action, alert_id, occurred_at from agent_monitoring_alert_events
        where owner_ref = $1 order by occurred_at desc limit $2`,
      [ownerRef, Math.min(limit, 200)],
    );
    return result.rows.map((row) => ({
      action: String((row as Record<string, unknown>)['action']),
      alertId: String((row as Record<string, unknown>)['alert_id']),
      occurredAt: new Date((row as Record<string, unknown>)['occurred_at'] as string).toISOString(),
    }));
  }
}
