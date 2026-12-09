import { useCallback, useEffect, useMemo, useState } from 'react';

import { errorMessage } from '../api/client';
import { formatTimestamp } from '../api/projects';
import {
  TRASH_STATUS_LABELS,
  TRASH_SORTS,
  describeRemaining,
  listTrash,
  purgeFromTrash,
  restoreFromTrash,
  type TrashEntryView,
  type TrashListResult,
  type TrashSort,
  type TrashStatus,
} from '../api/trash';
import {
  Badge,
  Button,
  Dialog,
  EmptyState,
  ErrorState,
  Input,
  Select,
  Spinner,
} from '../components/ui';
import './trash.css';

const STATUS_OPTIONS: { value: TrashStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'Everything in Trash' },
  { value: 'in_trash', label: 'In Trash' },
  { value: 'restored', label: 'Restored' },
  { value: 'purged', label: 'Permanently deleted' },
  { value: 'purge_failed', label: 'Deletion failed' },
];

const SORT_OPTIONS: { value: TrashSort; label: string }[] = [
  { value: 'deleted', label: 'Deletion date' },
  { value: 'deadline', label: 'Deletion deadline' },
  { value: 'name', label: 'Name' },
];

/**
 * Trash (Step 64): what was deleted, when it goes for good, and the two things a
 * person can do about it.
 *
 * Three rules this screen keeps, because a recovery screen that lies is worse than
 * no recovery screen at all:
 *  - it only offers Restore and Delete permanently when the server said this
 *    caller may make that move (`actions`);
 *  - a permanent deletion needs the application's name typed into the dialog, and
 *    the dialog says plainly that recovery ends there;
 *  - every outcome is reported from the server's own answer. A refused restore
 *    shows the reason; a purge names the resources it could not clean up instead of
 *    implying a complete deletion.
 */
export function TrashPage() {
  const [loaded, setLoaded] = useState<TrashListResult | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);

  const [search, setSearch] = useState('');
  const [appliedSearch, setAppliedSearch] = useState('');
  const [status, setStatus] = useState<TrashStatus | 'all'>('all');
  const [sort, setSort] = useState<TrashSort>('deleted');
  const [deletedFrom, setDeletedFrom] = useState('');
  const [deletedTo, setDeletedTo] = useState('');

  const [notice, setNotice] = useState<{ tone: 'ok' | 'warn' | 'error'; text: string } | null>(
    null,
  );
  const [busy, setBusy] = useState<string | null>(null);

  const [purgeTarget, setPurgeTarget] = useState<TrashEntryView | null>(null);
  const [typedName, setTypedName] = useState('');

  useEffect(() => {
    let cancelled = false;
    setState((current) => (current === 'ready' ? current : 'loading'));
    void (async () => {
      try {
        const result = await listTrash({
          ...(appliedSearch === '' ? {} : { search: appliedSearch }),
          status,
          sort,
          direction: sort === 'name' ? 'asc' : 'desc',
          ...(deletedFrom === '' ? {} : { deletedFrom: `${deletedFrom}T00:00:00.000Z` }),
          ...(deletedTo === '' ? {} : { deletedTo: `${deletedTo}T00:00:00.000Z` }),
        });
        if (cancelled) return;
        setLoaded(result);
        setState('ready');
        setError(null);
      } catch (failure) {
        if (cancelled) return;
        setError(failure);
        setState('error');
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [appliedSearch, status, sort, deletedFrom, deletedTo, reloadKey]);

  const entries = loaded?.entries ?? [];
  const active = useMemo(() => entries.filter((entry) => entry.status === 'in_trash'), [entries]);

  const refresh = useCallback(() => {
    setReloadKey((key) => key + 1);
  }, []);

  const restore = async (entry: TrashEntryView) => {
    setBusy(entry.projectId);
    setNotice(null);
    try {
      const result = await restoreFromTrash(entry.projectId);
      setNotice({
        tone: 'ok',
        text: `“${entry.appName}” was restored and is now archived. ${
          result.note === '' ? 'Nothing was published or deployed.' : result.note
        }`,
      });
      refresh();
    } catch (failure) {
      setNotice({ tone: 'error', text: errorMessage(failure) });
    } finally {
      setBusy(null);
    }
  };

  const purge = async () => {
    if (purgeTarget === null) return;
    const target = purgeTarget;
    setBusy(target.projectId);
    setNotice(null);
    try {
      const result = await purgeFromTrash(target.projectId, typedName, target.revision);
      const leftover =
        result.unsupported.length === 0
          ? ''
          : ` It could not clean up: ${result.unsupported.join(', ')}.`;
      setNotice({
        tone: result.unsupported.length === 0 ? 'ok' : 'warn',
        text: result.alreadyPurged
          ? `“${target.appName}” was already permanently deleted.`
          : `“${target.appName}” was permanently deleted.${leftover}`,
      });
      setPurgeTarget(null);
      setTypedName('');
      refresh();
    } catch (failure) {
      setNotice({ tone: 'error', text: errorMessage(failure) });
    } finally {
      setBusy(null);
    }
  };

  return (
    <section className="v-trash" aria-labelledby="trash-title" data-testid="page-trash">
      <header className="v-trash__head">
        <div>
          <h1 className="v-trash__title" id="trash-title">
            Trash
          </h1>
          <p className="v-trash__subtitle">
            Deleted applications stay recoverable for{' '}
            {loaded === null ? 'a set period' : `${loaded.retention.retentionDays} days`} before
            they are permanently deleted.
          </p>
        </div>
        <Button variant="ghost" onClick={refresh} disabled={state === 'loading'}>
          Refresh
        </Button>
      </header>

      <div className="v-trash__filters" role="search">
        <label className="v-trash__field">
          <span className="v-trash__label">Search</span>
          <Input
            name="trash-search"
            placeholder="Application name"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') setAppliedSearch(search);
            }}
          />
        </label>
        <label className="v-trash__field">
          <span className="v-trash__label">Status</span>
          <Select
            name="trash-status"
            value={status}
            onChange={(event) => setStatus(event.target.value as TrashStatus | 'all')}
            options={STATUS_OPTIONS}
          />
        </label>
        <label className="v-trash__field">
          <span className="v-trash__label">Deleted from</span>
          <Input
            name="trash-from"
            type="date"
            value={deletedFrom}
            onChange={(event) => setDeletedFrom(event.target.value)}
          />
        </label>
        <label className="v-trash__field">
          <span className="v-trash__label">Deleted to</span>
          <Input
            name="trash-to"
            type="date"
            value={deletedTo}
            onChange={(event) => setDeletedTo(event.target.value)}
          />
        </label>
        <label className="v-trash__field">
          <span className="v-trash__label">Sort by</span>
          <Select
            name="trash-sort"
            value={sort}
            onChange={(event) => setSort(event.target.value as TrashSort)}
            options={SORT_OPTIONS}
          />
        </label>
        <div className="v-trash__apply">
          <Button onClick={() => setAppliedSearch(search)}>Search</Button>
        </div>
      </div>

      {notice !== null && (
        <p
          className={`v-trash__notice v-trash__notice--${notice.tone}`}
          role={notice.tone === 'error' ? 'alert' : 'status'}
        >
          {notice.text}
        </p>
      )}

      {state === 'loading' && (
        <div className="v-trash__loading">
          <Spinner />
          <span>Loading your Trash…</span>
        </div>
      )}

      {state === 'error' && (
        <ErrorState
          title="Your Trash could not be loaded"
          description={errorMessage(error)}
          retry={{ label: 'Try again', onClick: refresh }}
        />
      )}

      {state === 'ready' && entries.length === 0 && (
        <EmptyState
          title="Nothing in Trash"
          description={
            appliedSearch === '' && status === 'all' && deletedFrom === '' && deletedTo === ''
              ? 'Applications you delete land here, and stay recoverable until their deadline.'
              : 'Nothing matches these filters. Try a different name, status or date range.'
          }
        />
      )}

      {state === 'ready' && entries.length > 0 && (
        <>
          <p className="v-trash__count" role="status">
            {entries.length} {entries.length === 1 ? 'entry' : 'entries'} · {active.length}{' '}
            recoverable
            {loaded !== null && !loaded.purge.automatic && (
              <span className="v-trash__policy">
                {' '}
                · Deletions after the deadline are processed when this account next sweeps Trash; no
                purge timer is configured in this deployment.
              </span>
            )}
          </p>
          <ul className="v-trash__list">
            {entries.map((entry) => (
              <li key={entry.projectId} className="v-trash__card" data-status={entry.status}>
                <div className="v-trash__card-head">
                  <h2 className="v-trash__name">{entry.appName}</h2>
                  <Badge
                    tone={
                      entry.status === 'in_trash'
                        ? entry.expired
                          ? 'warning'
                          : 'neutral'
                        : entry.status === 'purged'
                          ? 'error'
                          : entry.status === 'purge_failed'
                            ? 'warning'
                            : 'success'
                    }
                  >
                    {TRASH_STATUS_LABELS[entry.status]}
                  </Badge>
                </div>
                {entry.appDescription !== '' && (
                  <p className="v-trash__description">{entry.appDescription}</p>
                )}
                <dl className="v-trash__facts">
                  <div>
                    <dt>Deleted</dt>
                    <dd>{formatTimestamp(entry.deletedAt)}</dd>
                  </div>
                  <div>
                    <dt>Deleted by</dt>
                    <dd>{entry.deletedBy}</dd>
                  </div>
                  <div>
                    <dt>Was</dt>
                    <dd>{entry.stateBeforeDeletion}</dd>
                  </div>
                  <div>
                    <dt>Deadline</dt>
                    <dd>{formatTimestamp(entry.purgeAfter)}</dd>
                  </div>
                  <div>
                    <dt>Recovery</dt>
                    <dd>
                      {entry.status === 'purged'
                        ? 'No longer recoverable'
                        : describeRemaining(entry)}
                    </dd>
                  </div>
                </dl>
                {entry.lastFailureCode !== null && entry.status === 'purge_failed' && (
                  <p className="v-trash__warning">
                    Permanent deletion failed ({entry.lastFailureCode}) after {entry.purgeAttempts}{' '}
                    {entry.purgeAttempts === 1 ? 'attempt' : 'attempts'}. The application is still
                    in Trash and still recoverable.
                  </p>
                )}
                <div className="v-trash__actions">
                  {entry.actions.restore ? (
                    <Button
                      variant="secondary"
                      loading={busy === entry.projectId}
                      onClick={() => void restore(entry)}
                    >
                      Restore
                    </Button>
                  ) : (
                    <span className="v-trash__no-action">
                      {entry.status === 'purged'
                        ? 'Permanently deleted'
                        : entry.status === 'restored'
                          ? 'Already restored'
                          : entry.expired
                            ? 'Recovery period ended'
                            : 'Not available to you'}
                    </span>
                  )}
                  {entry.actions.purge && (
                    <Button
                      variant="danger"
                      onClick={() => {
                        setPurgeTarget(entry);
                        setTypedName('');
                      }}
                    >
                      Delete permanently
                    </Button>
                  )}
                </div>
              </li>
            ))}
          </ul>
        </>
      )}

      <Dialog
        open={purgeTarget !== null}
        onClose={() => {
          setPurgeTarget(null);
          setTypedName('');
        }}
        title={`Permanently delete “${purgeTarget?.appName ?? ''}”?`}
        description="This removes the application's files, history and settings. It cannot be undone, and it cannot be restored afterwards."
        footer={
          <>
            <Button
              variant="ghost"
              onClick={() => {
                setPurgeTarget(null);
                setTypedName('');
              }}
            >
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={
                typedName.trim().toLowerCase() !== (purgeTarget?.appName ?? '').trim().toLowerCase()
              }
              loading={busy !== null}
              onClick={() => void purge()}
            >
              Delete permanently
            </Button>
          </>
        }
      >
        <label className="v-trash__field">
          <span className="v-trash__label">Type “{purgeTarget?.appName ?? ''}” to confirm</span>
          <Input
            name="trash-confirm-name"
            value={typedName}
            onChange={(event) => setTypedName(event.target.value)}
            autoComplete="off"
          />
        </label>
      </Dialog>
    </section>
  );
}

export const TRASH_SORT_VALUES = TRASH_SORTS;
