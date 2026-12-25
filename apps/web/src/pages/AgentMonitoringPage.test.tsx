// @vitest-environment jsdom
/**
 * The monitoring screen (Step 80).
 *
 * What it must never do: draw a chart it cannot back, call a poll a stream, or show a rate from a
 * sample too small to mean anything. What it must do: say when records are missing.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentMonitoringPage } from './AgentMonitoringPage';

const CAPABILITIES = {
  enabled: true,
  reason: null,
  persistent: true,
  engineConfigured: true,
  providerConfigured: false,
  transport: 'polling',
  transportReason:
    'This deployment refreshes monitoring data on demand and on an interval. It does not hold an open stream.',
};

const OVERVIEW = {
  orchestrations: 2,
  completed: 1,
  failed: 1,
  active: 0,
  cancelled: 0,
  tasks: 3,
  tasksPending: 0,
  tasksBlocked: 0,
  averageDurationMs: 90_000,
  tokensInput: 20,
  tokensOutput: 40,
  credits: 4,
  usageSource: 'recorded',
  failureTrend: [],
  notes: [],
};

const EVENT = {
  id: 'e1',
  orchestrationId: 'orch_1',
  type: 'agent.completed',
  occurredAt: '2026-12-25T07:59:05.000Z',
  taskId: 't1',
  agentId: 'research',
  durationMs: 4200,
  errorCode: null,
  sequence: 4,
};

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function stub(handlers: {
  capabilities?: () => Response;
  overview?: () => Response;
  activity?: () => Response;
  agents?: () => Response;
  health?: () => Response;
  usage?: () => Response;
  alerts?: () => Response;
  timeline?: () => Response;
  metrics?: () => Response;
  acknowledge?: () => Response;
}): typeof fetch {
  return (async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.includes('/capabilities'))
      return (handlers.capabilities ?? (() => json({ capabilities: CAPABILITIES })))();
    if (url.includes('/timeline')) {
      return (
        handlers.timeline ??
        (() =>
          json({
            timeline: {
              startedAt: '2026-12-25T07:59:00.000Z',
              finishedAt: '2026-12-25T08:00:00.000Z',
              durationMs: 60_000,
              lanes: [
                {
                  taskId: 't1',
                  agentId: 'research',
                  startedAt: '2026-12-25T07:59:00.000Z',
                  finishedAt: '2026-12-25T07:59:05.000Z',
                  durationMs: 5000,
                  state: 'completed',
                  retries: 1,
                  concurrent: true,
                },
              ],
              notes: [],
            },
          }))
      )();
    }
    if (url.includes('/metrics')) {
      return (
        handlers.metrics ??
        (() =>
          json({
            metrics: {
              agentId: 'research',
              executions: 2,
              succeeded: 1,
              failed: 1,
              successRate: 0.5,
              averageDurationMs: 4000,
              medianDurationMs: 4000,
              retries: 1,
              retryRate: 0.5,
              tokensInput: 5,
              tokensOutput: 5,
              credits: 1,
              availability: 'insufficient_data',
              notes: ['Only 2 execution(s): a rate over so few is not a rate.'],
            },
            availability: 'insufficient_data',
          }))
      )();
    }
    if (url.includes('/acknowledge')) {
      return (
        handlers.acknowledge ??
        (() =>
          json({
            alert: {
              id: 'alert_1',
              type: 'provider_unavailable',
              severity: 'warning',
              message: 'No model provider is configured, so agent results stay unverified.',
              status: 'acknowledged',
              occurrences: 1,
              lastSeenAt: '2026-12-25T07:59:00.000Z',
              acknowledgedAt: '2026-12-25T08:00:00.000Z',
            },
          }))
      )();
    }
    if (url.includes('/overview'))
      return (handlers.overview ?? (() => json({ overview: OVERVIEW })))();
    if (url.includes('/activity')) {
      return (handlers.activity ?? (() => json({ events: [EVENT], nextCursor: 'abc' })))();
    }
    if (url.includes('/agents')) {
      return (
        handlers.agents ??
        (() =>
          json({
            agents: [
              {
                agentId: 'research',
                state: 'available',
                lastSuccessAt: null,
                recentFailures: 0,
                detail: 'Registered and enabled. Health is judged from its executions.',
              },
            ],
          }))
      )();
    }
    if (url.includes('/health')) {
      return (
        handlers.health ??
        (() =>
          json({
            engineConfigured: true,
            engineReachable: null,
            providerConfigured: false,
            agents: [],
            notes: [
              'No model provider is configured; results are produced offline and marked unverified.',
            ],
          }))
      )();
    }
    if (url.includes('/usage')) {
      return (
        handlers.usage ??
        (() =>
          json({
            source: 'recorded',
            totals: { inputTokens: 20, outputTokens: 40, credits: 4 },
            byOrchestration: [],
            byAgent: [{ agentId: 'research', credits: 2, tasks: 2 }],
            notes: [
              'Credit figures are what the billing records state for these runs. Monitoring never charges.',
            ],
          }))
      )();
    }
    if (url.includes('/alerts')) {
      return (
        handlers.alerts ??
        (() =>
          json({
            alerts: [
              {
                id: 'alert_1',
                type: 'provider_unavailable',
                severity: 'warning',
                message: 'No model provider is configured, so agent results stay unverified.',
                status: 'open',
                occurrences: 1,
                lastSeenAt: '2026-12-25T07:59:00.000Z',
                acknowledgedAt: null,
              },
            ],
            history: [],
          }))
      )();
    }
    return json({});
  }) as typeof fetch;
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('agent monitoring screen', () => {
  it('shows a loading state before the records arrive', () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    expect(screen.getByTestId('monitoring-loading')).toBeTruthy();
  });

  it('renders the overview tiles from recorded counts', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    expect(await screen.findByTestId('monitoring-dashboard')).toBeTruthy();
    expect(screen.getByTestId('tile-total').textContent).toContain('2');
  });

  it('says it polls, and never calls itself real-time', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    const transport = await screen.findByTestId('monitoring-transport');
    expect(transport.textContent).toMatch(/Refreshed every 15 seconds/);
    expect(transport.textContent).toMatch(/does not hold an open stream/);
    expect(transport.textContent).not.toMatch(/real-time/i);
  });

  it('lists recorded activity rows', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    const rows = await screen.findAllByTestId('activity-row');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.textContent).toContain('agent.completed');
    expect(rows[0]?.textContent).toContain('research');
  });

  it('opens a timeline with measured spans and the concurrent flag', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    fireEvent.click(await screen.findByText('agent.completed'));
    expect(await screen.findByTestId('monitoring-timeline')).toBeTruthy();
    const lane = screen.getByTestId('timeline-lane');
    expect(lane.textContent).toContain('t1');
    expect(lane.textContent).toContain('concurrent');
    expect(lane.textContent).toContain('1 retries');
  });

  it('refuses to publish a success rate from a small sample', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    // The agent button in the Agents card, not the agent name in the activity table.
    const agents = await screen.findByTestId('agents-list');
    fireEvent.click(within(agents).getByText('research'));
    const metrics = await screen.findByTestId('agent-metrics');
    expect(metrics.textContent).toContain('insufficient data');
    expect(metrics.textContent).toContain('not a rate');
  });

  it('shows usage as recorded and says monitoring never charges', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    const usage = await screen.findByTestId('usage-panel');
    expect(usage.textContent).toContain('20 input');
    expect(usage.textContent).toContain('Monitoring never charges');
  });

  it('shows engine reachability as unknown rather than healthy', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    const health = await screen.findByTestId('health-panel');
    expect(health.textContent).toContain('reachability unknown');
    expect(health.textContent).toContain('Provider: not configured');
  });

  it('acknowledges an alert and reflects the new status', async () => {
    render(<AgentMonitoringPage fetchImpl={stub({})} />);
    fireEvent.click(await screen.findByText('Acknowledge'));
    await waitFor(() => {
      expect(screen.queryByText('Acknowledge')).toBeNull();
    });
    expect(screen.getByTestId('alerts-list').textContent).toContain('acknowledged');
  });

  it('explains that monitoring is closed when identity cannot be proven', async () => {
    render(
      <AgentMonitoringPage
        fetchImpl={stub({
          capabilities: () =>
            json({
              capabilities: {
                ...CAPABILITIES,
                enabled: false,
                reason:
                  'Monitoring reads what the agents did for a specific owner, and this deployment cannot prove who is asking.',
              },
            }),
        })}
      />,
    );
    const panel = await screen.findByTestId('monitoring-unavailable');
    expect(panel.textContent).toContain('cannot prove who is asking');
  });

  it('shows a permission-denied state on a 409', async () => {
    render(
      <AgentMonitoringPage
        fetchImpl={stub({
          capabilities: () =>
            json({ error: { code: 'MONITORING_IDENTITY_UNAVAILABLE', message: 'no' } }, 409),
        })}
      />,
    );
    expect(await screen.findByTestId('monitoring-unavailable')).toBeTruthy();
  });

  it('shows an error state with a retry when the records cannot be read', async () => {
    render(
      <AgentMonitoringPage
        fetchImpl={stub({ overview: () => json({ error: { code: 'X', message: 'no' } }, 500) })}
      />,
    );
    expect(await screen.findByText(/could not be read/i)).toBeTruthy();
  });

  it('shows an empty state instead of zeroed charts when nothing ran', async () => {
    render(
      <AgentMonitoringPage
        fetchImpl={stub({
          overview: () =>
            json({
              overview: {
                ...OVERVIEW,
                orchestrations: 0,
                completed: 0,
                failed: 0,
                tasks: 0,
                averageDurationMs: null,
                tokensInput: 0,
                tokensOutput: 0,
                credits: 0,
                usageSource: 'none',
                notes: ['No orchestration has been recorded for this owner.'],
              },
            }),
          activity: () => json({ events: [], nextCursor: null }),
        })}
      />,
    );
    expect(await screen.findByText('No agent activity recorded')).toBeTruthy();
    expect(screen.getByTestId('activity-empty')).toBeTruthy();
    expect(screen.getByTestId('tile-total').textContent).toContain('0');
  });
});
