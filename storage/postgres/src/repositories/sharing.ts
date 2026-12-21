/**
 * Postgres storage for sharing and workspace groups (Step 68).
 *
 * Three properties this file is responsible for, all of them enforced by the
 * database rather than by the caller remembering:
 *
 *  1. **Compare-and-set.** A role change, a group edit and an invitation answer
 *     all name the revision they read. A statement whose `where revision = $n`
 *     matches nothing is a conflict, not a silent overwrite.
 *  2. **One transaction per answer.** Accepting an invitation writes the
 *     membership row, moves the invitation and appends the audit events inside a
 *     single `withTransaction`. A failure anywhere leaves the invitation pending
 *     and the account without access - there is no state in which access exists
 *     and the invitation still says pending.
 *  3. **No permission cache.** Nothing here stores "what this account may do".
 *     Access is computed by the manager from these rows on every read, which is
 *     why revoking a membership or a grant cannot leave stale access behind.
 *
 * This store is deliberately not owner-scoped: a share names two accounts and a
 * group invitation is answered by the invitee, so a query written with one
 * owner predicate would be wrong. Every statement names the parties it acts on,
 * and the manager has already proved the caller's standing before calling.
 */

import { SharingError } from '@veltravia/sharing-core';
import type {
  AppShare,
  DecideInvitationInput,
  EventFilter,
  GrantApplicationInput,
  GroupAppGrant,
  GroupMember,
  RemoveGroupMemberInput,
  RemoveShareInput,
  RevokeApplicationInput,
  ShareInvitation,
  SharingEvent,
  SharingStore,
  UpdateGroupInput,
  UpdateGroupMemberRoleInput,
  UpdateShareRoleInput,
  WorkspaceGroup,
} from '@veltravia/sharing-core';

import type { Database, Queryable } from '../pool.js';

interface ShareRow {
  id: string;
  project_id: string;
  owner_ref: string;
  member_ref: string;
  role: string;
  revision: number;
  granted_by: string;
  created_at: Date;
  updated_at: Date;
}

interface GroupRow {
  id: string;
  owner_ref: string;
  name: string;
  description: string;
  revision: number;
  status: string;
  created_at: Date;
  updated_at: Date;
  deleted_at: Date | null;
}

interface MemberRow {
  id: string;
  group_id: string;
  member_ref: string;
  role: string;
  revision: number;
  added_by: string;
  created_at: Date;
  updated_at: Date;
}

interface GrantRow {
  id: string;
  group_id: string;
  project_id: string;
  owner_ref: string;
  role: string;
  granted_by: string;
  created_at: Date;
}

interface InvitationRow {
  id: string;
  target_kind: string;
  project_id: string | null;
  group_id: string | null;
  invited_by: string;
  invitee_ref: string;
  role: string;
  status: string;
  revision: number;
  message: string | null;
  created_at: Date;
  expires_at: Date;
  decided_at: Date | null;
  decided_by: string | null;
}

interface EventRow {
  id: string;
  target_kind: string;
  project_id: string;
  group_id: string;
  kind: string;
  actor: string;
  occurred_at: Date;
  detail: Record<string, unknown> | null;
}

function iso(value: Date | null): string | null {
  return value === null ? null : value.toISOString();
}

function shareOf(row: ShareRow): AppShare {
  return {
    id: row.id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    memberRef: row.member_ref,
    role: row.role as AppShare['role'],
    revision: row.revision,
    grantedBy: row.granted_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function groupOf(row: GroupRow): WorkspaceGroup {
  return {
    id: row.id,
    ownerRef: row.owner_ref,
    name: row.name,
    description: row.description,
    revision: row.revision,
    status: row.status === 'deleted' ? 'deleted' : 'active',
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
    deletedAt: iso(row.deleted_at),
  };
}

function memberOf(row: MemberRow): GroupMember {
  return {
    id: row.id,
    groupId: row.group_id,
    memberRef: row.member_ref,
    role: row.role as GroupMember['role'],
    revision: row.revision,
    addedBy: row.added_by,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

function grantOf(row: GrantRow): GroupAppGrant {
  return {
    id: row.id,
    groupId: row.group_id,
    projectId: row.project_id,
    ownerRef: row.owner_ref,
    role: row.role as GroupAppGrant['role'],
    grantedBy: row.granted_by,
    createdAt: row.created_at.toISOString(),
  };
}

function invitationOf(row: InvitationRow): ShareInvitation {
  return {
    id: row.id,
    target: row.target_kind === 'group' ? 'group' : 'application',
    // The domain uses '' for "not this target"; the column uses NULL so the
    // project foreign key applies to applications only.
    projectId: row.project_id ?? '',
    groupId: row.group_id ?? '',
    invitedBy: row.invited_by,
    inviteeRef: row.invitee_ref,
    role: row.role as ShareInvitation['role'],
    status: row.status as ShareInvitation['status'],
    revision: row.revision,
    message: row.message,
    createdAt: row.created_at.toISOString(),
    expiresAt: row.expires_at.toISOString(),
    decidedAt: iso(row.decided_at),
    decidedBy: row.decided_by,
  };
}

function eventOf(row: EventRow): SharingEvent {
  return {
    id: row.id,
    target: row.target_kind === 'group' ? 'group' : 'application',
    projectId: row.project_id,
    groupId: row.group_id,
    kind: row.kind as SharingEvent['kind'],
    actor: row.actor,
    occurredAt: row.occurred_at.toISOString(),
    detail: row.detail ?? {},
  };
}

const SHARE_COLUMNS =
  'id, project_id, owner_ref, member_ref, role, revision, granted_by, created_at, updated_at';
const GROUP_COLUMNS =
  'id, owner_ref, name, description, revision, status, created_at, updated_at, deleted_at';
const MEMBER_COLUMNS = 'id, group_id, member_ref, role, revision, added_by, created_at, updated_at';
const GRANT_COLUMNS = 'id, group_id, project_id, owner_ref, role, granted_by, created_at';
const INVITATION_COLUMNS =
  'id, target_kind, project_id, group_id, invited_by, invitee_ref, role, status, revision, message, created_at, expires_at, decided_at, decided_by';
const EVENT_COLUMNS = 'id, target_kind, project_id, group_id, kind, actor, occurred_at, detail';

export class PostgresSharingStore implements SharingStore {
  readonly #db: Database;

  constructor(db: Database) {
    this.#db = db;
  }

  async #appendEvent(tx: Queryable, event: SharingEvent): Promise<void> {
    await tx.query(
      `insert into share_events (${EVENT_COLUMNS}) values ($1, $2, $3, $4, $5, $6, $7, $8)`,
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

  async #insertShare(tx: Queryable, share: AppShare): Promise<AppShare> {
    const result = await tx.query<ShareRow>(
      `insert into app_shares (${SHARE_COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       returning ${SHARE_COLUMNS}`,
      [
        share.id,
        share.projectId,
        share.ownerRef,
        share.memberRef,
        share.role,
        share.revision,
        share.grantedBy,
        share.createdAt,
        share.updatedAt,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('app_shares insert returned no row');
    return shareOf(row);
  }

  async #insertMember(tx: Queryable, member: GroupMember): Promise<GroupMember> {
    const result = await tx.query<MemberRow>(
      `insert into workspace_group_members (${MEMBER_COLUMNS})
       values ($1, $2, $3, $4, $5, $6, $7, $8)
       returning ${MEMBER_COLUMNS}`,
      [
        member.id,
        member.groupId,
        member.memberRef,
        member.role,
        member.revision,
        member.addedBy,
        member.createdAt,
        member.updatedAt,
      ],
    );
    const row = result.rows[0];
    if (row === undefined) throw new Error('workspace_group_members insert returned no row');
    return memberOf(row);
  }

  async createInvitation(
    invitation: ShareInvitation,
    event: SharingEvent,
  ): Promise<ShareInvitation> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<InvitationRow>(
        `insert into share_invitations (${INVITATION_COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
         returning ${INVITATION_COLUMNS}`,
        [
          invitation.id,
          invitation.target,
          invitation.projectId === '' ? null : invitation.projectId,
          invitation.groupId === '' ? null : invitation.groupId,
          invitation.invitedBy,
          invitation.inviteeRef,
          invitation.role,
          invitation.status,
          invitation.revision,
          invitation.message,
          invitation.createdAt,
          invitation.expiresAt,
          invitation.decidedAt,
          invitation.decidedBy,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('share_invitations insert returned no row');
      await this.#appendEvent(tx, event);
      return invitationOf(row);
    });
  }

  async getInvitation(invitationId: string): Promise<ShareInvitation | null> {
    const result = await this.#db.query<InvitationRow>(
      `select ${INVITATION_COLUMNS} from share_invitations where id = $1`,
      [invitationId],
    );
    const row = result.rows[0];
    return row === undefined ? null : invitationOf(row);
  }

  async findPendingInvitation(
    target: 'application' | 'group',
    targetId: string,
    inviteeRef: string,
  ): Promise<ShareInvitation | null> {
    const column = target === 'application' ? 'project_id' : 'group_id';
    const result = await this.#db.query<InvitationRow>(
      `select ${INVITATION_COLUMNS} from share_invitations
       where ${column} = $1 and invitee_ref = $2 and status = 'pending' and target_kind = $3
       limit 1`,
      [targetId, inviteeRef, target],
    );
    const row = result.rows[0];
    return row === undefined ? null : invitationOf(row);
  }

  async listInvitationsForTarget(
    target: 'application' | 'group',
    targetId: string,
  ): Promise<readonly ShareInvitation[]> {
    const column = target === 'application' ? 'project_id' : 'group_id';
    const result = await this.#db.query<InvitationRow>(
      `select ${INVITATION_COLUMNS} from share_invitations
       where ${column} = $1 and target_kind = $2
       order by created_at desc limit 200`,
      [targetId, target],
    );
    return result.rows.map(invitationOf);
  }

  async listInvitationsForInvitee(inviteeRef: string): Promise<readonly ShareInvitation[]> {
    const result = await this.#db.query<InvitationRow>(
      `select ${INVITATION_COLUMNS} from share_invitations
       where invitee_ref = $1 order by created_at desc limit 200`,
      [inviteeRef],
    );
    return result.rows.map(invitationOf);
  }

  async listInvitationsByInviter(invitedBy: string): Promise<readonly ShareInvitation[]> {
    const result = await this.#db.query<InvitationRow>(
      `select ${INVITATION_COLUMNS} from share_invitations
       where invited_by = $1 order by created_at desc limit 200`,
      [invitedBy],
    );
    return result.rows.map(invitationOf);
  }

  async decideInvitation(input: DecideInvitationInput): Promise<ShareInvitation> {
    return this.#db.withTransaction(async (tx) => {
      // Lock the invitation first: two acceptances racing here queue behind this
      // row lock, and the second one then sees a status that is no longer pending.
      const current = await tx.query<InvitationRow>(
        `select ${INVITATION_COLUMNS} from share_invitations where id = $1 for update`,
        [input.invitationId],
      );
      const row = current.rows[0];
      if (row === undefined) {
        throw new SharingError('SHARING_NOT_FOUND', 'That invitation was not found.');
      }
      if (row.status !== 'pending') {
        throw new SharingError(
          'SHARING_INVITATION_NOT_PENDING',
          `This invitation was already ${row.status}.`,
        );
      }
      if (row.revision !== input.expectedRevision) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This invitation changed. Reload it.');
      }

      if (input.share !== undefined) {
        await this.#insertShare(tx, input.share);
      }
      if (input.groupMember !== undefined) {
        await this.#insertMember(tx, input.groupMember);
      }

      const updated = await tx.query<InvitationRow>(
        `update share_invitations
         set status = $2, revision = revision + 1, decided_at = $3, decided_by = $4
         where id = $1 and revision = $5 and status = 'pending'
         returning ${INVITATION_COLUMNS}`,
        [
          input.invitationId,
          input.status,
          input.decidedAt,
          input.decidedBy,
          input.expectedRevision,
        ],
      );
      const next = updated.rows[0];
      if (next === undefined) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This invitation changed. Reload it.');
      }
      await this.#appendEvent(tx, input.event);
      if (input.shareEvent !== undefined) await this.#appendEvent(tx, input.shareEvent);
      if (input.memberEvent !== undefined) await this.#appendEvent(tx, input.memberEvent);
      return invitationOf(next);
    });
  }

  async listShares(projectId: string): Promise<readonly AppShare[]> {
    const result = await this.#db.query<ShareRow>(
      `select ${SHARE_COLUMNS} from app_shares where project_id = $1 order by created_at`,
      [projectId],
    );
    return result.rows.map(shareOf);
  }

  async getShare(projectId: string, memberRef: string): Promise<AppShare | null> {
    const result = await this.#db.query<ShareRow>(
      `select ${SHARE_COLUMNS} from app_shares where project_id = $1 and member_ref = $2`,
      [projectId, memberRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : shareOf(row);
  }

  async putShare(share: AppShare, event: SharingEvent): Promise<AppShare> {
    return this.#db.withTransaction(async (tx) => {
      const saved = await this.#insertShare(tx, share);
      await this.#appendEvent(tx, event);
      return saved;
    });
  }

  async updateShareRole(input: UpdateShareRoleInput): Promise<AppShare> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<ShareRow>(
        `update app_shares
         set role = $3, revision = revision + 1, updated_at = $4
         where project_id = $1 and member_ref = $2 and revision = $5
         returning ${SHARE_COLUMNS}`,
        [input.projectId, input.memberRef, input.role, input.updatedAt, input.expectedRevision],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This access changed. Reload it.');
      }
      await this.#appendEvent(tx, input.event);
      return shareOf(row);
    });
  }

  async removeShare(input: RemoveShareInput): Promise<void> {
    await this.#db.withTransaction(async (tx) => {
      const result =
        input.expectedRevision === null
          ? await tx.query('delete from app_shares where project_id = $1 and member_ref = $2', [
              input.projectId,
              input.memberRef,
            ])
          : await tx.query(
              'delete from app_shares where project_id = $1 and member_ref = $2 and revision = $3',
              [input.projectId, input.memberRef, input.expectedRevision],
            );
      if (result.rowCount === 0) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This access changed. Reload it.');
      }
      await this.#appendEvent(tx, input.event);
    });
  }

  async listSharesForMember(memberRef: string): Promise<readonly AppShare[]> {
    const result = await this.#db.query<ShareRow>(
      `select ${SHARE_COLUMNS} from app_shares where member_ref = $1 order by created_at desc`,
      [memberRef],
    );
    return result.rows.map(shareOf);
  }

  async createGroup(
    group: WorkspaceGroup,
    member: GroupMember,
    event: SharingEvent,
  ): Promise<WorkspaceGroup> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<GroupRow>(
        `insert into workspace_groups (${GROUP_COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
         returning ${GROUP_COLUMNS}`,
        [
          group.id,
          group.ownerRef,
          group.name,
          group.description,
          group.revision,
          group.status,
          group.createdAt,
          group.updatedAt,
          group.deletedAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('workspace_groups insert returned no row');
      await this.#insertMember(tx, member);
      await this.#appendEvent(tx, event);
      return groupOf(row);
    });
  }

  async getGroup(groupId: string): Promise<WorkspaceGroup | null> {
    const result = await this.#db.query<GroupRow>(
      `select ${GROUP_COLUMNS} from workspace_groups where id = $1`,
      [groupId],
    );
    const row = result.rows[0];
    return row === undefined ? null : groupOf(row);
  }

  async listGroups(ownerRef: string): Promise<readonly WorkspaceGroup[]> {
    const result = await this.#db.query<GroupRow>(
      `select ${GROUP_COLUMNS} from workspace_groups where owner_ref = $1 order by name`,
      [ownerRef],
    );
    return result.rows.map(groupOf);
  }

  async updateGroup(input: UpdateGroupInput): Promise<WorkspaceGroup> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<GroupRow>(
        `update workspace_groups
         set name = $3, description = $4, status = $5, revision = revision + 1,
             updated_at = $6, deleted_at = $7
         where id = $1 and revision = $2
         returning ${GROUP_COLUMNS}`,
        [
          input.groupId,
          input.expectedRevision,
          input.name,
          input.description,
          input.status,
          input.updatedAt,
          input.deletedAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This group changed. Reload it.');
      }
      await this.#appendEvent(tx, input.event);
      return groupOf(row);
    });
  }

  async listGroupMembers(groupId: string): Promise<readonly GroupMember[]> {
    const result = await this.#db.query<MemberRow>(
      `select ${MEMBER_COLUMNS} from workspace_group_members where group_id = $1 order by created_at`,
      [groupId],
    );
    return result.rows.map(memberOf);
  }

  async getGroupMember(groupId: string, memberRef: string): Promise<GroupMember | null> {
    const result = await this.#db.query<MemberRow>(
      `select ${MEMBER_COLUMNS} from workspace_group_members where group_id = $1 and member_ref = $2`,
      [groupId, memberRef],
    );
    const row = result.rows[0];
    return row === undefined ? null : memberOf(row);
  }

  async putGroupMember(member: GroupMember, event: SharingEvent): Promise<GroupMember> {
    return this.#db.withTransaction(async (tx) => {
      const saved = await this.#insertMember(tx, member);
      await this.#appendEvent(tx, event);
      return saved;
    });
  }

  async updateGroupMemberRole(input: UpdateGroupMemberRoleInput): Promise<GroupMember> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<MemberRow>(
        `update workspace_group_members
         set role = $3, revision = revision + 1, updated_at = $4
         where group_id = $1 and member_ref = $2 and revision = $5
         returning ${MEMBER_COLUMNS}`,
        [input.groupId, input.memberRef, input.role, input.updatedAt, input.expectedRevision],
      );
      const row = result.rows[0];
      if (row === undefined) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This membership changed. Reload it.');
      }
      await this.#appendEvent(tx, input.event);
      return memberOf(row);
    });
  }

  async removeGroupMember(input: RemoveGroupMemberInput): Promise<void> {
    await this.#db.withTransaction(async (tx) => {
      const result =
        input.expectedRevision === null
          ? await tx.query(
              'delete from workspace_group_members where group_id = $1 and member_ref = $2',
              [input.groupId, input.memberRef],
            )
          : await tx.query(
              'delete from workspace_group_members where group_id = $1 and member_ref = $2 and revision = $3',
              [input.groupId, input.memberRef, input.expectedRevision],
            );
      if (result.rowCount === 0) {
        throw new SharingError('SHARING_REVISION_CONFLICT', 'This membership changed. Reload it.');
      }
      await this.#appendEvent(tx, input.event);
    });
  }

  async listGroupsForMember(memberRef: string): Promise<readonly WorkspaceGroup[]> {
    const result = await this.#db.query<GroupRow>(
      `select g.${GROUP_COLUMNS.split(', ').join(', g.')}
       from workspace_groups g
       join workspace_group_members m on m.group_id = g.id
       where m.member_ref = $1
       order by g.name`,
      [memberRef],
    );
    return result.rows.map(groupOf);
  }

  async grantApplication(input: GrantApplicationInput): Promise<GroupAppGrant> {
    return this.#db.withTransaction(async (tx) => {
      const result = await tx.query<GrantRow>(
        `insert into workspace_group_grants (${GRANT_COLUMNS})
         values ($1, $2, $3, $4, $5, $6, $7)
         returning ${GRANT_COLUMNS}`,
        [
          input.grant.id,
          input.grant.groupId,
          input.grant.projectId,
          input.grant.ownerRef,
          input.grant.role,
          input.grant.grantedBy,
          input.grant.createdAt,
        ],
      );
      const row = result.rows[0];
      if (row === undefined) throw new Error('workspace_group_grants insert returned no row');
      await this.#appendEvent(tx, input.event);
      return grantOf(row);
    });
  }

  async revokeApplication(input: RevokeApplicationInput): Promise<void> {
    await this.#db.withTransaction(async (tx) => {
      const result = await tx.query(
        'delete from workspace_group_grants where group_id = $1 and project_id = $2',
        [input.groupId, input.projectId],
      );
      if (result.rowCount === 0) {
        throw new SharingError(
          'SHARING_NOT_FOUND',
          'That group does not have access to this application.',
        );
      }
      await this.#appendEvent(tx, input.event);
    });
  }

  async listGrants(groupId: string): Promise<readonly GroupAppGrant[]> {
    const result = await this.#db.query<GrantRow>(
      `select ${GRANT_COLUMNS} from workspace_group_grants where group_id = $1 order by created_at`,
      [groupId],
    );
    return result.rows.map(grantOf);
  }

  async listGrantsForProject(projectId: string): Promise<readonly GroupAppGrant[]> {
    const result = await this.#db.query<GrantRow>(
      `select ${GRANT_COLUMNS} from workspace_group_grants where project_id = $1 order by created_at`,
      [projectId],
    );
    return result.rows.map(grantOf);
  }

  async listEvents(filter: EventFilter): Promise<readonly SharingEvent[]> {
    const limit = Math.min(Math.max(filter.limit ?? 100, 1), 500);
    if (filter.projectId !== undefined) {
      const result = await this.#db.query<EventRow>(
        `select ${EVENT_COLUMNS} from share_events where project_id = $1
         order by occurred_at desc, id desc limit $2`,
        [filter.projectId, limit],
      );
      return result.rows.map(eventOf);
    }
    if (filter.groupId !== undefined) {
      const result = await this.#db.query<EventRow>(
        `select ${EVENT_COLUMNS} from share_events where group_id = $1
         order by occurred_at desc, id desc limit $2`,
        [filter.groupId, limit],
      );
      return result.rows.map(eventOf);
    }
    const result = await this.#db.query<EventRow>(
      `select ${EVENT_COLUMNS} from share_events order by occurred_at desc, id desc limit $1`,
      [limit],
    );
    return result.rows.map(eventOf);
  }
}
