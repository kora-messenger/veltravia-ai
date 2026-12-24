/**
 * Scheduled tasks dashboard (Step 76).
 *
 * Every row is a schedule the server actually holds. Nothing here is a placeholder:
 * when the schedule API cannot be read, the page says so and stops, and when
 * identity is closed the server refuses and the page explains that scheduling is
 * not available in this deployment rather than showing an empty calendar that
 * looks like "nothing scheduled".
 */
import { useCallback, useEffect, useState } from 'react';

import {
  listScheduleOccurrences,
  listSchedules,
  setScheduleStatus,
  type ScheduleOccurrenceRecord,
  type WorkflowScheduleRecord,
} from '../api/workflows';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import './schedules.css';

export interface SchedulesPageProps {
  readonly fetchImpl?: typeof fetch;
}

type Phase = 'loading' | 'error' | 'ready';

function describeRule(schedule: WorkflowScheduleRecord): string {
  return schedule.rule.kind === 'cron'
    ? `${schedule.rule.expression} (${schedule.timeZone})`
    : `Once at ${new Date(schedule.rule.at).toLocaleString()} (${schedule.timeZone})`;
}

function when(value: string | null): string {
  return value === null ? 'Not yet' : new Date(value).toLocaleString();
}

export function SchedulesPage({ fetchImpl }: SchedulesPageProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [schedules, setSchedules] = useState<readonly WorkflowScheduleRecord[]>([]);
  const [message, setMessage] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [history, setHistory] = useState<readonly ScheduleOccurrenceRecord[]>([]);
  const [busy, setBusy] = useState<string | null>(null);
  const options = fetchImpl === undefined ? {} : { fetchImpl };

  const load = useCallback(async () => {
    setPhase('loading');
    try {
      setSchedules(await listSchedules(options));
      setMessage('');
      setPhase('ready');
    } catch (error) {
      setMessage(
        error instanceof Error
          ? error.message
          : 'The schedule list could not be read from the server.',
      );
      setPhase('error');
    }
  }, [fetchImpl]);

  useEffect(() => {
    void load();
  }, [load]);

  async function openHistory(scheduleId: string) {
    if (openId === scheduleId) {
      setOpenId(null);
      return;
    }
    setOpenId(scheduleId);
    setHistory([]);
    try {
      setHistory(await listScheduleOccurrences(scheduleId, options));
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'That history could not be read from the server.',
      );
    }
  }

  async function act(schedule: WorkflowScheduleRecord, transition: 'pause' | 'resume' | 'cancel') {
    setBusy(schedule.id);
    try {
      const updated = await setScheduleStatus(schedule.id, schedule.revision, transition, options);
      setSchedules((current) =>
        current.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The server refused that change.');
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="v-schedules" data-testid="schedules-page">
      <header className="v-schedules__head">
        <div>
          <h1>Scheduled tasks</h1>
          <p className="v-muted">
            Every schedule this workspace holds, with the next run and what happened last time.
          </p>
        </div>
        <Button onClick={() => void load()} disabled={phase === 'loading'}>
          Refresh
        </Button>
      </header>

      {phase === 'loading' ? (
        <div className="v-schedules__state" data-testid="schedules-loading">
          <Spinner /> <span>Reading schedules…</span>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="v-card v-schedules__state" role="alert">
          <h2>Scheduling is not available here</h2>
          <p className="v-muted">{message}</p>
          <p className="v-muted">
            Schedules run on your application, so the server needs proof of who is asking. This
            deployment identifies a caller by a request header, which is not proof. Nothing is
            scheduled, and nothing will run, until real authentication is connected.
          </p>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      ) : null}

      {phase === 'ready' && schedules.length === 0 ? (
        <div className="v-card v-schedules__state" data-testid="schedules-empty">
          <h2>No schedules yet</h2>
          <p className="v-muted">
            Open a workflow, then use its scheduling section to run it at a set time or on a
            recurring cron rule.
          </p>
        </div>
      ) : null}

      {message !== '' && phase === 'ready' ? (
        <div className="v-card" role="alert">
          <p>{message}</p>
        </div>
      ) : null}

      {schedules.length > 0 ? (
        <ul className="v-schedules__list">
          {schedules.map((schedule) => (
            <li key={schedule.id} className="v-card v-schedules__item" data-testid="schedule-row">
              <div className="v-schedules__row">
                <div className="v-schedules__title">
                  <h2>{schedule.name}</h2>
                  <p className="v-muted">{describeRule(schedule)}</p>
                </div>
                <span className={`v-schedules__status v-schedules__status--${schedule.status}`}>
                  {schedule.status}
                </span>
              </div>
              <dl className="v-schedules__facts">
                <div>
                  <dt>Next run</dt>
                  <dd>{when(schedule.nextRunAt)}</dd>
                </div>
                <div>
                  <dt>Last run</dt>
                  <dd>{when(schedule.lastRunAt)}</dd>
                </div>
                <div>
                  <dt>Pinned revision</dt>
                  <dd>{schedule.workflowRevision}</dd>
                </div>
                <div>
                  <dt>Retries</dt>
                  <dd>
                    {schedule.retry.maxAttempts} attempts,{' '}
                    {Math.round(schedule.retry.backoffMs / 1000)}s backoff
                  </dd>
                </div>
              </dl>
              {schedule.lastError === null ? null : (
                <p className="v-schedules__error" role="note">
                  {schedule.lastError}
                </p>
              )}
              <div className="v-schedules__actions">
                {schedule.status === 'active' ? (
                  <Button
                    onClick={() => void act(schedule, 'pause')}
                    disabled={busy === schedule.id}
                  >
                    Pause
                  </Button>
                ) : null}
                {schedule.status === 'paused' ? (
                  <Button
                    onClick={() => void act(schedule, 'resume')}
                    disabled={busy === schedule.id}
                  >
                    Resume
                  </Button>
                ) : null}
                {schedule.status === 'cancelled' ? null : (
                  <Button
                    onClick={() => void act(schedule, 'cancel')}
                    disabled={busy === schedule.id}
                  >
                    Cancel
                  </Button>
                )}
                <Button onClick={() => void openHistory(schedule.id)}>
                  {openId === schedule.id ? 'Hide history' : 'History'}
                </Button>
              </div>
              {openId === schedule.id ? (
                history.length === 0 ? (
                  <p className="v-muted" data-testid="schedule-history-empty">
                    Nothing has run yet.
                  </p>
                ) : (
                  <ul className="v-schedules__history" data-testid="schedule-history">
                    {history.map((occurrence) => (
                      <li key={occurrence.id}>
                        <span>{when(occurrence.occurrenceAt)}</span>
                        <span
                          className={`v-schedules__status v-schedules__status--${occurrence.status}`}
                        >
                          {occurrence.status}
                        </span>
                        <span className="v-muted">
                          attempt {occurrence.attempt}
                          {occurrence.errorMessage === null ? '' : ` · ${occurrence.errorMessage}`}
                        </span>
                      </li>
                    ))}
                  </ul>
                )
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
