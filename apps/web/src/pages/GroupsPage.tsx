/**
 * Workspace groups (Step 68).
 *
 * A group is a set of accounts that can be given access to applications at once.
 * This screen shows what the server says, and offers only what the server will
 * accept:
 *
 *  - when the deployment cannot verify accounts, every action is closed and the
 *    reason is on the page;
 *  - a group whose membership grants nothing says so, because a group is not
 *    access by itself;
 *  - a deleted group is shown as deleted with a way back, and states plainly that
 *    it grants nothing while it is deleted.
 */
import { useCallback, useEffect, useState } from 'react';
import { ApiError, errorMessage } from '../api/client';
import {
  createGroup,
  getSharingCapabilities,
  inviteToGroup,
  listGroups,
  removeGroupMember,
  revokeApplication,
  type GrantableRole,
  type GroupView,
  type SharingCapabilities,
} from '../api/sharing';
import { Badge, Button, EmptyState, ErrorState, Input, Select, Spinner } from '../components/ui';
import './groups.css';

const ROLE_OPTIONS: readonly { value: GrantableRole; label: string }[] = [
  { value: 'viewer', label: 'Viewer' },
  { value: 'editor', label: 'Editor' },
  { value: 'admin', label: 'Admin' },
];

function moment(iso: string): string {
  const when = new Date(iso);
  if (Number.isNaN(when.getTime())) return iso;
  return when.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

export function GroupsPage() {
  const [capabilities, setCapabilities] = useState<SharingCapabilities | null>(null);
  const [groups, setGroups] = useState<readonly GroupView[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [denied, setDenied] = useState(false);
  const [name, setName] = useState('');
  const [invitee, setInvitee] = useState('');
  const [inviteRole, setInviteRole] = useState<GrantableRole>('viewer');
  const [selected, setSelected] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError(null);
    setDenied(false);
    try {
      const [caps, list] = await Promise.all([getSharingCapabilities(), listGroups()]);
      setCapabilities(caps);
      setGroups(list);
      setSelected((current) => current ?? list[0]?.group.id ?? null);
    } catch (error) {
      if (error instanceof ApiError && error.status === 403) setDenied(true);
      else setLoadError(errorMessage(error));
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
      if (error instanceof ApiError && error.status === 409) {
        setActionError(
          'That change conflicts with a newer one, or the server cannot verify accounts yet. Reload to see where things stand.',
        );
      } else if (error instanceof ApiError && error.status === 403) {
        setActionError('Your role in that group does not allow this.');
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
      <div className="v-groups v-groups--pending" role="status" aria-live="polite">
        <Spinner aria-label="Reading your groups" />
      </div>
    );
  }

  if (denied) {
    return (
      <div className="v-groups">
        <EmptyState
          title="Groups need a verified account"
          description="This deployment cannot verify who is asking, so it will not show or change group membership."
        />
      </div>
    );
  }

  if (loadError !== null) {
    return (
      <div className="v-groups">
        <ErrorState
          title="Your groups could not be read"
          description={loadError}
          retry={{ label: 'Try again', onClick: () => void load() }}
        />
      </div>
    );
  }

  const closed = capabilities === null || !capabilities.enabled;
  const active = groups.find((group) => group.group.id === selected) ?? null;

  return (
    <div className="v-groups">
      <header className="v-groups__head">
        <div>
          <h1 className="v-heading-2">Workspace groups</h1>
          <p className="v-muted">
            A group is a set of accounts you can give application access to at once. Being in a
            group grants nothing on its own.
          </p>
        </div>
      </header>

      {closed ? (
        <p className="v-groups__closed" data-testid="groups-closed">
          {capabilities?.reason ?? 'Groups are not available on this deployment.'}
        </p>
      ) : null}
      {notice !== null ? (
        <p className="v-groups__notice" role="status" aria-live="polite">
          {notice}
        </p>
      ) : null}
      {actionError !== null ? (
        <p className="v-groups__error" role="alert">
          {actionError}
        </p>
      ) : null}

      <div className="v-groups__columns">
        <section className="v-groups__list" aria-label="Your groups">
          {groups.length === 0 ? (
            <EmptyState
              title="No groups yet"
              description={
                closed
                  ? 'Groups cannot be created until this deployment can verify accounts.'
                  : 'Create a group to give several people the same access at once.'
              }
            />
          ) : (
            <ul>
              {groups.map((entry) => (
                <li key={entry.group.id}>
                  <button
                    type="button"
                    className={
                      entry.group.id === selected
                        ? 'v-groups__row v-groups__row--selected'
                        : 'v-groups__row'
                    }
                    onClick={() => setSelected(entry.group.id)}
                    aria-current={entry.group.id === selected}
                  >
                    <span>{entry.group.name}</span>
                    <span className="v-muted">
                      {entry.members.length} member{entry.members.length === 1 ? '' : 's'}
                      {entry.group.status === 'deleted' ? ' · deleted' : ''}
                    </span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {!closed ? (
            <div className="v-groups__create">
              <Input
                label="New group"
                name="groupName"
                value={name}
                placeholder="Design"
                onChange={(event) => setName(event.target.value)}
              />
              <Button
                disabled={busy || name.trim() === ''}
                onClick={() =>
                  void run(async () => {
                    await createGroup({ name: name.trim() });
                    setName('');
                  }, 'The group was created.')
                }
              >
                Create group
              </Button>
            </div>
          ) : null}
        </section>

        <section className="v-groups__detail" aria-label="Group detail">
          {active === null ? (
            <EmptyState
              title="Choose a group"
              description="Pick a group to see its members and what it can reach."
            />
          ) : (
            <>
              <header className="v-groups__detail-head">
                <div>
                  <h2 className="v-heading-3">{active.group.name}</h2>
                  <p className="v-muted">
                    {active.group.description === '' ? 'No description.' : active.group.description}
                  </p>
                </div>
                <Badge tone={active.group.status === 'deleted' ? 'warning' : 'success'}>
                  {active.group.status}
                </Badge>
              </header>

              {active.group.status === 'deleted' ? (
                <p className="v-groups__closed">
                  This group is deleted, so it grants no access to anything. Restoring it brings
                  back its members and the applications it can reach.
                </p>
              ) : null}

              <h3 className="v-heading-4">Members</h3>
              <ul className="v-groups__members" data-testid="group-members">
                {active.members.map((member) => (
                  <li key={member.memberRef}>
                    <span>
                      {member.memberRef} <Badge>{member.role}</Badge>
                    </span>
                    <span className="v-muted">since {moment(member.addedAt)}</span>
                    {!closed && active.canManage && member.role !== 'owner' ? (
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() =>
                          void run(
                            () =>
                              removeGroupMember(active.group.id, member.memberRef, {
                                revision: member.revision,
                              }),
                            `${member.memberRef} was removed, and lost this group’s access at once.`,
                          )
                        }
                      >
                        Remove
                      </Button>
                    ) : null}
                  </li>
                ))}
              </ul>

              {active.invitations.filter((invitation) => invitation.status === 'pending').length >
              0 ? (
                <>
                  <h3 className="v-heading-4">Waiting to answer</h3>
                  <ul className="v-groups__invitations">
                    {active.invitations
                      .filter((invitation) => invitation.status === 'pending')
                      .map((invitation) => (
                        <li key={invitation.id}>
                          {invitation.inviteeRef} as {invitation.role}, until{' '}
                          {moment(invitation.expiresAt)}
                        </li>
                      ))}
                  </ul>
                </>
              ) : null}

              {!closed && active.canManage ? (
                <div className="v-groups__invite">
                  <Input
                    label="Invite to this group"
                    name="groupInvitee"
                    value={invitee}
                    placeholder="Their sign-in address"
                    onChange={(event) => setInvitee(event.target.value)}
                  />
                  <Select
                    label="Role"
                    name="groupInviteRole"
                    options={ROLE_OPTIONS}
                    value={inviteRole}
                    onChange={(event) => setInviteRole(event.target.value as GrantableRole)}
                  />
                  <Button
                    disabled={busy || invitee.trim() === ''}
                    onClick={() =>
                      void run(async () => {
                        await inviteToGroup(active.group.id, {
                          invitee: invitee.trim(),
                          role: inviteRole,
                        });
                        setInvitee('');
                      }, 'The invitation was sent.')
                    }
                  >
                    Send invitation
                  </Button>
                </div>
              ) : null}

              <h3 className="v-heading-4">Applications this group can reach</h3>
              {active.grants.length === 0 ? (
                <p className="v-muted">
                  None yet. Grant access from an application’s sharing settings, or from here once
                  the group has members.
                </p>
              ) : (
                <ul className="v-groups__grants" data-testid="group-grants">
                  {active.grants.map((grant) => (
                    <li key={grant.projectId}>
                      <span>
                        {grant.applicationName} <Badge>{grant.role}</Badge>
                      </span>
                      {!closed && active.canManage ? (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={busy}
                          onClick={() =>
                            void run(
                              () => revokeApplication(active.group.id, grant.projectId),
                              'That application is no longer shared with this group.',
                            )
                          }
                        >
                          Revoke
                        </Button>
                      ) : null}
                    </li>
                  ))}
                </ul>
              )}

              {active.history.length > 0 ? (
                <>
                  <h3 className="v-heading-4">History</h3>
                  <ul className="v-groups__history" data-testid="group-history">
                    {active.history.map((event) => (
                      <li key={event.id}>
                        {moment(event.occurredAt)} · {event.kind.replace(/\./g, ' ')} ·{' '}
                        {event.actor}
                      </li>
                    ))}
                  </ul>
                </>
              ) : null}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
