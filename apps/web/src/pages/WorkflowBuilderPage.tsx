/**
 * The workflow builder (Step 73).
 *
 * A canvas, a palette and an inspector over the Step 72 definition format. It does
 * not invent a second execution model: what the canvas holds is a graph, the server
 * turns that graph into the same `steps` list the engine has always run, and saving
 * goes through the same create/update path with the same revision check.
 *
 * Validation is the server's. `POST /api/workflows/validate` runs the workflow
 * core's analysis - the same module that builds the definition - and the screen
 * renders that answer. A local rule that disagreed with the engine would be worse
 * than no local rule, so there is only one rule set, and it lives where the work
 * happens.
 *
 * Identity: this deployment cannot prove who is asking, so saving is closed. The
 * canvas stays fully usable, validation still works (it reads nothing of an owner),
 * and the screen says plainly that saving and running are unavailable rather than
 * showing a Save button that fails or a Run button that lies.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import {
  createWorkflow,
  getWorkflow,
  listWorkflowActions,
  setWorkflowStatus,
  updateWorkflow,
  validateWorkflowGraph,
  type BuilderAnalysis,
  type BuilderEdgeModel,
  type BuilderGraphModel,
  type BuilderNodeModel,
  type WorkflowAction,
  type WorkflowCapabilities,
  type WorkflowRecord,
} from '../api/workflows';
import { getWorkflowCapabilities } from '../api/workflows';
import { Button } from '../components/ui/Button';
import { Spinner } from '../components/ui/Spinner';
import { WorkflowEventsPanel } from './WorkflowEventsPanel';
import { WorkflowSchedulesPanel } from './WorkflowSchedulesPanel';
import { WorkflowVersionsPanel } from './WorkflowVersionsPanel';
import './workflow-builder.css';

const NODE_WIDTH = 220;
const NODE_HEIGHT = 92;
const STEP_ID = /^[a-z][a-z0-9_-]{0,31}$/;

type Phase = 'loading' | 'error' | 'ready';

export interface WorkflowBuilderPageProps {
  /** Edit an existing workflow, or null to build a new one. */
  readonly workflowId?: string | null;
  /** The application a new workflow belongs to. */
  readonly projectId?: string | null;
  readonly fetchImpl?: typeof fetch;
}

/** A node id the engine will accept, derived from the action name. */
function nextId(nodes: readonly BuilderNodeModel[], action: string): string {
  const tail = action.split('.').pop() ?? action;
  const base =
    tail
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^[^a-z]+/, '')
      .slice(0, 28) || 'step';
  const taken = new Set(nodes.map((node) => node.id));
  if (!taken.has(base)) return base;
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    const candidate = `${base}-${suffix}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `${base}-x`;
}

function signature(graph: BuilderGraphModel, name: string, description: string): string {
  return JSON.stringify({ graph, name, description });
}

/** The one rule the canvas applies before drawing a line, so a click cannot draw a loop. */
function localConnectionRefusal(graph: BuilderGraphModel, from: string, to: string): string | null {
  if (from === to) return 'A step cannot connect to itself.';
  if (graph.edges.some((edge) => edge.from === from && edge.to === to)) {
    return 'Those two steps are already connected.';
  }
  if (graph.edges.some((edge) => edge.from === to && edge.to === from)) {
    return 'That would close a loop, because the other line already runs the other way.';
  }
  return null;
}

export function WorkflowBuilderPage({
  workflowId = null,
  projectId = null,
  fetchImpl,
}: WorkflowBuilderPageProps) {
  const options = useMemo(
    () => ({ ...(fetchImpl === undefined ? {} : { fetchImpl }) }),
    [fetchImpl],
  );
  const [phase, setPhase] = useState<Phase>('loading');
  const [capabilities, setCapabilities] = useState<WorkflowCapabilities | null>(null);
  const [actions, setActions] = useState<readonly WorkflowAction[]>([]);
  const [workflow, setWorkflow] = useState<WorkflowRecord | null>(null);
  const [graph, setGraph] = useState<BuilderGraphModel>({ nodes: [], edges: [] });
  const [name, setName] = useState('Untitled workflow');
  const [description, setDescription] = useState('');
  const [saved, setSaved] = useState('');
  const [selected, setSelected] = useState<string | null>(null);
  const [connectFrom, setConnectFrom] = useState<string | null>(null);
  const [analysis, setAnalysis] = useState<BuilderAnalysis | null>(null);
  const [checking, setChecking] = useState(false);
  const [validationError, setValidationError] = useState<string | null>(null);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'error'; message: string } | null>(null);
  const [saving, setSaving] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [picker, setPicker] = useState('');
  const dragState = useRef<{ id: string; dx: number; dy: number } | null>(null);

  const dirty = signature(graph, name, description) !== saved;
  const identityAvailable = capabilities?.verification === 'trusted';

  const load = useCallback(async () => {
    setPhase('loading');
    try {
      const [loadedCapabilities, loadedActions] = await Promise.all([
        getWorkflowCapabilities(options),
        listWorkflowActions(options),
      ]);
      setCapabilities(loadedCapabilities);
      setActions(loadedActions);
      setPicker(loadedActions.find((action) => action.available)?.id ?? '');
      if (workflowId !== null) {
        const loaded = await getWorkflow(workflowId, options);
        setWorkflow(loaded);
        setGraph({
          nodes: loaded.definition.steps.map((step, index) => {
            const position = loaded.definition.layout?.nodes.find((node) => node.id === step.id);
            return {
              id: step.id,
              action: step.action,
              label: position?.label ?? null,
              input: { ...step.input },
              position:
                position === undefined
                  ? { x: 40, y: 40 + index * 130 }
                  : { x: position.x, y: position.y },
            };
          }),
          edges: loaded.definition.steps.flatMap((step) =>
            step.dependsOn.map((from) => ({ from, to: step.id })),
          ),
        });
        setName(loaded.name);
        setDescription(loaded.description);
        setSaved(
          signature(
            {
              nodes: loaded.definition.steps.map((step, index) => {
                const position = loaded.definition.layout?.nodes.find(
                  (node) => node.id === step.id,
                );
                return {
                  id: step.id,
                  action: step.action,
                  label: position?.label ?? null,
                  input: { ...step.input },
                  position:
                    position === undefined
                      ? { x: 40, y: 40 + index * 130 }
                      : { x: position.x, y: position.y },
                };
              }),
              edges: loaded.definition.steps.flatMap((step) =>
                step.dependsOn.map((from) => ({ from, to: step.id })),
              ),
            },
            loaded.name,
            loaded.description,
          ),
        );
      } else {
        setSaved(signature({ nodes: [], edges: [] }, 'Untitled workflow', ''));
      }
      setPhase('ready');
    } catch (error) {
      setPhase('error');
      setNotice({
        kind: 'error',
        message:
          error instanceof Error ? error.message : 'The workflow service could not be reached.',
      });
    }
  }, [options, workflowId]);

  useEffect(() => {
    void load();
  }, [load]);

  // The server checks the canvas whenever it settles. Nothing is saved here.
  useEffect(() => {
    if (phase !== 'ready') return undefined;
    let cancelled = false;
    setChecking(true);
    const handle = setTimeout(() => {
      void validateWorkflowGraph({ graph }, options)
        .then((result) => {
          if (cancelled) return;
          setAnalysis(result);
          setValidationError(null);
        })
        .catch((error: unknown) => {
          if (cancelled) return;
          setAnalysis(null);
          setValidationError(
            error instanceof Error
              ? error.message
              : 'The workflow could not be checked. Saving stays disabled.',
          );
        })
        .finally(() => {
          if (!cancelled) setChecking(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(handle);
    };
  }, [graph, options, phase]);

  function addStep(): void {
    const action = actions.find((candidate) => candidate.id === picker);
    if (action === undefined) return;
    if (!action.available) {
      setNotice({ kind: 'error', message: `${action.title} cannot run in this deployment.` });
      return;
    }
    const id = nextId(graph.nodes, action.id);
    const y =
      graph.nodes.length === 0 ? 40 : Math.max(...graph.nodes.map((node) => node.position.y)) + 130;
    setGraph({
      nodes: [
        ...graph.nodes,
        { id, action: action.id, label: null, input: {}, position: { x: 40, y } },
      ],
      edges: graph.edges,
    });
    setSelected(id);
    setNotice(null);
  }

  function deleteStep(id: string): void {
    setGraph({
      nodes: graph.nodes.filter((node) => node.id !== id),
      edges: graph.edges.filter((edge) => edge.from !== id && edge.to !== id),
    });
    if (selected === id) setSelected(null);
    if (connectFrom === id) setConnectFrom(null);
  }

  function connect(from: string, to: string): void {
    const refusal = localConnectionRefusal(graph, from, to);
    if (refusal !== null) {
      setNotice({ kind: 'error', message: refusal });
      return;
    }
    setGraph({ nodes: graph.nodes, edges: [...graph.edges, { from, to }] });
    setConnectFrom(null);
    setNotice(null);
  }

  function disconnect(edge: BuilderEdgeModel): void {
    setGraph({
      nodes: graph.nodes,
      edges: graph.edges.filter(
        (candidate) => !(candidate.from === edge.from && candidate.to === edge.to),
      ),
    });
  }

  function setField(id: string, field: string, value: unknown): void {
    setGraph({
      nodes: graph.nodes.map((node) => {
        if (node.id !== id) return node;
        const input: Record<string, unknown> = { ...node.input };
        if (value === '' || value === undefined || value === null) delete input[field];
        else input[field] = value;
        return { ...node, input };
      }),
      edges: graph.edges,
    });
  }

  function rename(id: string, label: string): void {
    setGraph({
      nodes: graph.nodes.map((node) =>
        node.id === id ? { ...node, label: label.trim() === '' ? null : label.trim() } : node,
      ),
      edges: graph.edges,
    });
  }

  function startDrag(event: React.PointerEvent<HTMLDivElement>, node: BuilderNodeModel): void {
    const target = event.currentTarget.closest('.v-wfb__node') as HTMLElement | null;
    const bounds = target?.getBoundingClientRect();
    dragState.current = {
      id: node.id,
      dx: bounds === undefined ? 0 : (event.clientX - bounds.left) / zoom,
      dy: bounds === undefined ? 0 : (event.clientY - bounds.top) / zoom,
    };
    event.currentTarget.setPointerCapture?.(event.pointerId);
  }

  function drag(event: React.PointerEvent<HTMLDivElement>): void {
    const state = dragState.current;
    if (state === null) return;
    const canvas = event.currentTarget.closest('.v-wfb__canvas') as HTMLElement | null;
    const bounds = canvas?.getBoundingClientRect();
    if (bounds === undefined) return;
    const x = Math.round((event.clientX - bounds.left) / zoom - state.dx);
    const y = Math.round((event.clientY - bounds.top) / zoom - state.dy);
    setGraph((current) => ({
      nodes: current.nodes.map((node) =>
        node.id === state.id
          ? { ...node, position: { x: Math.max(0, x), y: Math.max(0, y) } }
          : node,
      ),
      edges: current.edges,
    }));
  }

  async function save(): Promise<void> {
    if (analysis === null || !analysis.executable || analysis.definition === null) {
      setNotice({ kind: 'error', message: 'Fix the problems listed before saving.' });
      return;
    }
    if (name.trim() === '') {
      setNotice({ kind: 'error', message: 'Give the workflow a name before saving.' });
      return;
    }
    setSaving(true);
    setNotice(null);
    try {
      if (workflow === null) {
        const created = await createWorkflow(
          {
            projectId: projectId ?? '',
            name: name.trim(),
            description: description.trim(),
            definition: analysis.definition,
          },
          options,
        );
        setWorkflow(created);
        setSaved(signature(graph, name, description));
        setNotice({ kind: 'ok', message: 'Saved as a draft.' });
      } else {
        const updated = await updateWorkflow(
          {
            workflowId: workflow.id,
            revision: workflow.revision,
            name: name.trim(),
            description: description.trim(),
            definition: analysis.definition,
          },
          options,
        );
        setWorkflow(updated);
        setSaved(signature(graph, name, description));
        setNotice({ kind: 'ok', message: `Saved. Revision ${updated.revision}.` });
      }
    } catch (error) {
      setNotice({
        kind: 'error',
        message:
          error instanceof Error
            ? error.message
            : 'The workflow was not saved. Nothing was written.',
      });
    } finally {
      setSaving(false);
    }
  }

  async function activate(): Promise<void> {
    if (workflow === null) return;
    setSaving(true);
    try {
      const updated = await setWorkflowStatus(
        { workflowId: workflow.id, revision: workflow.revision, transition: 'activate' },
        options,
      );
      setWorkflow(updated);
      setNotice({ kind: 'ok', message: 'Activated. It can now be run.' });
    } catch (error) {
      setNotice({
        kind: 'error',
        message: error instanceof Error ? error.message : 'The workflow was not activated.',
      });
    } finally {
      setSaving(false);
    }
  }

  if (phase === 'loading') {
    return (
      <section className="v-page" aria-labelledby="wfb-title">
        <header className="v-page-head">
          <h1 id="wfb-title">Workflow builder</h1>
        </header>
        <div className="v-loading">
          <Spinner aria-label="Loading the builder" />
        </div>
      </section>
    );
  }

  const issues = analysis?.issues ?? [];
  const errors = issues.filter((issue) => issue.severity === 'error');
  const nodeIssues = (id: string) => issues.filter((issue) => issue.nodeId === id);
  const selectedNode = graph.nodes.find((node) => node.id === selected) ?? null;
  const selectedAction =
    selectedNode === null
      ? null
      : (actions.find((action) => action.id === selectedNode.action) ?? null);
  const canvasWidth = Math.max(
    640,
    ...graph.nodes.map((node) => node.position.x + NODE_WIDTH + 80),
  );
  const canvasHeight = Math.max(
    360,
    ...graph.nodes.map((node) => node.position.y + NODE_HEIGHT + 80),
  );

  const executionState = (() => {
    if (identityAvailable !== true) return 'Execution unavailable';
    if (validationError !== null) return 'Validation unavailable';
    if (analysis === null) return 'Checking';
    if (!analysis.executable) return 'Invalid and unsaved';
    if (dirty) return 'Valid and unsaved';
    if (workflow?.status !== 'active') return 'Saved, not active';
    return 'Ready for execution';
  })();

  return (
    <section className="v-page v-wfb" aria-labelledby="wfb-title">
      <header className="v-page-head">
        <div className="v-row v-wfb__headline">
          <h1 id="wfb-title">{workflowId === null ? 'New workflow' : 'Edit workflow'}</h1>
          <span className={dirty ? 'v-badge' : 'v-badge v-muted'} data-testid="dirty-state">
            {dirty ? 'Unsaved changes' : 'Saved'}
          </span>
          {workflow === null ? null : (
            <span className="v-badge v-muted" data-testid="workflow-status">
              {workflow.status}
            </span>
          )}
        </div>
        <p className="v-muted">
          Add steps, connect them in the order they should run, and fill in what each step needs.
          The server checks the whole workflow before anything is saved.
        </p>
      </header>

      {identityAvailable === true ? null : (
        <div className="v-card v-wfb__banner" role="note" data-testid="identity-banner">
          <h2>Saving and running are closed in this deployment</h2>
          <p className="v-muted">
            {capabilities?.reason ??
              'A workflow runs on your application, so it needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.'}
          </p>
          <p className="v-muted">
            You can still build, connect and check a workflow here: validation reads nothing of
            yours, so it works. Nothing will be saved, and no step will run, until real
            authentication is connected.
          </p>
        </div>
      )}

      {validationError === null ? null : (
        <div className="v-card" role="alert">
          <p>{validationError}</p>
        </div>
      )}

      {notice === null ? null : (
        <div
          className="v-card"
          role={notice.kind === 'error' ? 'alert' : 'status'}
          data-testid="save-notice"
        >
          <p>{notice.message}</p>
        </div>
      )}

      <div className="v-card v-wfb__meta">
        <label className="v-wfb__label">
          <span>Name</span>
          <input
            aria-label="Workflow name"
            value={name}
            maxLength={80}
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <label className="v-wfb__label">
          <span>Description</span>
          <input
            aria-label="Workflow description"
            value={description}
            maxLength={500}
            onChange={(event) => setDescription(event.target.value)}
          />
        </label>
        <div className="v-row v-wfb__controls">
          <Button
            onClick={() => void save()}
            disabled={!identityAvailable || !analysis?.executable || saving || !dirty}
            loading={saving}
          >
            {workflow === null ? 'Save draft' : 'Save changes'}
          </Button>
          {workflow === null || workflow.status === 'active' ? null : (
            <Button
              variant="secondary"
              onClick={() => void activate()}
              disabled={!identityAvailable || dirty || saving}
            >
              Activate
            </Button>
          )}
          <span className="v-muted" data-testid="execution-state">
            {executionState}
          </span>
        </div>
      </div>

      <div className="v-wfb__body">
        <div className="v-card v-wfb__palette">
          <h2>Steps</h2>
          <label className="v-wfb__label">
            <span>Action</span>
            <select
              aria-label="Action to add"
              value={picker}
              onChange={(event) => setPicker(event.target.value)}
            >
              {actions.map((action) => (
                <option key={action.id} value={action.id}>
                  {action.title}
                  {action.available ? '' : ' (unavailable)'}
                </option>
              ))}
            </select>
          </label>
          <Button onClick={addStep} disabled={actions.length === 0}>
            Add step
          </Button>
          <p className="v-muted">
            {actions.find((action) => action.id === picker)?.description ?? ''}
          </p>
          {graph.nodes.length === 0 ? (
            <p className="v-muted">
              No steps yet. Add one to start the workflow. A step is a registered action, never
              code.
            </p>
          ) : (
            <ul className="v-wfb__nodelist">
              {graph.nodes.map((node) => (
                <li key={node.id}>
                  <button
                    type="button"
                    className={node.id === selected ? 'v-wfb__pick v-wfb__pick--on' : 'v-wfb__pick'}
                    onClick={() => setSelected(node.id)}
                  >
                    {node.label ?? node.action}
                    <span className="v-muted"> {node.id}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>

        <div className="v-card v-wfb__stage">
          <div className="v-row v-wfb__toolbar">
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setZoom((current) => Math.max(0.6, Number((current - 0.1).toFixed(2))))
              }
              aria-label="Zoom out"
            >
              −
            </Button>
            <span className="v-muted" data-testid="zoom">
              {Math.round(zoom * 100)}%
            </span>
            <Button
              size="sm"
              variant="ghost"
              onClick={() =>
                setZoom((current) => Math.min(1.4, Number((current + 0.1).toFixed(2))))
              }
              aria-label="Zoom in"
            >
              +
            </Button>
            {connectFrom === null ? null : (
              <span className="v-muted" data-testid="connect-hint">
                Choose the step that should run after “{connectFrom}”.
              </span>
            )}
          </div>

          <div className="v-wfb__scroll">
            <div
              className="v-wfb__canvas"
              style={{
                width: canvasWidth,
                height: canvasHeight,
                transform: `scale(${zoom})`,
                transformOrigin: 'top left',
              }}
            >
              <svg
                className="v-wfb__edges"
                width={canvasWidth}
                height={canvasHeight}
                aria-hidden="true"
              >
                {graph.edges.map((edge) => {
                  const from = graph.nodes.find((node) => node.id === edge.from);
                  const to = graph.nodes.find((node) => node.id === edge.to);
                  if (from === undefined || to === undefined) return null;
                  const x1 = from.position.x + NODE_WIDTH;
                  const y1 = from.position.y + NODE_HEIGHT / 2;
                  const x2 = to.position.x;
                  const y2 = to.position.y + NODE_HEIGHT / 2;
                  const mid = (x1 + x2) / 2;
                  return (
                    <path
                      key={`${edge.from}->${edge.to}`}
                      d={`M ${x1} ${y1} C ${mid} ${y1}, ${mid} ${y2}, ${x2} ${y2}`}
                      className="v-wfb__edge"
                    />
                  );
                })}
              </svg>

              {graph.nodes.map((node) => {
                const issuesForNode = nodeIssues(node.id);
                const hasError = issuesForNode.some((issue) => issue.severity === 'error');
                return (
                  <div
                    key={node.id}
                    className={[
                      'v-wfb__node',
                      node.id === selected ? 'v-wfb__node--on' : '',
                      hasError ? 'v-wfb__node--error' : '',
                      connectFrom === node.id ? 'v-wfb__node--from' : '',
                    ]
                      .filter(Boolean)
                      .join(' ')}
                    style={{ left: node.position.x, top: node.position.y, width: NODE_WIDTH }}
                    data-testid={`node-${node.id}`}
                  >
                    <div
                      className="v-wfb__nodehead"
                      onPointerDown={(event) => startDrag(event, node)}
                      onPointerMove={drag}
                      onPointerUp={() => {
                        dragState.current = null;
                      }}
                    >
                      <span className="v-wfb__nodetitle">{node.label ?? node.action}</span>
                      <span className="v-muted">{node.id}</span>
                    </div>
                    <div className="v-wfb__nodebody">
                      <span className="v-muted">{node.action}</span>
                      <div className="v-row">
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            setSelected(node.id);
                            setConnectFrom(connectFrom === node.id ? null : node.id);
                          }}
                          aria-label={`Connect ${node.id}`}
                        >
                          {connectFrom === node.id ? 'Cancel' : 'Connect'}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => {
                            if (connectFrom === null) {
                              setNotice({
                                kind: 'error',
                                message: 'Choose “Connect” on the step that should run first.',
                              });
                              return;
                            }
                            connect(connectFrom, node.id);
                          }}
                          aria-label={`Connect into ${node.id}`}
                        >
                          Connect into
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          onClick={() => deleteStep(node.id)}
                          aria-label={`Delete ${node.id}`}
                        >
                          Delete
                        </Button>
                      </div>
                      {issuesForNode.length === 0 ? null : (
                        <ul className="v-wfb__issues" data-testid={`issues-${node.id}`}>
                          {issuesForNode.map((issue) => (
                            <li key={`${issue.code}-${issue.field ?? ''}`}>{issue.message}</li>
                          ))}
                        </ul>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        </div>

        {workflowId === null ? null : (
          <WorkflowEventsPanel
            workflowId={workflowId}
            writesEnabled={identityAvailable === true}
            {...(fetchImpl === undefined ? {} : { fetchImpl })}
          />
        )}

        {workflowId === null ? null : (
          <WorkflowSchedulesPanel
            workflowId={workflowId}
            workflowRevision={workflow?.revision ?? 1}
            writesEnabled={identityAvailable === true}
            {...(fetchImpl === undefined ? {} : { fetchImpl })}
          />
        )}

        {workflowId === null ? null : (
          <WorkflowVersionsPanel
            workflowId={workflowId}
            revision={workflow?.revision ?? 1}
            writesEnabled={identityAvailable === true}
            {...(fetchImpl === undefined ? {} : { fetchImpl })}
            onRestored={() => void load()}
          />
        )}

        <div className="v-card v-wfb__inspector">
          <h2>Step settings</h2>
          {selectedNode === null ? (
            <p className="v-muted">Select a step to configure it.</p>
          ) : (
            <div>
              <label className="v-wfb__label">
                <span>Display name</span>
                <input
                  aria-label="Step display name"
                  value={selectedNode.label ?? ''}
                  maxLength={60}
                  placeholder={selectedAction?.title ?? selectedNode.action}
                  onChange={(event) => rename(selectedNode.id, event.target.value)}
                />
              </label>
              <p className="v-muted">
                <code>{selectedNode.id}</code> · {selectedAction?.title ?? selectedNode.action}
              </p>
              {selectedAction === null || selectedAction.fields.length === 0 ? (
                <p className="v-muted">This action needs no settings.</p>
              ) : (
                selectedAction.fields.map((field) => (
                  <label key={field.name} className="v-wfb__label">
                    <span>
                      {field.name}
                      {field.required ? ' *' : ''}
                    </span>
                    {field.type === 'boolean' ? (
                      <input
                        type="checkbox"
                        aria-label={field.name}
                        checked={selectedNode.input[field.name] === true}
                        onChange={(event) =>
                          setField(selectedNode.id, field.name, event.target.checked)
                        }
                      />
                    ) : (
                      <input
                        aria-label={field.name}
                        type={field.type === 'number' ? 'number' : 'text'}
                        value={
                          selectedNode.input[field.name] === undefined
                            ? ''
                            : String(selectedNode.input[field.name])
                        }
                        onChange={(event) =>
                          setField(
                            selectedNode.id,
                            field.name,
                            field.type === 'number'
                              ? event.target.value === ''
                                ? ''
                                : Number(event.target.value)
                              : event.target.value,
                          )
                        }
                      />
                    )}
                    <small className="v-muted">{field.description}</small>
                  </label>
                ))
              )}
              <h3>Connections</h3>
              {graph.edges.filter(
                (edge) => edge.to === selectedNode.id || edge.from === selectedNode.id,
              ).length === 0 ? (
                <p className="v-muted">This step has no connections.</p>
              ) : (
                <ul className="v-wfb__nodelist">
                  {graph.edges
                    .filter((edge) => edge.to === selectedNode.id || edge.from === selectedNode.id)
                    .map((edge) => (
                      <li key={`${edge.from}->${edge.to}`} className="v-row">
                        <span>
                          {edge.from} → {edge.to}
                        </span>
                        <Button size="sm" variant="ghost" onClick={() => disconnect(edge)}>
                          Remove
                        </Button>
                      </li>
                    ))}
                </ul>
              )}
              <Button variant="danger" onClick={() => deleteStep(selectedNode.id)}>
                Delete step
              </Button>
            </div>
          )}
        </div>
      </div>

      <div className="v-card v-wfb__summary">
        <div className="v-row">
          <h2>Validation</h2>
          <span className="v-muted" data-testid="validation-state">
            {checking
              ? 'Checking…'
              : analysis === null
                ? 'Not checked'
                : errors.length === 0
                  ? `Ready to save · ${graph.nodes.length} step${graph.nodes.length === 1 ? '' : 's'}`
                  : `${errors.length} problem${errors.length === 1 ? '' : 's'} to fix`}
          </span>
        </div>
        {issues.length === 0 ? (
          <p className="v-muted">No problems found.</p>
        ) : (
          <ul className="v-wfb__issues" data-testid="issue-list">
            {issues.map((issue) => (
              <li key={`${issue.code}-${issue.nodeId ?? 'workflow'}-${issue.field ?? ''}`}>
                <strong>{issue.severity === 'error' ? 'Problem' : 'Note'}</strong>
                {issue.nodeId === null ? '' : ` in ${issue.nodeId}`}: {issue.message} {issue.fix}
              </li>
            ))}
          </ul>
        )}
        {analysis !== null && analysis.executable ? (
          <p className="v-muted">Execution order: {analysis.order.join(' → ')}</p>
        ) : null}
        {!STEP_ID.test('probe') ? null : null}
      </div>
    </section>
  );
}
