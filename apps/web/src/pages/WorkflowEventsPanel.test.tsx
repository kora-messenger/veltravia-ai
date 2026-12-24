// @vitest-environment jsdom
/**
 * Event automation on screen (Step 75).
 *
 * The screen must never let a reader believe an event runs a workflow here. So the
 * catalogue is shown, the owner parts say why they are closed, a delivery that did
 * not run says why in a sentence, and a failed catalogue offers a retry.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';

import { WorkflowEventsPanel } from './WorkflowEventsPanel';

const EVENTS = [
  {
    type: 'workflow.run.completed',
    title: 'A workflow run completed',
    description: 'Emitted when a run finishes successfully.',
    emitted: true,
    fields: [
      { name: 'workflowId', type: 'string', required: true, description: '' },
      { name: 'runId', type: 'string', required: true, description: '' },
    ],
  },
];

const TRIGGERS = [
  {
    id: 'wft_1',
    workflowId: 'wf_1',
    eventType: 'workflow.run.completed',
    conditions: [{ field: 'workflowId', operator: 'equals', value: 'wf_1' }],
    mapping: [{ target: 'note.text', source: 'runId' }],
    status: 'active',
    revision: 2,
    updatedAt: '2026-12-24T07:00:00.000Z',
  },
];

const DELIVERIES = [
  {
    id: 'wfd_1',
    eventId: 'evt_1',
    eventType: 'workflow.run.completed',
    status: 'skipped',
    reason: 'no_condition_met',
    detail: '',
    runId: null,
    attempts: 1,
    recordedAt: '2026-12-24T07:05:00.000Z',
    payload: { workflowId: 'wf_1' },
  },
];

function fetchFor(routes: Record<string, unknown>, status = 200): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    const key = Object.keys(routes).find((candidate) => url.endsWith(candidate));
    if (key === undefined) {
      return { ok: false, status: 404, json: async () => ({}) } as unknown as Response;
    }
    return { ok: status < 400, status, json: async () => routes[key] } as unknown as Response;
  }) as typeof fetch;
}

afterEach(() => cleanup());

describe('event automation panel', () => {
  it('shows the events this build emits, with their fields', async () => {
    render(
      <WorkflowEventsPanel
        workflowId="wf_1"
        writesEnabled={false}
        fetchImpl={fetchFor({ '/api/workflows/events': { events: EVENTS } })}
      />,
    );
    expect(await screen.findByText('A workflow run completed')).toBeTruthy();
    expect(screen.getByText(/workflowId, runId/)).toBeTruthy();
    expect(screen.getByText('Emitted by the platform')).toBeTruthy();
  });

  it('says subscriptions and history are closed instead of showing an empty list', async () => {
    render(
      <WorkflowEventsPanel
        workflowId="wf_1"
        writesEnabled={false}
        fetchImpl={fetchFor({ '/api/workflows/events': { events: EVENTS } })}
      />,
    );
    await screen.findByText('A workflow run completed');
    expect(screen.getByTestId('triggers-closed')).toBeTruthy();
    expect(screen.getByTestId('deliveries-closed')).toBeTruthy();
    expect(screen.queryByText('Nothing is subscribed yet.')).toBeNull();
  });

  it('lists subscriptions and explains a delivery that did not run', async () => {
    render(
      <WorkflowEventsPanel
        workflowId="wf_1"
        writesEnabled
        fetchImpl={fetchFor({
          '/api/workflows/events': { events: EVENTS },
          '/api/workflows/wf_1/triggers': { triggers: TRIGGERS },
          '/api/workflows/wf_1/deliveries': { deliveries: DELIVERIES },
        })}
      />,
    );
    expect(await screen.findByTestId('trigger-wft_1')).toBeTruthy();
    expect(screen.getByText('Armed')).toBeTruthy();
    expect(await screen.findByTestId('delivery-wfd_1')).toBeTruthy();
    expect(screen.getByText(/did not meet this trigger’s conditions/)).toBeTruthy();
  });

  it('offers a retry when the catalogue cannot be read', async () => {
    const failing = (async () => {
      throw new Error('The workflow API is unreachable.');
    }) as unknown as typeof fetch;
    render(<WorkflowEventsPanel workflowId="wf_1" writesEnabled={false} fetchImpl={failing} />);
    // The error text comes from the shared client, so assert the state, not a string.
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText('Try again')).toBeTruthy();
  });
});
