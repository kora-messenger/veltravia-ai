/**
 * Version history for one workflow (Step 74).
 *
 * Three jobs, and the screen says which one it is doing: list what was saved,
 * compare two snapshots, and restore an old one as a new revision. Restoring is
 * an owner action behind the same identity gate as every other workflow write, so
 * on this deployment the control is disabled and the reason is on the screen
 * rather than in a toast after a failed click.
 */
import { useCallback, useEffect, useState } from 'react';
import {
  compareWorkflowVersions,
  listWorkflowVersions,
  restoreWorkflowVersion,
  type WorkflowVersionDiff,
  type WorkflowVersionRecord,
} from '../api/workflows';
import { Button, Spinner } from '../components/ui';
import './workflow-versions.css';

type Phase = 'loading' | 'ready' | 'error';

export interface WorkflowVersionsPanelProps {
  readonly workflowId: string;
  /** The revision the screen is holding, so a restore cannot overwrite a newer save. */
  readonly revision: number;
  /** False when the deployment has no trusted identity: every write stays closed. */
  readonly writesEnabled: boolean;
  readonly fetchImpl?: typeof fetch;
  readonly onRestored?: (() => void) | undefined;
}

function when(iso: string): string {
  const at = new Date(iso);
  return Number.isNaN(at.getTime()) ? iso : at.toLocaleString();
}

function sourceLabel(source: WorkflowVersionRecord['source']): string {
  if (source === 'restore') return 'restored';
  if (source === 'recovered') return 'recovered';
  return 'saved';
}

export function WorkflowVersionsPanel({
  workflowId,
  revision,
  writesEnabled,
  fetchImpl,
  onRestored,
}: WorkflowVersionsPanelProps) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [versions, setVersions] = useState<readonly WorkflowVersionRecord[]>([]);
  const [recovered, setRecovered] = useState(false);
  const [failure, setFailure] = useState('');
  const [selected, setSelected] = useState<number | null>(null);
  const [against, setAgainst] = useState<number | 'current'>('current');
  const [diff, setDiff] = useState<WorkflowVersionDiff | null>(null);
  const [comparing, setComparing] = useState(false);
  const [compareError, setCompareError] = useState('');
  const [restoring, setRestoring] = useState<number | null>(null);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    setPhase('loading');
    setFailure('');
    try {
      const result = await listWorkflowVersions(
        workflowId,
        fetchImpl === undefined ? {} : { fetchImpl },
      );
      setVersions(result.versions);
      setRecovered(result.recovered);
      setPhase('ready');
    } catch (error) {
      setFailure(error instanceof Error ? error.message : 'Version history could not be loaded.');
      setPhase('error');
    }
  }, [workflowId, fetchImpl]);

  useEffect(() => {
    void load();
  }, [load]);

  async function compare(from: number, to: number | 'current'): Promise<void> {
    setComparing(true);
    setCompareError('');
    setDiff(null);
    try {
      setDiff(
        await compareWorkflowVersions(
          workflowId,
          from,
          to,
          fetchImpl === undefined ? {} : { fetchImpl },
        ),
      );
    } catch (error) {
      setCompareError(
        error instanceof Error ? error.message : 'These two versions could not be compared.',
      );
    } finally {
      setComparing(false);
    }
  }

  async function restore(version: number): Promise<void> {
    setRestoring(version);
    setNotice('');
    try {
      await restoreWorkflowVersion(
        workflowId,
        version,
        revision,
        fetchImpl === undefined ? {} : { fetchImpl },
      );
      setNotice(
        `Version ${version} is now the current revision. The older versions are still here.`,
      );
      await load();
      onRestored?.();
    } catch (error) {
      setNotice(
        error instanceof Error
          ? `The restore did not happen: ${error.message}`
          : 'The restore did not happen.',
      );
    } finally {
      setRestoring(null);
    }
  }

  if (phase === 'loading') {
    return (
      <section className="v-versions" aria-label="Version history">
        <div className="v-versions__head">
          <h3>Version history</h3>
          <Spinner />
        </div>
        <p className="v-muted">Loading saved versions.</p>
      </section>
    );
  }

  if (phase === 'error') {
    return (
      <section className="v-versions" aria-label="Version history">
        <div className="v-versions__head">
          <h3>Version history</h3>
        </div>
        <p className="v-error" role="alert">
          {failure}
        </p>
        <Button variant="secondary" size="sm" onClick={() => void load()}>
          Try again
        </Button>
      </section>
    );
  }

  if (versions.length === 0) {
    return (
      <section className="v-versions" aria-label="Version history">
        <div className="v-versions__head">
          <h3>Version history</h3>
        </div>
        <p className="v-muted">
          No versions yet. A version is recorded when the workflow is saved, so the first save
          creates version 1.
        </p>
      </section>
    );
  }

  return (
    <section className="v-versions" aria-label="Version history">
      <div className="v-versions__head">
        <h3>Version history</h3>
        <span className="v-muted">
          {versions.length} saved {versions.length === 1 ? 'version' : 'versions'}
        </span>
      </div>

      {recovered ? (
        <p className="v-versions__note" role="status">
          One snapshot was recorded from the current definition because an earlier version write did
          not finish. Nothing was lost; the history now matches the saved workflow.
        </p>
      ) : null}

      {!writesEnabled ? (
        <p className="v-versions__note" role="status">
          Restoring is unavailable in this deployment: it needs a trusted account identity, which is
          not connected. History and comparison work; nothing here writes.
        </p>
      ) : null}

      {notice === '' ? null : (
        <p className="v-versions__note" role="status">
          {notice}
        </p>
      )}

      <ul className="v-versions__list">
        {versions.map((version) => (
          <li key={version.id} className="v-versions__row">
            <div className="v-versions__label">
              <strong>Version {version.version}</strong>
              <span className="v-muted">
                {sourceLabel(version.source)} · revision {version.revision} ·{' '}
                {when(version.createdAt)}
                {version.restoredFrom === null ? '' : ` · from version ${version.restoredFrom}`}
              </span>
              <span className="v-muted">{version.definition.steps.length} steps</span>
            </div>
            <div className="v-versions__actions">
              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  setSelected(version.version);
                  void compare(version.version, against);
                }}
                aria-label={`Compare version ${version.version}`}
              >
                Compare
              </Button>
              <Button
                variant="secondary"
                size="sm"
                disabled={!writesEnabled || restoring !== null}
                title={
                  writesEnabled
                    ? 'Make this version current again'
                    : 'Restoring needs a trusted account identity'
                }
                onClick={() => void restore(version.version)}
              >
                {restoring === version.version ? 'Restoring' : 'Restore'}
              </Button>
            </div>
          </li>
        ))}
      </ul>

      <div className="v-versions__compare">
        <label className="v-versions__field">
          <span>Compare version</span>
          <select
            value={selected ?? versions[0]?.version ?? 1}
            onChange={(event) => {
              const from = Number(event.target.value);
              setSelected(from);
              void compare(from, against);
            }}
          >
            {versions.map((version) => (
              <option key={version.id} value={version.version}>
                Version {version.version}
              </option>
            ))}
          </select>
        </label>
        <label className="v-versions__field">
          <span>with</span>
          <select
            value={String(against)}
            onChange={(event) => {
              const to = event.target.value === 'current' ? 'current' : Number(event.target.value);
              setAgainst(to);
              if (selected !== null) void compare(selected, to);
            }}
          >
            <option value="current">Current definition</option>
            {versions.map((version) => (
              <option key={version.id} value={version.version}>
                Version {version.version}
              </option>
            ))}
          </select>
        </label>
      </div>

      {comparing ? <p className="v-muted">Comparing.</p> : null}
      {compareError === '' ? null : (
        <p className="v-error" role="alert">
          {compareError}
        </p>
      )}

      {diff === null ? null : diff.identical ? (
        <p className="v-muted" role="status">
          These two snapshots are identical.
        </p>
      ) : (
        <div className="v-versions__diff" role="status">
          {diff.nameChanged ? (
            <p>
              Name changed from “{diff.fromName}” to “{diff.toName}”.
            </p>
          ) : null}
          {diff.descriptionChanged ? <p>Description changed.</p> : null}
          {diff.added.length > 0 ? <p>Added steps: {diff.added.join(', ')}.</p> : null}
          {diff.removed.length > 0 ? <p>Removed steps: {diff.removed.join(', ')}.</p> : null}
          {diff.changed.length > 0 ? (
            <ul>
              {diff.changed.map((entry) => (
                <li key={entry.id}>
                  Step {entry.id}: {entry.changes.join(', ')} changed.
                </li>
              ))}
            </ul>
          ) : null}
          {diff.reordered ? <p>The order of steps changed.</p> : null}
        </div>
      )}
    </section>
  );
}
