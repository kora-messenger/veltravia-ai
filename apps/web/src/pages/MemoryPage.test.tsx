// @vitest-environment jsdom
/**
 * The memory screen (Step 78).
 *
 * The screen has to be honest in four directions, and each is tested here: it shows what
 * the server holds, it separates proposed memory from saved memory because only one of them
 * is used in answers, it explains an empty store instead of inventing rows, and when the
 * deployment cannot prove who is asking it says so rather than offering a form that would
 * fail.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { MemoryPage } from './MemoryPage';

afterEach(() => {
  cleanup();
});

const CAPABILITIES = {
  enabled: true,
  reason: null,
  verification: 'trusted',
  persistent: true,
  categories: ['user', 'project', 'conversation', 'task', 'knowledge', 'temporary'],
};

const STATS = {
  total: 1,
  active: 1,
  candidates: 0,
  expiringSoon: 0,
  byCategory: { user: 1, project: 0, conversation: 0, task: 0, knowledge: 0, temporary: 0 },
};

const SETTINGS = {
  automaticMemoryEnabled: false,
  autoAcceptCandidates: false,
  conversationRetentionDays: null,
  disabledCategories: [],
  sensitiveConsent: false,
  updatedAt: '2026-12-24T10:00:00.000Z',
};

const MEMORY = {
  id: 'mem_1',
  category: 'user',
  key: 'editor_theme',
  title: 'Editor theme',
  content: 'I always want dark mode in the editor.',
  source: {
    origin: 'user_explicit',
    referenceId: 'conv_1',
    label: 'You asked me to remember this',
    conversationId: 'conv_1',
  },
  confidence: 'high',
  verification: 'verified',
  sensitivity: 'internal',
  status: 'active',
  retention: { kind: 'permanent', expiresAt: null },
  pinned: false,
  revision: 1,
  createdAt: '2026-12-24T09:00:00.000Z',
  updatedAt: '2026-12-24T09:00:00.000Z',
  projectId: null,
  workspaceId: null,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stub(handlers: {
  capabilities?: () => Response;
  stats?: () => Response;
  settings?: () => Response;
  memories?: () => Response;
  mutate?: () => Response;
  history?: () => Response;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/capabilities')) {
      return (handlers.capabilities ?? (() => json({ capabilities: CAPABILITIES })))();
    }
    if (url.includes('/stats')) return (handlers.stats ?? (() => json({ stats: STATS })))();
    if (url.includes('/settings'))
      return (handlers.settings ?? (() => json({ settings: SETTINGS })))();
    if (url.includes('/history')) return (handlers.history ?? (() => json({ events: [] })))();
    if (url.includes('/forget-scope') || url.includes('/correct') || url.includes('/accept')) {
      return (handlers.mutate ?? (() => json({ memory: MEMORY, result: { deleted: 1 } })))();
    }
    return (handlers.memories ?? (() => json({ memories: [MEMORY] })))();
  }) as typeof fetch;
}

describe('memory screen', () => {
  it('shows a saved memory with its source, confidence and retention', async () => {
    render(<MemoryPage fetchImpl={stub({})} />);
    await screen.findByTestId('memory-row');
    expect(screen.getByText('Editor theme')).toBeTruthy();
    expect(screen.getByText('I always want dark mode in the editor.')).toBeTruthy();
    expect(screen.getByTestId('memory-source').textContent).toContain(
      'You asked me to remember this',
    );
    expect(screen.getByText('Kept until you delete it')).toBeTruthy();
    expect(screen.getByText('verified')).toBeTruthy();
  });

  it('shows the overview counts by category', async () => {
    render(<MemoryPage fetchImpl={stub({})} />);
    await screen.findByTestId('memory-overview');
    const overview = screen.getByTestId('memory-overview').textContent ?? '';
    expect(overview).toContain('Saved');
    expect(overview).toContain('Proposed');
    expect(overview).toContain('Expiring within a week');
  });

  it('separates proposed memory from saved memory', async () => {
    render(
      <MemoryPage
        fetchImpl={stub({
          memories: () =>
            json({
              memories: [{ ...MEMORY, id: 'mem_2', status: 'candidate', title: 'Migrations' }],
            }),
        })}
      />,
    );
    await screen.findByTestId('memory-proposed');
    expect(screen.getByText('Migrations')).toBeTruthy();
    expect(screen.getByText(/not used in answers until you accept them/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
    // A proposal is not in the saved list, so the saved list reports itself empty.
    expect(screen.getByTestId('memory-empty')).toBeTruthy();
  });

  it('explains an empty store rather than inventing records', async () => {
    render(
      <MemoryPage
        fetchImpl={stub({
          memories: () => json({ memories: [] }),
          stats: () =>
            json({ stats: { ...STATS, total: 0, active: 0, byCategory: STATS.byCategory } }),
        })}
      />,
    );
    expect(await screen.findByTestId('memory-empty')).toBeTruthy();
    expect(screen.queryByTestId('memory-row')).toBeNull();
    expect(screen.getByText(/Conversations are not saved to memory automatically/)).toBeTruthy();
  });

  it('says memory is closed when the deployment cannot prove a caller', async () => {
    render(
      <MemoryPage
        fetchImpl={stub({
          capabilities: () =>
            json({
              capabilities: {
                ...CAPABILITIES,
                enabled: false,
                reason: 'Memory needs proof of who is asking.',
              },
            }),
        })}
      />,
    );
    const panel = await screen.findByTestId('memory-unavailable');
    // The panel states the refusal and its reason, in the words the server sent.
    expect(panel.textContent).toContain('Memory is closed in this deployment');
    expect(panel.textContent).toContain('needs proof of who is asking');
    expect(screen.queryByLabelText('Memory title')).toBeNull();
  });

  it('reports a read failure with a way to retry', async () => {
    render(
      <MemoryPage
        fetchImpl={stub({
          capabilities: () =>
            json({ error: { code: 'BOOM', message: 'The server fell over.' } }, 500),
        })}
      />,
    );
    expect(await screen.findByTestId('memory-error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('saves what the owner asks it to remember', async () => {
    let posted: unknown = null;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/api/memory')) {
        posted = JSON.parse(String(init.body));
        return json(
          { memory: { ...MEMORY, id: 'mem_new', title: 'Team', content: 'I work with two devs.' } },
          201,
        );
      }
      return stub({})(input as RequestInfo);
    }) as typeof fetch;

    render(<MemoryPage fetchImpl={fetchImpl} />);
    await screen.findByTestId('memory-row');
    fireEvent.change(screen.getByLabelText('Memory title'), { target: { value: 'Team' } });
    fireEvent.change(screen.getByLabelText('Memory content'), {
      target: { value: 'I work with two devs.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save to memory' }));
    await waitFor(() => expect(posted).not.toBeNull());
    expect(posted).toMatchObject({ category: 'user', title: 'Team' });
  });

  it('deletes a memory and reports what the server returned', async () => {
    let deleted = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'DELETE') {
        deleted = true;
        return json({ memory: { ...MEMORY, status: 'deleted', content: '' } });
      }
      if (/\/api\/memory(\?|$)/.test(url) && (init?.method ?? 'GET') === 'GET') {
        return json({ memories: deleted ? [] : [MEMORY] });
      }
      return stub({})(input as RequestInfo);
    }) as typeof fetch;

    render(<MemoryPage fetchImpl={fetchImpl} />);
    await screen.findByTestId('memory-row');
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    await waitFor(() => expect(screen.getByTestId('memory-empty')).toBeTruthy());
  });

  it('filters by category and by search text', async () => {
    render(
      <MemoryPage
        fetchImpl={stub({
          memories: () =>
            json({
              memories: [
                MEMORY,
                {
                  ...MEMORY,
                  id: 'mem_2',
                  title: 'Database',
                  content: 'PostgreSQL is the store.',
                  category: 'project',
                },
              ],
            }),
        })}
      />,
    );
    await screen.findAllByTestId('memory-row');
    fireEvent.change(screen.getByLabelText('Filter by category'), { target: { value: 'project' } });
    expect(screen.queryByText('Editor theme')).toBeNull();
    expect(screen.getByText('Database')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Filter by category'), { target: { value: 'all' } });
    fireEvent.change(screen.getByLabelText('Search memory'), { target: { value: 'dark mode' } });
    expect(screen.getByText('Editor theme')).toBeTruthy();
    expect(screen.queryByText('Database')).toBeNull();
  });

  it('corrects a memory through the correction route', async () => {
    let corrected = false;
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input).includes('/correct') && init?.method === 'POST') {
        corrected = true;
        return json({
          memory: { ...MEMORY, id: 'mem_2', content: 'I want dark mode except in print.' },
        });
      }
      return stub({})(input as RequestInfo);
    }) as typeof fetch;

    render(<MemoryPage fetchImpl={fetchImpl} />);
    await screen.findByTestId('memory-row');
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    fireEvent.change(screen.getByLabelText('Corrected memory content'), {
      target: { value: 'I want dark mode except in print.' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save correction' }));
    await waitFor(() => expect(corrected).toBe(true));
  });

  it('shows the audit history of a memory', async () => {
    render(
      <MemoryPage
        fetchImpl={stub({
          history: () =>
            json({
              events: [
                {
                  id: 'e1',
                  kind: 'remembered',
                  memoryId: 'mem_1',
                  detail: {},
                  occurredAt: '2026-12-24T09:00:00.000Z',
                },
              ],
            }),
        })}
      />,
    );
    await screen.findByTestId('memory-row');
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    await screen.findByTestId('memory-history');
    expect(screen.getByText('remembered')).toBeTruthy();
  });

  it('offers retention controls, with automatic memory off by default', async () => {
    render(<MemoryPage fetchImpl={stub({})} />);
    await screen.findByTestId('memory-settings');
    const toggle = screen.getByLabelText('Allow automatic memory proposals') as HTMLInputElement;
    expect(toggle.checked).toBe(false);
    expect(screen.getByLabelText('Accept proposals without review')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Clear conversation memory' })).toBeTruthy();
  });
});
