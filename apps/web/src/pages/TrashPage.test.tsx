// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import { TrashPage } from './TrashPage';
import { listTrash, purgeFromTrash, restoreFromTrash, type TrashEntryView } from '../api/trash';
import { ApiError } from '../api/client';

vi.mock('../api/trash', async () => {
  const actual = await vi.importActual<typeof import('../api/trash')>('../api/trash');
  return {
    ...actual,
    listTrash: vi.fn(),
    restoreFromTrash: vi.fn(),
    purgeFromTrash: vi.fn(),
  };
});

vi.mock('../api/projects', () => ({
  formatTimestamp: (iso: string) => iso,
}));

const mockedList = vi.mocked(listTrash);
const mockedRestore = vi.mocked(restoreFromTrash);
const mockedPurge = vi.mocked(purgeFromTrash);

const RETENTION = { retentionDays: 30, maxPurgeAttempts: 3, retryBackoffMs: 300_000 };
const PURGE_POLICY = { automatic: false, intervalSeconds: 0 };

function entry(over: Partial<TrashEntryView> = {}): TrashEntryView {
  return {
    projectId: 'prj-1',
    appName: 'Invoicing',
    appDescription: 'Invoices for studios',
    projectType: 'web',
    workspaceId: null,
    stateBeforeDeletion: 'active',
    deletedAt: '2026-12-03T09:00:00.000Z',
    deletedBy: 'owner',
    purgeAfter: '2027-01-02T09:00:00.000Z',
    status: 'in_trash',
    retentionDays: 30,
    remainingMs: 29 * 86_400_000,
    expired: false,
    purgeAttempts: 0,
    lastFailureCode: null,
    restoredAt: null,
    purgedAt: null,
    revision: 2,
    actions: { restore: true, purge: true },
    ...over,
  };
}

beforeEach(() => {
  mockedList.mockReset();
  mockedRestore.mockReset();
  mockedPurge.mockReset();
  mockedList.mockResolvedValue({
    entries: [entry()],
    retention: RETENTION,
    purge: PURGE_POLICY,
  });
});

afterEach(() => {
  cleanup();
});

describe('the Trash screen', () => {
  it('shows what is in Trash, when it was deleted and how long is left', async () => {
    render(<TrashPage />);
    expect(await screen.findByText('Invoicing')).toBeDefined();
    // The badge and the status filter both say "In Trash"; the badge is in the card.
    const card = screen.getByText('Invoicing').closest('.v-trash__card') as HTMLElement;
    expect(within(card).getByText('In Trash')).toBeDefined();
    expect(screen.getByText('2026-12-03T09:00:00.000Z')).toBeDefined();
    expect(screen.getByText('29 days left')).toBeDefined();
    // The deployment runs no purge timer, and the screen says so instead of
    // implying an automatic deletion it cannot promise.
    expect(screen.getByText(/no\s+purge timer is configured/i)).toBeDefined();
  });

  it('says the Trash is empty when there is nothing to recover', async () => {
    mockedList.mockResolvedValue({ entries: [], retention: RETENTION, purge: PURGE_POLICY });
    render(<TrashPage />);
    expect(await screen.findByText('Nothing in Trash')).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
  });

  it('offers only the actions the server said this caller may take', async () => {
    mockedList.mockResolvedValue({
      entries: [entry({ actions: { restore: false, purge: false }, expired: true })],
      retention: RETENTION,
      purge: PURGE_POLICY,
    });
    render(<TrashPage />);
    const card = (await screen.findByText('Invoicing')).closest('.v-trash__card') as HTMLElement;
    // The deadline has passed, so the screen says so in the facts and offers no
    // action at all - the server listed none.
    expect(within(card).getAllByText('Recovery period ended').length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: 'Restore' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete permanently' })).toBeNull();
  });

  it('restores an application and reports what a restore did and did not do', async () => {
    mockedRestore.mockResolvedValue({
      entry: entry({ status: 'restored', actions: { restore: false, purge: false } }),
      note: 'Restored as archived. Nothing was published or deployed.',
    });
    render(<TrashPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(mockedRestore).toHaveBeenCalledWith('prj-1'));
    const notice = await screen.findByText(/was restored/);
    expect(notice.textContent).toContain('restored');
    expect(notice.textContent).toContain('archived');
    // The list is reloaded from the server, not patched locally.
    expect(mockedList).toHaveBeenCalledTimes(2);
  });

  it('shows the server’s reason when a restore is refused', async () => {
    mockedRestore.mockRejectedValue(
      new ApiError(409, 'TRASH_RETENTION_EXPIRED', 'The recovery period has ended.'),
    );
    render(<TrashPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Restore' }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('recovery period');
    // Nothing was claimed as restored.
    expect(screen.queryByText(/was restored/)).toBeNull();
  });

  it('asks for the application’s name before a permanent deletion', async () => {
    render(<TrashPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete permanently' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText(/cannot be undone/i)).toBeDefined();

    const confirm = within(dialog).getByRole('button', { name: 'Delete permanently' });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    // A wrong name keeps it disabled.
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Payroll' } });
    expect((confirm as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Invoicing' } });
    expect((confirm as HTMLButtonElement).disabled).toBe(false);
    expect(mockedPurge).not.toHaveBeenCalled();
  });

  it('reports a completed deletion, including what it could not clean up', async () => {
    mockedPurge.mockResolvedValue({
      purged: true,
      alreadyPurged: false,
      unsupported: ['external_hosting'],
      entry: entry({ status: 'purged', actions: { restore: false, purge: false } }),
    });
    render(<TrashPage />);
    fireEvent.click(await screen.findByRole('button', { name: 'Delete permanently' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByRole('textbox'), { target: { value: 'Invoicing' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete permanently' }));

    await waitFor(() => expect(mockedPurge).toHaveBeenCalledWith('prj-1', 'Invoicing', 2));
    const notice = await screen.findByText(/was permanently deleted/);
    expect(notice.textContent).toContain('permanently deleted');
    expect(notice.textContent).toContain('external_hosting');
  });

  it('searches on the server rather than filtering the page', async () => {
    render(<TrashPage />);
    await screen.findByText('Invoicing');
    fireEvent.change(screen.getByPlaceholderText('Application name'), {
      target: { value: 'pay' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Search' }));
    await waitFor(() =>
      expect(mockedList).toHaveBeenLastCalledWith(expect.objectContaining({ search: 'pay' })),
    );
  });

  it('explains a failed deletion instead of showing the entry as gone', async () => {
    mockedList.mockResolvedValue({
      entries: [
        entry({
          status: 'purge_failed',
          purgeAttempts: 2,
          lastFailureCode: 'storage_unavailable',
          actions: { restore: true, purge: true },
        }),
      ],
      retention: RETENTION,
      purge: PURGE_POLICY,
    });
    render(<TrashPage />);
    /*
     * "Deletion failed" is also an option in the status filter, so it is present before the list
     * loads. Waiting on it let the next assertion run against an empty page on a slow machine.
     * The failure code only exists once the entry itself has rendered.
     */
    const warning = await screen.findByText(/storage_unavailable/);
    expect(warning.textContent).toMatch(/still in Trash and still recoverable/i);
    expect(warning.textContent).toMatch(/after 2 attempts/i);
    const card = warning.closest('li.v-trash__card');
    expect(card).not.toBeNull();
    expect(within(card as HTMLElement).getByText('Deletion failed')).toBeDefined();
    expect((card as HTMLElement).getAttribute('data-status')).toBe('purge_failed');
  });

  it('shows an error state with a retry when the list cannot be loaded', async () => {
    mockedList.mockRejectedValueOnce(new ApiError(500, 'INTERNAL', 'unexpected failure'));
    render(<TrashPage />);
    expect(await screen.findByText('Your Trash could not be loaded')).toBeDefined();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDefined();
  });
});
