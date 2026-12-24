/**
 * The multi-agent screen (Step 79).
 *
 * What this page must never do: show an agent as working when it was not dispatched, invent a
 * progress percentage, or present a failed task as finished work. So it renders the status the
 * server recorded, says plainly when a run was answered by the primary agent without
 * delegation, keeps failed and unverified tasks visible rather than hiding them behind a green
 * summary, and refuses to offer a form when the deployment cannot prove who is asking.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  cancelOrchestration,
  fetchOrchestration,
  fetchOrchestrationCapabilities,
  fetchOrchestrationEvents,
  listOrchestrations,
  type OrchestrationCapabilitiesView,
  type OrchestrationDetailView,
  type OrchestrationRunView,
} from '../api/orchestrations';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import './orchestrations.css';

export interface OrchestrationsPageProps {
  readonly fetchImpl?: typeof fetch;
}

type Phase = 'loading' | 'unavailable' | 'error' | 'ready';

const STATUS_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  partially_completed: 'Partly completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  budget_exhausted: 'Stopped: budget',
  engine_unavailable: 'Engine unavailable',
};

const TASK_LABEL: Record<string, string> = {
  pending: 'Not started',
  running: 'Running',
  completed: 'Completed',
  partial: 'Partly done',
  failed: 'Failed',
  cancelled: 'Cancelled',
  skipped: 'Skipped',
};

function when(value: string | null): string {
  return value === null ? 'not finished' : new Date(value).toLocaleString();
}

export function OrchestrationsPage({ fetchImpl }: OrchestrationsPageProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [capabilities, setCapabilities] = useState<OrchestrationCapabilitiesView | null>(null);
  const [runs, setRuns] = useState<readonly OrchestrationRunView[]>([]);
  const [detail, setDetail] = useState<OrchestrationDetailView | null>(null);
  const [events, setEvents] = useState<readonly { kind: string; occurredAt: string }[]>([]);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState<string | null>(null);

  // Memoised: a fresh object here would re-run the loader on every render, which is an
  // infinite request loop rather than a refresh.
  const options = useMemo(() => (fetchImpl === undefined ? {} : { fetchImpl }), [fetchImpl]);

  const load = useCallback(async () => {
    setPhase('loading');
    try {
      const state = await fetchOrchestrationCapabilities(options);
      setCapabilities(state);
      if (!state.enabled) {
        setPhase('unavailable');
        return;
      }
      setRuns(await listOrchestrations(options));
      setMessage('');
      setPhase('ready');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Orchestrations could not be read.');
      setPhase('error');
    }
  }, [options]);

  useEffect(() => {
    void load();
  }, [load]);

  async function open(id: string) {
    setBusy(id);
    try {
      setDetail(await fetchOrchestration(id, options));
      setEvents(await fetchOrchestrationEvents(id, options));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'That run could not be read.');
    } finally {
      setBusy(null);
    }
  }

  async function cancel(id: string) {
    setBusy(id);
    try {
      const cancelled = await cancelOrchestration(id, options);
      setRuns((current) =>
        current.map((run) => (run.id === id ? { ...run, status: cancelled.status } : run)),
      );
      setDetail((current) =>
        current === null || current.orchestration.id !== id
          ? current
          : { ...current, orchestration: { ...current.orchestration, status: cancelled.status } },
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'That run could not be cancelled.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="v-orch" data-testid="orchestrations-page">
      <header className="v-orch__head">
        <div>
          <h1>Agent orchestration</h1>
          <p className="v-muted">
            One primary agent plans the work, delegates to specialized agents and combines what they
            return. Every task here is a row the server recorded, not a preview.
          </p>
        </div>
        <Button onClick={() => void load()} disabled={phase === 'loading'}>
          Refresh
        </Button>
      </header>

      {phase === 'loading' ? (
        <div className="v-orch__state" data-testid="orchestrations-loading">
          <Spinner /> <span>Reading orchestrations…</span>
        </div>
      ) : null}

      {phase === 'unavailable' ? (
        <div className="v-card v-orch__state" role="alert" data-testid="orchestrations-unavailable">
          <h2>Delegation is closed in this deployment</h2>
          <p className="v-muted">{capabilities?.reason}</p>
          <p className="v-muted">
            The engine, the delegation limits, the tool authorization, the approval rules and the
            usage accounting are built and tested. What is missing is proof of who is asking, and
            delegating work on trust would mean spending somebody&apos;s credits on their behalf.
          </p>
          <dl className="v-orch__facts">
            <div>
              <dt>Python engine configured</dt>
              <dd data-testid="engine-configured">
                {capabilities?.engineConfigured ? 'Yes' : 'No'}
              </dd>
            </div>
            <div>
              <dt>Credit billing connected</dt>
              <dd>{capabilities?.billingConnected ? 'Yes' : 'No'}</dd>
            </div>
            <div>
              <dt>Contract</dt>
              <dd>{capabilities?.contractVersion ?? 'unknown'}</dd>
            </div>
          </dl>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="v-card v-orch__state" role="alert" data-testid="orchestrations-error">
          <h2>Orchestrations could not be read</h2>
          <p className="v-muted">{message}</p>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      ) : null}

      {message !== '' && phase === 'ready' ? (
        <div className="v-card" role="alert">
          <p>{message}</p>
        </div>
      ) : null}

      {phase === 'ready' ? (
        <>
          {runs.length === 0 ? (
            <div className="v-card v-orch__state" data-testid="orchestrations-empty">
              <h2>No orchestrations yet</h2>
              <p className="v-muted">
                Nothing has been delegated. A request the primary agent can answer alone never
                creates a run here.
              </p>
            </div>
          ) : (
            <ul className="v-orch__list">
              {runs.map((run) => (
                <li key={run.id} className="v-card v-orch__item" data-testid="orchestration-row">
                  <div className="v-orch__row">
                    <div>
                      <h2>{run.instruction.slice(0, 120)}</h2>
                      <p className="v-muted">
                        {run.plan?.primaryHandles
                          ? 'Answered by the primary agent, no delegation'
                          : `${run.plan?.agentIds.length ?? 0} agent(s)`}{' '}
                        · {when(run.createdAt)}
                      </p>
                    </div>
                    <span
                      className={`v-orch__badge v-orch__badge--${run.status}`}
                      data-testid="run-status"
                    >
                      {STATUS_LABEL[run.status] ?? run.status}
                    </span>
                  </div>
                  <dl className="v-orch__facts">
                    <div>
                      <dt>Credits</dt>
                      <dd>{run.usage.credits}</dd>
                    </div>
                    <div>
                      <dt>Model calls</dt>
                      <dd>{run.usage.modelCalls}</dd>
                    </div>
                    <div>
                      <dt>Finished</dt>
                      <dd>{when(run.finishedAt)}</dd>
                    </div>
                  </dl>
                  {run.incompleteReason === null ? null : (
                    <p className="v-muted" data-testid="run-incomplete">
                      {run.incompleteReason}
                    </p>
                  )}
                  <div className="v-orch__actions">
                    <Button onClick={() => void open(run.id)} disabled={busy === run.id}>
                      Open
                    </Button>
                    {run.status === 'queued' || run.status === 'running' ? (
                      <Button onClick={() => void cancel(run.id)} disabled={busy === run.id}>
                        Cancel
                      </Button>
                    ) : null}
                  </div>
                </li>
              ))}
            </ul>
          )}

          {detail === null ? null : (
            <div className="v-card v-orch__detail" data-testid="orchestration-detail">
              <h2>Run detail</h2>
              <p className="v-muted">{detail.orchestration.plan?.rationale}</p>
              <p>
                <strong>
                  {STATUS_LABEL[detail.orchestration.status] ?? detail.orchestration.status}
                </strong>
                {detail.orchestration.plan?.primaryHandles
                  ? ' · the primary agent handled this without delegating'
                  : ` · agents: ${(detail.orchestration.plan?.agentIds ?? []).join(', ')}`}
              </p>
              {detail.tasks.length === 0 ? (
                <p className="v-muted">No task rows: no agent was dispatched for this run.</p>
              ) : (
                <ul className="v-orch__tasks">
                  {detail.tasks.map((task) => (
                    <li key={task.taskId} data-testid="orchestration-task">
                      <div className="v-orch__row">
                        <div>
                          <strong>{task.title}</strong>
                          <p className="v-muted">
                            {task.agentId} · {task.taskType} · attempt {task.attempt}
                            {task.dependsOn.length > 0
                              ? ` · after ${task.dependsOn.join(', ')}`
                              : ''}
                          </p>
                          {task.summary === '' ? null : <p>{task.summary}</p>}
                          {task.error === null ? null : <p className="v-muted">{task.error}</p>}
                        </div>
                        <span className={`v-orch__badge v-orch__badge--${task.status}`}>
                          {TASK_LABEL[task.status] ?? task.status}
                        </span>
                      </div>
                      <p className="v-muted">
                        Verification: {task.verification.state} ({task.verification.confidence})
                      </p>
                    </li>
                  ))}
                </ul>
              )}
              {events.length === 0 ? null : (
                <ul className="v-orch__events" data-testid="orchestration-events">
                  {events.map((event, index) => (
                    <li key={`${event.kind}-${index}`}>
                      <span>{when(event.occurredAt)}</span> <strong>{event.kind}</strong>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </>
      ) : null}
    </section>
  );
}
