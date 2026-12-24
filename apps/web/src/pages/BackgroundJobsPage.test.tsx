// @vitest-environment jsdom
/**
 * The background jobs dashboard (Step 77).
 *
 * The screen has to be honest in four directions: it shows what the server holds, it
 * explains an empty list instead of inventing rows, it never claims a percentage the
 * server did not report, and when the deployment cannot prove who is asking it says so
 * instead of showing a form that would fail.
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import { BackgroundJobsPage } from './BackgroundJobsPage';

afterEach(() => {
  cleanup();
});

const CAPABILITIES = {
  enabled: true,
  reason: null,
  statuses: ['queued', 'running', 'completed'],
  persistent: true,
  limits: {
    titleMaxLength: 120,
    instructionMaxLength: 8000,
    maxAttempts: 3,
    maxOpenJobs: 25,
    maxPriority: 9,
  },
};

const JOB = {
  id: 'bgjob_1',
  ownerRef: 'acct_owner',
  workspaceId: null,
  projectId: 'prj_1',
  title: 'Audit the settings screen',
  instruction: 'Check every control.',
  status: 'running',
  stage: 'executing',
  priority: 0,
  taskId: 'task_1',
  attempts: 1,
  maxAttempts: 3,
  approvalId: null,
  blockedReason: null,
  blockedDetail: null,
  cancelRequestedAt: null,
  cancelReason: null,
  progress: {
    stage: 'executing',
    stagesCompleted: 1,
    stagesTotal: 4,
    percent: 25,
    note: 'Read the settings screen.',
    updatedAt: '2026-12-24T09:05:00.000Z',
  },
  usage: {
    reservedCredits: 10,
    settledCredits: null,
    releasedCredits: null,
    inputTokens: null,
    outputTokens: null,
    reservationId: 'bgjob:bgjob_1:attempt:1',
    settledAt: null,
  },
  result: null,
  errorCode: null,
  errorMessage: null,
  createdAt: '2026-12-24T09:00:00.000Z',
  updatedAt: '2026-12-24T09:05:00.000Z',
  startedAt: '2026-12-24T09:01:00.000Z',
  finishedAt: null,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stub(handlers: {
  capabilities?: () => Response;
  jobs?: () => Response;
  mutate?: () => Response;
  history?: () => Response;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/capabilities'))
      return (handlers.capabilities ?? (() => json({ capabilities: CAPABILITIES })))();
    if (url.includes('/history')) return (handlers.history ?? (() => json({ events: [] })))();
    if (url.includes('/cancel') || url.includes('/review')) {
      return (handlers.mutate ?? (() => json({ job: { ...JOB, status: 'cancelled' } })))();
    }
    return (handlers.jobs ?? (() => json({ jobs: [JOB] })))();
  }) as typeof fetch;
}

describe('background jobs page', () => {
  it('shows a job with its stage, attempts and held credits', async () => {
    render(<BackgroundJobsPage fetchImpl={stub({})} projectId="prj_1" />);
    await screen.findByTestId('background-job-row');
    expect(screen.getByText('Audit the settings screen')).toBeTruthy();
    expect(screen.getByText('Running')).toBeTruthy();
    expect(screen.getByText(/executing \(25%\)/)).toBeTruthy();
    expect(screen.getByText('1 of 3')).toBeTruthy();
    expect(screen.getByText('10 held')).toBeTruthy();
    expect(screen.getByText(/Latest: Read the settings screen\./)).toBeTruthy();
  });

  it('never invents a percentage when the job declared no stages', async () => {
    render(
      <BackgroundJobsPage
        fetchImpl={stub({
          jobs: () =>
            json({
              jobs: [
                {
                  ...JOB,
                  progress: {
                    stage: 'planning',
                    stagesCompleted: 0,
                    stagesTotal: null,
                    percent: null,
                    note: null,
                    updatedAt: '2026-12-24T09:00:00.000Z',
                  },
                },
              ],
            }),
        })}
        projectId="prj_1"
      />,
    );
    await screen.findByTestId('background-job-progress');
    expect(screen.getByTestId('background-job-progress').textContent).toBe(
      'Stage: planning (no stage count reported)',
    );
    expect(screen.getByTestId('background-job-progress').textContent).not.toContain('%');
  });

  it('explains an empty list rather than inventing rows', async () => {
    render(
      <BackgroundJobsPage fetchImpl={stub({ jobs: () => json({ jobs: [] }) })} projectId="prj_1" />,
    );
    expect(await screen.findByTestId('background-jobs-empty')).toBeTruthy();
    expect(screen.queryByTestId('background-job-row')).toBeNull();
  });

  it('says background execution is closed when the deployment cannot prove a caller', async () => {
    render(
      <BackgroundJobsPage
        fetchImpl={stub({
          capabilities: () =>
            json({
              capabilities: {
                ...CAPABILITIES,
                enabled: false,
                reason: 'Background jobs need proof of who is asking.',
              },
            }),
        })}
        projectId="prj_1"
      />,
    );
    expect(await screen.findByTestId('background-jobs-unavailable')).toBeTruthy();
    expect(screen.getByText(/need proof of who is asking/)).toBeTruthy();
    expect(screen.queryByLabelText('Job title')).toBeNull();
  });

  it('reports a read failure with a way to retry', async () => {
    render(
      <BackgroundJobsPage
        fetchImpl={stub({
          capabilities: () =>
            json({ error: { code: 'BOOM', message: 'The server fell over.' } }, 500),
        })}
        projectId="prj_1"
      />,
    );
    expect(await screen.findByTestId('background-jobs-error')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });

  it('cancels a job and shows the new state', async () => {
    render(<BackgroundJobsPage fetchImpl={stub({})} projectId="prj_1" />);
    await screen.findByTestId('background-job-row');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.getByText('Cancelled')).toBeTruthy());
  });

  it('offers accept and reject only for work that was handed in', async () => {
    render(<BackgroundJobsPage fetchImpl={stub({})} projectId="prj_1" />);
    await screen.findByTestId('background-job-row');
    expect(screen.queryByRole('button', { name: 'Accept' })).toBeNull();
    cleanup();
    render(
      <BackgroundJobsPage
        fetchImpl={stub({ jobs: () => json({ jobs: [{ ...JOB, status: 'awaiting_review' }] }) })}
        projectId="prj_1"
      />,
    );
    await screen.findByTestId('background-job-row');
    expect(screen.getByRole('button', { name: 'Accept' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeTruthy();
  });

  it('shows the audit trail of a job', async () => {
    render(
      <BackgroundJobsPage
        fetchImpl={stub({
          history: () =>
            json({
              events: [
                {
                  id: 'e1',
                  kind: 'claimed',
                  status: 'planning',
                  stage: 'planning',
                  detail: {},
                  occurredAt: '2026-12-24T09:01:00.000Z',
                },
              ],
            }),
        })}
        projectId="prj_1"
      />,
    );
    await screen.findByTestId('background-job-row');
    fireEvent.click(screen.getByRole('button', { name: 'History' }));
    await screen.findByTestId('background-job-history');
    expect(screen.getByText('claimed')).toBeTruthy();
  });
});
