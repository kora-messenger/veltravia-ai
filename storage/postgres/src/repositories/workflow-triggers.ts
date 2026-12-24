/**
 * Postgres storage for event triggers (Step 75).
 *
 * The two guarantees this file relies on are indexes, not etiquette: one trigger
 * per workflow and event, and one delivery per trigger and event. A replayed event
 * that slips past the engine's own check still cannot write a second delivery.
 */
import type {
  EventDelivery,
  TriggerCondition,
  TriggerMapping,
  TriggerStatus,
  WorkflowTrigger,
  WorkflowTriggerStore,
} from '@veltravia/workflow-core';

import type { Database } from '../index.js';

interface TriggerRow {
  id: string;
  workflow_id: string;
  owner_ref: string;
  project_id: string;
  event_type: string;
  conditions: TriggerCondition[];
  mapping: TriggerMapping[];
  status: string;
  revision: number;
  created_at: Date;
  updated_at: Date;
  created_by: string;
}

interface DeliveryRow {
  id: string;
  trigger_id: string;
  workflow_id: string;
  owner_ref: string;
  project_id: string;
  event_id: string;
  event_type: string;
  status: string;
  reason: string;
  detail: string;
  run_id: string | null;
  attempts: number;
  occurred_at: Date;
  recorded_at: Date;
  payload: Record<string, string>;
}

function triggerFrom(row: TriggerRow): WorkflowTrigger {
  return {
    id: row.id,
    workflowId: row.workflow_id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    eventType: row.event_type,
    conditions: row.conditions,
    mapping: row.mapping,
    status: row.status as TriggerStatus,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    createdBy: row.created_by,
  };
}

function deliveryFrom(row: DeliveryRow): EventDelivery {
  return {
    id: row.id,
    triggerId: row.trigger_id,
    workflowId: row.workflow_id,
    ownerRef: row.owner_ref,
    projectId: row.project_id,
    eventId: row.event_id,
    eventType: row.event_type,
    status: row.status as EventDelivery['status'],
    reason: row.reason as EventDelivery['reason'],
    detail: row.detail,
    runId: row.run_id,
    attempts: row.attempts,
    occurredAt: row.occurred_at.toISOString(),
    recordedAt: row.recorded_at.toISOString(),
    payload: row.payload,
  };
}

export class PostgresWorkflowTriggerStore implements WorkflowTriggerStore {
  constructor(private readonly database: Database) {}

  async create(trigger: WorkflowTrigger): Promise<WorkflowTrigger> {
    const result = await this.database.query<TriggerRow>(
      `insert into workflow_triggers
         (id, workflow_id, owner_ref, project_id, event_type, conditions, mapping, status,
          revision, created_at, updated_at, created_by)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7::jsonb, $8, $9, $10, $11, $12)
       returning *`,
      [
        trigger.id,
        trigger.workflowId,
        trigger.ownerRef,
        trigger.projectId,
        trigger.eventType,
        JSON.stringify(trigger.conditions),
        JSON.stringify(trigger.mapping),
        trigger.status,
        trigger.revision,
        trigger.createdAt,
        trigger.updatedAt,
        trigger.createdBy,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('The trigger could not be saved.');
    return triggerFrom(row);
  }

  async get(triggerId: string): Promise<WorkflowTrigger | null> {
    const result = await this.database.query<TriggerRow>(
      'select * from workflow_triggers where id = $1',
      [triggerId],
    );
    const row = result.rows[0];
    return row === undefined ? null : triggerFrom(row);
  }

  async listForWorkflow(workflowId: string): Promise<readonly WorkflowTrigger[]> {
    const result = await this.database.query<TriggerRow>(
      'select * from workflow_triggers where workflow_id = $1 order by created_at asc',
      [workflowId],
    );
    return result.rows.map(triggerFrom);
  }

  async update(trigger: WorkflowTrigger, expectedRevision: number): Promise<WorkflowTrigger> {
    const result = await this.database.query<TriggerRow>(
      `update workflow_triggers
          set event_type = $2, conditions = $3::jsonb, mapping = $4::jsonb, status = $5,
              revision = $6, updated_at = $7
        where id = $1 and revision = $8
        returning *`,
      [
        trigger.id,
        trigger.eventType,
        JSON.stringify(trigger.conditions),
        JSON.stringify(trigger.mapping),
        trigger.status,
        trigger.revision,
        trigger.updatedAt,
        expectedRevision,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) {
      throw new Error('The trigger changed before this update was applied.');
    }
    return triggerFrom(row);
  }

  async remove(triggerId: string): Promise<boolean> {
    const result = await this.database.query('delete from workflow_triggers where id = $1', [
      triggerId,
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  async listActive(
    ownerRef: string,
    projectId: string,
    eventType: string,
  ): Promise<readonly WorkflowTrigger[]> {
    const result = await this.database.query<TriggerRow>(
      `select * from workflow_triggers
        where owner_ref = $1 and project_id = $2 and event_type = $3 and status = 'active'
        order by created_at asc`,
      [ownerRef, projectId, eventType],
    );
    return result.rows.map(triggerFrom);
  }

  async recordDelivery(delivery: EventDelivery): Promise<EventDelivery> {
    const result = await this.database.query<DeliveryRow>(
      `insert into workflow_event_deliveries
         (id, trigger_id, workflow_id, owner_ref, project_id, event_id, event_type, status,
          reason, detail, run_id, attempts, occurred_at, recorded_at, payload)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15::jsonb)
       returning *`,
      [
        delivery.id,
        delivery.triggerId,
        delivery.workflowId,
        delivery.ownerRef,
        delivery.projectId,
        delivery.eventId,
        delivery.eventType,
        delivery.status,
        delivery.reason,
        delivery.detail,
        delivery.runId,
        delivery.attempts,
        delivery.occurredAt,
        delivery.recordedAt,
        JSON.stringify(delivery.payload),
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('The delivery could not be recorded.');
    return deliveryFrom(row);
  }

  async findDelivery(triggerId: string, eventId: string): Promise<EventDelivery | null> {
    const result = await this.database.query<DeliveryRow>(
      'select * from workflow_event_deliveries where trigger_id = $1 and event_id = $2',
      [triggerId, eventId],
    );
    const row = result.rows[0];
    return row === undefined ? null : deliveryFrom(row);
  }

  async updateDelivery(delivery: EventDelivery): Promise<EventDelivery> {
    const result = await this.database.query<DeliveryRow>(
      `update workflow_event_deliveries
          set status = $2, reason = $3, detail = $4, run_id = $5, attempts = $6
        where id = $1
        returning *`,
      [
        delivery.id,
        delivery.status,
        delivery.reason,
        delivery.detail,
        delivery.runId,
        delivery.attempts,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('The delivery could not be updated.');
    return deliveryFrom(row);
  }

  async listDeliveries(workflowId: string, limit: number): Promise<readonly EventDelivery[]> {
    const result = await this.database.query<DeliveryRow>(
      `select * from workflow_event_deliveries
        where workflow_id = $1 order by recorded_at desc limit $2`,
      [workflowId, limit],
    );
    return result.rows.map(deliveryFrom);
  }

  /** Append one audit row. Never updated, never deleted. */
  async appendAudit(entry: {
    readonly id: string;
    readonly triggerId: string;
    readonly workflowId: string;
    readonly ownerRef: string;
    readonly kind: 'created' | 'updated' | 'armed' | 'paused' | 'removed';
    readonly detail: Readonly<Record<string, unknown>>;
    readonly occurredAt: string;
  }): Promise<void> {
    await this.database.query(
      `insert into workflow_trigger_events
         (id, trigger_id, workflow_id, owner_ref, kind, detail, occurred_at)
       values ($1, $2, $3, $4, $5, $6::jsonb, $7)`,
      [
        entry.id,
        entry.triggerId,
        entry.workflowId,
        entry.ownerRef,
        entry.kind,
        JSON.stringify(entry.detail),
        entry.occurredAt,
      ],
    );
  }
}
