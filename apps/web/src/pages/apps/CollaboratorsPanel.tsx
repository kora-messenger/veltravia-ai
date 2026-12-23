/**
 * Collaborators and access requests, on the application's settings page (Step 69).
 *
 * The panel has one rule it must never break: it must not offer an action the
 * server will refuse, and it must not imply access that does not exist. So it
 * renders from the server's answer:
 *
 *  - `capabilities.enabled` false (this deployment cannot verify accounts) shows
 *    the reason and no approve, decline or invite control at all;
 *  - every collaborator shows their effective role AND where it comes from, and a
 *    person who is only here through a group says so, with the group named, so the
 *    owner is never invited to "change" a role that lives somewhere else;
 *  - an approval asks for the role explicitly and sends the revision it was shown,
 *    so a decision cannot silently land on a changed request;
 *  - denied, conflict, expired and failed each have their own line.
 */
import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client';
import {
  approveRequest,
  changeCollaboratorRole,
  declineRequest,
  getCollaborators,
  removeCollaborator,
  type Collaborator,
  type CollaboratorView,
  type GrantableRole,
} from '../../api/access';
import { Badge, Button, EmptyState, ErrorState, Select, Spinner } from '../../components/ui';

const ROLE_OPTIONS: readonly { value: GrantableRole; label: string }[] = [
  { value: 'viewer', label: 'Viewer - can look' },
  { value: 'editor', label: 'Editor - can change' },
  { value: 'admin', label: 'Admin - can invite and manage' },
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

function sourceSentence(collaborator: Collaborator): string {
  const parts: string[] = [];
  for (const source of collaborator.sources) {
    if (source.kind === 'owner') parts.push('owner');
    else if (source.kind === 'share') parts.push(`shared directly as ${source.role}`);
    else parts.push(`through the group ${source.groupName ?? 'unknown'}`);
  }
  if (collaborator.pendingInvitation !== null && parts.length === 0) {
    parts.push(`invited as ${collaborator.pendingInvitation.role}, not accepted yet`);
  }
  return parts.join(' · ');
}

export function CollaboratorsPanel({ projectId }: { readonly projectId: string }) {
  const [view, setView] = useState<CollaboratorView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [roles, setRoles] = useState<Record<string, GrantableRole>>({});

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setDenied(false);
    try {
      setView(await getCollaborators(projectId));
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) setDenied(true);
      else setLoadError(errorMessage(error));
    } finally {
      setLoading(false);
    }
  }, [projectId]);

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
      if (error instanceof ApiError && error.status === 409) {
        setActionError(
          'This changed while you were working, or the server cannot verify accounts yet. Reload to see the current state.',
        );
      } else if (error instanceof ApiError && error.status === 410) {
        setActionError('That request expired, so nothing changed.');
      } else if (error instanceof ApiError && error.status === 403) {
        setActionError('Your role does not allow that.');
      } else {
        setActionError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  const heading = (
    <h2 className="v-heading-3" id="collaborators-heading">
      Collaborators and access requests
    </h2>
  );

  if (loading) {
    return (
      <section className="v-settings__section" aria-labelledby="collaborators-heading">
        {heading}
        <div className="v-settings__pending" role="status" aria-live="polite">
          <Spinner aria-label="Reading collaborators" />
        </div>
      </section>
    );
  }

  if (denied) {
    return (
      <section className="v-settings__section" aria-labelledby="collaborators-heading">
        {heading}
        <EmptyState
          title="You cannot see this application’s collaborators"
          description="Only the owner and admins of this application can see who collaborates on it."
        />
      </section>
    );
  }

  if (loadError !== null) {
    return (
      <section className="v-settings__section" aria-labelledby="collaborators-heading">
        {heading}
        <ErrorState
          title="Collaborators could not be read"
          description={loadError}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </section>
    );
  }

  if (view === null) return null;

  const closed = !view.capabilities.enabled;
  const pending = view.pendingRequests;

  return (
    <section className="v-settings__section" aria-labelledby="collaborators-heading">
      {heading}
      <p className="v-settings__hint">
        Collaborators can work on this application without owning it. Nothing here gives away
        ownership, deletion or the ability to hand the application to another account.
      </p>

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
        <p className="v-settings__hint" data-testid="access-closed">
          {view.capabilities.reason ?? 'Access requests are not available on this deployment.'}
        </p>
      ) : null}

      <h3 className="v-heading-4">People with access</h3>
      <ul className="v-sharing__people" data-testid="collaborators">
        {view.collaborators.map((person) => (
          <li key={person.memberRef} className="v-sharing__person">
            <div>
              <strong>{person.memberRef}</strong>
              <span className="v-settings__hint"> {sourceSentence(person)}</span>
              {person.inherited ? (
                <span className="v-settings__hint" data-testid="inherited-note">
                  {' '}
                  - inherited from a group, so change it there.
                </span>
              ) : null}
              {person.since !== null ? (
                <span className="v-settings__hint"> · since {formatMoment(person.since)}</span>
              ) : null}
            </div>
            <div className="v-sharing__person-actions">
              <Badge>{person.role}</Badge>
              {!closed && view.canManage && person.kind === 'collaborator' && !person.inherited ? (
                <>
                  <Select
                    aria-label={`Role for ${person.memberRef}`}
                    options={ROLE_OPTIONS}
                    value={person.role === 'owner' ? 'admin' : person.role}
                    onChange={(event) =>
                      void run(
                        () =>
                          changeCollaboratorRole(projectId, person.memberRef, {
                            role: event.target.value as GrantableRole,
                            revision: person.revision ?? 0,
                          }),
                        `${person.memberRef} is now ${event.target.value}.`,
                      )
                    }
                    disabled={busy}
                  />
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          removeCollaborator(projectId, person.memberRef, {
                            revision: person.revision ?? 0,
                          }),
                        `${person.memberRef} no longer has direct access.`,
                      )
                    }
                  >
                    Remove
                  </Button>
                </>
              ) : null}
            </div>
          </li>
        ))}
      </ul>

      <h3 className="v-heading-4">Access requests</h3>
      {pending.length === 0 ? (
        <p className="v-settings__hint" data-testid="access-empty">
          Nobody is waiting for access.
        </p>
      ) : (
        <ul className="v-sharing__invitations" data-testid="access-requests">
          {pending.map((request) => (
            <li key={request.id}>
              <div>
                <strong>{request.applicantRef}</strong> asked to {request.requestedRole}, until{' '}
                {formatMoment(request.expiresAt)}
                {request.explanation === null ? null : (
                  <span className="v-settings__hint"> - “{request.explanation}”</span>
                )}
              </div>
              {!closed && view.canManage ? (
                <div className="v-sharing__person-actions">
                  <Select
                    aria-label={`Role to grant ${request.applicantRef}`}
                    options={ROLE_OPTIONS}
                    value={roles[request.id] ?? request.requestedRole}
                    onChange={(event) =>
                      setRoles((current) => ({
                        ...current,
                        [request.id]: event.target.value as GrantableRole,
                      }))
                    }
                    disabled={busy}
                  />
                  <Button
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          approveRequest(request.id, {
                            role: roles[request.id] ?? request.requestedRole,
                            revision: request.revision,
                          }).then(() => undefined),
                        `${request.applicantRef} now has access as ${
                          roles[request.id] ?? request.requestedRole
                        }.`,
                      )
                    }
                  >
                    Approve
                  </Button>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={busy}
                    onClick={() =>
                      void run(
                        () =>
                          declineRequest(request.id, {
                            revision: request.revision,
                          }).then(() => undefined),
                        'The request was declined. No access was granted.',
                      )
                    }
                  >
                    Decline
                  </Button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {view.accessLink === null ? null : (
        <p className="v-settings__hint" data-testid="access-link">
          Access link code: <code>{view.accessLink.code}</code> - valid until{' '}
          {formatMoment(view.accessLink.expiresAt)}. Share it only with the account you want asking.
        </p>
      )}

      {view.history.length > 0 ? (
        <>
          <h3 className="v-heading-4">Access activity</h3>
          <ul className="v-sharing__history" data-testid="access-history">
            {view.history.map((event) => (
              <li key={event.id}>
                {formatMoment(event.occurredAt)} · {event.kind.replace(/[._]/g, ' ')} ·{' '}
                {event.actor}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
