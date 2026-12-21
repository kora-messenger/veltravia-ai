/**
 * Application sharing, on the application's settings page (Step 68).
 *
 * The panel has one rule it must never break: it must not offer an action the
 * server will refuse, and it must not imply access that does not exist. So it
 * renders from the server's answer:
 *
 *  - `capabilities.enabled` false (this deployment cannot verify accounts) shows
 *    the reason and NO invitation form at all;
 *  - a member list that came from rows shows each person's role and where the
 *    role comes from - a direct share or a named group - because "why can this
 *    person edit my application" must be answerable from the screen;
 *  - a pending invitation shows its expiry and whether it can be withdrawn;
 *  - denied, conflict, expired and failed each have their own line.
 */
import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage } from '../../api/client';
import {
  answerInvitation,
  changeMemberRole,
  getProjectSharing,
  inviteToApplication,
  removeMember,
  type GrantableRole,
  type ProjectSharingView,
} from '../../api/sharing';
import { Badge, Button, EmptyState, ErrorState, Input, Select, Spinner } from '../../components/ui';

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

function sourceSentence(sources: ProjectSharingView['members'][number]['sources']): string {
  const parts: string[] = [];
  for (const source of sources) {
    if (source.kind === 'owner') parts.push('owner');
    else if (source.kind === 'share') parts.push(`shared directly as ${source.role}`);
    else parts.push(`via the group ${source.groupName ?? 'unknown'}`);
  }
  return parts.join(' · ');
}

export function SharingPanel({ projectId }: { readonly projectId: string }) {
  const [view, setView] = useState<ProjectSharingView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [invitee, setInvitee] = useState('');
  const [role, setRole] = useState<GrantableRole>('viewer');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setDenied(false);
    try {
      setView(await getProjectSharing(projectId));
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
        setActionError('That invitation expired, so nothing changed.');
      } else if (error instanceof ApiError && error.status === 403) {
        setActionError('Your role does not allow that.');
      } else {
        setActionError(errorMessage(error));
      }
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="v-settings__section" aria-labelledby="sharing-heading">
        <h2 className="v-heading-3" id="sharing-heading">
          Sharing
        </h2>
        <div className="v-settings__pending" role="status" aria-live="polite">
          <Spinner aria-label="Reading who has access" />
        </div>
      </section>
    );
  }

  if (denied) {
    return (
      <section className="v-settings__section" aria-labelledby="sharing-heading">
        <h2 className="v-heading-3" id="sharing-heading">
          Sharing
        </h2>
        <EmptyState
          title="You cannot see who has access"
          description="Only the owner and admins of this application can see its sharing settings."
        />
      </section>
    );
  }

  if (loadError !== null) {
    return (
      <section className="v-settings__section" aria-labelledby="sharing-heading">
        <h2 className="v-heading-3" id="sharing-heading">
          Sharing
        </h2>
        <ErrorState
          title="Sharing could not be read"
          description={loadError}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </section>
    );
  }

  if (view === null) return null;

  const closed = !view.capabilities.enabled;
  const pending = view.invitations.filter((invitation) => invitation.status === 'pending');

  return (
    <section className="v-settings__section" aria-labelledby="sharing-heading">
      <h2 className="v-heading-3" id="sharing-heading">
        Sharing
      </h2>
      <p className="v-settings__hint">
        Sharing lets another account work on this application. It does not move ownership, and a
        shared member never reaches your other applications, your files or your billing.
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
        <p className="v-settings__hint" data-testid="sharing-closed">
          {view.capabilities.reason ?? 'Sharing is not available on this deployment.'}
        </p>
      ) : null}

      <dl className="v-settings__facts">
        <dt>Owner</dt>
        <dd>{view.ownerRef}</dd>
        <dt>Your role</dt>
        <dd>
          <Badge>{view.callerRole ?? 'none'}</Badge>
        </dd>
      </dl>

      <h3 className="v-heading-4">People with access</h3>
      <ul className="v-sharing__people" data-testid="sharing-members">
        {view.members.map((member) => (
          <li key={member.memberRef} className="v-sharing__person">
            <div>
              <strong>{member.memberRef}</strong>
              <span className="v-settings__hint"> {sourceSentence(member.sources)}</span>
            </div>
            <div className="v-sharing__person-actions">
              <Badge>{member.role}</Badge>
              {!closed && view.canManage && member.kind === 'member' ? (
                <>
                  <Select
                    aria-label={`Role for ${member.memberRef}`}
                    options={ROLE_OPTIONS}
                    value={member.role === 'owner' ? 'admin' : member.role}
                    onChange={(event) =>
                      void run(
                        () =>
                          changeMemberRole(projectId, member.memberRef, {
                            role: event.target.value as GrantableRole,
                            revision: member.revision ?? 0,
                          }),
                        `${member.memberRef} is now ${event.target.value}.`,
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
                          removeMember(projectId, member.memberRef, {
                            revision: member.revision ?? 0,
                          }),
                        `${member.memberRef} no longer has direct access.`,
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

      <h3 className="v-heading-4">Invitations</h3>
      {pending.length === 0 ? (
        <p className="v-settings__hint">No invitation is waiting.</p>
      ) : (
        <ul className="v-sharing__invitations" data-testid="sharing-invitations">
          {pending.map((invitation) => (
            <li key={invitation.id}>
              {invitation.inviteeRef} as {invitation.role}, waiting until{' '}
              {formatMoment(invitation.expiresAt)}
              {view.canManage ? (
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  onClick={() =>
                    void run(
                      () =>
                        answerInvitation(invitation.id, 'revoke', {
                          revision: invitation.revision,
                        }),
                      'The invitation was withdrawn.',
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

      {!closed && view.canManage ? (
        <div className="v-settings__field">
          <Input
            label="Invite an account"
            name="sharingInvitee"
            value={invitee}
            placeholder="Their sign-in address"
            onChange={(event) => setInvitee(event.target.value)}
          />
          <Select
            label="Role"
            name="sharingRole"
            options={ROLE_OPTIONS}
            value={role}
            onChange={(event) => setRole(event.target.value as GrantableRole)}
          />
          <Button
            disabled={busy || invitee.trim() === ''}
            onClick={() =>
              void run(
                () => inviteToApplication(projectId, { invitee: invitee.trim(), role }),
                'The invitation was sent. Nothing changes until it is accepted.',
              )
            }
          >
            Send invitation
          </Button>
        </div>
      ) : null}

      {view.grants.length > 0 ? (
        <>
          <h3 className="v-heading-4">Groups with access</h3>
          <ul className="v-sharing__grants" data-testid="sharing-grants">
            {view.grants.map((grant) => (
              <li key={grant.groupId}>
                {grant.groupName} - every member, as {grant.role}
              </li>
            ))}
          </ul>
        </>
      ) : null}

      {view.history.length > 0 ? (
        <>
          <h3 className="v-heading-4">Access history</h3>
          <ul className="v-sharing__history" data-testid="sharing-history">
            {view.history.map((event) => (
              <li key={event.id}>
                {formatMoment(event.occurredAt)} · {event.kind.replace(/\./g, ' ')} · {event.actor}
              </li>
            ))}
          </ul>
        </>
      ) : null}
    </section>
  );
}
