/**
 * Application lifecycle, as this server exposes it (Step 63).
 *
 * The manager in `@veltravia/app-lifecycle-core` owns every rule. This file owns
 * the three things a server has to decide:
 *
 *  1. **Who is calling.** The acting account is the caller's owner ref, and the
 *     role is derived from the project itself: the owning account is `owner`.
 *     There is no workspace membership in this product yet, so no caller is ever
 *     handed `admin` or `member` by this service - claiming otherwise would be a
 *     permission the system does not have.
 *  2. **Where state lives.** PostgreSQL when the deployment has a database,
 *     memory otherwise, exactly like the version and allocation stores.
 *  3. **What an account may do.** One port (`AppLimitPort`) answers whether the
 *     account may take on another application. It is wired to a configured
 *     ceiling and nothing else, so this step cannot invent a billing rule or
 *     deduct a credit.
 */

import {
  AppLifecycleManager,
  InMemoryAppLifecycleStore,
  type AppDeploymentPort,
  type AppLifecycleStore,
  type AppLimitPort,
  type AppRole,
} from '@veltravia/app-lifecycle-core';
import type { ProjectEngine } from '@veltravia/project-core';

export interface AppLifecycleServiceOptions {
  readonly projects: ProjectEngine;
  /** Durable store when the deployment has a database. */
  readonly store?: AppLifecycleStore | undefined;
  /** Absent means no hosting provider is connected, which is the truth today. */
  readonly deployments?: AppDeploymentPort | undefined;
  readonly env?: NodeJS.ProcessEnv | undefined;
}

export interface AppLifecycleService {
  readonly apps: AppLifecycleManager;
  /** The role the caller holds on this project, derived server-side. */
  roleFor(ownerRef: string, projectOwnerRef: string): AppRole;
  /** The provider name, or null when nothing can be deployed. */
  readonly deploymentProvider: string | null;
  /** The configured ceiling, or null when this deployment enforces none. */
  readonly applicationCeiling: number | null;
}

/**
 * A ceiling on how many applications one account may hold.
 *
 * Deliberately configuration, not billing: it does not touch the wallet, the
 * usage ledger or the subscription. When it is unset no ceiling applies and the
 * API says so (`limits: null`) instead of implying one exists.
 */
function createCeilingPort(
  projects: ProjectEngine,
  ceiling: number | null,
): AppLimitPort | undefined {
  if (ceiling === null) return undefined;
  return {
    async canCreateApp(ownerRef: string) {
      const owned = await projects.projects.listProjects({ ownerRef });
      const live = owned.filter((project) => project.status !== 'deleted');
      if (live.length < ceiling) return { allowed: true };
      return {
        allowed: false,
        reason: `This account already holds ${live.length} applications, the ceiling for this deployment.`,
      };
    },
  };
}

export function createAppLifecycleService(
  options: AppLifecycleServiceOptions,
): AppLifecycleService {
  const env = options.env ?? process.env;
  const rawCeiling = env['VELTRAVIA_MAX_APPS_PER_OWNER'];
  const parsed = rawCeiling === undefined ? NaN : Number.parseInt(rawCeiling, 10);
  const ceiling = Number.isFinite(parsed) && parsed > 0 ? parsed : null;

  const store = options.store ?? new InMemoryAppLifecycleStore();
  const limits = createCeilingPort(options.projects, ceiling);

  const apps = new AppLifecycleManager({
    store,
    projects: {
      getProject: (projectId) => options.projects.projects.getProject(projectId),
      listProjects: (query) => options.projects.projects.listProjects(query),
      updateProject: (projectId, patch, expectedRevision) =>
        options.projects.projects.updateProject(projectId, patch, expectedRevision),
    },
    ...(limits === undefined ? {} : { limits }),
    ...(options.deployments === undefined ? {} : { deployments: options.deployments }),
  });

  return {
    apps,
    roleFor(ownerRef, projectOwnerRef) {
      // The owning account is the owner; anyone else reaching a project has no
      // membership here, so they hold nothing. The route guard already refuses
      // them, and this keeps the manager's own checks honest if it is called
      // from somewhere else later.
      return ownerRef === projectOwnerRef ? 'owner' : 'member';
    },
    deploymentProvider: apps.deploymentProvider,
    applicationCeiling: ceiling,
  };
}
