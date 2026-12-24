/**
 * Background jobs dashboard (Step 77).
 *
 * Every row is a job the server actually holds, with the stage it reached and the
 * progress it reported. Nothing here invents a percentage: a job that has not declared
 * its stages shows its stage and says so, and a job no worker has claimed says it is
 * queued rather than pretending to be running.
 */
import { useCallback, useEffect, useState } from 'react';

import {
  cancelBackgroundJob,
  fetchBackgroundJobCapabilities,
  fetchBackgroundJobHistory,
  listBackgroundJobs,
  reviewBackgroundJob,
  submitBackgroundJob,
  type BackgroundJob,
  type BackgroundJobCapabilities,
  type BackgroundJobEvent,
} from '../api/background-jobs';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import './background-jobs.css';

export interface BackgroundJobsPageProps {
  readonly fetchImpl?: typeof fetch;
  /** The project a submitted job belongs to. Required to start work. */
  readonly projectId?: string | null;
}

type Phase = 'loading' | 'unavailable' | 'error' | 'ready';

const STATUS_LABEL: Record<BackgroundJob['status'], string> = {
  queued: 'Queued',
  planning: 'Planning',
  assigned: 'Assigned',
  running: 'Running',
  blocked: 'Blocked',
  partially_completed: 'Partly done',
  awaiting_review: 'Awaiting review',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
};

function when(value: string | null): string {
  return value === null ? 'Not yet' : new Date(value).toLocaleString();
}

function progressText(job: BackgroundJob): string {
  const { progress } = job;
  if (progress.percent === null) {
    return progress.stagesTotal === null
      ? `Stage: ${progress.stage} (no stage count reported)`
      : `Stage: ${progress.stage} (${progress.stagesCompleted} of ${progress.stagesTotal})`;
  }
  return `Stage: ${progress.stage} (${progress.percent}%)`;
}

export function BackgroundJobsPage({ fetchImpl, projectId = null }: BackgroundJobsPageProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [capabilities, setCapabilities] = useState<BackgroundJobCapabilities | null>(null);
  const [jobs, setJobs] = useState<readonly BackgroundJob[]>([]);
  const [message, setMessage] = useState('');
  const [openId, setOpenId] = useState<string | null>(null);
  const [history, setHistory] = useState<readonly BackgroundJobEvent[]>([]);
  const [title, setTitle] = useState('');
  const [instruction, setInstruction] = useState('');
  const [busy, setBusy] = useState<string | null>(null);
  const options = fetchImpl === undefined ? {} : { fetchImpl };

  const load = useCallback(async () => {
    setPhase('loading');
    try {
      const state = await fetchBackgroundJobCapabilities(options);
      setCapabilities(state);
      if (!state.enabled) {
        setPhase('unavailable');
        return;
      }
      setJobs(await listBackgroundJobs(options));
      setMessage('');
      setPhase('ready');
    } catch (error) {
      setMessage(
        error instanceof Error ? error.message : 'The background job list could not be read.',
      );
      setPhase('error');
    }
  }, [fetchImpl]);

  useEffect(() => {
    void load();
  }, [load]);

  async function submit() {
    if (projectId === null) {
      setMessage('Choose a project before starting background work.');
      return;
    }
    setBusy('submit');
    try {
      const created = await submitBackgroundJob({ projectId, title, instruction }, options);
      setJobs((current) => [created, ...current]);
      setTitle('');
      setInstruction('');
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The server refused that job.');
    } finally {
      setBusy(null);
    }
  }

  async function act(job: BackgroundJob, action: 'cancel' | 'accept' | 'reject') {
    setBusy(job.id);
    try {
      const updated =
        action === 'cancel'
          ? await cancelBackgroundJob(job.id, options)
          : await reviewBackgroundJob(job.id, action === 'accept' ? 'accept' : 'reject', options);
      setJobs((current) => current.map((entry) => (entry.id === updated.id ? updated : entry)));
      setMessage('');
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'The server refused that change.');
    } finally {
      setBusy(null);
    }
  }

  async function openHistory(jobId: string) {
    if (openId === jobId) {
      setOpenId(null);
      return;
    }
    setOpenId(jobId);
    setHistory([]);
    try {
      setHistory(await fetchBackgroundJobHistory(jobId, options));
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'That history could not be read.');
    }
  }

  return (
    <section className="v-bgjobs" data-testid="background-jobs-page">
      <header className="v-bgjobs__head">
        <div>
          <h1>Background jobs</h1>
          <p className="v-muted">
            Work that keeps going without an open chat. Every job records the stage it reached, what
            it cost and what it produced.
          </p>
        </div>
        <Button onClick={() => void load()} disabled={phase === 'loading'}>
          Refresh
        </Button>
      </header>

      {phase === 'loading' ? (
        <div className="v-bgjobs__state" data-testid="background-jobs-loading">
          <Spinner /> <span>Reading background jobs…</span>
        </div>
      ) : null}

      {phase === 'unavailable' ? (
        <div
          className="v-card v-bgjobs__state"
          role="alert"
          data-testid="background-jobs-unavailable"
        >
          <h2>Background execution is closed in this deployment</h2>
          <p className="v-muted">{capabilities?.reason}</p>
          <p className="v-muted">
            The engine is built and tested: jobs are stored durably, claimed with leases, retried
            within a bound, and cancelled when you ask. What is missing is proof of who is asking,
            and running work on your behalf without that would mean running it on trust.
          </p>
        </div>
      ) : null}

      {phase === 'error' ? (
        <div className="v-card v-bgjobs__state" role="alert" data-testid="background-jobs-error">
          <h2>The job list could not be read</h2>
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
          <form
            className="v-card v-bgjobs__form"
            onSubmit={(event) => {
              event.preventDefault();
              void submit();
            }}
          >
            <h2>Start a job</h2>
            <label>
              <span>Title</span>
              <input
                aria-label="Job title"
                value={title}
                maxLength={capabilities?.limits.titleMaxLength ?? 120}
                onChange={(event) => setTitle(event.target.value)}
              />
            </label>
            <label>
              <span>What should the agent do?</span>
              <textarea
                aria-label="Job instruction"
                value={instruction}
                rows={4}
                maxLength={capabilities?.limits.instructionMaxLength ?? 8000}
                onChange={(event) => setInstruction(event.target.value)}
              />
            </label>
            <div className="v-bgjobs__actions">
              <Button
                type="submit"
                disabled={busy === 'submit' || title.trim() === '' || instruction.trim() === ''}
              >
                {busy === 'submit' ? 'Starting…' : 'Start job'}
              </Button>
              {projectId === null ? (
                <span className="v-muted">Open this from a project to start work.</span>
              ) : null}
            </div>
          </form>

          {jobs.length === 0 ? (
            <div className="v-card v-bgjobs__state" data-testid="background-jobs-empty">
              <h2>No background jobs yet</h2>
              <p className="v-muted">
                A job you start appears here with its stage, its progress and its result, and keeps
                running when you close the chat.
              </p>
            </div>
          ) : (
            <ul className="v-bgjobs__list">
              {jobs.map((job) => (
                <li key={job.id} className="v-card v-bgjobs__item" data-testid="background-job-row">
                  <div className="v-bgjobs__row">
                    <div className="v-bgjobs__title">
                      <h2>{job.title}</h2>
                      <p className="v-muted">{job.instruction}</p>
                    </div>
                    <span className={`v-bgjobs__status v-bgjobs__status--${job.status}`}>
                      {STATUS_LABEL[job.status]}
                    </span>
                  </div>

                  <dl className="v-bgjobs__facts">
                    <div>
                      <dt>Stage</dt>
                      <dd data-testid="background-job-progress">{progressText(job)}</dd>
                    </div>
                    <div>
                      <dt>Attempts</dt>
                      <dd>
                        {job.attempts} of {job.maxAttempts}
                      </dd>
                    </div>
                    <div>
                      <dt>Started</dt>
                      <dd>{when(job.startedAt)}</dd>
                    </div>
                    <div>
                      <dt>Last update</dt>
                      <dd>{when(job.updatedAt)}</dd>
                    </div>
                    <div>
                      <dt>Credits</dt>
                      <dd>
                        {job.usage.settledCredits === null
                          ? job.usage.reservedCredits === null
                            ? 'None held'
                            : `${job.usage.reservedCredits} held`
                          : `${job.usage.settledCredits} settled`}
                      </dd>
                    </div>
                  </dl>

                  {job.progress.note === null ? null : (
                    <p className="v-muted">Latest: {job.progress.note}</p>
                  )}

                  {job.blockedReason === null ? null : (
                    <p className="v-bgjobs__blocked" role="note">
                      Blocked:{' '}
                      {job.blockedReason === 'approval'
                        ? 'waiting for your approval'
                        : job.blockedReason}
                      {job.blockedDetail === null ? '' : ` · ${job.blockedDetail}`}
                    </p>
                  )}

                  {job.errorMessage === null ? null : (
                    <p className="v-bgjobs__error" role="note">
                      {job.errorCode}: {job.errorMessage}
                    </p>
                  )}

                  {job.result === null ? null : (
                    <div className="v-bgjobs__result">
                      <h3>Result</h3>
                      <p>{job.result.summary}</p>
                      {job.result.deliverables.length === 0 ? null : (
                        <ul>
                          {job.result.deliverables.map((entry) => (
                            <li key={entry}>{entry}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  )}

                  <div className="v-bgjobs__actions">
                    {job.status === 'completed' || job.status === 'cancelled' ? null : (
                      <Button onClick={() => void act(job, 'cancel')} disabled={busy === job.id}>
                        Cancel
                      </Button>
                    )}
                    {job.status === 'awaiting_review' ? (
                      <>
                        <Button onClick={() => void act(job, 'accept')} disabled={busy === job.id}>
                          Accept
                        </Button>
                        <Button onClick={() => void act(job, 'reject')} disabled={busy === job.id}>
                          Reject
                        </Button>
                      </>
                    ) : null}
                    <Button onClick={() => void openHistory(job.id)}>
                      {openId === job.id ? 'Hide history' : 'History'}
                    </Button>
                  </div>

                  {openId === job.id ? (
                    history.length === 0 ? (
                      <p className="v-muted">Nothing recorded yet.</p>
                    ) : (
                      <ul className="v-bgjobs__history" data-testid="background-job-history">
                        {history.map((event) => (
                          <li key={event.id}>
                            <span>{when(event.occurredAt)}</span>
                            <strong>{event.kind}</strong>
                            <span className="v-muted">
                              {event.status} · {event.stage}
                            </span>
                          </li>
                        ))}
                      </ul>
                    )
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </>
      ) : null}
    </section>
  );
}
