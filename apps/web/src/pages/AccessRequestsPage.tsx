/**
 * Access requests: the applicant's side (Step 69).
 *
 * What an account sees here is its own requests and nothing else - the server
 * answers with the caller's own rows, and another account's history is not
 * reachable from this screen. Asking needs an access link code the owner shared,
 * because an application id alone must not reveal that a private application
 * exists.
 *
 * The screen never shows a control the server will refuse: when the deployment
 * cannot verify accounts it says so, once, and offers no form.
 */
import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage } from '../api/client';
import {
  getAccessCapabilities,
  listRequests,
  requestAccess,
  withdrawRequest,
  type AccessCapabilities,
  type AccessRequestRecord,
  type RequestableRole,
} from '../api/access';
import { Badge, Button, EmptyState, ErrorState, Input, Select, Spinner } from '../components/ui';

const ROLE_OPTIONS: readonly { value: RequestableRole; label: string }[] = [
  { value: 'viewer', label: 'Viewer - just look' },
  { value: 'editor', label: 'Editor - make changes' },
];

function formatMoment(iso: string | null): string {
  if (iso === null) return 'unknown';
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  return when.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function statusSentence(request: AccessRequestRecord): string {
  switch (request.status) {
    case 'pending':
      return `Waiting for a decision until ${formatMoment(request.expiresAt)}`;
    case 'approved':
      return `Approved as ${request.approvedRole ?? 'viewer'} on ${formatMoment(request.decidedAt)}`;
    case 'declined':
      return `Declined on ${formatMoment(request.decidedAt)}${
        request.decisionNote === null ? '' : `: “${request.decisionNote}”`
      }`;
    case 'withdrawn':
      return 'You withdrew this request';
    case 'cancelled':
      return 'The owner cancelled this request';
    case 'expired':
      return `Expired on ${formatMoment(request.expiresAt)}`;
    default:
      return request.status;
  }
}

export function AccessRequestsPage() {
  const [capabilities, setCapabilities] = useState<AccessCapabilities | null>(null);
  const [requests, setRequests] = useState<readonly AccessRequestRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [code, setCode] = useState('');
  const [role, setRole] = useState<RequestableRole>('viewer');
  const [explanation, setExplanation] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      const caps = await getAccessCapabilities();
      setCapabilities(caps);
      if (caps.enabled) setRequests(await listRequests('outgoing'));
      else setRequests([]);
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function run(action: () => Promise<void>, success: string) {
    setBusy(true);
    setActionError(null);
    setNotice(null);
    try {
      await action();
      setNotice(success);
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.status === 404) {
        setActionError('That link is not valid, or the application is not accepting requests.');
      } else if (error instanceof ApiError && error.status === 409) {
        setActionError(
          'That did not go through: you may already have access or a request waiting, or this deployment cannot verify accounts yet.',
        );
      } else if (error instanceof ApiError && error.status === 422) {
        setActionError(errorMessage(error));
      } else {
        setActionError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div className="v-page" role="status" aria-live="polite">
        <Spinner aria-label="Reading your access requests" />
      </div>
    );
  }

  if (loadError !== null) {
    return (
      <div className="v-page">
        <ErrorState
          title="Access requests could not be read"
          description={loadError}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </div>
    );
  }

  const closed = capabilities === null || !capabilities.enabled;

  return (
    <div className="v-page">
      <header className="v-page__head">
        <h1 className="v-heading-2">Access requests</h1>
        <p className="v-page__subtitle">
          Ask an application owner for access, and follow what happened to your requests.
        </p>
      </header>

      {notice !== null ? (
        <p className="v-settings__notice" role="status" aria-live="polite">
          {notice}
        </p>
      ) : null}
      {actionError !== null ? (
        <p className="v-settings__banner" role="alert">
          {actionError}
        </p>
      ) : null}

      {closed ? (
        <section className="v-settings__section" data-testid="access-requests-unavailable">
          <h2 className="v-heading-3">Asking for access is closed here</h2>
          <p className="v-settings__hint">
            {capabilities?.reason ??
              'This deployment cannot verify who is calling, so it cannot accept or grant access requests.'}
          </p>
          <p className="v-settings__hint">
            Nothing is sent and no request is recorded while this is the case.
          </p>
        </section>
      ) : (
        <section className="v-settings__section">
          <h2 className="v-heading-3">Ask for access</h2>
          <p className="v-settings__hint">
            Paste the access link code the application’s owner gave you. The code is what lets you
            ask; an application id on its own is not enough.
          </p>
          <div className="v-settings__field">
            <Input
              label="Access link code"
              name="accessCode"
              value={code}
              placeholder="32 letters and numbers"
              onChange={(event) => setCode(event.target.value)}
            />
            <Select
              label="What you need"
              name="accessRole"
              options={ROLE_OPTIONS}
              value={role}
              onChange={(event) => setRole(event.target.value as RequestableRole)}
            />
            <Input
              label="Why (optional)"
              name="accessExplanation"
              value={explanation}
              onChange={(event) => setExplanation(event.target.value)}
            />
            <Button
              disabled={busy || code.trim() === ''}
              onClick={() =>
                void run(
                  () =>
                    requestAccess({
                      code,
                      role,
                      ...(explanation.trim() === '' ? {} : { explanation: explanation.trim() }),
                    }).then(() => undefined),
                  'Your request was sent. Nothing changes until the owner decides.',
                )
              }
            >
              Send request
            </Button>
          </div>
          {capabilities?.notifications === 'unavailable' ? (
            <p className="v-settings__hint">
              No notification will be sent to the owner: this deployment has no notification
              provider.
            </p>
          ) : null}
        </section>
      )}

      <section className="v-settings__section">
        <h2 className="v-heading-3">Your requests</h2>
        {requests.length === 0 ? (
          <EmptyState
            title="No requests yet"
            description={
              closed
                ? 'Requests cannot be made on this deployment, so there is nothing to show.'
                : 'When you ask for access, it appears here with its status.'
            }
          />
        ) : (
          <ul className="v-sharing__invitations" data-testid="my-access-requests">
            {requests.map((request) => (
              <li key={request.id}>
                <div>
                  <strong>Application {request.projectId}</strong> <Badge>{request.status}</Badge>
                  <div className="v-settings__hint">{statusSentence(request)}</div>
                </div>
                {request.status === 'pending' && !closed ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          withdrawRequest(request.id, { revision: request.revision }).then(
                            () => undefined,
                          ),
                        'Your request was withdrawn.',
                      )
                    }
                  >
                    Withdraw
                  </Button>
                ) : null}
              </li>
            ))}
          </ul>
        )}
      </section>
    </div>
  );
}
