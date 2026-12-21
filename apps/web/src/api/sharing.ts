/**
 * The sharing API surface for the two screens that use it.
 *
 * The same rule as the rest of this folder: a payload that does not look like
 * the thing this build understands becomes a typed error, not a half-filled
 * screen. A sharing panel showing a member it could not read would invite the
 * owner to "fix" access that was never wrong.
 */
import { apiRequest } from './client';

export type ShareRole = 'owner' | 'admin' | 'editor' | 'viewer';
export type GrantableRole = 'admin' | 'editor' | 'viewer';
export type InvitationStatus = 'pending' | 'accepted' | 'declined' | 'revoked' | 'expired';

export interface SharingCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly invitationExpiryDays: number;
  readonly maxGroupMembers: number;
  readonly roles: readonly GrantableRole[];
}

export interface AccessSource {
  readonly kind: 'owner' | 'share' | 'group';
  readonly role: ShareRole;
  readonly via: string;
  readonly groupName: string | null;
}

export interface MemberView {
  readonly memberRef: string;
  readonly role: ShareRole;
  readonly kind: 'owner' | 'member';
  readonly sources: readonly AccessSource[];
  readonly addedAt: string | null;
  readonly revision: number | null;
}

export interface ShareInvitation {
  readonly id: string;
  readonly target: 'application' | 'group';
  readonly projectId: string;
  readonly groupId: string;
  readonly invitedBy: string;
  readonly inviteeRef: string;
  readonly role: GrantableRole;
  readonly status: InvitationStatus;
  readonly revision: number;
  readonly message: string | null;
  readonly createdAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
}

export interface SharingEvent {
  readonly id: string;
  readonly kind: string;
  readonly actor: string;
  readonly occurredAt: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface ProjectSharingView {
  readonly projectId: string;
  readonly applicationName: string;
  readonly applicationStatus: string;
  readonly ownerRef: string;
  readonly capabilities: SharingCapabilities;
  readonly callerRole: ShareRole | null;
  readonly callerPermissions: readonly string[];
  readonly canManage: boolean;
  readonly reason: string | null;
  readonly members: readonly MemberView[];
  readonly invitations: readonly ShareInvitation[];
  readonly grants: readonly {
    readonly groupId: string;
    readonly projectId: string;
    readonly groupName: string;
    readonly role: GrantableRole;
  }[];
  readonly history: readonly SharingEvent[];
}

export interface GroupMemberView {
  readonly memberRef: string;
  readonly role: 'owner' | 'admin' | 'member';
  readonly addedAt: string;
  readonly revision: number;
}

export interface GroupView {
  readonly group: {
    readonly id: string;
    readonly ownerRef: string;
    readonly name: string;
    readonly description: string;
    readonly revision: number;
    readonly status: 'active' | 'deleted';
    readonly createdAt: string;
    readonly updatedAt: string;
    readonly deletedAt: string | null;
  };
  readonly callerRole: 'owner' | 'admin' | 'member' | null;
  readonly canManage: boolean;
  readonly members: readonly GroupMemberView[];
  readonly invitations: readonly ShareInvitation[];
  readonly grants: readonly {
    readonly groupId: string;
    readonly projectId: string;
    readonly applicationName: string;
    readonly role: GrantableRole;
  }[];
  readonly history: readonly SharingEvent[];
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

function readCapabilities(raw: unknown): SharingCapabilities {
  if (!isObject(raw) || typeof raw['enabled'] !== 'boolean') {
    throw new Error('The sharing settings could not be read.');
  }
  return {
    enabled: raw['enabled'],
    reason: typeof raw['reason'] === 'string' ? raw['reason'] : null,
    verification: raw['verification'] === 'trusted' ? 'trusted' : 'unavailable',
    invitationExpiryDays: Number(raw['invitationExpiryDays'] ?? 7),
    maxGroupMembers: Number(raw['maxGroupMembers'] ?? 200),
    roles: Array.isArray(raw['roles'])
      ? (raw['roles'] as GrantableRole[])
      : ['admin', 'editor', 'viewer'],
  };
}

export function readProjectSharing(raw: unknown): ProjectSharingView {
  if (!isObject(raw) || !isObject(raw['capabilities'])) {
    throw new Error('The sharing settings could not be read.');
  }
  const members = Array.isArray(raw['members']) ? (raw['members'] as MemberView[]) : [];
  const invitations = Array.isArray(raw['invitations'])
    ? (raw['invitations'] as ShareInvitation[])
    : [];
  const grants = Array.isArray(raw['grants'])
    ? (raw['grants'] as ProjectSharingView['grants'])
    : [];
  const history = Array.isArray(raw['history']) ? (raw['history'] as SharingEvent[]) : [];
  return {
    projectId: String(raw['projectId'] ?? ''),
    applicationName: String(raw['applicationName'] ?? ''),
    applicationStatus: String(raw['applicationStatus'] ?? ''),
    ownerRef: String(raw['ownerRef'] ?? ''),
    capabilities: readCapabilities(raw['capabilities']),
    callerRole: (raw['callerRole'] as ShareRole | null) ?? null,
    callerPermissions: Array.isArray(raw['callerPermissions'])
      ? (raw['callerPermissions'] as string[])
      : [],
    canManage: raw['canManage'] === true,
    reason: typeof raw['reason'] === 'string' ? raw['reason'] : null,
    members,
    invitations,
    grants,
    history,
  };
}

export function readGroupView(raw: unknown): GroupView {
  if (!isObject(raw) || !isObject(raw['group'])) {
    throw new Error('That group could not be read.');
  }
  return raw as unknown as GroupView;
}

export async function getSharingCapabilities(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<SharingCapabilities> {
  const raw = await apiRequest<unknown>('/api/sharing/capabilities', {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return readCapabilities(isObject(raw) ? raw['capabilities'] : null);
}

export async function getProjectSharing(
  projectId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<ProjectSharingView> {
  const raw = await apiRequest<unknown>(`/api/projects/${projectId}/sharing`, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return readProjectSharing(raw);
}

export async function inviteToApplication(
  projectId: string,
  input: { invitee: string; role: GrantableRole; message?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/projects/${projectId}/sharing/invitations`, {
    method: 'POST',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export async function changeMemberRole(
  projectId: string,
  memberRef: string,
  input: { role: GrantableRole; revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(
    `/api/projects/${projectId}/sharing/members/${encodeURIComponent(memberRef)}`,
    {
      method: 'PATCH',
      body: input,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    },
  );
}

export async function removeMember(
  projectId: string,
  memberRef: string,
  input: { revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(
    `/api/projects/${projectId}/sharing/members/${encodeURIComponent(memberRef)}`,
    {
      method: 'DELETE',
      body: input,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    },
  );
}

export async function answerInvitation(
  invitationId: string,
  action: 'accept' | 'decline' | 'revoke',
  input: { revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/sharing/invitations/${invitationId}/${action}`, {
    method: 'POST',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export async function listGroups(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<readonly GroupView[]> {
  const raw = await apiRequest<unknown>('/api/groups', {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  if (!isObject(raw) || !Array.isArray(raw['groups'])) {
    throw new Error('Your groups could not be read.');
  }
  return (raw['groups'] as unknown[]).map(readGroupView);
}

export async function createGroup(
  input: { name: string; description?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<GroupView> {
  const raw = await apiRequest<unknown>('/api/groups', {
    method: 'POST',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return readGroupView(raw);
}

export async function inviteToGroup(
  groupId: string,
  input: { invitee: string; role: GrantableRole },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/groups/${groupId}/invitations`, {
    method: 'POST',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export async function removeGroupMember(
  groupId: string,
  memberRef: string,
  input: { revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/groups/${groupId}/members/${encodeURIComponent(memberRef)}`, {
    method: 'DELETE',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export async function grantApplication(
  groupId: string,
  projectId: string,
  input: { role: GrantableRole },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/groups/${groupId}/applications/${projectId}`, {
    method: 'POST',
    body: input,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export async function revokeApplication(
  groupId: string,
  projectId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/groups/${groupId}/applications/${projectId}`, {
    method: 'DELETE',
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}
