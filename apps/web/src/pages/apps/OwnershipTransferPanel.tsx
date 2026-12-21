/**
 * Ownership transfer, on the application's settings page (Step 67).
 *
 * The panel has one job it must never get wrong: it must not offer a transfer
 * that the server will refuse, and it must not imply an ownership change that
 * has not happened. So it renders from the server's answer:
 *
 *  - `capabilities.enabled` false (this deployment cannot verify accounts) shows
 *    the reason and no form at all;
 *  - an application in an unsafe state shows the reason next to a disabled
 *    action rather than failing after a click;
 *  - a pending request shows the recipient, the expiry and a Cancel;
 *  - a conflict, an expiry and a failure each have their own line.
 */
import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client';
import {
  answerTransfer,
  getTransferPanel,
  requestTransfer,
  type AppTransfer,
  type TransferPanelView,
} from '../../api/ownership-transfers';
import { Badge, Button, ErrorState, Input, Spinner } from '../../components/ui';

function formatMoment(iso: string): string {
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

function pendingSentence(transfer: AppTransfer): string {
  return `Waiting for ${transfer.toOwnerRef} to answer. It expires ${formatMoment(transfer.expiresAt)}.`;
}

export function OwnershipTransferPanel({ projectId }: { readonly projectId: string }) {
  const [view, setView] = useState<TransferPanelView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [recipient, setRecipient] = useState('');
  const [note, setNote] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [actionNotice, setActionNotice] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    try {
      setView(await getTransferPanel(projectId));
    } catch (error) {
      setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

  useEffect(() => {
    void load();
  }, [load]);

  async function send() {
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    try {
      await requestTransfer(projectId, {
        recipient: recipient.trim(),
        ...(note.trim() === '' ? {} : { reason: note.trim() }),
      });
      setConfirming(false);
      setRecipient('');
      setNote('');
      setActionNotice('The request was sent. Nothing changes until it is accepted.');
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setActionError(
          'This application changed while you were sending, or already has a request waiting. Reload to see its current state.',
        );
      } else {
        setActionError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  async function answer(transferId: string, action: 'accept' | 'decline' | 'cancel') {
    setBusy(true);
    setActionError(null);
    setActionNotice(null);
    try {
      await answerTransfer(transferId, action);
      setActionNotice(
        action === 'accept'
          ? 'Ownership moved. The application is now in the new owner’s workspace.'
          : action === 'cancel'
            ? 'The request was cancelled. The application stayed where it was.'
            : 'The request was declined. The application stayed where it was.',
      );
      await load();
    } catch (error) {
      if (error instanceof ApiError && error.status === 410) {
        setActionError(
          'That request expired, so nothing changed. Ask the owner to send a new one.',
        );
      } else if (error instanceof ApiError && error.status === 409) {
        setActionError('That request was already answered. Reload to see where it stands.');
      } else {
        setActionError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="v-settings__section" aria-labelledby="transfer-heading">
        <h2 className="v-heading-3" id="transfer-heading">
          Ownership
        </h2>
        <div className="v-settings__pending" role="status" aria-live="polite">
          <Spinner aria-label="Reading ownership" />
        </div>
      </section>
    );
  }

  if (loadError !== null) {
    return (
      <section className="v-settings__section" aria-labelledby="transfer-heading">
        <h2 className="v-heading-3" id="transfer-heading">
          Ownership
        </h2>
        <ErrorState
          title="Ownership could not be read"
          description={loadError}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </section>
    );
  }

  if (view === null) return null;

  const blocked = view.reason ?? (view.capabilities.enabled ? null : view.capabilities.reason);

  return (
    <section className="v-settings__section" aria-labelledby="transfer-heading">
      <h2 className="v-heading-3" id="transfer-heading">
        Ownership
      </h2>
      <p className="v-settings__hint">
        Handing over an application moves it, with its workspaces, versions and history, to another
        Veltravia account. It is not a copy and not a share.
      </p>

      <dl className="v-settings__facts">
        <dt>Current owner</dt>
        <dd>{view.currentOwnerRef}</dd>
        <dt>Application state</dt>
        <dd>
          <Badge>{view.status}</Badge>
        </dd>
      </dl>

      {actionNotice !== null ? (
        <p className="v-settings__notice" role="status" aria-live="polite">
          {actionNotice}
        </p>
      ) : null}
      {actionError !== null ? (
        <p className="v-settings__banner" role="alert">
          {actionError}
        </p>
      ) : null}

      {view.pending !== null ? (
        <div className="v-settings__card" role="status" aria-live="polite">
          <p>{pendingSentence(view.pending)}</p>
          {view.pending.reason !== null ? (
            <p className="v-settings__hint">Note: {view.pending.reason}</p>
          ) : null}
          <div className="v-settings__asset-row">
            <Button
              variant="secondary"
              onClick={() => void answer(view.pending!.id, 'cancel')}
              disabled={busy}
            >
              Cancel request
            </Button>
            <Button
              variant="secondary"
              onClick={() => void answer(view.pending!.id, 'accept')}
              disabled={busy}
            >
              Accept (recipient only)
            </Button>
            <Button
              variant="secondary"
              onClick={() => void answer(view.pending!.id, 'decline')}
              disabled={busy}
            >
              Decline (recipient only)
            </Button>
          </div>
        </div>
      ) : null}

      {blocked !== null ? (
        <p className="v-settings__hint" data-testid="transfer-blocked">
          {blocked}
        </p>
      ) : null}

      {view.capabilities.enabled && view.eligible && view.pending === null ? (
        confirming ? (
          <div className="v-settings__card">
            <p>
              Transfer <strong>{view.applicationName}</strong> to{' '}
              <strong>{recipient.trim()}</strong>?
            </p>
            <p className="v-settings__hint">
              They must accept before anything moves. Their files, billing and credits stay with
              them, and the connections made with your credentials are removed.
            </p>
            <div className="v-settings__asset-row">
              <Button onClick={() => void send()} disabled={busy}>
                {busy ? 'Sending…' : 'Send request'}
              </Button>
              <Button variant="secondary" onClick={() => setConfirming(false)} disabled={busy}>
                Not now
              </Button>
            </div>
          </div>
        ) : (
          <div className="v-settings__field">
            <Input
              label="Recipient account"
              name="transferRecipient"
              value={recipient}
              placeholder="Their Veltravia account reference"
              onChange={(event) => setRecipient(event.target.value)}
            />
            <Input
              label="Note (optional)"
              name="transferNote"
              value={note}
              placeholder="Why you are handing it over"
              onChange={(event) => setNote(event.target.value)}
            />
            <Button
              onClick={() => setConfirming(true)}
              disabled={busy || recipient.trim().length === 0}
            >
              Review transfer
            </Button>
          </div>
        )
      ) : null}

      {view.history.length > 0 ? (
        <div className="v-settings__history">
          <h3 className="v-heading-4">Transfer history</h3>
          <ul>
            {view.history.map((entry) => (
              <li key={entry.transfer.id}>
                {formatMoment(entry.transfer.createdAt)} · {entry.transfer.toOwnerRef} ·{' '}
                <strong>{entry.transfer.status}</strong>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </section>
  );
}
