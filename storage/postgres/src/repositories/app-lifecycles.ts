/**
 * Postgres storage for the application lifecycle (Step 63).
 *
 * Two properties are the reason this is not a thin map over SQL:
 *
 *  - **Every statement carries the owner predicate**, and the owner comes from
 *    the async scope, never from a request body. A query written without it
 *    cannot run, because `requireOwner()` throws first.
 *  - **The revision check is in the WHERE clause.** `update ... where revision =
 *   $n` means two writers cannot both pass the check and then overwrite each
 *   other; the loser gets zero rows and is reported as a conflict, exactly as the
 *    in-memory store reports it.
 *
 * Settings are stored as JSONB. They are validated in the core package before
 * they reach here, and the core refuses credentials, so no secret is ever
 * written - but nothing in this file depends on that: it stores what it is given
 * and never logs it.
 */

import type {
  AppDeployment,
  AppLifecycleEvent,
  AppLifecycleRecord,
  AppLifecycleState,
  AppLifecycleStore,
  AppSettings,
  LifecycleChangeSet,
} from '@veltravia/app-lifecycle-core';
import { DEFAULT_APP_SETTINGS } from '@veltravia/app-lifecycle-core';

import type { Queryable } from '../pool.js';
import { LifecycleRevisionConflictError } from '@veltravia/app-lifecycle-core';
import { assertOwnerMatch, requireOwner } from '../owner-scope.js';

interface LifecycleRow {
  project_id: string;
  owner_ref: string;
  state: string;
  settings: unknown;
  revision: number;
  state_changed_at: Date;
  created_at: Date;
  updated_at: Date;
}

interface DeploymentRow {
  id: string;
  project_id: string;
  owner_ref: string;
  environment: string;
  status: string;
  version: string | null;
  failure_code: string | null;
  failure_message: string | null;
  requested_by: string;
  started_at: Date;
  finished_at: Date | null;
  idempotency_key: string | null;
}

interface EventRow {
  id: string;
  project_id: string;
  owner_ref: string;
  actor: string;
  operation: string;
  from_state: string | null;
  to_state: string | null;
  result: string;
  failure_code: string | null;
  detail: unknown;
  idempotency_key: string | null;
  occurred_at: Date;
}

const LIFECYCLE_COLUMNS =
  'project_id, owner_ref, state, settings, revision, state_changed_at, created_at, updated_at';
const DEPLOYMENT_COLUMNS =
  'id, project_id, owner_ref, environment, status, version, failure_code, failure_message, requested_by, started_at, finished_at, idempotency_key';
const EVENT_COLUMNS =
  'id, project_id, owner_ref, actor, operation, from_state, to_state, result, failure_code, detail, idempotency_key, occurred_at';

function toSettings(raw: unknown): AppSettings {
  const value = (raw ?? {}) as Partial<AppSettings>;
  return {
    ...DEFAULT_APP_SETTINGS,
    ...value,
    branding: { ...DEFAULT_APP_SETTINGS.branding, ...(value.branding ?? {}) },
    deployment: { ...DEFAULT_APP_SETTINGS.deployment, ...(value.deployment ?? {}) },
  };
}

function toRecord(row: LifecycleRow): AppLifecycleRecord {
  return {
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    state: row.state as AppLifecycleState,
    settings: toSettings(row.settings),
    revision: row.revision,
    stateChangedAt: row.state_changed_at.toISOString(),
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function toDeployment(row: DeploymentRow): AppDeployment {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    environment: row.environment as AppDeployment['environment'],
    status: row.status as AppDeployment['status'],
    version: row.version,
    failureCode: row.failure_code,
    failureMessage: row.failure_message,
    requestedBy: row.requested_by,
    startedAt: row.started_at.toISOString(),
    finishedAt: row.finished_at === null ? null : row.finished_at.toISOString(),
    idempotencyKey: row.idempotency_key,
  };
}

function toEvent(row: EventRow): AppLifecycleEvent {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    actor: row.actor,
    operation: row.operation as AppLifecycleEvent['operation'],
    fromState: (row.from_state as AppLifecycleState | null) ?? null,
    toState: (row.to_state as AppLifecycleState | null) ?? null,
    result: row.result as AppLifecycleEvent['result'],
    failureCode: row.failure_code,
    detail: (row.detail ?? {}) as Record<string, unknown>,
    idempotencyKey: row.idempotency_key,
    occurredAt: row.occurred_at.toISOString(),
  };
}

export class PostgresAppLifecycleStore implements AppLifecycleStore {
  constructor(private readonly database: Queryable) {}

  async get(projectId: string): Promise<AppLifecycleRecord | null> {
    const ownerRef = requireOwner();
    const result = await this.database.query<LifecycleRow>(
      `select ${LIFECYCLE_COLUMNS} from app_lifecycles
        where project_id = $1 and owner_ref = $2`,
      [projectId, ownerRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : toRecord(row);
  }

  async create(record: AppLifecycleRecord): Promise<AppLifecycleRecord> {
    assertOwnerMatch(record.ownerRef);
    const inserted = await this.database.query<LifecycleRow>(
      `insert into app_lifecycles (${LIFECYCLE_COLUMNS})
       values ($1,$2,$3,$4::jsonb,$5,$6,$7,$8)
       on conflict (project_id) do nothing
       returning ${LIFECYCLE_COLUMNS}`,
      [
        record.projectId,
        record.ownerRef,
        record.state,
        JSON.stringify(record.settings),
        record.revision,
        record.stateChangedAt,
        record.createdAt,
        record.updatedAt,
      ],
    );
    const row = inserted.rows[0];
    // A concurrent first read may have created it; answer with the stored row so
    // both callers see the same revision.
    if (row === undefined) {
      const existing = await this.get(record.projectId);
      if (existing === null) throw new Error('app lifecycle row vanished after insert');
      return existing;
    }
    return toRecord(row);
  }

  async update(projectId: string, change: LifecycleChangeSet): Promise<AppLifecycleRecord> {
    const ownerRef = requireOwner();
    const current = await this.get(projectId);
    if (current === null) throw new Error(`no lifecycle record for ${projectId}`);

    const state = change.state ?? current.state;
    const settings = change.settings ?? current.settings;

    const result = await this.database.query<LifecycleRow>(
      `update app_lifecycles
          set state = $3,
              settings = $4::jsonb,
              revision = revision + 1,
              state_changed_at = case when state <> $3 then $5::timestamptz else state_changed_at end,
              updated_at = $5::timestamptz
        where project_id = $1 and owner_ref = $2 and revision = $6
        returning ${LIFECYCLE_COLUMNS}`,
      [
        projectId,
        ownerRef,
        state,
        JSON.stringify(settings),
        change.updatedAt,
        change.expectedRevision,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new LifecycleRevisionConflictError(current);
    }
    return toRecord(row);
  }

  async appendEvent(event: AppLifecycleEvent): Promise<void> {
    assertOwnerMatch(event.ownerRef);
    await this.database.query(
      `insert into app_lifecycle_events (${EVENT_COLUMNS})
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)
       on conflict (project_id, idempotency_key) where idempotency_key is not null do nothing`,
      [
        event.id,
        event.projectId,
        event.ownerRef,
        event.actor,
        event.operation,
        event.fromState,
        event.toState,
        event.result,
        event.failureCode,
        JSON.stringify(event.detail),
        event.idempotencyKey,
        event.occurredAt,
      ],
    );
  }

  async listEvents(projectId: string, limit: number): Promise<AppLifecycleEvent[]> {
    const ownerRef = requireOwner();
    const result = await this.database.query<EventRow>(
      `select ${EVENT_COLUMNS} from app_lifecycle_events
        where project_id = $1 and owner_ref = $2
        order by occurred_at desc, id desc
        limit $3`,
      [projectId, ownerRef, limit],
    );
    return result.rows.map(toEvent);
  }

  async findEventByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<AppLifecycleEvent | null> {
    const ownerRef = requireOwner();
    const result = await this.database.query<EventRow>(
      `select ${EVENT_COLUMNS} from app_lifecycle_events
        where project_id = $1 and owner_ref = $2 and idempotency_key = $3`,
      [projectId, ownerRef, idempotencyKey],
    );
    const row = result.rows[0];
    return row === undefined ? null : toEvent(row);
  }

  async saveDeployment(deployment: AppDeployment): Promise<void> {
    assertOwnerMatch(deployment.ownerRef);
    await this.database.query(
      `insert into app_deployments (${DEPLOYMENT_COLUMNS})
       values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
       on conflict (id) do update
         set status = excluded.status,
             failure_code = excluded.failure_code,
             failure_message = excluded.failure_message,
             finished_at = excluded.finished_at`,
      [
        deployment.id,
        deployment.projectId,
        deployment.ownerRef,
        deployment.environment,
        deployment.status,
        deployment.version,
        deployment.failureCode,
        deployment.failureMessage,
        deployment.requestedBy,
        deployment.startedAt,
        deployment.finishedAt,
        deployment.idempotencyKey,
      ],
    );
  }

  async listDeployments(projectId: string, limit: number): Promise<AppDeployment[]> {
    const ownerRef = requireOwner();
    const result = await this.database.query<DeploymentRow>(
      `select ${DEPLOYMENT_COLUMNS} from app_deployments
        where project_id = $1 and owner_ref = $2
        order by started_at desc, id desc
        limit $3`,
      [projectId, ownerRef, limit],
    );
    return result.rows.map(toDeployment);
  }

  async findDeploymentByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<AppDeployment | null> {
    const ownerRef = requireOwner();
    const result = await this.database.query<DeploymentRow>(
      `select ${DEPLOYMENT_COLUMNS} from app_deployments
        where project_id = $1 and owner_ref = $2 and idempotency_key = $3`,
      [projectId, ownerRef, idempotencyKey],
    );
    const row = result.rows[0];
    return row === undefined ? null : toDeployment(row);
  }

  async hasServingProduction(projectId: string): Promise<boolean> {
    const ownerRef = requireOwner();
    const result = await this.database.query<{ present: boolean }>(
      `select exists (
         select 1 from app_deployments
          where project_id = $1 and owner_ref = $2
            and environment = 'production' and status = 'succeeded'
       ) as present`,
      [projectId, ownerRef],
    );
    return result.rows[0]?.present === true;
  }
}
