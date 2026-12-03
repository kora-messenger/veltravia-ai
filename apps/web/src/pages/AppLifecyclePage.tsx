import { useEffect, useState } from 'react';
import { errorMessage } from '../api/client';
import {
  APP_STATE_LABELS,
  getApp,
  listAppHistory,
  requestDeployment,
  transitionApp,
  updateAppSettings,
  type AppAction,
  type AppDetailView,
  type AppHistoryView,
} from '../api/apps';
import { formatTimestamp } from '../api/projects';
import {
  Button,
  Dialog,
  ErrorState,
  Input,
  Select,
  Spinner,
  Switch,
  Textarea,
} from '../components/ui';
import { AppStateBadge } from './apps/AppStateBadge';

export interface AppLifecyclePageProps {
  projectId: string;
}

interface Loaded {
  readonly app: AppDetailView;
  readonly history: readonly AppHistoryView[];
}

/**
 * One application's lifecycle screen: its settings, the moves available from its
 * current state, and the audit trail of everything that has already happened.
 *
 * Three things this screen deliberately does NOT do:
 *  - it never offers a move the server did not list in `actions`;
 *  - it never claims a deployment happened - a refused deployment shows the
 *    server's own reason, because there is no hosting provider connected;
 *  - it never writes a setting locally first. The form submits, the server
 *    validates, and the saved values are what comes back.
 */
export function AppLifecyclePage({ projectId }: AppLifecyclePageProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [error, setError] = useState<unknown>(null);
  const [reloadKey, setReloadKey] = useState(0);

  // Form fields, seeded from the server and only replaced by a server answer.
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [visibility, setVisibility] = useState('private');
  const [domain, setDomain] = useState('');
  const [autoDeploy, setAutoDeploy] = useState(false);
  const [approval, setApproval] = useState(true);

  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<AppAction | null>(null);

  useEffect(() => {
    let cancelled = false;
    setState('loading');
    setError(null);
    Promise.all([getApp(projectId), listAppHistory(projectId)])
      .then(([app, history]) => {
        if (cancelled) return;
        setLoaded({ app, history });
        setName(app.settings.name);
        setDescription(app.settings.description);
        setVisibility(app.settings.visibility);
        setDomain(app.settings.customDomain ?? '');
        setAutoDeploy(app.settings.deployment.autoDeployOnCheckpoint);
        setApproval(app.settings.deployment.productionRequiresApproval);
        setState('ready');
      })
      .catch((failure: unknown) => {
        if (cancelled) return;
        setError(failure);
        setState('error');
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, reloadKey]);

  const save = async () => {
    if (loaded === null) return;
    setSaving(true);
    setFormError(null);
    setNotice(null);
    try {
      const app = await updateAppSettings(
        projectId,
        {
          name,
          description,
          visibility,
          customDomain: domain.trim() === '' ? null : domain.trim(),
          deployment: {
            autoDeployOnCheckpoint: autoDeploy,
            productionRequiresApproval: approval,
          },
        },
        loaded.app.revision,
      );
      setLoaded({ app, history: await listAppHistory(projectId) });
      setNotice('Settings saved.');
    } catch (failure) {
      setFormError(errorMessage(failure));
    } finally {
      setSaving(false);
    }
  };

  const move = async (action: AppAction, confirmed = false) => {
    if (loaded === null) return;
    setFormError(null);
    setNotice(null);
    try {
      const app = await transitionApp(projectId, {
        to: action.to,
        expectedRevision: loaded.app.revision,
        ...(confirmed ? { confirmed: true } : {}),
      });
      setLoaded({ app, history: await listAppHistory(projectId) });
      setConfirming(null);
      setNotice(`Moved to ${APP_STATE_LABELS[app.state].toLowerCase()}.`);
    } catch (failure) {
      setConfirming(null);
      setFormError(errorMessage(failure));
    }
  };

  const deploy = async (environment: 'preview' | 'production') => {
    setFormError(null);
    setNotice(null);
    try {
      const deployment = await requestDeployment(projectId, environment);
      setNotice(`Deployment ${deployment.status}.`);
      setReloadKey((key) => key + 1);
    } catch (failure) {
      // The honest refusal is the useful answer here, so it is shown as-is.
      setFormError(errorMessage(failure));
    }
  };

  if (state === 'loading') {
    return (
      <div className="v-loading" role="status">
        <Spinner size="lg" />
      </div>
    );
  }

  if (state === 'error' || loaded === null) {
    return (
      <div className="v-page">
        <ErrorState
          description={errorMessage(error)}
          retry={{ onClick: () => setReloadKey((key) => key + 1) }}
        />
      </div>
    );
  }

  const { app, history } = loaded;

  return (
    <div className="v-page">
      <header className="v-page-header">
        <div>
          <h2 className="v-page-header__title">{app.name}</h2>
          <p className="v-page-header__description">
            {APP_STATE_LABELS[app.state]} · created {formatTimestamp(app.createdAt)} · updated{' '}
            {formatTimestamp(app.updatedAt)}
          </p>
        </div>
        <AppStateBadge state={app.state} />
      </header>

      <section aria-label="Lifecycle actions">
        <h3 className="v-heading-3">Lifecycle</h3>
        {app.actions.length === 0 ? (
          <p className="v-page-header__description">
            Nothing can be done from {APP_STATE_LABELS[app.state].toLowerCase()}.
          </p>
        ) : (
          <div className="v-toolbar">
            {app.actions.map((action) => (
              <Button
                key={action.to}
                variant={action.destructive ? 'danger' : 'secondary'}
                onClick={() => (action.destructive ? setConfirming(action) : void move(action))}
              >
                {action.action
                  .split('-')
                  .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
                  .join(' ')}
              </Button>
            ))}
          </div>
        )}
        <div className="v-toolbar">
          <Button variant="ghost" onClick={() => void deploy('preview')}>
            Deploy preview
          </Button>
          <Button variant="ghost" onClick={() => void deploy('production')}>
            Deploy to production
          </Button>
        </div>
      </section>

      {notice !== null && <p role="status">{notice}</p>}
      {formError !== null && <p role="alert">{formError}</p>}

      <section aria-label="Application settings">
        <h3 className="v-heading-3">Settings</h3>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            void save();
          }}
        >
          <Input
            label="Application name"
            value={name}
            required
            maxLength={128}
            onChange={(event) => setName(event.currentTarget.value)}
          />
          <Textarea
            label="Description"
            value={description}
            maxLength={2000}
            onChange={(event) => setDescription(event.currentTarget.value)}
          />
          <Select
            label="Visibility"
            value={visibility}
            onChange={(event) => setVisibility(event.currentTarget.value)}
            options={[
              { value: 'private', label: 'Private - only you' },
              { value: 'unlisted', label: 'Unlisted - anyone with the link' },
              { value: 'public', label: 'Public - listed' },
            ]}
          />
          <Input
            label="Custom domain"
            value={domain}
            placeholder="app.example.com"
            hint="Leave empty to use the platform address."
            onChange={(event) => setDomain(event.currentTarget.value)}
          />
          <Switch
            label="Deploy automatically after a checkpoint"
            checked={autoDeploy}
            onChange={setAutoDeploy}
            hint="Off by default: a deployment is a decision, not a side effect of saving."
          />
          <Switch
            label="Require approval before a production deployment"
            checked={approval}
            onChange={setApproval}
          />
          <Button type="submit" disabled={saving}>
            {saving ? 'Saving…' : 'Save settings'}
          </Button>
        </form>
      </section>

      <section aria-label="Application history">
        <h3 className="v-heading-3">History</h3>
        {history.length === 0 ? (
          <p className="v-page-header__description">
            Nothing has happened to this application yet.
          </p>
        ) : (
          <ul className="v-list">
            {history.map((event) => (
              <li key={event.id} className="v-list__row">
                <span>
                  {event.operation === 'lifecycle.transition'
                    ? `${event.fromState === null ? '—' : APP_STATE_LABELS[event.fromState]} → ${
                        event.toState === null ? '—' : APP_STATE_LABELS[event.toState]
                      }`
                    : event.operation === 'settings.update'
                      ? 'Settings changed'
                      : event.operation === 'deployment.request'
                        ? 'Deployment requested'
                        : 'Deployment result'}
                </span>
                <span className="v-page-header__description">
                  {event.actor} · {formatTimestamp(event.occurredAt)} · {event.result}
                  {event.failureCode === null ? '' : ` (${event.failureCode})`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <Dialog
        open={confirming !== null}
        onClose={() => setConfirming(null)}
        title="Confirm this change"
        description={
          confirming === null
            ? undefined
            : `${app.name} will move from ${APP_STATE_LABELS[app.state].toLowerCase()} to ${APP_STATE_LABELS[confirming.to].toLowerCase()}.`
        }
        footer={
          <>
            <Button variant="ghost" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
            <Button
              variant="danger"
              onClick={() => {
                if (confirming !== null) void move(confirming, true);
              }}
            >
              Confirm
            </Button>
          </>
        }
      />
    </div>
  );
}
