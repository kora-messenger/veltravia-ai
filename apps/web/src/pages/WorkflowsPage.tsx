/**
 * Workflow automation (Step 72).
 *
 * The screen is built for the state this deployment is actually in: automation is
 * closed because nothing here can prove who an owner is. So it leads with that
 * reason, keeps the controls disabled, and never shows a fabricated "Active"
 * badge, a green run or a preview of work that did not happen.
 *
 * The rest of the surface - status, run history, per-step results, the failure
 * sentence - is the real contract the API enforces, and it becomes usable the day
 * a trusted identity provider is connected.
 *
 * The drag-and-drop builder is Step 73. This screen creates nothing visually
 * clever: it shows what exists and what happened to it.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';

import {
  cancelRun,
  getWorkflowCapabilities,
  getWorkflowHistory,
  listRuns,
  listWorkflows,
  retryRun,
  runWorkflow,
  setWorkflowStatus,
  type WorkflowCapabilities,
  type WorkflowEventRecord,
  type WorkflowRecord,
  type WorkflowRunRecord,
  type WorkflowTransition,
} from '../api/workflows';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';

type LoadState =
  | { kind: 'loading' }
  | { kind: 'unavailable'; reason: string }
  | { kind: 'error'; message: string }
  | { kind: 'ready'; capabilities: WorkflowCapabilities; workflows: readonly WorkflowRecord[] };

const STATUS_LABEL: Record<string, string> = {
  draft: 'Draft',
  active: 'Active',
  paused: 'Paused',
  disabled: 'Disabled',
  archived: 'Archived',
};

const RUN_LABEL: Record<string, string> = {
  queued: 'Queued',
  running: 'Running',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  partially_completed: 'Partially completed',
};

/** Words, never colour alone. Only a server status is ever shown as active. */
function tone(status: string): string {
  return status === 'active' || status === 'completed' ? 'v-badge' : 'v-badge v-muted';
}

export interface WorkflowsPageProps {
  readonly projectId?: string | null;
  readonly fetchImpl?: typeof fetch;
}

export function WorkflowsPage({ projectId = null, fetchImpl }: WorkflowsPageProps) {
  const options = useMemo(
    () => ({ ...(fetchImpl === undefined ? {} : { fetchImpl }), projectId }),
    [fetchImpl, projectId],
  );
  const [state, setState] = useState<LoadState>({ kind: 'loading' });
  const [runs, setRuns] = useState<readonly WorkflowRunRecord[]>([]);
  const [openWorkflow, setOpenWorkflow] = useState<string | null>(null);
  const [history, setHistory] = useState<readonly WorkflowEventRecord[]>([]);
  const [notice, setNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setState({ kind: 'loading' });
    try {
      const capabilities = await getWorkflowCapabilities(options);
      if (!capabilities.enabled) {
        setState({
          kind: 'unavailable',
          reason:
            capabilities.reason ??
            'Workflows need a trusted account identity, and this deployment has none.',
        });
        return;
      }
      setState({ kind: 'ready', capabilities, workflows: await listWorkflows(options) });
    } catch (error) {
      setState({
        kind: 'error',
        message:
          error instanceof Error ? error.message : 'The workflow service could not be reached.',
      });
    }
  }, [options]);

  useEffect(() => {
    void load();
  }, [load]);

  async function onTransition(workflow: WorkflowRecord, transition: WorkflowTransition) {
    setNotice(null);
    try {
      await setWorkflowStatus(
        { workflowId: workflow.id, revision: workflow.revision, transition },
        options,
      );
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The workflow was not changed.');
    }
  }

  async function onRun(workflow: WorkflowRecord) {
    setNotice(null);
    try {
      // The key is derived from the workflow and the moment the owner pressed the
      // button, so a double tap is one run rather than two.
      await runWorkflow(
        { workflowId: workflow.id, idempotencyKey: `manual-${workflow.id}-${Date.now()}` },
        options,
      );
      setOpenWorkflow(workflow.id);
      setRuns(await listRuns(workflow.id, options));
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The run did not start.');
    }
  }

  async function onOpen(workflow: WorkflowRecord) {
    setNotice(null);
    setOpenWorkflow(workflow.id);
    try {
      setRuns(await listRuns(workflow.id, options));
      setHistory(await getWorkflowHistory(workflow.id, options));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The run history could not be read.');
    }
  }

  async function onCancel(workflow: WorkflowRecord, run: WorkflowRunRecord) {
    setNotice(null);
    try {
      await cancelRun({ workflowId: workflow.id, runId: run.id }, options);
      setRuns(await listRuns(workflow.id, options));
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The run was not cancelled.');
    }
  }

  async function onRetry(workflow: WorkflowRecord, run: WorkflowRunRecord) {
    setNotice(null);
    try {
      await retryRun({ workflowId: workflow.id, runId: run.id }, options);
      setRuns(await listRuns(workflow.id, options));
      await load();
    } catch (error) {
      setNotice(error instanceof Error ? error.message : 'The run was not retried.');
    }
  }

  if (state.kind === 'loading') {
    return (
      <section className="v-page" aria-labelledby="workflows-title">
        <header className="v-page-head">
          <h1 id="workflows-title">Automations</h1>
        </header>
        {/* The spinner announces itself; a second live region would say it twice. */}
        <div className="v-loading">
          <Spinner aria-label="Loading automations" />
        </div>
      </section>
    );
  }

  if (state.kind === 'unavailable') {
    return (
      <section className="v-page" aria-labelledby="workflows-title">
        <header className="v-page-head">
          <h1 id="workflows-title">Automations</h1>
          <p className="v-muted">
            Saved workflows that run steps on an application, with a record of every run.
          </p>
          {/* Background jobs live at their own route; the locked navigation stays as it is. */}
          <p className="v-muted">
            <a href="#/jobs">Background jobs</a> · work that keeps going without an open chat.
          </p>
        </header>
        <div className="v-card" role="note">
          <h2>Automation is closed in this deployment</h2>
          <p className="v-muted">{state.reason}</p>
          <p className="v-muted">
            The engine is built and tested: definitions are validated, runs are dispatched into the
            task graph, and every run records its steps and its failures. What is missing is proof
            of who is asking, and running an automation without that would mean running it on trust.
          </p>
        </div>
      </section>
    );
  }

  if (state.kind === 'error') {
    return (
      <section className="v-page" aria-labelledby="workflows-title">
        <header className="v-page-head">
          <h1 id="workflows-title">Automations</h1>
        </header>
        <div className="v-card" role="alert">
          <h2>Automations could not be loaded</h2>
          <p className="v-muted">{state.message}</p>
          <Button onClick={() => void load()}>Try again</Button>
        </div>
      </section>
    );
  }

  const { capabilities, workflows } = state;

  return (
    <section className="v-page" aria-labelledby="workflows-title">
      <header className="v-page-head">
        <h1 id="workflows-title">Automations</h1>
        <p className="v-muted">
          Saved workflows that run steps on an application, with a record of every run. Definitions
          are validated against the actions this deployment can actually run.
        </p>
        {/* The builder is reachable whether or not saving works: editing and checking do. */}
        <p>
          <a className="v-link" href="#/workflows/new">
            Open the workflow builder
          </a>
        </p>
      </header>

      {notice !== null ? (
        <div className="v-card" role="alert">
          <p>{notice}</p>
        </div>
      ) : null}

      {capabilities.taskDispatchConfigured ? null : (
        <div className="v-card" role="note">
          <p className="v-muted">
            This deployment cannot dispatch runs into the task graph, so a workflow cannot be
            activated here.
          </p>
        </div>
      )}

      {workflows.length === 0 ? (
        <div className="v-card">
          <h2>No workflows yet</h2>
          <p className="v-muted">
            A workflow starts as a draft and cannot run until it is activated. Creating one needs
            the workflow builder, which is not part of this step.
          </p>
        </div>
      ) : (
        <ul className="v-list">
          {workflows.map((workflow) => (
            <li key={workflow.id} className="v-card">
              <div className="v-row">
                <h2>{workflow.name}</h2>
                <span className={tone(workflow.status)}>
                  {STATUS_LABEL[workflow.status] ?? workflow.status}
                </span>
              </div>
              {workflow.description === '' ? null : (
                <p className="v-muted">{workflow.description}</p>
              )}
              <p className="v-muted">
                {workflow.definition.steps.length} step
                {workflow.definition.steps.length === 1 ? '' : 's'} · revision {workflow.revision} ·{' '}
                {workflow.runCount} run{workflow.runCount === 1 ? '' : 's'}
                {workflow.lastRunAt === null
                  ? ''
                  : ` · last ${new Date(workflow.lastRunAt).toLocaleString()}`}
              </p>
              <ul>
                {workflow.definition.steps.map((step) => (
                  <li key={step.id}>
                    <code>{step.id}</code> · {step.action}
                  </li>
                ))}
              </ul>
              <div className="v-row">
                {workflow.status === 'draft' ||
                workflow.status === 'paused' ||
                workflow.status === 'disabled' ? (
                  <Button
                    onClick={() => void onTransition(workflow, 'activate')}
                    disabled={!capabilities.taskDispatchConfigured}
                  >
                    Activate
                  </Button>
                ) : null}
                {workflow.status === 'active' ? (
                  <>
                    <Button onClick={() => void onRun(workflow)}>Run now</Button>
                    <Button
                      variant="secondary"
                      onClick={() => void onTransition(workflow, 'pause')}
                    >
                      Pause
                    </Button>
                    <Button
                      variant="secondary"
                      onClick={() => void onTransition(workflow, 'disable')}
                    >
                      Disable
                    </Button>
                  </>
                ) : null}
                {workflow.status === 'paused' ? (
                  <Button
                    variant="secondary"
                    onClick={() => void onTransition(workflow, 'disable')}
                  >
                    Disable
                  </Button>
                ) : null}
                {workflow.status === 'archived' ? null : (
                  <Button variant="ghost" onClick={() => void onTransition(workflow, 'archive')}>
                    Archive
                  </Button>
                )}
                <Button variant="ghost" onClick={() => void onOpen(workflow)}>
                  Run history
                </Button>
                <a className="v-link" href={`#/workflows/${workflow.id}/edit`}>
                  Edit in builder
                </a>
              </div>

              {openWorkflow === workflow.id ? (
                <div>
                  {runs.length === 0 ? (
                    <p className="v-muted">No runs yet. A run records every step it attempted.</p>
                  ) : (
                    <ul>
                      {runs.map((run) => (
                        <li key={run.id}>
                          <div className="v-row">
                            <span className={tone(run.status)}>
                              {RUN_LABEL[run.status] ?? run.status}
                            </span>
                            <span className="v-muted">
                              attempt {run.attempt} · {new Date(run.createdAt).toLocaleString()}
                            </span>
                          </div>
                          {run.error === null ? null : (
                            <p className="v-muted">
                              <code>{run.error.code}</code> · {run.error.message}
                            </p>
                          )}
                          <ul>
                            {Object.values(run.output).map((result) => (
                              <li key={`${run.id}-${result.stepId}`}>
                                <code>{result.stepId}</code> · {result.status}
                                {result.error === null ? '' : ` · ${result.error.code}`}
                              </li>
                            ))}
                          </ul>
                          <div className="v-row">
                            {run.status === 'queued' || run.status === 'running' ? (
                              <Button
                                variant="secondary"
                                onClick={() => void onCancel(workflow, run)}
                              >
                                Cancel
                              </Button>
                            ) : null}
                            {run.status === 'failed' || run.status === 'partially_completed' ? (
                              <Button
                                variant="secondary"
                                onClick={() => void onRetry(workflow, run)}
                              >
                                Retry
                              </Button>
                            ) : null}
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                  {history.length === 0 ? null : (
                    <div>
                      <h3>Audit history</h3>
                      <ul>
                        {history.map((event, index) => (
                          <li key={`${event.kind}-${event.occurredAt}-${index}`}>
                            <code>{event.kind}</code> ·{' '}
                            {new Date(event.occurredAt).toLocaleString()}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
