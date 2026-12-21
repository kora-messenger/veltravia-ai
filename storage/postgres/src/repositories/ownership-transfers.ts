/**
 * Postgres storage for ownership transfers (Step 67).
 *
 * Two things make this file different from the rest of the package.
 *
 * **It is deliberately cross-owner.** Every other repository refuses to run
 * outside an owner scope, because a query written without an owner predicate
 * must never reach the database. A transfer does the opposite by definition: it
 * moves rows from one account to another. So this store does not call
 * `requireOwner()`. Instead every statement names both parties and compares them
 * with the row it read under a lock, and the only method that changes ownership
 * is `commitOwnershipChange`, which cannot be reached except through an accepted
 * transfer whose revision and status it re-checks inside the transaction.
 *
 * **One transaction, or nothing.** The move touches the project row, the
 * seventeen tables whose composite foreign key cascades, fourteen tables that
 * carry a project id without one, and the external connections that were
 * authorised by the former owner. All of it runs inside `withTransaction`, so a
 * failure anywhere rolls the whole move back: there is no state in which the
 * project has a new owner and its revisions still belong to the old one.
 */

import {
  OwnershipTransferError,
  type AppTransfer,
  type CommitOwnershipInput,
  type OwnershipChangeResult,
  type TransferEvent,
  type TransferStatus,
  type TransferStore,
} from '@veltravia/ownership-transfer-core';

import type { Database, Queryable } from '../pool.js';

interface TransferRow {
  id: string;
  project_id: string;
  application_name: string;
  from_owner_ref: string;
  to_owner_ref: string;
  status: string;
  revision: number;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  reason: string | null;
  created_by: string;
}

interface EventRow {
  id: string;
  transfer_id: string;
  kind: string;
  actor: string;
  occurred_at: Date;
  detail: Record<string, unknown> | null;
}

/**
 * Project-scoped tables with no composite foreign key to `projects`.
 *
 * They carry `project_id` and `owner_ref` but were added for features whose rows
 * are written by id alone, so the cascade in migration 025 does not reach them.
 * They move explicitly, in the same transaction. Billing, metering, wallets and
 * uploaded files are deliberately absent: those belong to the account that
 * incurred them, not to the application.
 */
const PROJECT_SCOPED_TABLES = [
  'app_instantiations',
  'app_metadata_events',
  'app_template_events',
  'app_trash_entries',
  'app_trash_events',
  'change_integrations',
  'change_sets',
  'executions',
  'export_jobs',
  'integration_approvals',
  'project_integration_locks',
  'recovery_cases',
  'run_records',
  'verification_runs',
] as const;

/**
 * Connections that were authorised by the former owner.
 *
 * They are removed rather than moved: the row is a binding to a repository or a
 * service reached with credentials the new owner does not have, and carrying it
 * over would either fail silently or act on the former owner's account. The
 * record says how many were disconnected so the new owner can reconnect.
 */
const DISCONNECTED_TABLES = ['sync_connections', 'integration_refs'] as const;

function toTransfer(row: TransferRow): AppTransfer {
  return {
    id: row.id,
    projectId: row.project_id,
    applicationName: row.application_name,
    fromOwnerRef: row.from_owner_ref,
    toOwnerRef: row.to_owner_ref,
    status: row.status as TransferStatus,
    revision: Number(row.revision),
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    decidedAt: row.decided_at === null ? null : row.decided_at.toISOString(),
    decidedBy: row.decided_by,
    reason: row.reason,
    createdBy: row.created_by,
  };
}

function toEvent(row: EventRow): TransferEvent {
  return {
    id: row.id,
    transferId: row.transfer_id,
    kind: row.kind as TransferEvent['kind'],
    actor: row.actor,
    occurredAt: row.occurred_at.toISOString(),
    detail: row.detail ?? {},
  };
}

const COLUMNS = `id, project_id, application_name, from_owner_ref, to_owner_ref, status,
  revision, created_at, expires_at, decided_at, decided_by, reason, created_by`;

export class PostgresAppTransferStore implements TransferStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async create(transfer: AppTransfer, event: TransferEvent): Promise<AppTransfer> {
    try {
      return await this.#db.withTransaction(async (tx) => {
        const inserted = await tx.query<TransferRow>(
          `insert into app_transfers (${COLUMNS})
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
           returning ${COLUMNS}`,
          [
            transfer.id,
            transfer.projectId,
            transfer.applicationName,
            transfer.fromOwnerRef,
            transfer.toOwnerRef,
            transfer.status,
            transfer.revision,
            transfer.createdAt,
            transfer.expiresAt,
            transfer.decidedAt,
            transfer.decidedBy,
            transfer.reason,
            transfer.createdBy,
          ],
        );
        await this.#appendEvent(tx, event, transfer.projectId);
        const row = inserted.rows[0];
        if (row === undefined) {
          throw new OwnershipTransferError(
            'TRANSFER_INVALID_REQUEST',
            'The transfer could not be recorded.',
          );
        }
        return toTransfer(row);
      });
    } catch (error) {
      if ((error as { code?: string }).code === '23505') {
        throw new OwnershipTransferError(
          'TRANSFER_ALREADY_PENDING',
          'This application already has a transfer waiting for an answer.',
        );
      }
      throw error;
    }
  }

  async get(transferId: string): Promise<AppTransfer | null> {
    const result = await this.#db.query<TransferRow>(
      `select ${COLUMNS} from app_transfers where id = $1`,
      [transferId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toTransfer(row);
  }

  async findOpenForProject(projectId: string): Promise<AppTransfer | null> {
    const result = await this.#db.query<TransferRow>(
      `select ${COLUMNS} from app_transfers where project_id = $1 and status = 'pending'
       order by created_at desc limit 1`,
      [projectId],
    );
    const row = result.rows[0];
    return row === undefined ? null : toTransfer(row);
  }

  async listOutgoing(ownerRef: string): Promise<AppTransfer[]> {
    const result = await this.#db.query<TransferRow>(
      `select ${COLUMNS} from app_transfers where from_owner_ref = $1
       order by created_at desc limit 100`,
      [ownerRef],
    );
    return result.rows.map(toTransfer);
  }

  async listIncoming(ownerRef: string): Promise<AppTransfer[]> {
    const result = await this.#db.query<TransferRow>(
      `select ${COLUMNS} from app_transfers where to_owner_ref = $1
       order by created_at desc limit 100`,
      [ownerRef],
    );
    return result.rows.map(toTransfer);
  }

  async listEvents(transferId: string): Promise<TransferEvent[]> {
    const result = await this.#db.query<EventRow>(
      `select id, transfer_id, kind, actor, occurred_at, detail
       from app_transfer_events where transfer_id = $1 order by occurred_at, id`,
      [transferId],
    );
    return result.rows.map(toEvent);
  }

  async decide(input: {
    transferId: string;
    expectedRevision: number;
    status: TransferStatus;
    decidedBy: string | null;
    decidedAt: string | null;
    reason: string | null;
    event: TransferEvent;
  }): Promise<AppTransfer> {
    return this.#db.withTransaction(async (tx) => {
      const updated = await tx.query<TransferRow>(
        `update app_transfers
            set status = $2, revision = revision + 1, decided_at = $3, decided_by = $4,
                reason = coalesce($5, reason)
          where id = $1 and revision = $6 and status = 'pending'
          returning ${COLUMNS}`,
        [
          input.transferId,
          input.status,
          input.decidedAt,
          input.decidedBy,
          input.reason,
          input.expectedRevision,
        ],
      );
      const row = updated.rows[0];
      if (row === undefined) {
        // Someone else answered first, or the row is not pending any more.
        const current = await tx.query<TransferRow>(
          `select ${COLUMNS} from app_transfers where id = $1`,
          [input.transferId],
        );
        const existing = current.rows[0];
        if (existing === undefined) {
          throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
        }
        if (existing.status !== 'pending') {
          throw new OwnershipTransferError(
            'TRANSFER_NOT_PENDING',
            'This transfer has already been answered.',
            { status: existing.status },
          );
        }
        throw new OwnershipTransferError(
          'TRANSFER_REVISION_CONFLICT',
          'This transfer changed while you were answering it. Read it again.',
          { revision: Number(existing.revision) },
        );
      }
      await this.#appendEvent(tx, input.event, row.project_id);
      return toTransfer(row);
    });
  }

  async recordEvent(event: TransferEvent): Promise<void> {
    const transfer = await this.get(event.transferId);
    if (transfer === null) return;
    await this.#appendEvent(this.#db, event, transfer.projectId);
  }

  /**
   * The move itself.
   *
   * Order matters and is the reason this is one method:
   *  1. lock the transfer row and re-check status, revision and expiry,
   *  2. lock the project row and confirm it still belongs to the sender,
   *  3. disconnect what was authorised by the sender's credentials,
   *  4. change the owner once - the cascade carries every composite-key table,
   *  5. move the project-scoped tables the cascade cannot reach,
   *  6. answer the transfer and write both events,
   *  7. commit. Any throw before this point rolls all of it back.
   */
  async commitOwnershipChange(input: CommitOwnershipInput): Promise<OwnershipChangeResult> {
    return this.#db.withTransaction(async (tx) => {
      const locked = await tx.query<TransferRow>(
        `select ${COLUMNS} from app_transfers where id = $1 for update`,
        [input.transferId],
      );
      const transfer = locked.rows[0];
      if (transfer === undefined) {
        throw new OwnershipTransferError('TRANSFER_NOT_FOUND', 'That transfer was not found.');
      }
      if (transfer.status !== 'pending') {
        throw new OwnershipTransferError(
          'TRANSFER_NOT_PENDING',
          'This transfer has already been answered.',
          { status: transfer.status },
        );
      }
      if (Number(transfer.revision) !== input.expectedRevision) {
        throw new OwnershipTransferError(
          'TRANSFER_REVISION_CONFLICT',
          'This transfer changed while you were answering it. Read it again.',
          { revision: Number(transfer.revision) },
        );
      }
      if (Date.parse(transfer.expires_at.toISOString()) <= Date.parse(input.occurredAt)) {
        throw new OwnershipTransferError(
          'TRANSFER_EXPIRED',
          'This transfer expired before it was accepted.',
        );
      }
      if (
        transfer.from_owner_ref !== input.fromOwnerRef ||
        transfer.to_owner_ref !== input.toOwnerRef
      ) {
        throw new OwnershipTransferError(
          'TRANSFER_INVALID_REQUEST',
          'This transfer no longer matches the application.',
        );
      }

      const project = await tx.query<{ owner_ref: string; status: string }>(
        `select owner_ref, status from projects where id = $1 for update`,
        [input.projectId],
      );
      const projectRow = project.rows[0];
      if (projectRow === undefined || projectRow.owner_ref !== input.fromOwnerRef) {
        throw new OwnershipTransferError(
          'TRANSFER_APPLICATION_NOT_ELIGIBLE',
          'This application no longer belongs to the account that offered it.',
        );
      }
      if (projectRow.status === 'deleted') {
        throw new OwnershipTransferError(
          'TRANSFER_APPLICATION_NOT_ELIGIBLE',
          'An application in the trash cannot be transferred.',
        );
      }

      // The former owner's connections: removed, not handed over.
      const disconnected: Record<string, number> = {};
      for (const table of DISCONNECTED_TABLES) {
        const deleted = await tx.query(
          `delete from ${table} where project_id = $1 and owner_ref = $2`,
          [input.projectId, input.fromOwnerRef],
        );
        disconnected[table] = deleted.rowCount ?? 0;
      }

      // One statement; the composite keys cascade to every dependent table.
      const moved = await tx.query<{ revision: number }>(
        `update projects
            set owner_ref = $2,
                revision = revision + 1,
                updated_at = $3,
                metadata = case
                  when metadata ? 'app'
                  then jsonb_set(jsonb_set(metadata, '{app,icon}', 'null'::jsonb), '{app,cover}', 'null'::jsonb)
                  else metadata
                end
          where id = $1 and owner_ref = $4
          returning revision`,
        [input.projectId, input.toOwnerRef, input.occurredAt, input.fromOwnerRef],
      );
      const movedProject = moved.rows[0];
      if (movedProject === undefined) {
        throw new OwnershipTransferError(
          'TRANSFER_OWNERSHIP_CHANGE_FAILED',
          'The application could not be moved, so nothing changed.',
        );
      }

      const counts: Record<string, number> = {};
      for (const table of PROJECT_SCOPED_TABLES) {
        const updated = await tx.query(
          `update ${table} set owner_ref = $2 where project_id = $1 and owner_ref = $3`,
          [input.projectId, input.toOwnerRef, input.fromOwnerRef],
        );
        const affected = updated.rowCount ?? 0;
        if (affected > 0) counts[table] = affected;
      }

      const answered = await tx.query<TransferRow>(
        `update app_transfers
            set status = 'accepted', revision = revision + 1,
                decided_at = $2, decided_by = $3
          where id = $1 and revision = $4 and status = 'pending'
          returning ${COLUMNS}`,
        [input.transferId, input.occurredAt, input.actor, input.expectedRevision],
      );
      if (answered.rows[0] === undefined) {
        // A concurrent acceptance won the lock after us; roll everything back.
        throw new OwnershipTransferError(
          'TRANSFER_NOT_PENDING',
          'This transfer has already been answered.',
        );
      }

      await this.#appendEvent(
        tx,
        {
          id: `${input.transferId}:accepted:${input.occurredAt}`,
          transferId: input.transferId,
          kind: 'transfer.accepted',
          actor: input.actor,
          occurredAt: input.occurredAt,
          detail: { fromOwnerRef: input.fromOwnerRef, toOwnerRef: input.toOwnerRef },
        },
        input.projectId,
      );
      await this.#appendEvent(
        tx,
        {
          id: `${input.transferId}:changed:${input.occurredAt}`,
          transferId: input.transferId,
          kind: 'ownership.changed',
          actor: input.actor,
          occurredAt: input.occurredAt,
          detail: {
            projectId: input.projectId,
            fromOwnerRef: input.fromOwnerRef,
            toOwnerRef: input.toOwnerRef,
            projectRevision: Number(movedProject.revision),
            moved: counts,
            disconnected,
            retainedByFormerOwner: ['files', 'usage', 'charges', 'wallet', 'subscriptions'],
          },
        },
        input.projectId,
      );

      return {
        projectRevision: Number(movedProject.revision),
        moved: counts,
        disconnected,
      };
    });
  }

  async #appendEvent(tx: Queryable, event: TransferEvent, projectId: string): Promise<void> {
    await tx.query(
      `insert into app_transfer_events (id, transfer_id, project_id, kind, actor, occurred_at, detail)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        event.id,
        event.transferId,
        projectId,
        event.kind,
        event.actor,
        event.occurredAt,
        JSON.stringify(event.detail),
      ],
    );
  }
}
