// @vitest-environment jsdom
/**
 * The scheduled tasks dashboard (Step 76).
 *
 * The page has to be honest in three directions: it lists what the server holds,
 * it explains an empty list instead of inventing rows, and when the API refuses
 * because identity is closed it says so rather than showing "nothing scheduled".
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { SchedulesPage } from './SchedulesPage';

afterEach(() => {
  cleanup();
});

const SCHEDULE = {
  id: 'sch_1',
  workflowId: 'wf_1',
  workflowRevision: 3,
  projectId: 'prj_1',
  name: 'Nightly check',
  description: '',
  timeZone: 'Africa/Lagos',
  rule: { kind: 'cron', expression: '0 2 * * *' },
  status: 'active',
  startsAt: null,
  endsAt: null,
  nextRunAt: '2026-12-25T01:00:00.000Z',
  lastRunAt: null,
  retry: { maxAttempts: 3, backoffMs: 60000 },
  lastError: null,
  revision: 1,
  createdAt: '2026-12-24T00:00:00.000Z',
  updatedAt: '2026-12-24T00:00:00.000Z',
};

function stub(handlers: {
  schedules?: () => Response;
  occurrences?: () => Response;
  status?: () => Response;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/occurrences')) {
      return (handlers.occurrences ?? (() => new Response('{}')))();
    }
    if (url.includes('/pause') || url.includes('/resume') || url.includes('/cancel')) {
      return (
        handlers.status ??
        (() =>
          new Response(
            JSON.stringify({ schedule: { ...SCHEDULE, status: 'paused', revision: 2 } }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          ))
      )();
    }
    return (
      handlers.schedules ??
      (() =>
        new Response(JSON.stringify({ schedules: [SCHEDULE] }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }))
    )();
  }) as typeof fetch;
}

describe('schedules page', () => {
  it('lists a schedule with its rule, next run and pinned revision', async () => {
    render(<SchedulesPage fetchImpl={stub({})} />);
    await screen.findByTestId('schedule-row');
    expect(screen.getByText('Nightly check')).toBeTruthy();
    expect(screen.getByText(/0 2 \* \* \*/)).toBeTruthy();
    expect(screen.getByText('3')).toBeTruthy();
    expect(screen.getByText('active')).toBeTruthy();
  });

  it('explains an empty list rather than inventing rows', async () => {
    render(
      <SchedulesPage
        fetchImpl={stub({
          schedules: () =>
            new Response(JSON.stringify({ schedules: [] }), {
              status: 200,
              headers: { 'content-type': 'application/json' },
            }),
        })}
      />,
    );
    expect(await screen.findByTestId('schedules-empty')).toBeTruthy();
    expect(screen.queryByTestId('schedule-row')).toBeNull();
  });

  it('says scheduling is unavailable when the server refuses', async () => {
    render(
      <SchedulesPage
        fetchImpl={stub({
          schedules: () =>
            new Response(
              JSON.stringify({
                error: {
                  code: 'WORKFLOW_IDENTITY_UNAVAILABLE',
                  message: 'This deployment cannot verify who is calling.',
                },
              }),
              { status: 409, headers: { 'content-type': 'application/json' } },
            ),
        })}
      />,
    );
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.getByText(/cannot prove who is calling|not available here/i)).toBeTruthy();
    expect(screen.queryByTestId('schedule-row')).toBeNull();
  });

  it('pauses a schedule and shows the new state', async () => {
    render(<SchedulesPage fetchImpl={stub({})} />);
    await screen.findByTestId('schedule-row');
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(screen.getByText('paused')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy();
  });

  it('shows occurrence history, including why an occurrence was skipped', async () => {
    render(
      <SchedulesPage
        fetchImpl={stub({
          occurrences: () =>
            new Response(
              JSON.stringify({
                occurrences: [
                  {
                    id: 'occ_1',
                    scheduleId: 'sch_1',
                    occurrenceAt: '2026-12-24T01:00:00.000Z',
                    status: 'skipped',
                    attempt: 1,
                    runId: null,
                    errorCode: 'WORKFLOW_REVISION_CHANGED',
                    errorMessage: 'This schedule was armed against revision 2.',
                    nextRetryAt: null,
                    finishedAt: '2026-12-24T01:00:01.000Z',
                  },
                ],
              }),
              { status: 200, headers: { 'content-type': 'application/json' } },
            ),
        })}
      />,
    );
    await screen.findByTestId('schedule-row');
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    await screen.findByTestId('schedule-history');
    expect(screen.getByText(/armed against revision 2/)).toBeTruthy();
    expect(screen.getByText('skipped')).toBeTruthy();
  });
});
