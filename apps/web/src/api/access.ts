/**
 * The access-request API surface.
 *
 * Same rule as the rest of this folder: a payload that does not look like what
 * this build understands becomes a typed error rather than a half-filled screen.
 * A collaborator list showing somebody it could not read would invite the owner to
 * "fix" access that was never wrong.
 */
import { apiRequest } from './client';

export type ShareRole = 'owner' | 'admin' | 'editor' | 'viewer';
export type GrantableRole = 'admin' | 'editor' | 'viewer';
export type RequestableRole = 'viewer' | 'editor';
export type AccessRequestStatus =
  'pending' | 'approved' | 'declined' | 'withdrawn' | 'cancelled' | 'expired';

export interface AccessCapabilities {
  readonly enabled: boolean;
  readonly reason: string | null;
  readonly verification: 'unavailable' | 'trusted';
  readonly requestableRoles: readonly RequestableRole[];
  readonly requestExpiryDays: number;
  readonly linkExpiryDays: number;
  readonly notifications: 'unavailable' | 'queued';
}

export interface AccessRequestRecord {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly applicantRef: string;
  readonly requestedRole: RequestableRole;
  readonly approvedRole: GrantableRole | null;
  readonly status: AccessRequestStatus;
  readonly explanation: string | null;
  readonly decisionNote: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly expiresAt: string;
  readonly decidedAt: string | null;
  readonly decidedBy: string | null;
  readonly shareId: string | null;
}

export interface CollaboratorSource {
  readonly kind: 'owner' | 'share' | 'group';
  readonly role: ShareRole;
  readonly via: string;
  readonly groupName: string | null;
}

export interface Collaborator {
  readonly memberRef: string;
  readonly role: ShareRole;
  readonly kind: 'owner' | 'collaborator';
  readonly sources: readonly CollaboratorSource[];
  readonly since: string | null;
  readonly inherited: boolean;
  readonly revision: number | null;
  readonly pendingInvitation: { id: string; role: GrantableRole; expiresAt: string } | null;
}

export interface AccessEvent {
  readonly id: string;
  readonly requestId: string;
  readonly projectId: string;
  readonly kind: string;
  readonly actor: string;
  readonly occurredAt: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface CollaboratorView {
  readonly projectId: string;
  readonly applicationName: string;
  readonly ownerRef: string;
  readonly callerRole: ShareRole | null;
  readonly canManage: boolean;
  readonly collaborators: readonly Collaborator[];
  readonly pendingRequests: readonly AccessRequestRecord[];
  readonly invitations: readonly {
    id: string;
    inviteeRef: string;
    role: GrantableRole;
    expiresAt: string;
    revision: number;
  }[];
  readonly accessLink: { code: string; expiresAt: string; createdAt: string } | null;
  readonly history: readonly AccessEvent[];
  readonly capabilities: AccessCapabilities;
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null) {
    throw new Error(`The server sent ${label} this build cannot read.`);
  }
  return value as Record<string, unknown>;
}

export async function getAccessCapabilities(
  options: { fetchImpl?: typeof fetch } = {},
): Promise<AccessCapabilities> {
  const raw = await apiRequest<unknown>('/api/access/capabilities', {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const body = record(raw, 'capabilities');
  return body['capabilities'] as AccessCapabilities;
}

export async function getCollaborators(
  projectId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<CollaboratorView> {
  const raw = await apiRequest<unknown>(`/api/projects/${projectId}/collaborators`, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return raw as CollaboratorView;
}

export async function listRequests(
  direction: 'incoming' | 'outgoing',
  options: { projectId?: string; fetchImpl?: typeof fetch } = {},
): Promise<readonly AccessRequestRecord[]> {
  const suffix =
    options.projectId === undefined ? '' : `&projectId=${encodeURIComponent(options.projectId)}`;
  const raw = await apiRequest<unknown>(`/api/access-requests?direction=${direction}${suffix}`, {
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const body = record(raw, 'requests');
  return (body['requests'] ?? []) as readonly AccessRequestRecord[];
}

export async function requestAccess(
  input: { code: string; role: RequestableRole; explanation?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<AccessRequestRecord> {
  const raw = await apiRequest<unknown>('/api/access-requests', {
    method: 'POST',
    body: {
      code: input.code.trim(),
      role: input.role,
      ...(input.explanation === undefined ? {} : { explanation: input.explanation }),
    },
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return record(raw, 'request')['request'] as AccessRequestRecord;
}

async function decide(
  requestId: string,
  action: 'approve' | 'decline' | 'withdraw' | 'cancel',
  body: Record<string, unknown>,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<AccessRequestRecord> {
  const raw = await apiRequest<unknown>(`/api/access-requests/${requestId}/${action}`, {
    method: 'POST',
    body,
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return record(raw, 'request')['request'] as AccessRequestRecord;
}

export function approveRequest(
  requestId: string,
  input: { role: GrantableRole; revision: number; note?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<AccessRequestRecord> {
  return decide(requestId, 'approve', { ...input }, options);
}

export function declineRequest(
  requestId: string,
  input: { revision: number; note?: string },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<AccessRequestRecord> {
  return decide(requestId, 'decline', { ...input }, options);
}

export function withdrawRequest(
  requestId: string,
  input: { revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<AccessRequestRecord> {
  return decide(requestId, 'withdraw', { ...input }, options);
}

export async function createAccessLink(
  projectId: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<{ link: { code: string; expiresAt: string }; projectName: string }> {
  const raw = await apiRequest<unknown>(`/api/projects/${projectId}/access-requests/link`, {
    method: 'POST',
    body: {},
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  return raw as { link: { code: string; expiresAt: string }; projectName: string };
}

export async function revokeAccessLink(
  projectId: string,
  code: string,
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(`/api/projects/${projectId}/access-requests/link`, {
    method: 'DELETE',
    body: { code },
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
}

export async function changeCollaboratorRole(
  projectId: string,
  memberRef: string,
  input: { role: GrantableRole; revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(
    `/api/projects/${projectId}/collaborators/${encodeURIComponent(memberRef)}`,
    {
      method: 'PATCH',
      body: { ...input },
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    },
  );
}

export async function removeCollaborator(
  projectId: string,
  memberRef: string,
  input: { revision: number },
  options: { fetchImpl?: typeof fetch } = {},
): Promise<void> {
  await apiRequest<unknown>(
    `/api/projects/${projectId}/collaborators/${encodeURIComponent(memberRef)}`,
    {
      method: 'DELETE',
      body: { ...input },
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    },
  );
}
