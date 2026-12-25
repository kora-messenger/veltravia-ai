import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  acknowledgeAlert,
  fetchActivity,
  fetchAgentMetrics,
  fetchAgents,
  fetchAlerts,
  fetchHealth,
  fetchMonitoringCapabilities,
  fetchOverview,
  fetchTimeline,
  fetchUsage,
  type ActivityEventView,
  type AgentHealthView,
  type AgentMetricsView,
  type AlertView,
  type MonitoringCapabilities,
  type OverviewView,
  type TimelineView,
} from '../api/agent-monitoring';
import { ApiError } from '../api/client';
import { Button } from '../components/ui/Button';
import { Card } from '../components/ui/Card';
import { EmptyState } from '../components/ui/EmptyState';
import { ErrorState } from '../components/ui/ErrorState';
import { Badge } from '../components/ui/Badge';
import '../pages/agent-monitoring.css';

/** How often the screen refreshes. This is a poll, and the screen says so. */
const REFRESH_MS = 15_000;

interface UsageView {
  readonly source: 'recorded' | 'none';
  readonly totals: {
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly credits: number;
  };
  readonly byOrchestration: readonly { readonly id: string; readonly credits: number }[];
  readonly byAgent: readonly {
    readonly agentId: string;
    readonly credits: number;
    readonly tasks: number;
  }[];
  readonly notes: readonly string[];
}

interface HealthView {
  readonly engineConfigured: boolean;
  readonly engineReachable: boolean | null;
  readonly providerConfigured: boolean;
  readonly agents: readonly AgentHealthView[];
  readonly notes: readonly string[];
}

type Phase = 'loading' | 'ready' | 'error' | 'unavailable' | 'denied';

function isDenied(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    (error.status === 409 || error.status === 401 || error.status === 403)
  );
}

function duration(ms: number | null): string {
  if (ms === null) return 'not measured';
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.round(ms / 60_000)} min`;
}

function when(iso: string | null): string {
  if (iso === null) return 'never';
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return 'unknown';
  return new Date(at).toLocaleString();
}

export function AgentMonitoringPage({ fetchImpl }: { readonly fetchImpl?: typeof fetch } = {}) {
  const options = useMemo(() => (fetchImpl === undefined ? {} : { fetchImpl }), [fetchImpl]);
  const [phase, setPhase] = useState<Phase>('loading');
  const [message, setMessage] = useState('');
  const [capabilities, setCapabilities] = useState<MonitoringCapabilities | null>(null);
  const [overview, setOverview] = useState<OverviewView | null>(null);
  const [events, setEvents] = useState<readonly ActivityEventView[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [agents, setAgents] = useState<readonly AgentHealthView[]>([]);
  const [health, setHealth] = useState<HealthView | null>(null);
  const [usage, setUsage] = useState<UsageView | null>(null);
  const [alerts, setAlerts] = useState<readonly AlertView[]>([]);
  const [metrics, setMetrics] = useState<AgentMetricsView | null>(null);
  const [metricsAgent, setMetricsAgent] = useState<string | null>(null);
  const [timeline, setTimeline] = useState<TimelineView | null>(null);
  const [timelineFor, setTimelineFor] = useState<string | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);

  const load = useCallback(async () => {
    try {
      const caps = await fetchMonitoringCapabilities(options);
      setCapabilities(caps);
      if (!caps.enabled) {
        setPhase('unavailable');
        return;
      }
      const [nextOverview, feed, nextAgents, nextHealth, nextUsage, nextAlerts] = await Promise.all(
        [
          fetchOverview(options),
          fetchActivity({ limit: 25 }, options),
          fetchAgents(options),
          fetchHealth(options),
          fetchUsage(options),
          fetchAlerts(options),
        ],
      );
      setOverview(nextOverview);
      setEvents(feed.events);
      setCursor(feed.nextCursor);
      setAgents(nextAgents);
      setHealth(nextHealth);
      setUsage(nextUsage);
      setAlerts(nextAlerts.alerts);
      setPhase('ready');
      setMessage('');
    } catch (error) {
      if (isDenied(error)) {
        setPhase('denied');
        return;
      }
      setPhase('error');
      setMessage(
        error instanceof Error ? error.message : 'The monitoring records could not be read.',
      );
    }
  }, [options]);

  useEffect(() => {
    void load();
  }, [load]);

  // Polling, not streaming: the screen refreshes and says so. No overlapping requests.
  useEffect(() => {
    if (phase !== 'ready') return;
    const timer = window.setInterval(() => {
      void load();
    }, REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [phase, load]);

  async function more() {
    if (cursor === null || loadingMore) return;
    setLoadingMore(true);
    try {
      const page = await fetchActivity({ limit: 25, cursor }, options);
      setEvents((current) => [...current, ...page.events]);
      setCursor(page.nextCursor);
    } catch {
      setMessage('Older activity could not be loaded.');
    } finally {
      setLoadingMore(false);
    }
  }

  async function inspectAgent(agentId: string) {
    setMetricsAgent(agentId);
    try {
      const result = await fetchAgentMetrics(agentId, options);
      setMetrics(result.metrics);
    } catch {
      setMetrics(null);
    }
  }

  async function openTimeline(orchestrationId: string) {
    setTimelineFor(orchestrationId);
    try {
      setTimeline(await fetchTimeline(orchestrationId, options));
    } catch {
      setTimeline(null);
    }
  }

  async function ack(id: string) {
    try {
      const updated = await acknowledgeAlert(id, options);
      setAlerts((current) => current.map((alert) => (alert.id === id ? updated : alert)));
    } catch {
      setMessage('That alert could not be acknowledged.');
    }
  }

  if (phase === 'loading') {
    return (
      <div className="v-monitor" data-testid="monitoring-loading">
        <p className="v-muted">Reading the recorded agent activity…</p>
      </div>
    );
  }

  if (phase === 'unavailable' || phase === 'denied') {
    return (
      <div className="v-monitor">
        <Card title="Agent monitoring is closed in this deployment">
          <p className="v-muted" data-testid="monitoring-unavailable">
            {phase === 'denied'
              ? 'This deployment cannot prove who is asking, so it will not show whose agents ran.'
              : (capabilities?.reason ?? 'Monitoring is not available here.')}
          </p>
          <p className="v-muted">
            The records, the timeline and the metrics are built and tested. What is missing is proof
            of who is asking: reading somebody's agent activity on the strength of a request header
            would mean reading it on trust.
          </p>
        </Card>
      </div>
    );
  }

  if (phase === 'error') {
    return (
      <div className="v-monitor">
        <ErrorState
          title="Monitoring could not be read"
          description={message}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </div>
    );
  }

  const empty = overview !== null && overview.orchestrations === 0;

  return (
    <div className="v-monitor" data-testid="monitoring-dashboard">
      <header className="v-monitor__head">
        <div>
          <h1>Agent monitoring</h1>
          <p className="v-muted" data-testid="monitoring-transport">
            Refreshed every {REFRESH_MS / 1000} seconds. {capabilities?.transportReason}
          </p>
        </div>
        <Button onClick={() => void load()}>Refresh</Button>
      </header>

      {message !== '' && <p className="v-monitor__notice">{message}</p>}

      <section className="v-monitor__tiles" aria-label="Overview">
        <div className="v-monitor__tile" data-testid="tile-total">
          <span className="v-monitor__label">Orchestrations</span>
          <strong>{overview?.orchestrations ?? 0}</strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Completed</span>
          <strong>{overview?.completed ?? 0}</strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Failed</span>
          <strong>{overview?.failed ?? 0}</strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Active</span>
          <strong>{overview?.active ?? 0}</strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Pending tasks</span>
          <strong>{overview?.tasksPending ?? 0}</strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Average duration</span>
          <strong>{duration(overview?.averageDurationMs ?? null)}</strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Tokens</span>
          <strong>
            {(overview?.tokensInput ?? 0) + (overview?.tokensOutput ?? 0) === 0
              ? 'none recorded'
              : `${overview?.tokensInput ?? 0} in / ${overview?.tokensOutput ?? 0} out`}
          </strong>
        </div>
        <div className="v-monitor__tile">
          <span className="v-monitor__label">Credits</span>
          <strong>
            {overview?.usageSource === 'recorded' ? (overview?.credits ?? 0) : 'not recorded'}
          </strong>
        </div>
      </section>

      {overview !== null && overview.notes.length > 0 && (
        <ul className="v-monitor__notes" data-testid="overview-notes">
          {overview.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}

      {empty && (
        <EmptyState
          title="No agent activity recorded"
          description="Nothing has been delegated for this account yet. When a run is submitted, its tasks, agents and durations appear here."
        />
      )}

      <Card title="Alerts" description="Raised from recorded runs, deduplicated with a cooldown.">
        {alerts.length === 0 ? (
          <p className="v-muted" data-testid="alerts-empty">
            No alert has been raised from the recorded activity.
          </p>
        ) : (
          <ul className="v-monitor__alerts" data-testid="alerts-list">
            {alerts.map((alert) => (
              <li key={alert.id} className="v-monitor__alert">
                <Badge tone={alert.severity === 'critical' ? 'error' : 'warning'}>
                  {alert.severity}
                </Badge>
                <span>{alert.message}</span>
                <span className="v-muted">
                  seen {alert.occurrences}× · {when(alert.lastSeenAt)}
                </span>
                {alert.status === 'open' ? (
                  <Button onClick={() => void ack(alert.id)}>Acknowledge</Button>
                ) : (
                  <span className="v-muted">acknowledged {when(alert.acknowledgedAt)}</span>
                )}
              </li>
            ))}
          </ul>
        )}
      </Card>

      <Card title="Activity" description="Every row is a recorded event, newest first.">
        {events.length === 0 ? (
          <p className="v-muted" data-testid="activity-empty">
            No event has been recorded for this account.
          </p>
        ) : (
          <table className="v-monitor__table" data-testid="activity-feed">
            <thead>
              <tr>
                <th scope="col">When</th>
                <th scope="col">Event</th>
                <th scope="col">Agent</th>
                <th scope="col">Task</th>
                <th scope="col">Duration</th>
                <th scope="col">Error</th>
              </tr>
            </thead>
            <tbody>
              {events.map((event) => (
                <tr key={event.id} data-testid="activity-row">
                  <td>{when(event.occurredAt)}</td>
                  <td>
                    <button
                      type="button"
                      className="v-monitor__link"
                      onClick={() => void openTimeline(event.orchestrationId)}
                    >
                      {event.type}
                    </button>
                  </td>
                  <td>{event.agentId ?? '—'}</td>
                  <td>{event.taskId ?? '—'}</td>
                  <td>{duration(event.durationMs)}</td>
                  <td>{event.errorCode ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {cursor !== null && (
          <Button onClick={() => void more()}>
            {loadingMore ? 'Loading…' : 'Load older activity'}
          </Button>
        )}
      </Card>

      {timelineFor !== null && (
        <Card
          title={`Timeline · ${timelineFor}`}
          description="Spans are the measured start and finish of each task; overlapping spans ran concurrently."
        >
          {timeline === null ? (
            <p className="v-muted" data-testid="timeline-empty">
              No recorded activity for that orchestration.
            </p>
          ) : (
            <div data-testid="monitoring-timeline">
              <p className="v-muted">
                {when(timeline.startedAt)} → {when(timeline.finishedAt)} ·{' '}
                {duration(timeline.durationMs)}
              </p>
              <ul className="v-monitor__lanes">
                {timeline.lanes.map((lane) => (
                  <li key={lane.taskId} className="v-monitor__lane" data-testid="timeline-lane">
                    <span>{lane.taskId}</span>
                    <span className="v-muted">{lane.agentId ?? 'primary'}</span>
                    <span>{lane.state}</span>
                    <span>{duration(lane.durationMs)}</span>
                    {lane.concurrent && <Badge tone="info">concurrent</Badge>}
                    {lane.retries > 0 && <Badge tone="warning">{lane.retries} retries</Badge>}
                  </li>
                ))}
              </ul>
              {timeline.notes.length > 0 && (
                <ul className="v-monitor__notes">
                  {timeline.notes.map((note) => (
                    <li key={note}>{note}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </Card>
      )}

      <Card title="Agents" description="Registered is not the same as healthy.">
        <ul className="v-monitor__agents" data-testid="agents-list">
          {agents.map((agent) => (
            <li key={agent.agentId} className="v-monitor__agent">
              <button
                type="button"
                className="v-monitor__link"
                onClick={() => void inspectAgent(agent.agentId)}
              >
                {agent.agentId}
              </button>
              <Badge
                tone={
                  agent.state === 'available'
                    ? 'success'
                    : agent.state === 'unavailable'
                      ? 'error'
                      : 'neutral'
                }
              >
                {agent.state}
              </Badge>
              <span className="v-muted">{agent.detail}</span>
            </li>
          ))}
        </ul>
        {metricsAgent !== null && (
          <div className="v-monitor__metrics" data-testid="agent-metrics">
            <h3>{metricsAgent}</h3>
            {metrics === null ? (
              <p className="v-muted">This agent has no recorded executions.</p>
            ) : (
              <>
                <p>
                  {metrics.executions} executions · {metrics.succeeded} succeeded · {metrics.failed}{' '}
                  failed
                </p>
                <p>
                  Success rate:{' '}
                  {metrics.availability === 'reported' && metrics.successRate !== null
                    ? `${Math.round(metrics.successRate * 100)}%`
                    : 'insufficient data'}
                  {' · '}Average {duration(metrics.averageDurationMs)} · Median{' '}
                  {duration(metrics.medianDurationMs)}
                </p>
                {metrics.notes.length > 0 && (
                  <ul className="v-monitor__notes">
                    {metrics.notes.map((note) => (
                      <li key={note}>{note}</li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        )}
      </Card>

      <Card title="Usage" description="What the billing records state. Monitoring never charges.">
        {usage === null ? (
          <p className="v-muted">Usage could not be read.</p>
        ) : (
          <div data-testid="usage-panel">
            <p>
              {usage.source === 'recorded'
                ? `${usage.totals.inputTokens} input · ${usage.totals.outputTokens} output tokens · ${usage.totals.credits} credits`
                : 'No usage has been recorded.'}
            </p>
            {usage.byAgent.length > 0 && (
              <ul className="v-monitor__notes">
                {usage.byAgent.map((row) => (
                  <li key={row.agentId}>
                    {row.agentId}: {row.tasks} tasks · {row.credits} credits
                  </li>
                ))}
              </ul>
            )}
            <ul className="v-monitor__notes">
              {usage.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}
      </Card>

      <Card title="Health" description="Measured, not assumed.">
        {health === null ? (
          <p className="v-muted">Health could not be read.</p>
        ) : (
          <div data-testid="health-panel">
            <p>
              Engine: {health.engineConfigured ? 'configured' : 'not configured'} ·{' '}
              {health.engineReachable === null
                ? 'reachability unknown'
                : health.engineReachable
                  ? 'answering'
                  : 'not answering'}
            </p>
            <p>Provider: {health.providerConfigured ? 'configured' : 'not configured'}</p>
            <ul className="v-monitor__notes">
              {health.notes.map((note) => (
                <li key={note}>{note}</li>
              ))}
            </ul>
          </div>
        )}
      </Card>
    </div>
  );
}
