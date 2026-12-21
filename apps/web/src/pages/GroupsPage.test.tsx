// @vitest-environment jsdom
/**
 * The groups screen's three truths (Step 68).
 *
 * 1. When the deployment cannot verify accounts, the screen says so and offers no
 *    way to create or change a group.
 * 2. A group's members and the applications it can reach are listed from the
 *    server's answer, so "who is in this and what can they see" is answerable.
 * 3. A deleted group says plainly that it grants nothing.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { GroupsPage } from './GroupsPage';

const CAPS = {
  capabilities: {
    enabled: false,
    reason: 'Sharing needs a trusted account identity, and this deployment has none.',
    verification: 'unavailable',
    invitationExpiryDays: 7,
    maxGroupMembers: 200,
    roles: ['admin', 'editor', 'viewer'],
  },
};

function group(status: 'active' | 'deleted') {
  return {
    group: {
      id: 'grp_1',
      ownerRef: 'ijezie@example.com',
      name: 'Design',
      description: 'Designers',
      revision: 3,
      status,
      createdAt: '2026-12-01T09:00:00.000Z',
      updatedAt: '2026-12-02T09:00:00.000Z',
      deletedAt: status === 'deleted' ? '2026-12-02T09:00:00.000Z' : null,
    },
    callerRole: 'owner',
    canManage: true,
    members: [
      {
        memberRef: 'ijezie@example.com',
        role: 'owner',
        addedAt: '2026-12-01T09:00:00.000Z',
        revision: 1,
      },
      {
        memberRef: 'ada@example.com',
        role: 'member',
        addedAt: '2026-12-02T09:00:00.000Z',
        revision: 1,
      },
    ],
    invitations: [],
    grants: [
      {
        groupId: 'grp_1',
        projectId: 'proj_1',
        applicationName: 'Ledger',
        role: 'viewer',
      },
    ],
    history: [
      {
        id: 'ev_1',
        kind: 'group.created',
        actor: 'ijezie@example.com',
        occurredAt: '2026-12-01T09:00:00.000Z',
        detail: {},
      },
    ],
  };
}

function stub(routes: { caps?: unknown; groups?: unknown; status?: number }) {
  const fetchImpl = vi.fn(async (url: string) => {
    const body = url.includes('/api/sharing/capabilities')
      ? (routes.caps ?? CAPS)
      : (routes.groups ?? { groups: [] });
    return new Response(JSON.stringify(body), {
      status: routes.status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  vi.stubGlobal('fetch', fetchImpl);
  return fetchImpl;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('groups page', () => {
  it('says groups are closed and offers no create form', async () => {
    stub({ groups: { groups: [] } });
    render(<GroupsPage />);
    await waitFor(() => expect(screen.getByTestId('groups-closed')).toBeTruthy());
    expect(screen.getByTestId('groups-closed').textContent).toMatch(/trusted account identity/i);
    expect(screen.queryByLabelText(/new group/i)).toBeNull();
    expect(screen.getByText(/no groups yet/i)).toBeTruthy();
  });

  it('lists a group’s members and the applications it can reach', async () => {
    stub({ groups: { groups: [group('active')] } });
    render(<GroupsPage />);
    await waitFor(() => expect(screen.getByTestId('group-members')).toBeTruthy());
    expect(screen.getByTestId('group-members').textContent).toContain('ada@example.com');
    expect(screen.getByTestId('group-grants').textContent).toContain('Ledger');
    expect(screen.getByTestId('group-history').textContent).toContain('group created');
    // Closed deployment: no remove control even though the caller manages it.
    expect(screen.queryByText(/^remove$/i)).toBeNull();
  });

  it('says a deleted group grants nothing', async () => {
    stub({ groups: { groups: [group('deleted')] } });
    render(<GroupsPage />);
    await waitFor(() => expect(screen.getByText(/this group is deleted/i)).toBeTruthy());
    expect(screen.getByText(/grants no access to anything/i)).toBeTruthy();
  });

  it('shows a denied state instead of an empty list when the caller is not verified', async () => {
    stub({ status: 403, groups: { error: { code: 'SHARING_ACTOR_UNVERIFIED', message: 'No.' } } });
    render(<GroupsPage />);
    await waitFor(() => expect(screen.getByText(/need a verified account/i)).toBeTruthy());
    expect(screen.queryByText(/no groups yet/i)).toBeNull();
  });

  it('creates a group only with a name, once sharing is open', async () => {
    const open = {
      capabilities: { ...CAPS.capabilities, enabled: true, verification: 'trusted', reason: null },
    };
    const fetchImpl = stub({ caps: open, groups: { groups: [] } });
    render(<GroupsPage />);
    const field = await screen.findByLabelText(/new group/i);
    const create = screen.getByText(/create group/i) as HTMLButtonElement;
    expect(create.disabled).toBe(true);
    fireEvent.change(field, { target: { value: 'Design' } });
    expect((screen.getByText(/create group/i) as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText(/create group/i));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    const call = fetchImpl.mock.calls.find(([url]) => String(url).endsWith('/api/groups') && true);
    expect(call).toBeDefined();
  });
});
