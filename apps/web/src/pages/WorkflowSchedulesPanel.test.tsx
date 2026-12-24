// @vitest-environment jsdom
/**
 * The scheduling section inside the builder (Step 76).
 *
 * It must show what the server holds, refuse to pretend when the server refuses,
 * and keep its controls closed while identity is unavailable.
 */
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { WorkflowSchedulesPanel } from './WorkflowSchedulesPanel';

afterEach(() => {
  cleanup();
});

function stub(handler: () => Response): typeof fetch {
  return (async () => handler()) as typeof fetch;
}

const ok = (body: unknown) => () =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

describe('workflow schedules panel', () => {
  it('says there is no schedule yet, and shows the form', async () => {
    render(
      <WorkflowSchedulesPanel
        workflowId="wf_1"
        workflowRevision={4}
        writesEnabled
        fetchImpl={stub(ok({ schedules: [] }))}
      />,
    );
    expect(await screen.findByTestId('workflow-schedules-empty')).toBeTruthy();
    expect(screen.getByLabelText('Cron expression')).toBeTruthy();
    expect(screen.getByText(/runs revision 4/)).toBeTruthy();
  });

  it('lists a schedule with its next run', async () => {
    render(
      <WorkflowSchedulesPanel
        workflowId="wf_1"
        workflowRevision={1}
        writesEnabled
        fetchImpl={stub(
          ok({
            schedules: [
              {
                id: 'sch_1',
                workflowId: 'wf_1',
                workflowRevision: 1,
                projectId: 'prj_1',
                name: 'Nightly',
                description: '',
                timeZone: 'UTC',
                rule: { kind: 'cron', expression: '0 2 * * *' },
                status: 'active',
                startsAt: null,
                endsAt: null,
                nextRunAt: '2026-12-25T02:00:00.000Z',
                lastRunAt: null,
                retry: { maxAttempts: 3, backoffMs: 60000 },
                lastError: null,
                revision: 1,
                createdAt: '2026-12-24T00:00:00.000Z',
                updatedAt: '2026-12-24T00:00:00.000Z',
              },
            ],
          }),
        )}
      />,
    );
    await screen.findByTestId('workflow-schedule-row');
    expect(screen.getByText('Nightly')).toBeTruthy();
    expect(screen.getByText(/0 2 \* \* \*/)).toBeTruthy();
  });

  it('keeps the controls closed and explains why when writes are unavailable', async () => {
    render(
      <WorkflowSchedulesPanel
        workflowId="wf_1"
        workflowRevision={1}
        writesEnabled={false}
        fetchImpl={stub(ok({ schedules: [] }))}
      />,
    );
    await screen.findByTestId('workflow-schedules-empty');
    await waitFor(() =>
      expect(screen.getByLabelText('Cron expression')).toHaveProperty('disabled', true),
    );
    expect(screen.getByRole('button', { name: 'Add schedule' })).toHaveProperty('disabled', true);
    expect(screen.getByText(/Scheduling is closed in this deployment/)).toBeTruthy();
  });

  it('reports a server refusal instead of claiming the schedule exists', async () => {
    render(
      <WorkflowSchedulesPanel
        workflowId="wf_1"
        workflowRevision={1}
        writesEnabled
        fetchImpl={stub(
          () =>
            new Response(
              JSON.stringify({
                error: {
                  code: 'WORKFLOW_IDENTITY_UNAVAILABLE',
                  message: 'This deployment cannot verify who is calling.',
                },
              }),
              { status: 409, headers: { 'content-type': 'application/json' } },
            ),
        )}
      />,
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('workflow-schedules-empty')).toBeNull();
  });
});
