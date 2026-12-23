// @vitest-environment jsdom
/**
 * The applicant's screen (Step 69).
 *
 * It must explain why asking is unavailable, show only the caller's own requests,
 * and never claim a request was sent when the server refused it.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { AccessRequestsPage } from './AccessRequestsPage';

const closed = {
  enabled: false,
  reason: 'This deployment cannot verify who is calling.',
  verification: 'unavailable',
  requestableRoles: ['viewer', 'editor'],
  requestExpiryDays: 14,
  linkExpiryDays: 30,
  notifications: 'unavailable',
};

const open = { ...closed, enabled: true, verification: 'trusted', reason: null };

function respond(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function pending() {
  return {
    id: 'arq_1',
    projectId: 'prj_9',
    ownerRef: 'ijezie@example.com',
    applicantRef: 'ada@example.com',
    requestedRole: 'editor',
    approvedRole: null,
    status: 'pending',
    explanation: null,
    decisionNote: null,
    revision: 1,
    createdAt: '2026-12-22T10:00:00.000Z',
    updatedAt: '2026-12-22T10:00:00.000Z',
    expiresAt: '2027-01-05T10:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
    shareId: null,
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('access requests page', () => {
  it('explains that asking is closed and offers no form', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond({ capabilities: closed })),
    );
    render(<AccessRequestsPage />);
    await waitFor(() => expect(screen.getByTestId('access-requests-unavailable')).toBeTruthy());
    expect(screen.getByTestId('access-requests-unavailable').textContent).toContain(
      'cannot verify',
    );
    expect(screen.queryByRole('button', { name: 'Send request' })).toBeNull();
  });

  it('lists only the caller’s own requests with their status', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes('/capabilities')) return respond({ capabilities: open });
        return respond({ requests: [pending()] });
      }),
    );
    render(<AccessRequestsPage />);
    await waitFor(() => expect(screen.getByTestId('my-access-requests')).toBeTruthy());
    expect(screen.getByText(/Waiting for a decision/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeTruthy();
  });

  it('sends a request with the chosen role and shows the refusal honestly', async () => {
    const calls: { url: string; body: unknown }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/capabilities')) return respond({ capabilities: open });
        if (init?.method === 'POST') {
          calls.push({ url, body: JSON.parse(String(init.body)) });
          return respond({ error: { code: 'ACCESS_ALREADY_PENDING', message: 'waiting' } }, 409);
        }
        return respond({ requests: [] });
      }),
    );
    render(<AccessRequestsPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Send request' })).toBeTruthy());
    fireEvent.change(screen.getByLabelText('Access link code'), {
      target: { value: 'a'.repeat(32) },
    });
    fireEvent.change(screen.getByLabelText('What you need'), { target: { value: 'editor' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send request' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]?.body).toMatchObject({ code: 'a'.repeat(32), role: 'editor' });
    await waitFor(() =>
      expect(screen.getByRole('alert').textContent).toContain('did not go through'),
    );
  });

  it('withdraws a pending request', async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url.includes('/capabilities')) return respond({ capabilities: open });
        if (init?.method === 'POST') {
          calls.push(url);
          return respond({ request: { ...pending(), status: 'withdrawn' } });
        }
        return respond({ requests: [pending()] });
      }),
    );
    render(<AccessRequestsPage />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Withdraw' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw' }));
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]).toContain('/api/access-requests/arq_1/withdraw');
  });

  it('shows an error state when the screen cannot be read', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => respond({ error: { code: 'BOOM', message: 'server down' } }, 500)),
    );
    render(<AccessRequestsPage />);
    await waitFor(() => expect(screen.getByText('Access requests could not be read')).toBeTruthy());
  });
});
