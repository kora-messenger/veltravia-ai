/**
 * Persistence ports for the lifecycle system, and the in-memory implementation
 * the tests and the no-database deployment use.
 *
 * The split is deliberate: the manager owns every rule, the store only reads and
 * writes. A store that cannot express "compare this revision and reject a stale
 * one" would push that rule up into the manager, where two callers could race;
 * so the compare-and-set lives in the port and the Postgres implementation does
 * it with `update ... where revision = $n`.
 */

import type { AppEnvironment, AppSettings } from './settings.js';
import type { AppLifecycleState } from './states.js';

export interface AppLifecycleRecord {
  readonly projectId: string;
  readonly ownerRef: string;
  readonly state: AppLifecycleState;
  readonly settings: AppSettings;
  /** Lifecycle revision, independent of the project's own revision. */
  readonly revision: number;
  readonly stateChangedAt: string;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type AppDeploymentStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface AppDeployment {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  readonly environment: AppEnvironment;
  readonly status: AppDeploymentStatus;
  /** The checkpoint or version being deployed, when the caller named one. */
  readonly version: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly requestedBy: string;
  readonly startedAt: string;
  readonly finishedAt: string | null;
  readonly idempotencyKey: string | null;
}

export type AppLifecycleOperation =
  'lifecycle.transition' | 'settings.update' | 'deployment.request' | 'deployment.result';

export type AppLifecycleResult = 'applied' | 'refused' | 'failed';

export interface AppLifecycleEvent {
  readonly id: string;
  readonly projectId: string;
  readonly ownerRef: string;
  /** The acting account: the owner ref of the caller, or `system`. */
  readonly actor: string;
  readonly operation: AppLifecycleOperation;
  readonly fromState: AppLifecycleState | null;
  readonly toState: AppLifecycleState | null;
  readonly result: AppLifecycleResult;
  readonly failureCode: string | null;
  /** Field NAMES and state names only - never a secret value. */
  readonly detail: Readonly<Record<string, unknown>>;
  readonly idempotencyKey: string | null;
  readonly occurredAt: string;
}

export interface LifecycleChangeSet {
  readonly state?: AppLifecycleState;
  readonly settings?: AppSettings;
  /** Caller's view of the lifecycle revision; a mismatch rejects the write. */
  readonly expectedRevision: number;
  readonly updatedAt: string;
}

export interface AppLifecycleStore {
  get(projectId: string): Promise<AppLifecycleRecord | null>;
  /** Creates the row. Returns the existing row when one is already there. */
  create(record: AppLifecycleRecord): Promise<AppLifecycleRecord>;
  /** Compare-and-set on `revision`; a stale revision rejects the write. */
  update(projectId: string, change: LifecycleChangeSet): Promise<AppLifecycleRecord>;
  appendEvent(event: AppLifecycleEvent): Promise<void>;
  listEvents(projectId: string, limit: number): Promise<AppLifecycleEvent[]>;
  findEventByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<AppLifecycleEvent | null>;
  saveDeployment(deployment: AppDeployment): Promise<void>;
  listDeployments(projectId: string, limit: number): Promise<AppDeployment[]>;
  findDeploymentByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<AppDeployment | null>;
  /** True when a successful production deployment is on record. */
  hasServingProduction(projectId: string): Promise<boolean>;
}

export class LifecycleRevisionConflictError extends Error {
  readonly current: AppLifecycleRecord;
  constructor(current: AppLifecycleRecord) {
    super('the application changed since it was read');
    this.name = 'LifecycleRevisionConflictError';
    this.current = current;
  }
}

/** Deterministic in-memory store: no clock, no ids invented, nothing shared. */
export class InMemoryAppLifecycleStore implements AppLifecycleStore {
  readonly #records = new Map<string, AppLifecycleRecord>();
  readonly #events: AppLifecycleEvent[] = [];
  readonly #deployments: AppDeployment[] = [];

  async get(projectId: string): Promise<AppLifecycleRecord | null> {
    return this.#records.get(projectId) ?? null;
  }

  async create(record: AppLifecycleRecord): Promise<AppLifecycleRecord> {
    const existing = this.#records.get(record.projectId);
    if (existing !== undefined) return existing;
    this.#records.set(record.projectId, record);
    return record;
  }

  async update(projectId: string, change: LifecycleChangeSet): Promise<AppLifecycleRecord> {
    const current = this.#records.get(projectId);
    if (current === undefined) {
      throw new Error(`no lifecycle record for ${projectId}`);
    }
    if (current.revision !== change.expectedRevision) {
      throw new LifecycleRevisionConflictError(current);
    }
    const next: AppLifecycleRecord = {
      ...current,
      state: change.state ?? current.state,
      settings: change.settings ?? current.settings,
      revision: current.revision + 1,
      stateChangedAt:
        change.state !== undefined && change.state !== current.state
          ? change.updatedAt
          : current.stateChangedAt,
      updatedAt: change.updatedAt,
    };
    this.#records.set(projectId, next);
    return next;
  }

  async appendEvent(event: AppLifecycleEvent): Promise<void> {
    this.#events.push(event);
  }

  async listEvents(projectId: string, limit: number): Promise<AppLifecycleEvent[]> {
    return this.#events
      .filter((event) => event.projectId === projectId)
      .slice()
      .reverse()
      .slice(0, limit);
  }

  async findEventByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<AppLifecycleEvent | null> {
    return (
      this.#events.find(
        (event) => event.projectId === projectId && event.idempotencyKey === idempotencyKey,
      ) ?? null
    );
  }

  async saveDeployment(deployment: AppDeployment): Promise<void> {
    this.#deployments.push(deployment);
  }

  async listDeployments(projectId: string, limit: number): Promise<AppDeployment[]> {
    return this.#deployments
      .filter((deployment) => deployment.projectId === projectId)
      .slice()
      .reverse()
      .slice(0, limit);
  }

  async findDeploymentByIdempotencyKey(
    projectId: string,
    idempotencyKey: string,
  ): Promise<AppDeployment | null> {
    return (
      this.#deployments.find(
        (deployment) =>
          deployment.projectId === projectId && deployment.idempotencyKey === idempotencyKey,
      ) ?? null
    );
  }

  async hasServingProduction(projectId: string): Promise<boolean> {
    return this.#deployments.some(
      (deployment) =>
        deployment.projectId === projectId &&
        deployment.environment === 'production' &&
        deployment.status === 'succeeded',
    );
  }
}
