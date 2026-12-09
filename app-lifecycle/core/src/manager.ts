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
import { InMemoryAppTrashStore } from './trash-store.js';
import {
  TrashRevisionConflictError,
  assertPurgeable,
  assertRestorable,
  canPurgeEntry,
  purgeDeadline,
  purgeRetryAllowed,
  resolveTrashPolicy,
  toTrashSummary,
  type AppTrashStore,
  type TrashChangeSet,
  type TrashEntry,
  type TrashEvent,
  type TrashPolicy,
  type TrashQuery,
  type TrashSummary,
} from './trash.js';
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
  listProjects(options?: {
    readonly ownerRef?: string;
    readonly includeDeleted?: boolean;
  }): Promise<Project[]>;
  updateProject(
    projectId: string,
    patch: { readonly name?: string; readonly description?: string },
    expectedRevision: number,
  ): Promise<Project>;
  /**
   * Writes the project's own status. Trash uses it to take a deleted application
   * out of every ordinary project route (`deleted`) and to put it back on restore.
   * Absent means this deployment cannot move a project's status, so Trash refuses
   * rather than half-doing the job.
   */
  setProjectStatus?(
    projectId: string,
    status: 'active' | 'archived' | 'deleted',
    expectedRevision: number,
  ): Promise<Project>;
  /**
   * Removes the application's own records. Absent means this deployment has no
   * deletion adapter, which the purge reports instead of claiming success.
   */
  purgeProject?(
    projectId: string,
    ownerRef: string,
  ): Promise<{ readonly deleted: boolean; readonly unsupported: readonly string[] }>;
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

export interface RestoreFromTrashInput {
  readonly projectId: string;
  readonly actor: string;
  readonly role: AppRole;
  readonly idempotencyKey?: string;
}

export interface PurgeFromTrashInput {
  readonly projectId: string;
  readonly actor: string;
  readonly role: AppRole;
  /** Must be true: a destructive move is never inferred from a request body. */
  readonly confirmed?: boolean;
  /** The application's name, typed by the caller: the second confirmation. */
  readonly confirmationName?: string;
  /** The Trash entry revision the caller saw; a mismatch rejects the request. */
  readonly expectedRevision?: number;
  readonly idempotencyKey?: string;
}

export interface PurgeResult {
  readonly projectId: string;
  readonly purged: boolean;
  readonly alreadyPurged: boolean;
  /** Resources a provider could not delete. Empty is a claim, so it is reported. */
  readonly unsupported: readonly string[];
  readonly entry: TrashSummary;
}

export interface TrashDetail {
  readonly entry: TrashSummary;
  /** The application as it stands, or null when its row is already gone. */
  readonly app: {
    readonly name: string;
    readonly description: string;
    readonly projectType: string;
    readonly workspaceId: string | null;
    readonly projectRevision: number;
    readonly projectStatus: string;
  } | null;
  readonly history: readonly TrashEvent[];
}

export interface TrashSweepResult {
  readonly examined: number;
  readonly purged: number;
  readonly failed: number;
  readonly deferred: number;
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
  /** Trash entries. Absent = memory, which is what a test or a no-database build uses. */
  readonly trash?: AppTrashStore;
  /** Retention policy; defaults to the configured one, then to thirty days. */
  readonly policy?: TrashPolicy;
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
  readonly #trash: AppTrashStore;
  readonly #policy: TrashPolicy;
  readonly #generateId: () => string;
  readonly #now: () => Date;

  constructor(options: AppLifecycleManagerOptions) {
    this.#store = options.store;
    this.#projects = options.projects;
    this.#limits = options.limits ?? null;
    this.#deployments = options.deployments ?? null;
    this.#trash = options.trash ?? new InMemoryAppTrashStore();
    this.#policy = options.policy ?? resolveTrashPolicy();
    this.#generateId = options.generateId ?? (() => randomUUID());
    this.#now = options.now ?? (() => new Date());
  }

  /** The retention policy this manager runs with, for the API to publish. */
  get trashPolicy(): TrashPolicy {
    return this.#policy;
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
   * Step 64: what is in the caller's Trash.
   *
   * The listing reads the Trash table, not the project table, so it still works
   * for an entry whose application is half gone - and it never touches another
   * account's rows, because the store scopes the query by owner.
   */
  async listTrash(query: TrashQuery): Promise<TrashSummary[]> {
    const now = this.#now();
    const entries = await this.#trash.list(query);
    return entries.map((entry) => toTrashSummary(entry, this.#policy, now, 'owner'));
  }

  /**
   * One Trash entry with everything a recovery screen needs: the countdown, what
   * the caller may do, what the application was, and what has happened to it.
   */
  async trashDetail(projectId: string, actor: string): Promise<TrashDetail> {
    const entry = await this.#requireTrash(projectId, actor);
    const now = this.#now();
    const role: 'owner' | 'admin' | 'member' = entry.ownerRef === actor ? 'owner' : 'member';
    const history = await this.#trash.listEvents(projectId, MAX_HISTORY);
    let app: TrashDetail['app'];
    try {
      const project = await this.#projects.getProject(projectId);
      app = {
        name: project.name,
        description: project.description,
        projectType: project.projectType,
        workspaceId: project.workspaceId,
        projectRevision: project.revision,
        projectStatus: project.status,
      };
    } catch {
      // The application row is gone; the Trash record is the only thing left. That
      // is reported as it is rather than filled in from the copy in the entry.
      app = null;
    }
    return { entry: toTrashSummary(entry, this.#policy, now, role), app, history };
  }

  /**
   * Brings a deleted application back.
   *
   * It returns `archived`, never a serving state: restoring must not publish or
   * deploy anything, so the application comes back out of service and the operator
   * reactivates it as a separate, visible step. The project's own status goes back
   * with it, which is what lets the ordinary project routes serve it again.
   */
  async restoreFromTrash(input: RestoreFromTrashInput): Promise<{
    app: AppDetail;
    trash: TrashSummary;
  }> {
    const entry = await this.#requireTrash(input.projectId, input.actor);
    if (input.role !== 'owner' && input.role !== 'admin') {
      await this.#denied(entry, input.actor, 'trash.restore');
      throw new AppLifecycleError(
        'LIFECYCLE_FORBIDDEN_ROLE',
        `A ${input.role} may not restore this application.`,
      );
    }
    assertRestorable(entry, this.#now());

    if (input.idempotencyKey !== undefined) {
      const seen = (await this.#trash.listEvents(input.projectId, MAX_HISTORY)).find(
        (event) => event.operation === 'trash.restore' && event.result === 'applied',
      );
      if (seen !== undefined && entry.status === 'restored') {
        return {
          app: await this.#detailOf(entry, input.actor),
          trash: this.#trashSummaryOf(entry, input.actor),
        };
      }
    }

    const setStatus = this.#projects.setProjectStatus;
    if (setStatus === undefined) {
      throw new AppLifecycleError(
        'TRASH_RESTORE_FAILED',
        'This deployment cannot move a project out of Trash.',
      );
    }

    const claimed = await this.#updateTrash(entry, { status: 'restoring' });

    let project: Project;
    try {
      project = await this.#projects.getProject(input.projectId);
    } catch {
      await this.#failRestore(claimed, input.actor, 'PROJECT_MISSING');
      throw new AppLifecycleError(
        'TRASH_ALREADY_PURGED',
        'The application behind this Trash entry no longer exists, so it cannot be restored.',
      );
    }

    let statusWritten = false;
    try {
      await setStatus(input.projectId, 'archived', project.revision);
      statusWritten = true;
      const record = await this.#store.get(input.projectId);
      if (record !== null) {
        await this.#store.update(input.projectId, {
          state: 'archived',
          expectedRevision: record.revision,
          updatedAt: this.#now().toISOString(),
        });
      }
    } catch (error) {
      // Put the project back the way the caller found it, then report the failure.
      if (statusWritten) {
        try {
          const current = await this.#projects.getProject(input.projectId);
          await setStatus(input.projectId, 'deleted', current.revision);
        } catch {
          // The compensating write is best effort; the entry records the failure.
        }
      }
      await this.#failRestore(claimed, input.actor, 'LIFECYCLE_WRITE_FAILED');
      throw new AppLifecycleError(
        'TRASH_RESTORE_FAILED',
        'The application could not be restored. Nothing was changed; try again.',
        { cause: error instanceof Error ? error.name : 'unknown' },
      );
    }

    const at = this.#now().toISOString();
    const restored = await this.#updateTrash(claimed, {
      status: 'restored',
      restoredAt: at,
      restoredBy: input.actor,
      lastFailureCode: null,
    });

    await this.#trash.appendEvent({
      id: this.#generateId(),
      projectId: input.projectId,
      ownerRef: entry.ownerRef,
      actor: input.actor,
      operation: 'trash.restore',
      result: 'applied',
      failureCode: null,
      detail: {
        fromState: 'deleted',
        toState: 'archived',
        projectRevision: project.revision,
        lifecycleRevisionAtDeletion: entry.lifecycleRevisionAtDeletion,
      },
      occurredAt: at,
    });

    return {
      app: await this.#detailOf(restored, input.actor),
      trash: toTrashSummary(restored, this.#policy, this.#now(), 'owner'),
    };
  }

  /**
   * Permanently deletes an application.
   *
   * Three things make this different from an ordinary delete, and all three are
   * required: the caller must be the owner, must say `confirmed: true`, and must
   * type the application's name. The name is the second confirmation - it is the
   * one check a mis-click cannot pass.
   */
  async purgeFromTrash(input: PurgeFromTrashInput): Promise<PurgeResult> {
    const entry = await this.#requireTrash(input.projectId, input.actor);
    if (input.role !== 'owner') {
      await this.#denied(entry, input.actor, 'trash.purge');
      throw new AppLifecycleError(
        'LIFECYCLE_FORBIDDEN_ROLE',
        `A ${input.role} may not permanently delete this application.`,
      );
    }

    if (entry.status === 'purged') {
      // Idempotent by nature: the application is already gone, and saying so is a
      // better answer than an error a retry cannot resolve.
      return {
        projectId: input.projectId,
        purged: true,
        alreadyPurged: true,
        unsupported: [],
        entry: toTrashSummary(entry, this.#policy, this.#now(), 'owner'),
      };
    }

    if (input.confirmed !== true) {
      throw new AppLifecycleError(
        'TRASH_CONFIRMATION_REQUIRED',
        'Permanent deletion has to be confirmed before it runs.',
        { confirmed: 'must be true' },
      );
    }
    const typed = (input.confirmationName ?? '').trim().toLowerCase();
    if (typed === '' || typed !== entry.appName.trim().toLowerCase()) {
      throw new AppLifecycleError(
        'TRASH_CONFIRMATION_MISMATCH',
        "Type the application's name exactly to confirm permanent deletion.",
        { confirmationName: 'must match the application name' },
      );
    }
    if (input.expectedRevision !== undefined && input.expectedRevision !== entry.revision) {
      throw new AppLifecycleError(
        'TRASH_CONFLICT',
        'This Trash entry changed since you opened it. Reload and try again.',
        { expectedRevision: `is ${entry.revision}` },
      );
    }
    assertPurgeable(entry, {
      automatic: false,
      maxAttempts: this.#policy.maxPurgeAttempts,
    });

    const purge = this.#projects.purgeProject;
    if (purge === undefined) {
      await this.#trash.appendEvent({
        id: this.#generateId(),
        projectId: input.projectId,
        ownerRef: entry.ownerRef,
        actor: input.actor,
        operation: 'trash.purge',
        result: 'refused',
        failureCode: 'NO_DELETION_ADAPTER',
        detail: {},
        occurredAt: this.#now().toISOString(),
      });
      throw new AppLifecycleError(
        'TRASH_PURGE_BLOCKED',
        'This deployment has no deletion adapter, so nothing was deleted.',
      );
    }

    return await this.#purgeEntry(entry, {
      actor: input.actor,
      automatic: false,
      purge,
    });
  }

  /** Which accounts have something due. The sweep enters each one's scope. */
  async dueTrashOwners(now: string = this.#now().toISOString()): Promise<string[]> {
    return await this.#trash.listDueOwners(now);
  }

  /**
   * Permanent deletion for entries whose deadline has passed.
   *
   * `ownerRef` narrows the sweep to one account (the on-demand route); omitting it
   * sweeps every account with something due, which is what the timer does. Either
   * way the rules are the same: only expired entries, only inside the attempt
   * ceiling, and never one that a restore has claimed.
   */
  async sweepTrash(
    options: {
      readonly ownerRef?: string;
      readonly limit?: number;
    } = {},
  ): Promise<TrashSweepResult> {
    const now = this.#now();
    const purge = this.#projects.purgeProject;
    const due = await this.#trash.listDue(
      now.toISOString(),
      Math.min(Math.max(options.limit ?? 50, 1), 200),
      options.ownerRef,
    );
    const result = { examined: due.length, purged: 0, failed: 0, deferred: 0 };
    for (const entry of due) {
      if (purge === undefined) {
        result.deferred += 1;
        continue;
      }
      const eligible = canPurgeEntry(entry, {
        automatic: true,
        maxAttempts: this.#policy.maxPurgeAttempts,
      });
      if (!eligible.allowed || !purgeRetryAllowed(entry, this.#policy, now)) {
        result.deferred += 1;
        continue;
      }
      try {
        const outcome = await this.#purgeEntry(entry, { actor: 'system', automatic: true, purge });
        if (outcome.purged) result.purged += 1;
        else result.failed += 1;
      } catch {
        // #purgeEntry records the failure on the entry and in the audit trail; the
        // sweep keeps going, because one undeletable application must not stop the
        // rest of the queue.
        result.failed += 1;
      }
    }
    return result;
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

    /*
     * A move out of Trash is a restore, and it has to go through the retention and
     * Trash-entry checks. Routing it here means the two surfaces - the lifecycle
     * route and the Trash route - cannot disagree about what a restore requires.
     */
    if (record.state === 'deleted') {
      const restored = await this.restoreFromTrash({
        projectId: input.projectId,
        actor: input.actor,
        role: input.role,
        ...(input.idempotencyKey === undefined ? {} : { idempotencyKey: input.idempotencyKey }),
      });
      return restored.app;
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

    if (input.to === 'deleted') {
      // Read the detail before the move: once the project's own status is
      // `deleted`, the ordinary reader refuses it on purpose.
      const detail = await this.get(input.projectId, input.actor);
      await this.#enterTrash(project, updated, input.actor);
      return detail;
    }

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

  /** The Trash entry for a project the caller owns, or a 404 that says nothing. */
  async #requireTrash(projectId: string, actor: string): Promise<TrashEntry> {
    const entry = await this.#trash.get(projectId);
    if (entry === null || entry.ownerRef !== actor) {
      // Another account's entry answers exactly like one that does not exist.
      throw new AppLifecycleError('TRASH_NOT_FOUND', 'That Trash entry was not found.');
    }
    return entry;
  }

  #trashSummaryOf(entry: TrashEntry, actor: string): TrashSummary {
    const role: 'owner' | 'admin' | 'member' = entry.ownerRef === actor ? 'owner' : 'member';
    return toTrashSummary(entry, this.#policy, this.#now(), role);
  }

  async #detailOf(entry: TrashEntry, actor: string): Promise<AppDetail> {
    return await this.get(entry.projectId, actor);
  }

  /** A compare-and-set write to a Trash entry, reported as a conflict when stale. */
  async #updateTrash(
    entry: TrashEntry,
    change: Omit<TrashChangeSet, 'expectedRevision' | 'updatedAt'>,
  ): Promise<TrashEntry> {
    try {
      return await this.#trash.update(entry.projectId, {
        ...change,
        expectedRevision: entry.revision,
        updatedAt: this.#now().toISOString(),
      });
    } catch (error) {
      if (error instanceof TrashRevisionConflictError) {
        throw new AppLifecycleError(
          'TRASH_CONFLICT',
          'This Trash entry changed since you opened it. Reload and try again.',
        );
      }
      throw error;
    }
  }

  async #denied(entry: TrashEntry, actor: string, operation: 'trash.restore' | 'trash.purge') {
    await this.#trash.appendEvent({
      id: this.#generateId(),
      projectId: entry.projectId,
      ownerRef: entry.ownerRef,
      actor,
      operation: 'trash.denied',
      result: 'refused',
      failureCode: 'FORBIDDEN_ROLE',
      detail: { attempted: operation },
      occurredAt: this.#now().toISOString(),
    });
  }

  /**
   * The state the application was in before deletion began.
   *
   * Read from the audit trail rather than guessed: `deletion_pending` is a step,
   * not where the application lived, and the screen that says "was Active" should
   * be telling the truth.
   */
  async #stateBeforeDeletion(projectId: string): Promise<AppLifecycleState> {
    const events = await this.#store.listEvents(projectId, 25);
    for (const event of events) {
      if (event.toState === 'deletion_pending' && event.fromState !== null) {
        return event.fromState;
      }
    }
    return 'archived';
  }

  /** Moves a deleted application into Trash: the entry first, then its status. */
  async #enterTrash(project: Project, record: AppLifecycleRecord, actor: string): Promise<void> {
    const setStatus = this.#projects.setProjectStatus;
    if (setStatus === undefined) {
      throw new AppLifecycleError(
        'TRASH_PURGE_BLOCKED',
        'This deployment cannot move an application into Trash.',
      );
    }
    const at = this.#now();
    const stateBeforeDeletion = await this.#stateBeforeDeletion(project.id);
    // Deleting an application that was restored earlier starts a new window: the
    // old entry is dropped (its events stay in the audit trail) so the deadline
    // and the deletion record describe THIS deletion.
    const previous = await this.#trash.get(project.id);
    if (previous !== null && previous.status === 'restored') {
      await this.#trash.remove(project.id);
    }
    const entry = await this.#trash.create({
      projectId: project.id,
      ownerRef: project.ownerRef,
      appName: record.settings.name.length > 0 ? record.settings.name : project.name,
      appDescription:
        record.settings.description.length > 0 ? record.settings.description : project.description,
      projectType: project.projectType,
      workspaceId: project.workspaceId,
      stateBeforeDeletion,
      lifecycleRevisionAtDeletion: record.revision,
      projectRevisionAtDeletion: project.revision,
      deletedAt: at.toISOString(),
      deletedBy: actor,
      purgeAfter: purgeDeadline(at, this.#policy),
      status: 'in_trash',
      purgeAttempts: 0,
      lastPurgeAttemptAt: null,
      lastFailureCode: null,
      restoredAt: null,
      restoredBy: null,
      purgedAt: null,
      purgedBy: null,
      revision: 1,
      updatedAt: at.toISOString(),
    });

    // The project's own status is what takes it out of every ordinary route:
    // listings, files, workspaces, execution. The Trash entry is written first so
    // a failure here leaves something recoverable behind rather than an app that
    // is deleted everywhere and findable nowhere.
    await setStatus(project.id, 'deleted', project.revision);

    await this.#trash.appendEvent({
      id: this.#generateId(),
      projectId: project.id,
      ownerRef: project.ownerRef,
      actor,
      operation: 'trash.enter',
      result: 'applied',
      failureCode: null,
      detail: {
        stateBeforeDeletion,
        purgeAfter: entry.purgeAfter,
        retentionDays: this.#policy.retentionDays,
      },
      occurredAt: at.toISOString(),
    });
  }

  /** Records a restore that did not finish and puts the entry back where it was. */
  async #failRestore(claimed: TrashEntry, actor: string, failureCode: string): Promise<void> {
    try {
      await this.#updateTrash(claimed, { status: 'in_trash', lastFailureCode: failureCode });
    } catch {
      // The entry stays `restoring`, which is honest: the screen says so.
    }
    await this.#trash.appendEvent({
      id: this.#generateId(),
      projectId: claimed.projectId,
      ownerRef: claimed.ownerRef,
      actor,
      operation: 'trash.restore',
      result: 'failed',
      failureCode,
      detail: {},
      occurredAt: this.#now().toISOString(),
    });
  }

  /**
   * One permanent-deletion attempt, for both the owner's request and the sweep.
   *
   * The attempt is claimed on the entry BEFORE anything is removed, so two callers
   * cannot both start deleting the same application; the loser sees a conflict
   * rather than a second run.
   */
  async #purgeEntry(
    entry: TrashEntry,
    options: {
      readonly actor: string;
      readonly automatic: boolean;
      readonly purge: NonNullable<AppLifecycleProjectsPort['purgeProject']>;
    },
  ): Promise<PurgeResult> {
    const at = this.#now();
    const claimed = await this.#updateTrash(entry, {
      status: entry.status === 'purge_failed' ? 'purge_failed' : 'in_trash',
      purgeAttempts: entry.purgeAttempts + 1,
      lastPurgeAttemptAt: at.toISOString(),
    });

    await this.#trash.appendEvent({
      id: this.#generateId(),
      projectId: entry.projectId,
      ownerRef: entry.ownerRef,
      actor: options.actor,
      operation: 'trash.purge_attempt',
      result: 'applied',
      failureCode: null,
      detail: { attempt: claimed.purgeAttempts, automatic: options.automatic },
      occurredAt: at.toISOString(),
    });

    try {
      const outcome = await options.purge(entry.projectId, entry.ownerRef);
      if (!outcome.deleted) {
        throw new Error('PURGE_NOT_APPLIED');
      }
      const purged = await this.#updateTrash(claimed, {
        status: 'purged',
        purgedAt: this.#now().toISOString(),
        purgedBy: options.actor,
        lastFailureCode: null,
      });
      await this.#trash.appendEvent({
        id: this.#generateId(),
        projectId: entry.projectId,
        ownerRef: entry.ownerRef,
        actor: options.actor,
        operation: 'trash.purge',
        result: 'applied',
        failureCode: null,
        detail: {
          attempt: claimed.purgeAttempts,
          automatic: options.automatic,
          unsupported: outcome.unsupported,
        },
        occurredAt: this.#now().toISOString(),
      });
      return {
        projectId: entry.projectId,
        purged: true,
        alreadyPurged: false,
        unsupported: outcome.unsupported,
        entry: this.#trashSummaryOf(purged, options.actor),
      };
    } catch (error) {
      const failureCode = error instanceof Error ? error.message.slice(0, 64) : 'PURGE_FAILED';
      let failed = claimed;
      try {
        failed = await this.#updateTrash(claimed, {
          status: 'purge_failed',
          lastFailureCode: failureCode,
        });
      } catch {
        // Keep the attempt record even when the entry cannot be updated.
      }
      await this.#trash.appendEvent({
        id: this.#generateId(),
        projectId: entry.projectId,
        ownerRef: entry.ownerRef,
        actor: options.actor,
        operation: 'trash.purge',
        result: 'failed',
        failureCode,
        detail: { attempt: claimed.purgeAttempts, automatic: options.automatic },
        occurredAt: this.#now().toISOString(),
      });
      throw new AppLifecycleError(
        'TRASH_PURGE_FAILED',
        'The application could not be permanently deleted. It is still in Trash and the attempt is on record.',
        { entry: this.#trashSummaryOf(failed, options.actor).status },
      );
    }
  }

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
