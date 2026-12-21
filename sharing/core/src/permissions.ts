/**
 * The permission model, in one place.
 *
 * Three rules this file exists to keep:
 *
 *  1. **Ownership is never a grant.** No role below `owner` carries
 *     `transfer_ownership` or `delete_application`, so a shared member cannot
 *     hand the application on or destroy it. Those two answers come from the
 *     project row and nowhere else.
 *  2. **A role is a ceiling, not a guess.** `permissionsFor` is the only place
 *     that maps a role to what it may do; the manager asks it instead of
 *     testing roles inline, so a new permission cannot be granted by accident.
 *  3. **The strongest source wins, and it can only ever be as strong as the
 *     grant.** A member who is an editor directly and a viewer through a group
 *     is an editor. Nobody reaches `owner` by being in enough groups.
 */

import {
  GRANTABLE_ROLES,
  SHARE_PERMISSIONS,
  type GrantableRole,
  type SharePermission,
  type ShareRole,
} from './types.js';

const TABLE: Readonly<Record<ShareRole, readonly SharePermission[]>> = {
  owner: [
    'view',
    'edit',
    'manage_members',
    'manage_sharing',
    'delete_application',
    'transfer_ownership',
  ],
  admin: ['view', 'edit', 'manage_members', 'manage_sharing'],
  editor: ['view', 'edit'],
  viewer: ['view'],
};

/** Strength order, used when two sources disagree. */
const RANK: Readonly<Record<ShareRole, number>> = {
  owner: 4,
  admin: 3,
  editor: 2,
  viewer: 1,
};

export function isGrantableRole(value: unknown): value is GrantableRole {
  return typeof value === 'string' && (GRANTABLE_ROLES as readonly string[]).includes(value);
}

export function permissionsFor(role: ShareRole): readonly SharePermission[] {
  return TABLE[role];
}

export function can(role: ShareRole | null, permission: SharePermission): boolean {
  if (role === null) return false;
  return TABLE[role].includes(permission);
}

/** The stronger of two roles. `null` means "no access at all". */
export function strongestRole(a: ShareRole | null, b: ShareRole | null): ShareRole | null {
  if (a === null) return b;
  if (b === null) return a;
  return RANK[a] >= RANK[b] ? a : b;
}

export function roleRank(role: ShareRole): number {
  return RANK[role];
}

/** Every permission name, for a capability response that does not guess. */
export function allPermissions(): readonly SharePermission[] {
  return SHARE_PERMISSIONS;
}
