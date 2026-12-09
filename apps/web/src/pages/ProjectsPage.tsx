import { useMemo, useState } from 'react';
import { navigateToHash } from '../shell/useHashRoute';
import { useAsyncResource } from '../api/use-async-resource';
import { errorMessage } from '../api/client';
import {
  listApps,
  transitionApp,
  APP_STATE_LABELS,
  type AppAction,
  type AppState,
  type AppSummaryView,
} from '../api/apps';
import { Button, Dialog, ErrorState, Input, Select, Spinner } from '../components/ui';
import { CreateProjectDialog } from './projects/CreateProjectDialog';
import { AppCard } from './apps/AppCard';

/**
 * The states worth a filter chip. The list is not "every state the machine
 * knows": it is the ones a person looks for. `draft`, `creating` and `deleted`
 * are reachable but not something you search for, and a chip for each would bury
 * the ones you do.
 */
const FILTERS: readonly { id: AppState | 'all'; label: string }[] = [
  { id: 'all', label: 'All' },
  { id: 'active', label: 'Active' },
  { id: 'development', label: 'In development' },
  { id: 'preview', label: 'Preview' },
  { id: 'published', label: 'Published' },
  { id: 'deployment_failed', label: 'Deployment failed' },
  { id: 'suspended', label: 'Suspended' },
  { id: 'archived', label: 'Archived' },
];

const SORTS: readonly { value: 'activity' | 'created' | 'name'; label: string }[] = [
  { value: 'activity', label: 'Last activity' },
  { value: 'created', label: 'Newest first' },
  { value: 'name', label: 'Name' },
];

/**
 * Application management (Step 63).
 *
 * Search, filter and sort are done by the server, so what is on screen is the
 * answer to the query rather than a page of everything the browser happened to
 * hold. Each card carries the moves the server says this account may make, and a
 * destructive one asks for confirmation before it is sent.
 */
export function ProjectsPage() {
  const [search, setSearch] = useState('');
  const [state, setState] = useState<AppState | 'all'>('all');
  const [sort, setSort] = useState<'activity' | 'created' | 'name'>('activity');
  const [createOpen, setCreateOpen] = useState(false);
  const [confirming, setConfirming] = useState<{ app: AppSummaryView; action: AppAction } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const resource = useAsyncResource(
    () => listApps({ search, state, sort, direction: sort === 'name' ? 'asc' : 'desc' }),
    [search, state, sort],
  );

  const apps = resource.state === 'ready' ? (resource.data?.apps ?? []) : [];
  const limits = resource.state === 'ready' ? (resource.data?.limits ?? null) : null;
  const provider = resource.state === 'ready' ? (resource.data?.deploymentProvider ?? null) : null;

  const emptyMessage = useMemo(() => {
    if (search.trim() !== '') return `No applications match “${search.trim()}”.`;
    if (state !== 'all') return `No applications are ${APP_STATE_LABELS[state].toLowerCase()}.`;
    return 'No applications yet. Create your first one and start building.';
  }, [search, state]);

  const runAction = async (app: AppSummaryView, action: AppAction) => {
    setBusy(true);
    setFailure(null);
    try {
      await transitionApp(app.projectId, { to: action.to, expectedRevision: app.revision });
      setConfirming(null);
      resource.reload();
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  };

  const chooseAction = (app: AppSummaryView, action: AppAction) => {
    // A destructive move is the one thing that asks first: the server also
    // refuses it without `confirmed`, so this is a courtesy, not the guard.
    if (action.destructive) {
      setFailure(null);
      setConfirming({ app, action });
      return;
    }
    void runAction(app, action);
  };

  return (
    <div className="v-page">
      <header className="v-page-header">
        <div>
          <h2 className="v-page-header__title">Applications</h2>
          <p className="v-page-header__description">
            Every application you own, what state it is in, and where it last deployed.
          </p>
        </div>
        <div className="v-page-header__actions">
          {/* Trash is a destination of its own (Step 64): the applications list
              shows what is alive, and deleted work is found here. */}
          <Button variant="ghost" onClick={() => navigateToHash('#/trash')}>
            Trash
          </Button>
          <Button onClick={() => setCreateOpen(true)}>New application</Button>
        </div>
      </header>

      <div className="v-filter" role="group" aria-label="Filter applications by state">
        {FILTERS.map((entry) => (
          <button
            key={entry.id}
            type="button"
            className="v-filter__chip"
            aria-pressed={state === entry.id}
            onClick={() => setState(entry.id)}
          >
            {entry.label}
          </button>
        ))}
      </div>

      <div className="v-toolbar">
        <Input
          label="Search applications"
          type="search"
          value={search}
          placeholder="Search by name or description"
          onChange={(event) => setSearch(event.currentTarget.value)}
        />
        <Select
          label="Sort by"
          value={sort}
          onChange={(event) =>
            setSort(event.currentTarget.value as 'activity' | 'created' | 'name')
          }
          options={SORTS.map((entry) => ({ value: entry.value, label: entry.label }))}
        />
      </div>

      {provider === null ? (
        <p className="v-page-header__description">
          No hosting provider is connected in this deployment, so applications cannot be published
          from here yet.
        </p>
      ) : (
        <p className="v-page-header__description">Deployments go to {provider}.</p>
      )}
      {limits !== null && (
        <p className="v-page-header__description">
          This account may hold {limits.maxApps} applications.
        </p>
      )}

      {failure !== null && <p role="alert">{failure}</p>}

      {resource.state === 'loading' && (
        <div className="v-loading" role="status">
          <Spinner size="lg" />
        </div>
      )}

      {resource.state === 'error' && (
        <ErrorState
          description={errorMessage(resource.error)}
          retry={{ onClick: resource.reload }}
        />
      )}

      {resource.state === 'ready' && apps.length === 0 && (
        <div className="v-empty-wide">
          <div className="v-empty-wide__inner">
            <h3 className="v-heading-3">Nothing to show</h3>
            <p className="v-empty-wide__hint">{emptyMessage}</p>
            <Button onClick={() => setCreateOpen(true)}>Create an application</Button>
          </div>
        </div>
      )}

      {resource.state === 'ready' && apps.length > 0 && (
        <div className="v-project-grid">
          {apps.map((app) => (
            <AppCard
              key={app.projectId}
              app={app}
              onOpen={(target) =>
                navigateToHash(`#/projects/${encodeURIComponent(target.projectId)}`)
              }
              onManage={(target) =>
                navigateToHash(`#/projects/${encodeURIComponent(target.projectId)}/lifecycle`)
              }
              onAction={chooseAction}
            />
          ))}
        </div>
      )}

      <Dialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        title={
          confirming === null
            ? ''
            : `${confirming.action.action
                .split('-')
                .join(' ')
                .replace(/^./, (c) => c.toUpperCase())}?`
        }
        description={
          confirming === null
            ? undefined
            : `${confirming.app.name} will move from ${APP_STATE_LABELS[confirming.app.state].toLowerCase()} to ${APP_STATE_LABELS[confirming.action.to].toLowerCase()}. Your files are not deleted.`
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => {
                if (confirming !== null) {
                  void transitionApp(confirming.app.projectId, {
                    to: confirming.action.to,
                    expectedRevision: confirming.app.revision,
                    confirmed: true,
                  })
                    .then(() => {
                      setConfirming(null);
                      resource.reload();
                    })
                    .catch((error: unknown) => setFailure(errorMessage(error)));
                }
              }}
            >
              {busy ? 'Working…' : 'Confirm'}
            </Button>
          </>
        }
      />

      <CreateProjectDialog
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(project) => {
          setCreateOpen(false);
          navigateToHash(`#/projects/${encodeURIComponent(project.id)}`);
        }}
      />
    </div>
  );
}
