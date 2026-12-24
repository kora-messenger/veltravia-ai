/**
 * Scheduling for one workflow (Step 76).
 *
 * The form is real: it posts a draft the server validates, and it shows the
 * server's refusal verbatim rather than pretending the schedule exists. When the
 * deployment cannot prove who is calling, the whole section says so and the
 * controls are closed, because a schedule that cannot run is not a feature.
 */
import { useCallback, useEffect, useState } from 'react';

import {
  createSchedule,
  listSchedules,
  setScheduleStatus,
  type WorkflowScheduleRecord,
} from '../api/workflows';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import './schedules.css';

export interface WorkflowSchedulesPanelProps {
  readonly workflowId: string;
  readonly workflowRevision: number;
  readonly writesEnabled: boolean;
  readonly fetchImpl?: typeof fetch;
}

type Phase = 'loading' | 'error' | 'ready';

const ZONES = [
  'UTC',
  'Africa/Lagos',
  'Africa/Nairobi',
  'Africa/Johannesburg',
  'Europe/London',
  'Europe/Berlin',
  'America/New_York',
  'America/Los_Angeles',
  'Asia/Dubai',
  'Asia/Kolkata',
  'Asia/Singapore',
];

export function WorkflowSchedulesPanel({
  workflowId,
  workflowRevision,
  writesEnabled,
  fetchImpl,
}: WorkflowSchedulesPanelProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [schedules, setSchedules] = useState<readonly WorkflowScheduleRecord[]>([]);
  const [message, setMessage] = useState('');
  const [name, setName] = useState('Nightly run');
  const [kind, setKind] = useState<'cron' | 'once'>('cron');
  const [expression, setExpression] = useState('0 2 * * *');
  const [onceAt, setOnceAt] = useState('');
  const [timeZone, setTimeZone] = useState('UTC');
  const [saving, setSaving] = useState(false);
  const options = fetchImpl === undefined ? {} : { fetchImpl };

  const load = useCallback(async () => {
    setPhase('loading');
    try {
      setSchedules(await listSchedules({ ...options, workflowId }));
      setMessage('');
      setPhase('ready');
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'Schedules could not be read from the server.',
      );
      setPhase('error');
    }
  }, [fetchImpl, workflowId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit() {
    setSaving(true);
    try {
      const created = await createSchedule(
        workflowId,
        {
          name,
          timeZone,
          rule:
            kind === 'cron'
              ? { kind: 'cron', expression }
              : { kind: 'once', at: new Date(onceAt).toISOString() },
        },
        options,
      );
      setSchedules((current) => [...current, created]);
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The server refused that schedule.');
    } finally {
      setSaving(false);
    }
  }

  async function act(schedule: WorkflowScheduleRecord, transition: 'pause' | 'resume' | 'cancel') {
    try {
      const updated = await setScheduleStatus(schedule.id, schedule.revision, transition, options);
      setSchedules((current) =>
        current.map((entry) => (entry.id === updated.id ? updated : entry)),
      );
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The server refused that change.');
    }
  }

  return (
    <section className="v-card v-schedules__item" data-testid="workflow-schedules">
      <div className="v-schedules__row">
        <div className="v-schedules__title">
          <h2>Scheduled runs</h2>
          <p className="v-muted">
            Run this workflow at a set time, or on a recurring cron rule. It runs revision{' '}
            {workflowRevision}; if the workflow changes, a schedule stops rather than running
            something you did not review.
          </p>
        </div>
      </div>

      {phase === 'loading' ? (
        <div className="v-schedules__state" data-testid="workflow-schedules-loading">
          <Spinner /> <span>Reading schedules…</span>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div role="alert">
          <p>{message}</p>
          <p className="v-muted">
            A schedule runs on your application, so the server needs proof of who is asking. This
            deployment cannot prove it yet, so scheduling is closed here.
          </p>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      ) : null}

      {message !== '' && phase === 'ready' ? (
        <div role="alert">
          <p>{message}</p>
        </div>
      ) : null}

      {phase === 'ready' ? (
        <>
          {schedules.length === 0 ? (
            <p className="v-muted" data-testid="workflow-schedules-empty">
              No schedule for this workflow yet.
            </p>
          ) : (
            <ul className="v-schedules__history">
              {schedules.map((schedule) => (
                <li key={schedule.id} data-testid="workflow-schedule-row">
                  <strong>{schedule.name}</strong>
                  <span className={`v-schedules__status v-schedules__status--${schedule.status}`}>
                    {schedule.status}
                  </span>
                  <span className="v-muted">
                    {schedule.rule.kind === 'cron'
                      ? `${schedule.rule.expression} ${schedule.timeZone}`
                      : `once at ${new Date(schedule.rule.at).toLocaleString()}`}
                    {' · next '}
                    {schedule.nextRunAt === null
                      ? 'not scheduled'
                      : new Date(schedule.nextRunAt).toLocaleString()}
                  </span>
                  <Button
                    onClick={() =>
                      void act(schedule, schedule.status === 'paused' ? 'resume' : 'pause')
                    }
                    disabled={!writesEnabled || schedule.status === 'cancelled'}
                  >
                    {schedule.status === 'paused' ? 'Resume' : 'Pause'}
                  </Button>
                  <Button
                    onClick={() => void act(schedule, 'cancel')}
                    disabled={!writesEnabled || schedule.status === 'cancelled'}
                  >
                    Cancel
                  </Button>
                </li>
              ))}
            </ul>
          )}

          <div className="v-schedules__facts">
            <label>
              <span>Name</span>
              <input
                aria-label="Schedule name"
                value={name}
                maxLength={80}
                disabled={!writesEnabled}
                onChange={(event) => setName(event.target.value)}
              />
            </label>
            <label>
              <span>Frequency</span>
              <select
                aria-label="Schedule frequency"
                value={kind}
                disabled={!writesEnabled}
                onChange={(event) => setKind(event.target.value === 'once' ? 'once' : 'cron')}
              >
                <option value="cron">Recurring (cron)</option>
                <option value="once">One time</option>
              </select>
            </label>
            {kind === 'cron' ? (
              <label>
                <span>Cron expression</span>
                <input
                  aria-label="Cron expression"
                  value={expression}
                  disabled={!writesEnabled}
                  onChange={(event) => setExpression(event.target.value)}
                />
              </label>
            ) : (
              <label>
                <span>Run at</span>
                <input
                  aria-label="Run at"
                  type="datetime-local"
                  value={onceAt}
                  disabled={!writesEnabled}
                  onChange={(event) => setOnceAt(event.target.value)}
                />
              </label>
            )}
            <label>
              <span>Timezone</span>
              <select
                aria-label="Timezone"
                value={timeZone}
                disabled={!writesEnabled}
                onChange={(event) => setTimeZone(event.target.value)}
              >
                {ZONES.map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="v-schedules__actions">
            <Button onClick={() => void submit()} disabled={!writesEnabled || saving}>
              {saving ? 'Scheduling…' : 'Add schedule'}
            </Button>
          </div>
          {writesEnabled ? null : (
            <p className="v-muted" role="note">
              Scheduling is closed in this deployment: the server cannot prove who is asking, so it
              refuses. The form is shown so you can see what it will do once identity is connected.
            </p>
          )}
        </>
      ) : null}
    </section>
  );
}
