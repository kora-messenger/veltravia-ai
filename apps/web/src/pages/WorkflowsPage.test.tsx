// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkflowsPage } from './WorkflowsPage';

afterEach(() => {
  cleanup();
});

const CAPABILITIES = {
  enabled: true,
  reason: null,
  verification: 'trusted',
  statuses: ['draft', 'active', 'paused', 'disabled', 'archived'],
  transitions: ['activate', 'pause', 'disable', 'archive'],
  runStatuses: ['queued', 'running', 'completed', 'failed', 'cancelled', 'partially_completed'],
  actions: [
    {
      id: 'run.note',
      title: 'Record a note',
      description: 'Writes one line.',
      permissions: ['workflow:run'],
      chargeable: false,
      available: true,
      unavailableReason: null,
      fields: [{ name: 'text', type: 'string', required: true, description: 'The note.' }],
    },
  ],
  limits: {
    maxSteps: 25,
    maxWorkflowsPerProject: 20,
    maxRunSeconds: 300,
    stepTimeoutSeconds: 30,
  },
  taskDispatchConfigured: true,
  meteringConfigured: true,
  executionAvailable: true,
};

const WORKFLOW = {
  id: 'wf_1',
  projectId: 'prj_1',
  workspaceId: null,
  name: 'Nightly check',
  description: 'Checks the storefront every night.',
  definition: {
    steps: [{ id: 'note', action: 'run.note', input: { text: 'hello' }, dependsOn: [] }],
  },
  status: 'active',
  revision: 2,
  createdAt: '2026-12-23T10:00:00.000Z',
  updatedAt: '2026-12-23T10:00:00.000Z',
  lastRunAt: '2026-12-23T10:05:00.000Z',
  runCount: 1,
  activatedAt: '2026-12-23T10:01:00.000Z',
  archivedAt: null,
};

const RUN = {
  id: 'wrun_1',
  workflowId: 'wf_1',
  projectId: 'prj_1',
  status: 'partially_completed',
  stage: 'partially_completed',
  attempt: 1,
  retryOf: null,
  taskId: 'task_1',
  output: {
    note: {
      stepId: 'note',
      action: 'run.note',
      status: 'completed',
      output: { note: 'hello' },
      error: null,
      startedAt: '2026-12-23T10:05:00.000Z',
      completedAt: '2026-12-23T10:05:01.000Z',
    },
    boom: {
      stepId: 'boom',
      action: 'test.fail',
      status: 'failed',
      output: null,
      error: { code: 'WORKFLOW_STEP_FAILED', message: 'the action refused' },
      startedAt: '2026-12-23T10:05:01.000Z',
      completedAt: '2026-12-23T10:05:02.000Z',
    },
  },
  error: { code: 'WORKFLOW_STEP_FAILED', message: 'the action refused' },
  usage: { chargeable: false, units: 0, settled: false, released: false },
  startedAt: '2026-12-23T10:05:00.000Z',
  completedAt: '2026-12-23T10:05:02.000Z',
  createdAt: '2026-12-23T10:05:00.000Z',
  updatedAt: '2026-12-23T10:05:02.000Z',
};

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

function fetchStub(handlers: {
  capabilities?: unknown;
  workflows?: unknown;
  runs?: unknown;
  history?: unknown;
  status?: number;
}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/capabilities')) {
      return jsonResponse({ capabilities: handlers.capabilities ?? CAPABILITIES });
    }
    if (url.includes('/history')) return jsonResponse({ events: handlers.history ?? [] });
    if (url.includes('/runs')) return jsonResponse({ runs: handlers.runs ?? [] });
    if (init?.method === 'POST') return jsonResponse({ workflow: WORKFLOW });
    return jsonResponse({ workflows: handlers.workflows ?? [] });
  }) as unknown as typeof fetch;
}

describe('automations screen', () => {
  it('shows a spinner while loading, and no controls', () => {
    const fetchImpl = (async () =>
      new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    render(<WorkflowsPage fetchImpl={fetchImpl} />);
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
    expect(screen.getByLabelText('Loading automations')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('explains that automation is closed, and offers no controls', async () => {
    const fetchImpl = fetchStub({
      capabilities: {
        ...CAPABILITIES,
        enabled: false,
        executionAvailable: false,
        reason: 'No identity provider is connected.',
      },
    });
    render(<WorkflowsPage fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByRole('note')).toBeTruthy());
    expect(screen.getByText('Automation is closed in this deployment')).toBeTruthy();
    expect(screen.getByText('No identity provider is connected.')).toBeTruthy();
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('shows an empty state without inventing a workflow', async () => {
    render(<WorkflowsPage fetchImpl={fetchStub({ workflows: [] })} />);
    await waitFor(() => expect(screen.getByText('No workflows yet')).toBeTruthy());
  });

  it('shows the server status, the steps and the run count', async () => {
    render(<WorkflowsPage fetchImpl={fetchStub({ workflows: [WORKFLOW] })} />);
    await waitFor(() => expect(screen.getByText('Nightly check')).toBeTruthy());
    expect(screen.getByText('Active')).toBeTruthy();
    expect(screen.getByText(/1 step · revision 2 · 1 run/)).toBeTruthy();
    expect(screen.getByText(/run\.note/)).toBeTruthy();
  });

  it('shows a failed run with its code and its message, not a success', async () => {
    render(
      <WorkflowsPage
        fetchImpl={fetchStub({
          workflows: [WORKFLOW],
          runs: [RUN],
          history: [
            {
              kind: 'workflow.run.failed',
              occurredAt: '2026-12-23T10:05:02.000Z',
              runId: 'wrun_1',
            },
          ],
        })}
      />,
    );
    await waitFor(() => expect(screen.getByText('Nightly check')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Run history' }));
    await waitFor(() => expect(screen.getByText('Partially completed')).toBeTruthy());
    expect(screen.getAllByText('WORKFLOW_STEP_FAILED').length).toBeGreaterThan(0);
    expect(screen.getByText(/the action refused/)).toBeTruthy();
    expect(screen.getByText('workflow.run.failed')).toBeTruthy();
    expect(screen.queryByText('Completed')).toBeNull();
  });

  it('reports a load failure with a retry, instead of an empty list', async () => {
    const fetchImpl = (async () =>
      jsonResponse(
        { error: { code: 'WORKFLOW_FAILED', message: 'boom' } },
        500,
      )) as unknown as typeof fetch;
    render(<WorkflowsPage fetchImpl={fetchImpl} />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});
