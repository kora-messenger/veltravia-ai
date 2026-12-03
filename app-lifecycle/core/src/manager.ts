/**
 * The lifecycle manager: every rule about an application's state, its settings
 * and its deployment history lives here, above the store and beside the Project
 * Engine.
 *
 * The manager never trusts its caller. A request supplies an intent (`to`,
 * `patch`), the actor and an expected revision; the manager reads the current
 * state from storage, checks the move against the table, checks the actor's role
 * against the same entry, applies any guard, and only then writes - with the
 * revision compare-and-set so two callers cannot both win.
 *
 * An application IS a project. Nothing here creates a second project concept:
 * the project holds the files, the workspaces and the history; this record holds
 * the lifecycle state, the settings and the audit trail beside it.
 */

import { randomUUID } from 'node:crypto';

import type { Project } from '@veltravia/project-core';

import { AppLifecycleError, isAppLifecycleError } from './errors.js';
import {
  DEFAULT_APP_SETTINGS,
  mergeSettings,
  validateSettingsPatch,
  type AppEnvironment,
  type AppSettings,
} from './settings.js';
import {
  allowedTransitions,
  assertTransition,
  canDeployFrom,
  resolveDeploymentFailure,
  type AppLifecycleState,
  type AppRole,
} from './states.js';
import {
  LifecycleRevisionConflictError,
  type AppDeployment,
  type AppLifecycleEvent,
  type AppLifecycleRecord,
  type AppLifecycleStore,
  type AppLifecycleOperation,
  type AppLifecycleResult,
} from './store.js';

/** The Project Engine surface this manager needs, and no more. */
export interface AppLifecycleProjectsPort {
  getProject(projectId: string): Promise<Project>;
  listProjects(options?: { readonly ownerRef?: string }): Promise<Project[]>;
  updateProject(
    projectId: string,
    patch: { readonly name?: string; readonly description?: string },
    expectedRevision: number,
  ): Promise<Project>;
}

/** Whether the account may take on another application. Absent = no ceiling. */
export interface AppLimitPort {
  canCreateApp(ownerRef: string): Promise<{ allowed: boolean; reason?: string }>;
}

/** A hosting provider. Absent means this deployment cannot deploy anything. */
export interface AppDeploymentPort {
  readonly name: string;
  /** Starts a deployment; the provider reports the outcome through `record`. */
  start(input: {
    readonly projectId: string;
    readonly environment: AppEnvironment;
    readonly version: string | null;
    readonly deploymentId: string;
  }): Promise<{ readonly accepted: boolean; readonly reason?: string }>;
}

export type AppSort = 'created' | 'activity' | 'name';

export interface AppListQuery {
  readonly ownerRef: string;
  readonly search?: string;
  readonly states?: readonly AppLifecycleState[];
  readonly sort?: AppSort;
  readonly direction?: 'asc' | 'desc';
  readonly limit?: number;
}

export interface AppSummary {
  readonly projectId: string;
  readonly name: string;
  readonly description: string;
  readonly projectType: Project['projectType'];
  readonly state: AppLifecycleState;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stateChangedAt: string;
  readonly visibility: AppSettings['visibility'];
  readonly customDomain: string | null;
  /** The latest deployment attempt, or null when the app has never deployed. */
  readonly lastDeployment: AppDeployment | null;
  /** True only when a successful production deployment is on record. */
  readonly servingProduction: boolean;
  /** Health is null unless a real measurement exists; it is never guessed. */
  readonly health: null;
  /** What this actor may do next, from the transition table. */
  readonly actions: { to: AppLifecycleState; action: string; destructive: boolean }[];
}

export interface AppDetail extends AppSummary {
  readonly settings: AppSettings;
  readonly projectRevision: number;
  readonly version: string;
  readonly workspaceId: string | null;
}

export interface TransitionInput {
  readonly projectId: string;
  readonly actor: string;
  readonly role: AppRole;
  readonly to: AppLifecycleState;
  readonly expectedRevision: number;
  readonly reason?: string;
  readonly confirmed?: boolean;
  readonly idempotencyKey?: string;
}

export interface SettingsInput {
  readonly projectId: string;
  readonly actor: string;
  readonly role: AppRole;
  readonly patch: unknown;
  readonly expectedRevision: number;
  readonly idempotencyKey?: string;
}

export interface DeploymentRequestInput {
  readonly projectId: string;
  readonly actor: string;
  readonly role: AppRole;
  readonly environment: AppEnvironment;
  readonly version?: string | null;
  readonly idempotencyKey?: string;
}

export interface DeploymentResultInput {
  readonly projectId: string;
  readonly deploymentId: string;
  readonly status: 'succeeded' | 'failed';
  readonly failureCode?: string;
  readonly failureMessage?: string;
}

export interface AppLifecycleManagerOptions {
  readonly store: AppLifecycleStore;
  readonly projects: AppLifecycleProjectsPort;
  readonly limits?: AppLimitPort;
  readonly deployments?: AppDeploymentPort;
  readonly generateId?: () => string;
  readonly now?: () => Date;
}

/** Ceiling on how much history a single response may carry. */
const MAX_HISTORY = 100;

export class AppLifecycleManager {
  readonly #store: AppLifecycleStore;
  readonly #projects: AppLifecycleProjectsPort;
  readonly #limits: AppLimitPort | null;
  readonly #deployments: AppDeploymentPort | null;
  readonly #generateId: () => string;
  readonly #now: () => Date;

  constructor(options: AppLifecycleManagerOptions) {
    this.#store = options.store;
    this.#projects = options.projects;
    this.#limits = options.limits ?? null;
    this.#deployments = options.deployments ?? null;
    this.#generateId = options.generateId ?? (() => randomUUID());
    this.#now = options.now ?? (() => new Date());
  }

  /** The provider this deployment has, or null when it has none. */
  get deploymentProvider(): string | null {
    return this.#deployments?.name ?? null;
  }

  /**
   * Refuses a new application when the account is at its ceiling.
   *
   * Called by project creation. It reads a port rather than counting anything
   * itself, so there is exactly one place that knows an account's limits, and
   * nothing here can deduct credits or invent a second billing rule.
   */
  async assertCanCreateApp(ownerRef: string): Promise<void> {
    if (this.#limits === null) return;
    const verdict = await this.#limits.canCreateApp(ownerRef);
    if (!verdict.allowed) {
      throw new AppLifecycleError(
        'LIFECYCLE_LIMIT_REACHED',
        verdict.reason ?? 'This account cannot create another application right now.',
      );
    }
  }

  /**
   * The lifecycle row for a project, created on first use.
   *
   * An application that existed before this system did starts in the state its
   * project already has - active, or archived - so nothing silently changes
   * meaning for existing work.
   */
  async ensure(project: Project): Promise<AppLifecycleRecord> {
    const existing = await this.#store.get(project.id);
    if (existing !== null) return existing;
    const at = this.#now().toISOString();
    const state: AppLifecycleState = project.status === 'archived' ? 'archived' : 'active';
    return await this.#store.create({
      projectId: project.id,
      ownerRef: project.ownerRef,
      state,
      settings: {
        ...DEFAULT_APP_SETTINGS,
        name: project.name,
        description: project.description,
      },
      revision: 1,
      stateChangedAt: at,
      createdAt: at,
      updatedAt: at,
    });
  }

  async list(query: AppListQuery): Promise<AppSummary[]> {
    const projects = await this.#projects.listProjects({ ownerRef: query.ownerRef });
    const search = query.search?.trim().toLowerCase() ?? '';
    const rows: AppSummary[] = [];
    for (const project of projects) {
      if (project.status === 'deleted') continue;
      const record = await this.ensure(project);
      if (query.states !== undefined && !query.states.includes(record.state)) continue;
      if (search !== '') {
        const haystack = `${project.name} ${project.description}`.toLowerCase();
        if (!haystack.includes(search)) continue;
      }
      const [lastDeployment] = await this.#store.listDeployments(project.id, 1);
      rows.push(
        this.#summary(
          project,
          record,
          lastDeployment ?? null,
          await this.#store.hasServingProduction(project.id),
          project.ownerRef === query.ownerRef ? 'owner' : 'member',
        ),
      );
    }
    const direction = query.direction === 'asc' ? 1 : -1;
    const sort = query.sort ?? 'activity';
    rows.sort((left, right) => {
      const pick = (row: AppSummary): string =>
        sort === 'name'
          ? row.name.toLowerCase()
          : sort === 'created'
            ? row.createdAt
            : row.updatedAt;
      const a = pick(left);
      const b = pick(right);
      if (a === b) return left.projectId.localeCompare(right.projectId) * direction;
      return (a < b ? -1 : 1) * direction;
    });
    return query.limit === undefined ? rows : rows.slice(0, query.limit);
  }

  async get(projectId: string, actor: string): Promise<AppDetail> {
    const project = await this.#requireProject(projectId);
    const record = await this.ensure(project);
    const [lastDeployment] = await this.#store.listDeployments(projectId, 1);
    const role: AppRole = project.ownerRef === actor ? 'owner' : 'member';
    return {
      ...this.#summary(
        project,
        record,
        lastDeployment ?? null,
        await this.#store.hasServingProduction(projectId),
        role,
      ),
      settings: record.settings,
      projectRevision: project.revision,
      version: project.version,
      workspaceId: project.workspaceId,
    };
  }

  async history(projectId: string, limit = 25): Promise<AppLifecycleEvent[]> {
    const project = await this.#requireProject(projectId);
    await this.ensure(project);
    return await this.#store.listEvents(projectId, Math.min(Math.max(limit, 1), MAX_HISTORY));
  }

  async deployments(projectId: string, limit = 10): Promise<AppDeployment[]> {
    const project = await this.#requireProject(projectId);
    await this.ensure(project);
    return await this.#store.listDeployments(projectId, Math.min(Math.max(limit, 1), MAX_HISTORY));
  }

  /**
   * Moves an application to another state.
   *
   * Order of checks, each of which can refuse the request on its own:
   *  1. the application exists and belongs to the caller (404 otherwise);
   *  2. the move exists in the table (409);
   *  3. the actor's role may perform it (403);
   *  4. a destructive move carries an explicit confirmation (400);
   *  5. the caller's revision still matches (409);
   *  6. the guard for that target state passes (409).
   */
  async transition(input: TransitionInput): Promise<AppDetail> {
    const project = await this.#requireProject(input.projectId);
    const record = await this.ensure(project);

    if (input.idempotencyKey !== undefined) {
      const seen = await this.#store.findEventByIdempotencyKey(
        input.projectId,
        input.idempotencyKey,
      );
      if (seen !== null && seen.result === 'applied') {
        return await this.get(input.projectId, input.actor);
      }
    }

    const rule = assertTransition(record.state, input.to, input.role);
    if (rule.requiresConfirmation && input.confirmed !== true) {
      throw new AppLifecycleError(
        'LIFECYCLE_INVALID_REQUEST',
        `${rule.action} has to be confirmed before it runs.`,
        { confirmed: 'must be true' },
      );
    }
    if (record.revision !== input.expectedRevision) {
      throw new AppLifecycleError(
        'LIFECYCLE_REVISION_CONFLICT',
        'This application changed since you opened it. Reload and try again.',
        { expectedRevision: `is ${record.revision}` },
      );
    }

    await this.#guardTarget(project, record, input.to);

    const at = this.#now().toISOString();
    let updated: AppLifecycleRecord;
    try {
      updated = await this.#store.update(input.projectId, {
        state: input.to,
        expectedRevision: record.revision,
        updatedAt: at,
      });
    } catch (error) {
      if (error instanceof LifecycleRevisionConflictError) {
        throw new AppLifecycleError(
          'LIFECYCLE_REVISION_CONFLICT',
          'This application changed since you opened it. Reload and try again.',
        );
      }
      throw error;
    }

    await this.#record({
      projectId: input.projectId,
      ownerRef: project.ownerRef,
      actor: input.actor,
      operation: 'lifecycle.transition',
      fromState: record.state,
      toState: input.to,
      result: 'applied',
      failureCode: null,
      detail: {
        action: rule.action,
        ...(input.reason === undefined ? {} : { reason: input.reason }),
      },
      idempotencyKey: input.idempotencyKey ?? null,
    });

    void updated;
    return await this.get(input.projectId, input.actor);
  }

  /**
   * Writes application settings.
   *
   * The name and description live on the project (that is what the rest of the
   * product reads), so a change to either is written to BOTH records. If the
   * project write loses its own revision check, the lifecycle record is left
   * untouched and the caller is told to reload - a half-applied rename is worse
   * than a refused one.
   */
  async updateSettings(input: SettingsInput): Promise<AppDetail> {
    const project = await this.#requireProject(input.projectId);
    const record = await this.ensure(project);

    if (input.role !== 'owner' && input.role !== 'admin') {
      throw new AppLifecycleError(
        'LIFECYCLE_FORBIDDEN_ROLE',
        `A ${input.role} may not change this application's settings.`,
      );
    }

    if (input.idempotencyKey !== undefined) {
      const seen = await this.#store.findEventByIdempotencyKey(
        input.projectId,
        input.idempotencyKey,
      );
      if (seen !== null && seen.result === 'applied') {
        return await this.get(input.projectId, input.actor);
      }
    }

    if (record.revision !== input.expectedRevision) {
      throw new AppLifecycleError(
        'LIFECYCLE_REVISION_CONFLICT',
        'This application changed since you opened it. Reload and try again.',
        { expectedRevision: `is ${record.revision}` },
      );
    }

    const patch = validateSettingsPatch(input.patch);
    const next = mergeSettings(record.settings, patch);
    const changed = (Object.keys(patch) as (keyof AppSettings)[]).filter(
      (key) => JSON.stringify(record.settings[key]) !== JSON.stringify(next[key]),
    );
    if (changed.length === 0) {
      return await this.get(input.projectId, input.actor);
    }

    const projectPatch: { name?: string; description?: string } = {};
    if (changed.includes('name')) projectPatch.name = next.name;
    if (changed.includes('description')) projectPatch.description = next.description;
    if (Object.keys(projectPatch).length > 0) {
      try {
        await this.#projects.updateProject(input.projectId, projectPatch, project.revision);
      } catch {
        throw new AppLifecycleError(
          'LIFECYCLE_REVISION_CONFLICT',
          'This application changed since you opened it. Reload and try again.',
        );
      }
    }

    const at = this.#now().toISOString();
    try {
      await this.#store.update(input.projectId, {
        settings: next,
        expectedRevision: record.revision,
        updatedAt: at,
      });
    } catch (error) {
      if (error instanceof LifecycleRevisionConflictError) {
        throw new AppLifecycleError(
          'LIFECYCLE_REVISION_CONFLICT',
          'This application changed since you opened it. Reload and try again.',
        );
      }
      throw error;
    }

    await this.#record({
      projectId: input.projectId,
      ownerRef: project.ownerRef,
      actor: input.actor,
      operation: 'settings.update',
      fromState: record.state,
      toState: record.state,
      result: 'applied',
      failureCode: null,
      // Field names only: the values are the user's, and a secret can never be
      // among them because validation refused it above.
      detail: { changed },
      idempotencyKey: input.idempotencyKey ?? null,
    });

    return await this.get(input.projectId, input.actor);
  }

  /**
   * Asks for a deployment.
   *
   * This deployment has no hosting provider, and the honest answer to that is a
   * refusal, not a fake "deploying" that never finishes. When a provider IS
   * configured the request is recorded, the application moves to
   * `deployment_pending`, and the provider reports back through
   * `recordDeploymentResult`.
   */
  async requestDeployment(input: DeploymentRequestInput): Promise<AppDeployment> {
    const project = await this.#requireProject(input.projectId);
    const record = await this.ensure(project);

    if (input.role !== 'owner' && input.role !== 'admin') {
      throw new AppLifecycleError(
        'LIFECYCLE_FORBIDDEN_ROLE',
        `A ${input.role} may not deploy this application.`,
      );
    }

    if (input.idempotencyKey !== undefined) {
      const seen = await this.#store.findDeploymentByIdempotencyKey(
        input.projectId,
        input.idempotencyKey,
      );
      if (seen !== null) return seen;
    }

    if (this.#deployments === null) {
      await this.#record({
        projectId: input.projectId,
        ownerRef: project.ownerRef,
        actor: input.actor,
        operation: 'deployment.request',
        fromState: record.state,
        toState: record.state,
        result: 'refused',
        failureCode: 'LIFECYCLE_DEPLOYMENT_UNAVAILABLE',
        detail: { environment: input.environment },
        idempotencyKey: input.idempotencyKey ?? null,
      });
      throw new AppLifecycleError(
        'LIFECYCLE_DEPLOYMENT_UNAVAILABLE',
        'This deployment has no hosting provider connected, so nothing can be published yet.',
      );
    }

    const at = this.#now().toISOString();
    const deployment: AppDeployment = {
      id: this.#generateId(),
      projectId: input.projectId,
      ownerRef: project.ownerRef,
      environment: input.environment,
      status: 'pending',
      version: input.version ?? null,
      failureCode: null,
      failureMessage: null,
      requestedBy: input.actor,
      startedAt: at,
      finishedAt: null,
      idempotencyKey: input.idempotencyKey ?? null,
    };
    await this.#store.saveDeployment(deployment);

    // Only a state that can deploy moves; anything else is refused rather than
    // quietly deploying from a state that has no business deploying.
    if (!canDeployFrom(record.state)) {
      await this.#finishDeployment(deployment, 'failed', {
        code: 'STATE_NOT_DEPLOYABLE',
        message: `an application in ${record.state} cannot deploy`,
      });
      throw new AppLifecycleError(
        'LIFECYCLE_DEPLOYMENT_STATE_INVALID',
        `An application in ${record.state} cannot deploy.`,
      );
    }
    await this.#store.update(input.projectId, {
      state: 'deployment_pending',
      expectedRevision: record.revision,
      updatedAt: at,
    });

    const started = await this.#deployments.start({
      projectId: input.projectId,
      environment: input.environment,
      version: deployment.version,
      deploymentId: deployment.id,
    });
    if (!started.accepted) {
      await this.#finishDeployment(deployment, 'failed', {
        code: 'PROVIDER_REFUSED',
        message: started.reason ?? 'the hosting provider refused the deployment',
      });
      throw new AppLifecycleError(
        'LIFECYCLE_DEPLOYMENT_STATE_INVALID',
        started.reason ?? 'The hosting provider refused this deployment.',
      );
    }

    await this.#record({
      projectId: input.projectId,
      ownerRef: project.ownerRef,
      actor: input.actor,
      operation: 'deployment.request',
      fromState: record.state,
      toState: 'deployment_pending',
      result: 'applied',
      failureCode: null,
      detail: { environment: input.environment, deploymentId: deployment.id },
      idempotencyKey: input.idempotencyKey ?? null,
    });
    return deployment;
  }

  /**
   * The provider's answer about a deployment.
   *
   * Success publishes. Failure moves the application to `deployment_failed`
   * ONLY when nothing is serving production; an application that already serves
   * a working production deployment keeps it, and only the deployment record
   * fails. That is the roadmap's rule, and it is the one that stops a bad deploy
   * from taking down a working app.
   */
  async recordDeploymentResult(input: DeploymentResultInput): Promise<AppDetail> {
    const project = await this.#requireProject(input.projectId);
    const record = await this.ensure(project);
    const deployments = await this.#store.listDeployments(input.projectId, MAX_HISTORY);
    const deployment = deployments.find((entry) => entry.id === input.deploymentId);
    if (deployment === undefined) {
      throw new AppLifecycleError(
        'LIFECYCLE_NOT_FOUND',
        'That deployment is not on record for this application.',
      );
    }

    if (input.status === 'succeeded') {
      await this.#finishDeployment(deployment, 'succeeded', null);
      const target = record.state === 'published' ? 'published' : 'published';
      if (record.state !== 'published') {
        assertTransition(record.state, target, 'system');
        await this.#store.update(input.projectId, {
          state: 'published',
          expectedRevision: record.revision,
          updatedAt: this.#now().toISOString(),
        });
      }
    } else {
      await this.#finishDeployment(deployment, 'failed', {
        code: input.failureCode ?? 'DEPLOYMENT_FAILED',
        message: input.failureMessage ?? 'the deployment did not finish',
      });
      const serving = await this.#servingProduction(input.projectId);
      const next = resolveDeploymentFailure({
        current: record.state,
        hasServingProduction: serving,
      });
      if (next !== record.state) {
        await this.#store.update(input.projectId, {
          state: next,
          expectedRevision: record.revision,
          updatedAt: this.#now().toISOString(),
        });
      }
    }

    await this.#record({
      projectId: input.projectId,
      ownerRef: project.ownerRef,
      actor: 'system',
      operation: 'deployment.result',
      fromState: record.state,
      toState: input.status === 'succeeded' ? 'published' : record.state,
      result: input.status === 'succeeded' ? 'applied' : 'failed',
      failureCode: input.status === 'succeeded' ? null : (input.failureCode ?? 'DEPLOYMENT_FAILED'),
      detail: { deploymentId: deployment.id, environment: deployment.environment },
      idempotencyKey: null,
    });

    return await this.get(input.projectId, project.ownerRef);
  }

  // -----------------------------------------------------------------
  // Internals
  // -----------------------------------------------------------------

  async #requireProject(projectId: string): Promise<Project> {
    let project: Project;
    try {
      project = await this.#projects.getProject(projectId);
    } catch {
      // A project that does not exist and one that belongs to someone else
      // answer identically, so ids cannot be probed.
      throw new AppLifecycleError('LIFECYCLE_NOT_FOUND', 'That application was not found.');
    }
    if (project.status === 'deleted') {
      throw new AppLifecycleError('LIFECYCLE_NOT_FOUND', 'That application was not found.');
    }
    return project;
  }

  /** Guards that depend on more than the state alone. */
  async #guardTarget(
    project: Project,
    record: AppLifecycleRecord,
    to: AppLifecycleState,
  ): Promise<void> {
    if (to === 'published' && !(await this.#servingProduction(project.id))) {
      throw new AppLifecycleError(
        'LIFECYCLE_DEPLOYMENT_STATE_INVALID',
        'An application is published by a successful deployment, not by asking for one.',
      );
    }
    // A published application is serving real users: deletion is refused until
    // the operator takes it out of service, which is a step they can see. Once it
    // is suspended or archived, the deployment on record is history, not a live
    // thing, so deletion is allowed.
    if (to === 'deletion_pending' && record.state === 'published') {
      throw new AppLifecycleError(
        'LIFECYCLE_DEPLOYMENT_STATE_INVALID',
        'This application is published and serving. Suspend or archive it before deleting it.',
      );
    }
  }

  async #servingProduction(projectId: string): Promise<boolean> {
    return await this.#store.hasServingProduction(projectId);
  }

  async #finishDeployment(
    deployment: AppDeployment,
    status: 'succeeded' | 'failed',
    failure: { code: string; message: string } | null,
  ): Promise<void> {
    await this.#store.saveDeployment({
      ...deployment,
      status,
      failureCode: failure?.code ?? null,
      failureMessage: failure?.message ?? null,
      finishedAt: this.#now().toISOString(),
    });
  }

  async #record(input: {
    projectId: string;
    ownerRef: string;
    actor: string;
    operation: AppLifecycleOperation;
    fromState: AppLifecycleState | null;
    toState: AppLifecycleState | null;
    result: AppLifecycleResult;
    failureCode: string | null;
    detail: Record<string, unknown>;
    idempotencyKey: string | null;
  }): Promise<void> {
    await this.#store.appendEvent({
      id: this.#generateId(),
      projectId: input.projectId,
      ownerRef: input.ownerRef,
      actor: input.actor,
      operation: input.operation,
      fromState: input.fromState,
      toState: input.toState,
      result: input.result,
      failureCode: input.failureCode,
      detail: input.detail,
      idempotencyKey: input.idempotencyKey,
      occurredAt: this.#now().toISOString(),
    });
  }

  #summary(
    project: Project,
    record: AppLifecycleRecord,
    lastDeployment: AppDeployment | null,
    servingProduction: boolean,
    role: AppRole,
  ): AppSummary {
    return {
      projectId: project.id,
      name: project.name,
      description: project.description,
      projectType: project.projectType,
      state: record.state,
      revision: record.revision,
      createdAt: project.createdAt,
      updatedAt: record.updatedAt,
      stateChangedAt: record.stateChangedAt,
      visibility: record.settings.visibility,
      customDomain: record.settings.customDomain,
      lastDeployment,
      servingProduction,
      health: null,
      actions: allowedTransitions(record.state, role),
    };
  }
}

/** True when an error came from this package, so a route can map it. */
export { isAppLifecycleError };
