// @vitest-environment jsdom
/**
 * The sharing panel's three truths (Step 68).
 *
 * 1. On this deployment it says sharing is closed, with the reason, and offers no
 *    invitation form - a form that could only be refused is worse than none.
 * 2. When the server reports a member list, each person's role AND where it comes
 *    from are on the screen, so "why can this person edit" is answerable.
 * 3. A caller without permission gets a denied state, not an empty list that
 *    looks like "nobody has access".
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { SharingPanel } from './SharingPanel';

const CLOSED = {
  projectId: 'proj_1',
  applicationName: 'Ledger',
  applicationStatus: 'published',
  ownerRef: 'ijezie@example.com',
  capabilities: {
    enabled: false,
    reason: 'Sharing needs a trusted account identity, and this deployment has none.',
    verification: 'unavailable',
    invitationExpiryDays: 7,
    maxGroupMembers: 200,
    roles: ['admin', 'editor', 'viewer'],
  },
  callerRole: 'owner',
  callerPermissions: ['view', 'edit', 'manage_members', 'manage_sharing'],
  canManage: true,
  reason: 'Sharing needs a trusted account identity, and this deployment has none.',
  members: [
    {
      memberRef: 'ijezie@example.com',
      role: 'owner',
      kind: 'owner',
      sources: [{ kind: 'owner', role: 'owner', via: 'proj_1', groupName: null }],
      addedAt: null,
      revision: null,
    },
    {
      memberRef: 'ada@example.com',
      role: 'editor',
      kind: 'member',
      sources: [
        { kind: 'share', role: 'editor', via: 'share_1', groupName: null },
        { kind: 'group', role: 'viewer', via: 'grp_1', groupName: 'Design' },
      ],
      addedAt: '2026-12-20T09:00:00.000Z',
      revision: 2,
    },
  ],
  invitations: [
    {
      id: 'inv_1',
      target: 'application',
      projectId: 'proj_1',
      groupId: '',
      invitedBy: 'ijezie@example.com',
      inviteeRef: 'grace@example.com',
      role: 'viewer',
      status: 'pending',
      revision: 1,
      message: null,
      createdAt: '2026-12-20T09:00:00.000Z',
      expiresAt: '2026-12-27T09:00:00.000Z',
      decidedAt: null,
      decidedBy: null,
    },
  ],
  grants: [{ groupId: 'grp_1', projectId: 'proj_1', groupName: 'Design', role: 'viewer' }],
  history: [
    {
      id: 'ev_1',
      kind: 'member.added',
      actor: 'ijezie@example.com',
      occurredAt: '2026-12-20T09:00:00.000Z',
      detail: {},
    },
  ],
};

function stub(payload: unknown, status = 200) {
  const fetchImpl = vi.fn(
    async () =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'content-type': 'application/json' },
      }),
  );
  vi.stubGlobal('fetch', fetchImpl);
  return fetchImpl;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('sharing panel', () => {
  it('says sharing is closed and offers no invitation form', async () => {
    stub(CLOSED);
    render(<SharingPanel projectId="proj_1" />);
    await waitFor(() => expect(screen.getByTestId('sharing-closed')).toBeTruthy());
    expect(screen.getByTestId('sharing-closed').textContent).toMatch(/trusted account identity/i);
    expect(screen.queryByLabelText(/invite an account/i)).toBeNull();
    // The owner and the member are still listed: closing the feature does not
    // hide who already has access.
    expect(screen.getAllByText('ijezie@example.com').length).toBeGreaterThan(0);
  });

  it('shows each member’s role and where it comes from', async () => {
    stub(CLOSED);
    render(<SharingPanel projectId="proj_1" />);
    await waitFor(() => expect(screen.getByTestId('sharing-members')).toBeTruthy());
    const members = screen.getByTestId('sharing-members').textContent ?? '';
    expect(members).toContain('ada@example.com');
    expect(members).toContain('shared directly as editor');
    expect(members).toContain('via the group Design');
    // The strongest role is shown, not the weakest.
    expect(members).toContain('editor');
  });

  it('shows a pending invitation with its expiry and a way to withdraw it', async () => {
    stub(CLOSED);
    render(<SharingPanel projectId="proj_1" />);
    await waitFor(() => expect(screen.getByTestId('sharing-invitations')).toBeTruthy());
    const invitations = screen.getByTestId('sharing-invitations').textContent ?? '';
    expect(invitations).toContain('grace@example.com');
    expect(invitations).toContain('waiting until');
    expect(screen.getByText(/withdraw/i)).toBeTruthy();
  });

  it('offers the invitation form and sends only with a recipient once sharing is open', async () => {
    const open = {
      ...CLOSED,
      reason: null,
      capabilities: {
        ...CLOSED.capabilities,
        enabled: true,
        verification: 'trusted',
        reason: null,
      },
    };
    const fetchImpl = stub(open);
    render(<SharingPanel projectId="proj_1" />);
    const field = await screen.findByLabelText(/invite an account/i);
    const send = screen.getByText(/send invitation/i) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    fireEvent.change(field, { target: { value: 'grace@example.com' } });
    expect((screen.getByText(/send invitation/i) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText(/send invitation/i));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalledTimes(2));
    const [url, init] = fetchImpl.mock.calls[1] as unknown as [string, RequestInit];
    expect(url).toContain('/api/projects/proj_1/sharing/invitations');
    expect(init.method).toBe('POST');
  });

  it('shows a denied state rather than an empty member list', async () => {
    stub({ error: { code: 'SHARING_FORBIDDEN', message: 'Not allowed.' } }, 403);
    render(<SharingPanel projectId="proj_1" />);
    await waitFor(() => expect(screen.getByText(/cannot see who has access/i)).toBeTruthy());
    expect(screen.queryByTestId('sharing-members')).toBeNull();
  });
});
