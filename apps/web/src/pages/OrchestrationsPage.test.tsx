// @vitest-environment jsdom
/**
 * The multi-agent screen (Step 79).
 *
 * The properties that matter are the honest ones: a delegated run shows its agents and task
 * rows, a run the primary agent answered alone says so, a failed task stays visible, an empty
 * list explains itself, and a deployment without identity shows the closed state instead of a
 * form that would fail.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { OrchestrationsPage } from './OrchestrationsPage';

afterEach(() => {
  cleanup();
});

const CAPABILITIES = {
  enabled: true,
  reason: null,
  persistent: true,
  engineConfigured: true,
  billingConnected: true,
  contractVersion: '1.0',
  agents: [
    {
      id: 'coding',
      name: 'Coding Agent',
      version: '1.0.0',
      taskTypes: ['coding'],
      tools: ['project.read'],
      contextAccess: 'task_and_project',
      available: true,
    },
  ],
};

const RUN = {
  id: 'orch_1',
  instruction: 'implement the endpoint and test it',
  status: 'completed',
  projectId: null,
  createdAt: '2026-12-24T12:00:00.000Z',
  updatedAt: '2026-12-24T12:02:00.000Z',
  finishedAt: '2026-12-24T12:02:00.000Z',
  incompleteReason: null,
  engineVersion: '1.0.0',
  usage: {
    inputTokens: 100,
    outputTokens: 40,
    credits: 2,
    modelCalls: 1,
    provider: 'offline',
    model: 'x',
  },
  plan: {
    primaryHandles: false,
    rationale: 'Delegating 1 task(s) to 1 agent(s).',
    agentIds: ['coding'],
  },
};

const TASK = {
  taskId: 'task_1',
  agentId: 'coding',
  taskType: 'coding',
  title: 'Implement the change',
  dependsOn: [],
  status: 'completed',
  attempt: 1,
  summary: 'implemented the endpoint',
  error: null,
  verification: { state: 'verified', confidence: 'high' },
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stub(handlers: {
  capabilities?: () => Response;
  runs?: () => Response;
  detail?: () => Response;
  events?: () => Response;
  cancel?: () => Response;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/capabilities')) {
      return (handlers.capabilities ?? (() => json({ capabilities: CAPABILITIES })))();
    }
    if (url.includes('/events')) return (handlers.events ?? (() => json({ events: [] })))();
    if (url.includes('/cancel')) {
      return (
        handlers.cancel ?? (() => json({ orchestration: { ...RUN, status: 'cancelled' } }))
      )();
    }
    if (url.includes('/api/orchestrations/')) {
      return (handlers.detail ?? (() => json({ orchestration: RUN, tasks: [TASK] })))();
    }
    return (handlers.runs ?? (() => json({ orchestrations: [RUN] })))();
  }) as typeof fetch;
}

describe('orchestration screen', () => {
  it('lists a delegated run with its agents, status and usage', async () => {
    render(<OrchestrationsPage fetchImpl={stub({})} />);
    await screen.findByTestId('orchestration-row');
    expect(screen.getByTestId('run-status').textContent).toBe('Completed');
    expect(screen.getByText(/1 agent\(s\)/)).toBeTruthy();
    expect(screen.getByText('2')).toBeTruthy();
  });

  it('opens a run and shows each task with its verification', async () => {
    render(<OrchestrationsPage fetchImpl={stub({})} />);
    await screen.findByTestId('orchestration-row');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await screen.findByTestId('orchestration-detail');
    expect(screen.getByText('Implement the change')).toBeTruthy();
    expect(screen.getByText(/Verification: verified \(high\)/)).toBeTruthy();
  });

  it('says when the primary agent answered without delegating', async () => {
    render(
      <OrchestrationsPage
        fetchImpl={stub({
          runs: () =>
            json({
              orchestrations: [
                {
                  ...RUN,
                  plan: { primaryHandles: true, rationale: 'simple', agentIds: ['primary'] },
                },
              ],
            }),
        })}
      />,
    );
    await screen.findByTestId('orchestration-row');
    expect(screen.getByText(/Answered by the primary agent, no delegation/)).toBeTruthy();
  });

  it('keeps a failed task visible and shows why the run is incomplete', async () => {
    render(
      <OrchestrationsPage
        fetchImpl={stub({
          runs: () =>
            json({
              orchestrations: [
                {
                  ...RUN,
                  status: 'partially_completed',
                  incompleteReason: '1 task(s) did not complete',
                },
              ],
            }),
          detail: () =>
            json({
              orchestration: { ...RUN, status: 'partially_completed' },
              tasks: [{ ...TASK, status: 'failed', summary: '', error: 'provider down' }],
            }),
        })}
      />,
    );
    await screen.findByTestId('orchestration-row');
    expect(screen.getByTestId('run-status').textContent).toBe('Partly completed');
    expect(screen.getByTestId('run-incomplete').textContent).toContain('did not complete');
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    await screen.findByTestId('orchestration-detail');
    expect(screen.getByText('provider down')).toBeTruthy();
    expect(screen.getByText('Failed')).toBeTruthy();
  });

  it('explains an empty list instead of implying work is happening', async () => {
    render(<OrchestrationsPage fetchImpl={stub({ runs: () => json({ orchestrations: [] }) })} />);
    expect(await screen.findByTestId('orchestrations-empty')).toBeTruthy();
    expect(screen.getByText(/Nothing has been delegated/)).toBeTruthy();
  });

  it('shows the closed state when the deployment cannot prove a caller', async () => {
    render(
      <OrchestrationsPage
        fetchImpl={stub({
          capabilities: () =>
            json({
              capabilities: {
                ...CAPABILITIES,
                enabled: false,
                engineConfigured: false,
                reason: 'Delegating work needs proof of who is asking.',
              },
            }),
        })}
      />,
    );
    const panel = await screen.findByTestId('orchestrations-unavailable');
    expect(panel.textContent).toContain('proof of who is asking');
    expect(screen.getByTestId('engine-configured').textContent).toBe('No');
    expect(screen.queryByRole('button', { name: 'Open' })).toBeNull();
  });

  it('reports a read failure with a retry', async () => {
    render(
      <OrchestrationsPage
        fetchImpl={stub({
          capabilities: () => json({ error: { code: 'X', message: 'nope' } }, 500),
        })}
      />,
    );
    expect(await screen.findByTestId('orchestrations-error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('cancels an in-flight run and reflects the new status', async () => {
    render(
      <OrchestrationsPage
        fetchImpl={stub({ runs: () => json({ orchestrations: [{ ...RUN, status: 'running' }] }) })}
      />,
    );
    await screen.findByTestId('orchestration-row');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByTestId('run-status').textContent).toBe('Cancelled'));
  });
});
