/**
 * Application lifecycle API surface + safe UI models (Step 63).
 *
 * Every response is parsed into a view before it reaches a component: an
 * unknown state is a typed error, not a badge that renders "undefined". The UI
 * never decides what a state means - the server sends the state AND the moves
 * this account may make from it (`actions`), so a button can only ever offer
 * something the server said is allowed.
 */
import { apiRequest } from './client';

export const APP_STATES = [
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

export type AppState = (typeof APP_STATES)[number];

export const APP_STATE_LABELS: Record<AppState, string> = {
  draft: 'Draft',
  creating: 'Creating',
  active: 'Active',
  development: 'In development',
  preview: 'Preview',
  published: 'Published',
  deployment_pending: 'Deployment pending',
  deploying: 'Deploying',
  deployment_failed: 'Deployment failed',
  suspended: 'Suspended',
  archived: 'Archived',
  deletion_pending: 'Deletion pending',
  deleted: 'Deleted',
};

export type DeploymentStatus = 'pending' | 'running' | 'succeeded' | 'failed';

export interface AppDeploymentView {
  readonly id: string;
  readonly environment: string;
  readonly status: DeploymentStatus;
  readonly version: string | null;
  readonly failureCode: string | null;
  readonly failureMessage: string | null;
  readonly startedAt: string;
  readonly finishedAt: string | null;
}

export interface AppAction {
  readonly to: AppState;
  readonly action: string;
  readonly destructive: boolean;
}

export interface AppSummaryView {
  readonly projectId: string;
  readonly name: string;
  readonly description: string;
  readonly projectType: string;
  readonly state: AppState;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly stateChangedAt: string;
  readonly visibility: string;
  readonly customDomain: string | null;
  readonly lastDeployment: AppDeploymentView | null;
  readonly servingProduction: boolean;
  readonly actions: readonly AppAction[];
}

export interface AppSettingsView {
  readonly name: string;
  readonly description: string;
  readonly visibility: string;
  readonly defaultEnvironment: string;
  readonly customDomain: string | null;
  readonly icon: { readonly kind: string; readonly value: string } | null;
  readonly branding: { readonly accent: string | null; readonly logoUrl: string | null };
  readonly deployment: {
    readonly autoDeployOnCheckpoint: boolean;
    readonly productionRequiresApproval: boolean;
  };
}

export interface AppDetailView extends AppSummaryView {
  readonly settings: AppSettingsView;
  readonly projectRevision: number;
  readonly version: string;
  readonly workspaceId: string | null;
}

export interface AppHistoryView {
  readonly id: string;
  readonly actor: string;
  readonly operation: string;
  readonly fromState: AppState | null;
  readonly toState: AppState | null;
  readonly result: 'applied' | 'refused' | 'failed';
  readonly failureCode: string | null;
  readonly detail: Record<string, unknown>;
  readonly occurredAt: string;
}

export interface AppListResult {
  readonly apps: readonly AppSummaryView[];
  /** Null means this deployment enforces no application ceiling. */
  readonly limits: { readonly maxApps: number } | null;
  /** Null means no hosting provider is connected. */
  readonly deploymentProvider: string | null;
}

function fail(source: string): never {
  throw new Error(`Invalid application payload from ${source}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseState(value: unknown, source: string): AppState {
  if (typeof value !== 'string' || !(APP_STATES as readonly string[]).includes(value)) {
    fail(source);
  }
  return value as AppState;
}

function parseDeployment(raw: unknown, source: string): AppDeploymentView | null {
  if (raw === null || raw === undefined) return null;
  if (!isRecord(raw)) fail(source);
  const { id, environment, status, startedAt } = raw;
  if (typeof id !== 'string' || typeof environment !== 'string') fail(source);
  if (
    status !== 'pending' &&
    status !== 'running' &&
    status !== 'succeeded' &&
    status !== 'failed'
  ) {
    fail(source);
  }
  if (typeof startedAt !== 'string') fail(source);
  return {
    id,
    environment,
    status,
    version: typeof raw['version'] === 'string' ? raw['version'] : null,
    failureCode: typeof raw['failureCode'] === 'string' ? raw['failureCode'] : null,
    failureMessage: typeof raw['failureMessage'] === 'string' ? raw['failureMessage'] : null,
    startedAt,
    finishedAt: typeof raw['finishedAt'] === 'string' ? raw['finishedAt'] : null,
  };
}

function parseActions(raw: unknown, source: string): AppAction[] {
  if (!Array.isArray(raw)) fail(source);
  return raw.map((entry) => {
    if (!isRecord(entry)) fail(source);
    return {
      to: parseState(entry['to'], source),
      action: typeof entry['action'] === 'string' ? entry['action'] : 'change',
      destructive: entry['destructive'] === true,
    };
  });
}

function parseSummary(raw: unknown, source: string): AppSummaryView {
  if (!isRecord(raw)) fail(source);
  const { projectId, name, state, revision } = raw;
  if (typeof projectId !== 'string' || projectId === '') fail(source);
  if (typeof name !== 'string') fail(source);
  if (typeof revision !== 'number') fail(source);
  return {
    projectId,
    name,
    description: typeof raw['description'] === 'string' ? raw['description'] : '',
    projectType: typeof raw['projectType'] === 'string' ? raw['projectType'] : 'other',
    state: parseState(state, source),
    revision,
    createdAt: typeof raw['createdAt'] === 'string' ? raw['createdAt'] : '',
    updatedAt: typeof raw['updatedAt'] === 'string' ? raw['updatedAt'] : '',
    stateChangedAt: typeof raw['stateChangedAt'] === 'string' ? raw['stateChangedAt'] : '',
    visibility: typeof raw['visibility'] === 'string' ? raw['visibility'] : 'private',
    customDomain: typeof raw['customDomain'] === 'string' ? raw['customDomain'] : null,
    lastDeployment: parseDeployment(raw['lastDeployment'], source),
    servingProduction: raw['servingProduction'] === true,
    actions: parseActions(raw['actions'], source),
  };
}

function parseSettings(raw: unknown, source: string): AppSettingsView {
  if (!isRecord(raw)) fail(source);
  const branding = isRecord(raw['branding']) ? raw['branding'] : {};
  const deployment = isRecord(raw['deployment']) ? raw['deployment'] : {};
  const icon = isRecord(raw['icon']) ? raw['icon'] : null;
  return {
    name: typeof raw['name'] === 'string' ? raw['name'] : '',
    description: typeof raw['description'] === 'string' ? raw['description'] : '',
    visibility: typeof raw['visibility'] === 'string' ? raw['visibility'] : 'private',
    defaultEnvironment:
      typeof raw['defaultEnvironment'] === 'string' ? raw['defaultEnvironment'] : 'development',
    customDomain: typeof raw['customDomain'] === 'string' ? raw['customDomain'] : null,
    icon:
      icon !== null && typeof icon['kind'] === 'string' && typeof icon['value'] === 'string'
        ? { kind: icon['kind'], value: icon['value'] }
        : null,
    branding: {
      accent: typeof branding['accent'] === 'string' ? branding['accent'] : null,
      logoUrl: typeof branding['logoUrl'] === 'string' ? branding['logoUrl'] : null,
    },
    deployment: {
      autoDeployOnCheckpoint: deployment['autoDeployOnCheckpoint'] === true,
      productionRequiresApproval: deployment['productionRequiresApproval'] !== false,
    },
  };
}

function parseDetail(raw: unknown, source: string): AppDetailView {
  const summary = parseSummary(raw, source);
  if (!isRecord(raw)) fail(source);
  return {
    ...summary,
    settings: parseSettings(raw['settings'], source),
    projectRevision: typeof raw['projectRevision'] === 'number' ? raw['projectRevision'] : 1,
    version: typeof raw['version'] === 'string' ? raw['version'] : '',
    workspaceId: typeof raw['workspaceId'] === 'string' ? raw['workspaceId'] : null,
  };
}

export interface AppListQuery {
  readonly search?: string;
  readonly state?: AppState | 'all';
  readonly sort?: 'created' | 'activity' | 'name';
  readonly direction?: 'asc' | 'desc';
}

export async function listApps(query: AppListQuery = {}): Promise<AppListResult> {
  const params = new URLSearchParams();
  if (query.search !== undefined && query.search.trim() !== '') {
    params.set('search', query.search.trim());
  }
  if (query.state !== undefined && query.state !== 'all') params.set('state', query.state);
  if (query.sort !== undefined) params.set('sort', query.sort);
  if (query.direction !== undefined) params.set('direction', query.direction);
  const suffix = params.toString() === '' ? '' : `?${params.toString()}`;
  const payload = await apiRequest<unknown>(`/api/apps${suffix}`);
  if (!isRecord(payload) || !Array.isArray(payload['apps'])) {
    throw new Error('Invalid application payload from app list');
  }
  const limits = isRecord(payload['limits'])
    ? { maxApps: Number(payload['limits']['maxApps']) }
    : null;
  return {
    apps: payload['apps'].map((entry) => parseSummary(entry, 'app list')),
    limits,
    deploymentProvider:
      typeof payload['deploymentProvider'] === 'string' ? payload['deploymentProvider'] : null,
  };
}

export async function getApp(projectId: string): Promise<AppDetailView> {
  const payload = await apiRequest<unknown>(`/api/apps/${encodeURIComponent(projectId)}`);
  if (!isRecord(payload)) throw new Error('Invalid application payload from app detail');
  return parseDetail(payload['app'], 'app detail');
}

export async function updateAppSettings(
  projectId: string,
  settings: Record<string, unknown>,
  expectedRevision: number,
): Promise<AppDetailView> {
  const payload = await apiRequest<unknown>(`/api/apps/${encodeURIComponent(projectId)}/settings`, {
    method: 'PATCH',
    body: { settings, expectedRevision },
  });
  if (!isRecord(payload)) throw new Error('Invalid application payload from settings update');
  return parseDetail(payload['app'], 'settings update');
}

export async function transitionApp(
  projectId: string,
  input: { readonly to: AppState; readonly expectedRevision: number; readonly confirmed?: boolean },
): Promise<AppDetailView> {
  const payload = await apiRequest<unknown>(
    `/api/apps/${encodeURIComponent(projectId)}/lifecycle`,
    { method: 'POST', body: input },
  );
  if (!isRecord(payload)) throw new Error('Invalid application payload from lifecycle change');
  return parseDetail(payload['app'], 'lifecycle change');
}

export async function listAppHistory(projectId: string): Promise<AppHistoryView[]> {
  const payload = await apiRequest<unknown>(
    `/api/apps/${encodeURIComponent(projectId)}/history?limit=25`,
  );
  if (!isRecord(payload) || !Array.isArray(payload['events'])) {
    throw new Error('Invalid application payload from history');
  }
  return payload['events'].map((entry) => {
    if (!isRecord(entry)) throw new Error('Invalid application payload from history');
    return {
      id: typeof entry['id'] === 'string' ? entry['id'] : '',
      actor: typeof entry['actor'] === 'string' ? entry['actor'] : '',
      operation: typeof entry['operation'] === 'string' ? entry['operation'] : '',
      fromState: entry['fromState'] === null ? null : parseState(entry['fromState'], 'history'),
      toState: entry['toState'] === null ? null : parseState(entry['toState'], 'history'),
      result:
        entry['result'] === 'refused'
          ? 'refused'
          : entry['result'] === 'failed'
            ? 'failed'
            : 'applied',
      failureCode: typeof entry['failureCode'] === 'string' ? entry['failureCode'] : null,
      detail: isRecord(entry['detail']) ? entry['detail'] : {},
      occurredAt: typeof entry['occurredAt'] === 'string' ? entry['occurredAt'] : '',
    };
  });
}

export async function requestDeployment(
  projectId: string,
  environment: 'development' | 'preview' | 'production',
): Promise<AppDeploymentView> {
  const payload = await apiRequest<unknown>(
    `/api/apps/${encodeURIComponent(projectId)}/deployments`,
    { method: 'POST', body: { environment } },
  );
  if (!isRecord(payload) || !isRecord(payload['deployment'])) {
    throw new Error('Invalid application payload from deployment request');
  }
  const deployment = parseDeployment(payload['deployment'], 'deployment request');
  if (deployment === null) throw new Error('Invalid application payload from deployment request');
  return deployment;
}

/** A short, human sentence for the deployment state shown on a card. */
export function describeDeployment(deployment: AppDeploymentView | null): string {
  if (deployment === null) return 'Never deployed';
  const where = deployment.environment === 'production' ? 'Production' : deployment.environment;
  if (deployment.status === 'succeeded') return `${where} deployment live`;
  if (deployment.status === 'failed') return `${where} deployment failed`;
  if (deployment.status === 'running') return `${where} deploying`;
  return `${where} deployment queued`;
}
