// @vitest-environment jsdom
/**
 * The workflow builder (Step 73).
 *
 * What these tests hold to: the canvas cannot draw something the engine would
 * refuse, the validation shown is the server's answer and not a second opinion,
 * an unsaved change is visible as one, a stale revision is reported instead of
 * overwriting, and no control implies execution works while identity is closed.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkflowBuilderPage } from './WorkflowBuilderPage';

afterEach(() => {
  cleanup();
});

const ACTIONS = [
  {
    id: 'run.note',
    title: 'Record a note',
    description: 'Writes one line into the run output.',
    permissions: ['workflow:run'],
    chargeable: false,
    available: true,
    unavailableReason: null,
    fields: [{ name: 'text', type: 'string', required: true, description: 'The note.' }],
  },
  {
    id: 'test.offline',
    title: 'Offline action',
    description: 'Not wired here.',
    permissions: [],
    chargeable: false,
    available: false,
    unavailableReason: 'Its dependency is not connected.',
    fields: [],
  },
];

function capabilities(trusted: boolean) {
  return {
    enabled: true,
    reason: trusted ? null : 'No identity provider is connected.',
    verification: trusted ? 'trusted' : 'unavailable',
    statuses: ['draft', 'active'],
    transitions: ['activate'],
    runStatuses: ['queued'],
    actions: ACTIONS,
    limits: {
      maxSteps: 25,
      maxWorkflowsPerProject: 20,
      maxRunSeconds: 300,
      stepTimeoutSeconds: 30,
    },
    taskDispatchConfigured: true,
    meteringConfigured: true,
    executionAvailable: trusted,
  };
}

const WORKFLOW = {
  id: 'wf_1',
  projectId: 'prj_1',
  workspaceId: null,
  name: 'Nightly check',
  description: 'Checks the storefront.',
  definition: {
    steps: [{ id: 'note', action: 'run.note', input: { text: 'hello' }, dependsOn: [] }],
    layout: { nodes: [{ id: 'note', x: 40, y: 40, label: 'Write a line' }] },
  },
  status: 'draft',
  revision: 3,
  createdAt: '2026-12-23T10:00:00.000Z',
  updatedAt: '2026-12-23T10:00:00.000Z',
  lastRunAt: null,
  runCount: 0,
  activatedAt: null,
  archivedAt: null,
};

function jsonResponse(payload: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  } as unknown as Response;
}

interface StubOptions {
  readonly trusted?: boolean;
  readonly workflow?: typeof WORKFLOW | null;
  /** Called for each validate request, so a test can answer for its own graph. */
  readonly analyse?: (graph: {
    nodes: { id: string; action: string; input: Record<string, unknown> }[];
    edges: { from: string; to: string }[];
  }) => unknown;
  readonly saveResponse?: { status: number; body: unknown };
}

function stub(options: StubOptions = {}): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const trusted = options.trusted ?? true;
    if (url.includes('/capabilities')) {
      return jsonResponse({ capabilities: capabilities(trusted) });
    }
    if (url.endsWith('/api/workflows/actions')) return jsonResponse({ actions: ACTIONS });
    if (url.includes('/api/workflows/validate')) {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        graph: {
          nodes: { id: string; action: string; input: Record<string, unknown> }[];
          edges: { from: string; to: string }[];
        };
      };
      if (options.analyse !== undefined)
        return jsonResponse({ analysis: options.analyse(body.graph) });
      const missing = body.graph.nodes.filter((node) => node.input['text'] === undefined);
      return jsonResponse({
        analysis: {
          executable: missing.length === 0 && body.graph.nodes.length > 0,
          issues: missing.map((node) => ({
            code: 'missing_input',
            severity: 'error',
            nodeId: node.id,
            field: 'text',
            message: `"${node.id}" needs a value for "text".`,
            fix: 'Fill in "text": The note.',
          })),
          order: body.graph.nodes.map((node) => node.id),
          definition: { steps: [], layout: { nodes: [] } },
        },
      });
    }
    if (init?.method === 'PATCH' || init?.method === 'POST') {
      const response = options.saveResponse ?? {
        status: 200,
        body: { workflow: { ...WORKFLOW, revision: 4 } },
      };
      return jsonResponse(response.body, response.status);
    }
    return jsonResponse({ workflow: options.workflow ?? null });
  }) as unknown as typeof fetch;
}

describe('workflow builder', () => {
  it('shows a spinner while it loads', () => {
    const fetchImpl = (async () =>
      new Promise<Response>(() => undefined)) as unknown as typeof fetch;
    render(<WorkflowBuilderPage fetchImpl={fetchImpl} />);
    expect(screen.getAllByRole('status').length).toBeGreaterThan(0);
  });

  it('says saving and running are closed when identity is unavailable', async () => {
    render(<WorkflowBuilderPage fetchImpl={stub({ trusted: false })} />);
    await waitFor(() => expect(screen.getByTestId('identity-banner')).toBeTruthy());
    expect(screen.getByTestId('execution-state').textContent).toBe('Execution unavailable');
    const save = screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });

  it('adds a step, and refuses to add one this deployment cannot run', async () => {
    render(<WorkflowBuilderPage fetchImpl={stub()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    await waitFor(() => expect(screen.getByTestId('node-note')).toBeTruthy());

    fireEvent.change(screen.getByLabelText('Action to add'), { target: { value: 'test.offline' } });
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.queryByTestId('node-offline')).toBeNull();
  });

  it('reports a missing value from the server, and enables saving once it is filled', async () => {
    render(<WorkflowBuilderPage fetchImpl={stub()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    await waitFor(() =>
      expect(screen.getByTestId('validation-state').textContent).toMatch(/1 problem/),
    );

    fireEvent.change(screen.getByLabelText('text'), { target: { value: 'hello' } });
    await waitFor(() =>
      expect(screen.getByTestId('validation-state').textContent).toMatch(/Ready to save/),
    );
    const save = screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement;
    expect(save.disabled).toBe(false);
  });

  it('marks unsaved changes and clears the mark after a save', async () => {
    render(<WorkflowBuilderPage workflowId="wf_1" fetchImpl={stub({ workflow: WORKFLOW })} />);
    await waitFor(() => expect(screen.getByTestId('dirty-state').textContent).toBe('Saved'));

    fireEvent.change(screen.getByLabelText('Workflow name'), { target: { value: 'Renamed' } });
    await waitFor(() =>
      expect(screen.getByTestId('dirty-state').textContent).toBe('Unsaved changes'),
    );

    await waitFor(() =>
      expect(screen.getByTestId('validation-state').textContent).toMatch(/Ready to save/),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    await waitFor(() => expect(screen.getByTestId('dirty-state').textContent).toBe('Saved'));
  });

  it('reports a stale revision instead of claiming the save worked', async () => {
    render(
      <WorkflowBuilderPage
        workflowId="wf_1"
        fetchImpl={stub({
          workflow: WORKFLOW,
          saveResponse: {
            status: 409,
            body: {
              error: {
                code: 'WORKFLOW_REVISION_CONFLICT',
                message: 'This workflow changed since you loaded it.',
              },
            },
          },
        })}
      />,
    );
    await waitFor(() => expect(screen.getByTestId('dirty-state').textContent).toBe('Saved'));
    fireEvent.change(screen.getByLabelText('Workflow name'), { target: { value: 'Renamed' } });
    await waitFor(() =>
      expect(screen.getByTestId('validation-state').textContent).toMatch(/Ready to save/),
    );
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    // The event panel on this page can raise its own alert, so assert on the
    // builder's own notice rather than on "some alert exists".
    await waitFor(() =>
      expect(screen.getByTestId('save-notice').textContent).toMatch(/changed since you loaded/),
    );
    expect(screen.getByTestId('dirty-state').textContent).toBe('Unsaved changes');
  });

  it('connects two steps, and refuses a loop in the canvas', async () => {
    render(<WorkflowBuilderPage fetchImpl={stub()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    await waitFor(() => expect(screen.getByTestId('node-note-2')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Connect note'));
    fireEvent.click(screen.getByLabelText('Connect into note-2'));
    await waitFor(() => expect(screen.getByText('note → note-2')).toBeTruthy());

    // The other direction would close the loop, so the canvas refuses the click.
    fireEvent.click(screen.getByLabelText('Connect note-2'));
    fireEvent.click(screen.getByLabelText('Connect into note'));
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy());
    expect(screen.getAllByText('note → note-2').length).toBeGreaterThan(0);
  });

  it('deletes a step and every line that touched it', async () => {
    render(<WorkflowBuilderPage fetchImpl={stub()} />);
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    fireEvent.click(screen.getByLabelText('Connect note'));
    fireEvent.click(screen.getByLabelText('Connect into note-2'));
    await waitFor(() => expect(screen.getByText('note → note-2')).toBeTruthy());

    fireEvent.click(screen.getByLabelText('Delete note-2'));
    await waitFor(() => expect(screen.queryByTestId('node-note-2')).toBeNull());
    expect(screen.queryByText('note → note-2')).toBeNull();
  });

  it('shows the server’s problem against the node it belongs to', async () => {
    render(
      <WorkflowBuilderPage
        fetchImpl={stub({
          analyse: (graph) => ({
            executable: false,
            issues: [
              {
                code: 'cycle',
                severity: 'error',
                nodeId: graph.nodes[0]?.id ?? null,
                field: null,
                message: 'The steps form a loop: note -> note -> note.',
                fix: 'Remove one of the lines in the loop.',
              },
            ],
            order: [],
            definition: null,
          }),
        })}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Add step' })).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'Add step' }));
    await waitFor(() => expect(screen.getByTestId('issues-note')).toBeTruthy());
    expect(screen.getByTestId('issues-note').textContent).toMatch(/form a loop/);
    const save = screen.getByRole('button', { name: 'Save draft' }) as HTMLButtonElement;
    expect(save.disabled).toBe(true);
  });

  it('keeps the canvas and the settings panel both reachable', async () => {
    render(<WorkflowBuilderPage workflowId="wf_1" fetchImpl={stub({ workflow: WORKFLOW })} />);
    await waitFor(() => expect(screen.getByTestId('node-note')).toBeTruthy());
    expect(screen.getByLabelText('Workflow name')).toBeTruthy();
    expect(screen.getByLabelText('Action to add')).toBeTruthy();
    expect(screen.getByText('Step settings')).toBeTruthy();
    expect(screen.getByTestId('zoom').textContent).toBe('100%');
    fireEvent.click(screen.getByLabelText('Zoom in'));
    expect(screen.getByTestId('zoom').textContent).toBe('110%');
  });

  it('loads a saved workflow with its layout and its steps', async () => {
    render(<WorkflowBuilderPage workflowId="wf_1" fetchImpl={stub({ workflow: WORKFLOW })} />);
    await waitFor(() => expect(screen.getByTestId('node-note')).toBeTruthy());
    expect(screen.getByLabelText('Workflow name')).toHaveProperty('value', 'Nightly check');
    expect(screen.getByTestId('workflow-status').textContent).toBe('draft');
    // The label appears on the node, in the step list and in the palette entry.
    expect(screen.getAllByText(/Write a line/).length).toBeGreaterThan(0);
  });
});
