// @vitest-environment jsdom
/**
 * The ownership panel's two truths (Step 67).
 *
 * 1. On this deployment it says the feature is closed, with the reason, and
 *    offers no form - a form that could only be refused is worse than none.
 * 2. When a deployment reports a trusted identity, the same panel shows the
 *    recipient field, the pending request and its expiry, because that is what
 *    the server permits there.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

import { OwnershipTransferPanel } from './OwnershipTransferPanel';

const BLOCKED = {
  projectId: 'proj_1',
  applicationName: 'Ledger',
  currentOwnerRef: 'acct_ijezie',
  status: 'published',
  eligible: true,
  reason: 'Ownership transfer needs a trusted account identity, and this deployment has none.',
  capabilities: {
    enabled: false,
    reason: 'Ownership transfer needs a trusted account identity, and this deployment has none.',
    verification: 'unavailable',
    expiryDays: 7,
  },
  pending: null,
  history: [],
};

const PENDING = {
  ...BLOCKED,
  reason: null,
  capabilities: { ...BLOCKED.capabilities, enabled: true, reason: null, verification: 'trusted' },
  pending: {
    id: 't1',
    projectId: 'proj_1',
    applicationName: 'Ledger',
    fromOwnerRef: 'acct_ijezie',
    toOwnerRef: 'acct_ada',
    status: 'pending',
    revision: 1,
    createdAt: '2026-12-21T09:00:00.000Z',
    expiresAt: '2026-12-28T09:00:00.000Z',
    decidedAt: null,
    decidedBy: null,
    reason: null,
  },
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

describe('ownership panel', () => {
  it('says the feature is closed and offers no form', async () => {
    stub(BLOCKED);
    render(<OwnershipTransferPanel projectId="proj_1" />);
    await waitFor(() => expect(screen.getByText(/trusted account identity/i)).toBeTruthy());
    expect(screen.getByTestId('transfer-blocked').textContent).toMatch(/trusted account identity/i);
    expect(screen.queryByLabelText(/recipient account/i)).toBeNull();
    expect(screen.getByText('acct_ijezie')).toBeTruthy();
  });

  it('shows a pending request with its expiry and the actions to answer it', async () => {
    stub(PENDING);
    render(<OwnershipTransferPanel projectId="proj_1" />);
    await waitFor(() => expect(screen.getByText(/Waiting for acct_ada to answer/i)).toBeTruthy());
    expect(screen.getByText(/expires/i)).toBeTruthy();
    expect(screen.getByText(/Cancel request/i)).toBeTruthy();
    expect(screen.queryByLabelText(/recipient account/i)).toBeNull();
  });

  it('asks for confirmation before sending, and never sends without a recipient', async () => {
    stub(PENDING);
    const fetchImpl = vi.fn(
      async () =>
        new Response(JSON.stringify({ transfer: PENDING.pending, events: [] }), {
          status: 201,
          headers: { 'content-type': 'application/json' },
        }),
    );
    // No pending request: the form is offered.
    stub({ ...PENDING, pending: null });
    render(<OwnershipTransferPanel projectId="proj_1" />);
    const review = await screen.findByText(/Review transfer/i);
    fireEvent.click(review);
    // Disabled with an empty recipient: the confirmation never appears.
    expect(screen.queryByText(/Send request/i)).toBeNull();

    fireEvent.change(screen.getByLabelText(/recipient account/i), {
      target: { value: 'acct_ada' },
    });
    fireEvent.click(screen.getByText(/Review transfer/i));
    expect(await screen.findByText(/Send request/i)).toBeTruthy();
    vi.stubGlobal('fetch', fetchImpl);
    fireEvent.click(screen.getByText(/Send request/i));
    await waitFor(() => expect(fetchImpl).toHaveBeenCalled());
    const [url, init] = fetchImpl.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toContain('/api/projects/proj_1/transfers');
    expect(init.method).toBe('POST');
  });
});
