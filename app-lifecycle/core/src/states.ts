/**
 * The application lifecycle: states, the transitions allowed between them, who
 * may perform each one, and the guards that make a transition depend on more
 * than the state alone.
 *
 * WHY SERVER-CONTROLLED: a client may ask for a transition; it may never declare
 * one. The state is read from storage, the move is checked against this table,
 * the actor's role is checked against the same entry, and only then is the new
 * state written. Anything not in the table is refused - there is no "set state"
 * operation anywhere in the system.
 *
 * The one rule the whole design turns on: **a failed deployment must not destroy
 * a working production version.** So `deploying` does not lead to
 * `deployment_failed` when the application already serves a successful
 * production deployment; the deployment record fails and the application stays
 * `published`. See `resolveDeploymentFailure`.
 */

import { AppLifecycleError } from './errors.js';

export const APP_LIFECYCLE_STATES = [
  'draft',
  'creating',
  'active',
  'development',
  'preview',
  'published',
  'deployment_pending',
  'deploying',
  'deployment_failed',
  'suspended',
  'archived',
  'deletion_pending',
  'deleted',
] as const;

export type AppLifecycleState = (typeof APP_LIFECYCLE_STATES)[number];

export const APP_ROLES = ['owner', 'admin', 'member', 'system'] as const;
export type AppRole = (typeof APP_ROLES)[number];

export interface TransitionRule {
  /** Roles allowed to perform this transition. `system` is never a caller. */
  readonly roles: readonly AppRole[];
  /** True when the action throws away work or takes the app out of service. */
  readonly destructive: boolean;
  /** True when the transition needs an explicit confirmation in the request. */
  readonly requiresConfirmation: boolean;
  /** Human-readable purpose, used in the audit trail and the API docs. */
  readonly action: string;
}

/**
 * The transition table. Read as "from -> to".
 *
 * Notable choices:
 *  - `deleted` is Trash. Step 63 left it terminal; Step 64 gives it one way back,
 *    to `archived`, and only while the retention window is open. Nothing leads
 *    from it to a serving state, so a restore cannot publish an application.
 *  - Deleting always goes through `deletion_pending`, so a delete is a two-step
 *    move that can be cancelled before the data is gone.
 *  - `creating` is a system-only state (the platform is still making the app);
 *    a user cannot push an app into it.
 *  - `published` needs a successful production deployment (`guardPublish`).
 */
export const APP_LIFECYCLE_TRANSITIONS: Readonly<
  Record<AppLifecycleState, Readonly<Partial<Record<AppLifecycleState, TransitionRule>>>>
> = {
  draft: {
    creating: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-creation',
    },
    development: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-development',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  creating: {
    active: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'finish-creation',
    },
    draft: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'creation-failed',
    },
    deletion_pending: {
      roles: ['owner', 'system'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  active: {
    development: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-development',
    },
    preview: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-preview',
    },
    deployment_pending: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'request-deployment',
    },
    suspended: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'suspend',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  development: {
    active: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'return-to-active',
    },
    preview: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-preview',
    },
    deployment_pending: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'request-deployment',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  preview: {
    published: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'publish',
    },
    development: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-development',
    },
    active: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'return-to-active',
    },
    deployment_pending: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'request-deployment',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  published: {
    development: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-development',
    },
    preview: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-preview',
    },
    deployment_pending: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'request-deployment',
    },
    suspended: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'suspend',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  deployment_pending: {
    deploying: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'deployment-started',
    },
    /* A provider may report the outcome without an observable running phase, so
       success is reachable straight from `deployment_pending`. */
    published: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'deployment-succeeded',
    },
    deployment_failed: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'deployment-refused',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  deploying: {
    published: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'deployment-succeeded',
    },
    deployment_failed: {
      roles: ['system'],
      destructive: false,
      requiresConfirmation: false,
      action: 'deployment-failed',
    },
  },
  deployment_failed: {
    deployment_pending: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'retry-deployment',
    },
    published: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'publish',
    },
    development: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'start-development',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  suspended: {
    active: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'reactivate',
    },
    published: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'reactivate',
    },
    archived: {
      roles: ['owner'],
      destructive: false,
      requiresConfirmation: false,
      action: 'archive',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  archived: {
    active: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'reactivate',
    },
    published: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'reactivate',
    },
    deletion_pending: {
      roles: ['owner'],
      destructive: true,
      requiresConfirmation: true,
      action: 'request-deletion',
    },
  },
  deletion_pending: {
    deleted: {
      roles: ['owner', 'system'],
      destructive: true,
      requiresConfirmation: true,
      action: 'delete',
    },
    archived: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'cancel-deletion',
    },
  },
  // Step 64: `deleted` means "in Trash", not "gone". It leads back to `archived`
  // inside the retention window (the manager checks the deadline and the Trash
  // entry, which the table alone cannot see). Permanent deletion is not a state:
  // it removes the application, and the Trash record that survives it is the
  // tombstone. There is no move from `deleted` to anything serving, so a restore
  // can never publish an application by accident.
  deleted: {
    archived: {
      roles: ['owner', 'admin'],
      destructive: false,
      requiresConfirmation: false,
      action: 'restore',
    },
  },
};

export function isAppLifecycleState(value: unknown): value is AppLifecycleState {
  return typeof value === 'string' && (APP_LIFECYCLE_STATES as readonly string[]).includes(value);
}

/** The rule for one move, or null when the move is not allowed at all. */
export function transitionRule(
  from: AppLifecycleState,
  to: AppLifecycleState,
): TransitionRule | null {
  return APP_LIFECYCLE_TRANSITIONS[from][to] ?? null;
}

export function canTransition(
  from: AppLifecycleState,
  to: AppLifecycleState,
  role: AppRole,
): boolean {
  const rule = transitionRule(from, to);
  return rule !== null && rule.roles.includes(role);
}

/** Every move allowed out of a state, for the UI to offer only what is real. */
export function allowedTransitions(
  from: AppLifecycleState,
  role: AppRole,
): { to: AppLifecycleState; action: string; destructive: boolean }[] {
  const table = APP_LIFECYCLE_TRANSITIONS[from];
  const moves: { to: AppLifecycleState; action: string; destructive: boolean }[] = [];
  for (const [to, rule] of Object.entries(table) as [AppLifecycleState, TransitionRule][]) {
    if (rule.roles.includes(role)) {
      moves.push({ to, action: rule.action, destructive: rule.destructive });
    }
  }
  return moves;
}

/**
 * Asserts a move is legal for the actor, distinguishing the two refusals:
 * a move that does not exist at all (409) from one that exists but is not this
 * actor's to make (403). The distinction is deliberate: the first is a bad
 * request, the second is a permission answer, and neither leaks the other.
 */
export function assertTransition(
  from: AppLifecycleState,
  to: AppLifecycleState,
  role: AppRole,
): TransitionRule {
  const rule = transitionRule(from, to);
  if (rule === null) {
    throw new AppLifecycleError(
      'LIFECYCLE_INVALID_TRANSITION',
      `An application cannot go from ${from} to ${to}.`,
    );
  }
  if (!rule.roles.includes(role)) {
    throw new AppLifecycleError(
      'LIFECYCLE_FORBIDDEN_ROLE',
      `A ${role} may not ${rule.action} this application.`,
    );
  }
  return rule;
}

/** States in which the application is out of service on purpose. */
export const OUT_OF_SERVICE_STATES: readonly AppLifecycleState[] = [
  'suspended',
  'archived',
  'deletion_pending',
  'deleted',
];

export function isOutOfService(state: AppLifecycleState): boolean {
  return OUT_OF_SERVICE_STATES.includes(state);
}

/**
 * What a failed deployment does to the application.
 *
 * The rule from the roadmap, in code: a deployment that fails while the
 * application already serves a successful production deployment leaves the
 * application where it is. Only an application with nothing serving moves to
 * `deployment_failed`, because that is the only case where the failure is the
 * application's current state.
 */
export function resolveDeploymentFailure(input: {
  readonly current: AppLifecycleState;
  readonly hasServingProduction: boolean;
}): AppLifecycleState {
  // Something is serving, so the application goes back to serving: the failed
  // attempt is a line in the deployment history, not the application's state.
  if (input.hasServingProduction) return 'published';
  if (input.current === 'deploying' || input.current === 'deployment_pending') {
    return 'deployment_failed';
  }
  return input.current;
}

/** States an application may start a deployment from. */
export const DEPLOYABLE_STATES: readonly AppLifecycleState[] = [
  'active',
  'development',
  'preview',
  'published',
  'deployment_failed',
];

export function canDeployFrom(state: AppLifecycleState): boolean {
  return DEPLOYABLE_STATES.includes(state);
}
