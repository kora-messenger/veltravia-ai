// @vitest-environment jsdom
/**
 * The collaborators panel's three truths (Step 69).
 *
 * 1. On this deployment it says access requests are closed, with the reason, and
 *    offers no approve or decline control - a control that cannot work is a lie.
 * 2. Every collaborator shows the effective role and where it comes from, and a
 *    person who is only here through a group is marked as inherited so the owner
 *    is not invited to change a role that lives in the group.
 * 3. A pending request can be approved with an explicitly chosen role, and a
 *    refusal from the server is shown rather than a fake success.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { CollaboratorsPanel } from './CollaboratorsPanel';

const closed = {
  enabled: false,
  reason: 'This deployment cannot verify who is calling, so asking for access is closed.',
  verification: 'unavailable' as const,
  requestableRoles: ['viewer', 'editor'] as const,
  requestExpiryDays: 14,
  linkExpiryDays: 30,
  notifications: 'unavailable' as const,
};

const open = { ...closed, enabled: true, verification: 'trusted' as const, reason: null };

function view(overrides: Record<string, unknown> = {}) {
  return {
    projectId: 'prj_1',
    applicationName: 'Ledger',
    ownerRef: 'ijezie@example.com',
    callerRole: 'owner',
    canManage: true,
    collaborators: [
      {
        memberRef: 'ijezie@example.com',
        role: 'owner',
        kind: 'owner',
        sources: [{ kind: 'owner', role: 'owner', via: 'prj_1', groupName: null }],
        since: null,
        inherited: false,
        revision: null,
        pendingInvitation: null,
      },
      {
        memberRef: 'ada@example.com',
        role: 'editor',
        kind: 'collaborator',
        sources: [{ kind: 'share', role: 'editor', via: 'shr_1', groupName: null }],
        since: '2026-12-20T10:00:00.000Z',
        inherited: false,
        revision: 1,
        pendingInvitation: null,
      },
      {
        memberRef: 'grace@example.com',
        role: 'editor',
        kind: 'collaborator',
        sources: [{ kind: 'group', role: 'editor', via: 'grp_1', groupName: 'designers' }],
        since: null,
        inherited: true,
        revision: null,
        pendingInvitation: null,
      },
    ],
    pendingRequests: [
      {
        id: 'arq_1',
        projectId: 'prj_1',
        ownerRef: 'ijezie@example.com',
        applicantRef: 'mallory@example.com',
        requestedRole: 'editor',
        approvedRole: null,
        status: 'pending',
        explanation: 'I maintain the export.',
        decisionNote: null,
        revision: 1,
        createdAt: '2026-12-22T10:00:00.000Z',
        updatedAt: '2026-12-22T10:00:00.000Z',
        expiresAt: '2027-01-05T10:00:00.000Z',
        decidedAt: null,
        decidedBy: null,
        shareId: null,
      },
    ],
    invitations: [],
    accessLink: null,
    history: [
      {
        id: 'are_1',
        requestId: 'arq_1',
        projectId: 'prj_1',
        kind: 'access_request.created',
        actor: 'mallory@example.com',
        occurredAt: '2026-12-22T10:00:00.000Z',
        detail: {},
      },
    ],
    capabilities: closed,
    ...overrides,
  };
}

function respond(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('collaborators panel', () => {
  it('says access requests are closed and offers no decision controls', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(view())),
    );
    render(<CollaboratorsPanel projectId="prj_1" />);
    await waitFor(() => expect(screen.getByTestId('access-closed')).toBeTruthy());
    expect(screen.getByTestId('access-closed').textContent).toContain('cannot verify');
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Decline' })).toBeNull();
  });

  it('shows each collaborator’s role and where it comes from, including a group', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond(view())),
    );
    render(<CollaboratorsPanel projectId="prj_1" />);
    await waitFor(() => expect(screen.getByTestId('collaborators')).toBeTruthy());
    expect(screen.getByText(/shared directly as editor/)).toBeTruthy();
    expect(screen.getByText(/through the group designers/)).toBeTruthy();
    expect(screen.getByTestId('inherited-note').textContent).toContain('change it there');
    expect(screen.getByText(/I maintain the export/)).toBeTruthy();
  });

  it('approves with an explicitly chosen role, sending that role and the revision', async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (init?.method === 'POST') {
          calls.push({ url, body: JSON.parse(String(init.body)) });
          return respond({ request: { id: 'arq_1', status: 'approved' } });
        }
        return respond(view({ capabilities: open }));
      }),
    );
    render(<CollaboratorsPanel projectId="prj_1" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy());
    const select = screen.getByLabelText('Role to grant mallory@example.com');
    fireEvent.change(select, { target: { value: 'viewer' } });
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.url).toContain('/api/access-requests/arq_1/approve');
    expect(calls[0]?.body).toMatchObject({ role: 'viewer', revision: 1 });
  });

  it('shows a denied state instead of an empty list', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond({ error: { code: 'ACCESS_FORBIDDEN', message: 'no' } }, 403)),
    );
    render(<CollaboratorsPanel projectId="prj_1" />);
    await waitFor(() =>
      expect(screen.getByText('You cannot see this application’s collaborators')).toBeTruthy(),
    );
  });

  it('shows a conflict rather than pretending the approval worked', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        if (init?.method === 'POST') {
          return respond({ error: { code: 'ACCESS_REVISION_CONFLICT', message: 'stale' } }, 409);
        }
        return respond(view({ capabilities: open }));
      }),
    );
    render(<CollaboratorsPanel projectId="prj_1" />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Approve' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('changed while'));
  });
});
