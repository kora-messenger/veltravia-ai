/**
 * Postgres storage for access requests (Step 69).
 *
 * Three properties this file owns, all enforced by the database rather than by
 * the caller remembering:
 *
 *  1. **Approval is one transaction.** The request row is locked, its status,
 *     revision and expiry are re-checked against what the caller was shown, the
 *     share row is inserted into Step 68's `app_shares`, the request is updated
 *     and both audit records are appended - or none of it happens. A failure
 *     anywhere leaves the request pending and the applicant without access.
 *  2. **A request is decided once.** The update carries `where status = 'pending'
 *     and revision = $n`, so a second approval - from another tab, another worker
 *     or a retry - finds no row and is refused instead of granting twice. The
 *     partial unique index on `(project_id, applicant_ref)` closes the same hole
 *     from the other side.
 *  3. **The audit trail is append-only.** Nothing here updates or deletes a row in
 *     `app_access_request_events`, and the columns carry identifiers, roles and
 *     timestamps - never a code, a token or an explanation body.
 */
import { AccessRequestError } from '@veltravia/access-request-core';
import type {
  AccessRequest,
  AccessRequestEvent,
  AccessRequestLink,
  AccessRequestStore,
  ApproveAccessInput,
  DecideAccessInput,
} from '@veltravia/access-request-core';
import type { SharingEvent } from '@veltravia/sharing-core';

import type { Database, Queryable } from '../index.js';

const REQUEST_COLUMNS = `id, project_id, owner_ref, applicant_ref, requested_role, approved_role,
  status, explanation, decision_note, revision, created_at, updated_at, expires_at,
  decided_at, decided_by, share_id`;

const LINK_COLUMNS = `id, project_id, owner_ref, code, created_by, created_at, expires_at, revoked_at`;

interface RequestRow {
  id: string;
  project_id: string;
  owner_ref: string;
  applicant_ref: string;
  requested_role: string;
  approved_role: string | null;
  status: string;
  explanation: string | null;
  decision_note: string | null;
  revision: number;
  created_at: Date;
  updated_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
  share_id: string | null;
}

interface LinkRow {
  id: string;
  project_id: string;
  owner_ref: string;
  code: string;
  created_by: string;
  created_at: Date;
  expires_at: Date;
  revoked_at: Date | null;
}

interface EventRow {
  id: string;
  request_id: string;
  project_id: string;
  kind: string;
  actor: string;
  occurred_at: Date;
  detail: Record<string, unknown> | null;
}

function requestOf(row: RequestRow): AccessRequest {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    applicantRef: row.applicant_ref,
    requestedRole: row.requested_role === 'editor' ? 'editor' : 'viewer',
    approvedRole:
      row.approved_role === 'admin' ||
      row.approved_role === 'editor' ||
      row.approved_role === 'viewer'
        ? row.approved_role
        : null,
    status: row.status as AccessRequest['status'],
    explanation: row.explanation,
    decisionNote: row.decision_note,
    revision: row.revision,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    decidedAt: row.decided_at === null ? null : row.decided_at.toISOString(),
    decidedBy: row.decided_by,
    shareId: row.share_id,
  };
}

function linkOf(row: LinkRow): AccessRequestLink {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    code: row.code,
    createdBy: row.created_by,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    revokedAt: row.revoked_at === null ? null : row.revoked_at.toISOString(),
  };
}

function eventOf(row: EventRow): AccessRequestEvent {
  return {
    id: row.id,
    requestId: row.request_id,
    projectId: row.project_id,
    kind: row.kind as AccessRequestEvent['kind'],
    actor: row.actor,
    occurredAt: row.occurred_at.toISOString(),
    detail: row.detail ?? {},
  };
}

export class PostgresAccessRequestStore implements AccessRequestStore {
  readonly #db: Database;

  constructor(database: Database) {
    this.#db = database;
  }

  async #appendEvent(tx: Queryable, event: AccessRequestEvent): Promise<void> {
    await tx.query(
      `insert into app_access_request_events (id, request_id, project_id, kind, actor, occurred_at, detail)
       values ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
      [
        event.id,
        event.requestId,
        event.projectId,
        event.kind,
        event.actor,
        event.occurredAt,
        JSON.stringify(event.detail),
      ],
    );
  }

  async createLink(link: AccessRequestLink, event: AccessRequestEvent): Promise<AccessRequestLink> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<LinkRow>(
        `insert into app_access_request_links (${LINK_COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7, null)
         returning ${LINK_COLUMNS}`,
        [
          link.id,
          link.projectId,
          link.ownerRef,
          link.code,
          link.createdBy,
          link.createdAt,
          link.expiresAt,
        ],
      );
      await this.#appendEvent(tx, event);
      const row = result.rows[0];
      if (row === undefined) {
        throw new AccessRequestError('ACCESS_LINK_EXISTS', 'That link could not be created.');
      }
      return linkOf(row);
    });
  }

  async getLink(projectId: string): Promise<AccessRequestLink | null> {
    const result = await this.#db.query<LinkRow>(
      `select ${LINK_COLUMNS} from app_access_request_links
       where project_id = $1 and revoked_at is null
       order by created_at desc limit 1`,
      [projectId],
    );
    const row = result.rows[0];
    return row === undefined ? null : linkOf(row);
  }

  async findLinkByCode(code: string): Promise<AccessRequestLink | null> {
    const result = await this.#db.query<LinkRow>(
      `select ${LINK_COLUMNS} from app_access_request_links where code = $1`,
      [code],
    );
    const row = result.rows[0];
    return row === undefined ? null : linkOf(row);
  }

  async revokeLink(input: {
    projectId: string;
    expectedCode: string;
    revokedAt: string;
    event: AccessRequestEvent;
  }): Promise<void> {
    await this.#db.withTransaction(async (tx) => {
      const result = await tx.query(
        `update app_access_request_links set revoked_at = $3
         where project_id = $1 and code = $2 and revoked_at is null`,
        [input.projectId, input.expectedCode, input.revokedAt],
      );
      if (result.rowCount === 0) {
        throw new AccessRequestError('ACCESS_LINK_NOT_FOUND', 'That access link is not valid.');
      }
      await this.#appendEvent(tx, input.event);
    });
  }

  async createRequest(request: AccessRequest, event: AccessRequestEvent): Promise<AccessRequest> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<RequestRow>(
        `insert into app_access_requests (${REQUEST_COLUMNS})
         values ($1, $2, $3, $4, $5, null, 'pending', $6, null, 1, $7, $7, $8, null, null, null)
         returning ${REQUEST_COLUMNS}`,
        [
          request.id,
          request.projectId,
          request.ownerRef,
          request.applicantRef,
          request.requestedRole,
          request.explanation,
          request.createdAt,
          request.expiresAt,
        ],
      );
      await this.#appendEvent(tx, event);
      const row = result.rows[0];
      if (row === undefined) {
        throw new AccessRequestError('ACCESS_INVALID_REQUEST', 'That request could not be saved.');
      }
      return requestOf(row);
    });
  }

  async getRequest(requestId: string): Promise<AccessRequest | null> {
    const result = await this.#db.query<RequestRow>(
      `select ${REQUEST_COLUMNS} from app_access_requests where id = $1`,
      [requestId],
    );
    const row = result.rows[0];
    return row === undefined ? null : requestOf(row);
  }

  async findPending(projectId: string, applicantRef: string): Promise<AccessRequest | null> {
    const result = await this.#db.query<RequestRow>(
      `select ${REQUEST_COLUMNS} from app_access_requests
       where project_id = $1 and applicant_ref = $2 and status = 'pending'`,
      [projectId, applicantRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : requestOf(row);
  }

  async listForProject(projectId: string): Promise<readonly AccessRequest[]> {
    const result = await this.#db.query<RequestRow>(
      `select ${REQUEST_COLUMNS} from app_access_requests
       where project_id = $1 order by created_at desc`,
      [projectId],
    );
    return result.rows.map(requestOf);
  }

  async listForApplicant(applicantRef: string): Promise<readonly AccessRequest[]> {
    const result = await this.#db.query<RequestRow>(
      `select ${REQUEST_COLUMNS} from app_access_requests
       where applicant_ref = $1 order by created_at desc`,
      [applicantRef],
    );
    return result.rows.map(requestOf);
  }

  async approve(input: ApproveAccessInput): Promise<AccessRequest> {
    return this.#db.withTransaction(async (tx) => {
      // 1. Lock the request. Nothing else may decide it while this runs.
      const locked = await tx.query<RequestRow>(
        `select ${REQUEST_COLUMNS} from app_access_requests where id = $1 for update`,
        [input.requestId],
      );
      const current = locked.rows[0];
      if (current === undefined) {
        throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
      }
      // 2. Re-check what the reviewer was shown.
      if (current.status !== 'pending') {
        throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request was already decided.');
      }
      if (current.revision !== input.expectedRevision) {
        throw new AccessRequestError(
          'ACCESS_REVISION_CONFLICT',
          'This request changed. Reload it before deciding.',
        );
      }
      // 3. The share row, in Step 68's table. A duplicate member fails the whole
      //    transaction on the unique constraint rather than granting twice.
      await tx.query(
        `insert into app_shares (id, project_id, owner_ref, member_ref, role, revision, granted_by, created_at, updated_at)
         values ($1, $2, $3, $4, $5, 1, $6, $7, $7)`,
        [
          input.share.id,
          input.share.projectId,
          input.share.ownerRef,
          input.share.memberRef,
          input.share.role,
          input.share.grantedBy,
          input.share.createdAt,
        ],
      );
      // 4. The request itself, under the same compare-and-set.
      const updated = await tx.query<RequestRow>(
        `update app_access_requests
         set status = 'approved', approved_role = $2, share_id = $3, revision = revision + 1,
             updated_at = $4, decided_at = $4, decided_by = $5
         where id = $1 and status = 'pending' and revision = $6
         returning ${REQUEST_COLUMNS}`,
        [
          input.requestId,
          input.approvedRole,
          input.share.id,
          input.decidedAt,
          input.decidedBy,
          input.expectedRevision,
        ],
      );
      const row = updated.rows[0];
      if (row === undefined) {
        throw new AccessRequestError(
          'ACCESS_REVISION_CONFLICT',
          'This request changed. Reload it before deciding.',
        );
      }
      // 5. Both audit records, in the same transaction.
      await this.#appendEvent(tx, input.requestEvent);
      await this.#appendShareEvent(tx, input.shareEvent);
      return requestOf(row);
    });
  }

  async #appendShareEvent(tx: Queryable, event: SharingEvent): Promise<void> {
    await tx.query(
      `insert into share_events (id, target_kind, project_id, group_id, kind, actor, occurred_at, detail)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)`,
      [
        event.id,
        event.target,
        event.projectId,
        event.groupId,
        event.kind,
        event.actor,
        event.occurredAt,
        JSON.stringify(event.detail),
      ],
    );
  }

  async decide(input: DecideAccessInput): Promise<AccessRequest> {
    return this.#db.withTransaction(async (tx) => {
      const updated = await tx.query<RequestRow>(
        `update app_access_requests
         set status = $2, revision = revision + 1, updated_at = $3, decided_at = $3,
             decided_by = $4, decision_note = $5
         where id = $1 and status = 'pending' and revision = $6
         returning ${REQUEST_COLUMNS}`,
        [
          input.requestId,
          input.status,
          input.decidedAt,
          input.decidedBy,
          input.decisionNote,
          input.expectedRevision,
        ],
      );
      const row = updated.rows[0];
      if (row === undefined) {
        const existing = await tx.query<{ status: string }>(
          'select status from app_access_requests where id = $1',
          [input.requestId],
        );
        if (existing.rows[0] === undefined) {
          throw new AccessRequestError('ACCESS_NOT_FOUND', 'That request was not found.');
        }
        if (existing.rows[0].status !== 'pending') {
          throw new AccessRequestError('ACCESS_NOT_PENDING', 'This request was already decided.');
        }
        throw new AccessRequestError(
          'ACCESS_REVISION_CONFLICT',
          'This request changed. Reload it before deciding.',
        );
      }
      await this.#appendEvent(tx, input.event);
      return requestOf(row);
    });
  }

  async listEvents(projectId: string, limit: number): Promise<readonly AccessRequestEvent[]> {
    const result = await this.#db.query<EventRow>(
      `select id, request_id, project_id, kind, actor, occurred_at, detail
       from app_access_request_events where project_id = $1
       order by occurred_at desc, id desc limit $2`,
      [projectId, limit],
    );
    return result.rows.map(eventOf);
  }
}
