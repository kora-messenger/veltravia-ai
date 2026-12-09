/**
 * Trash API surface + safe UI models (Step 64).
 *
 * The same rule the lifecycle client follows: every payload is parsed into a view
 * before a component sees it, so an unknown status is a typed error rather than a
 * badge rendering "undefined". The server sends what the caller may do
 * (`actions`), and this client never decides a permission for itself.
 */
import { apiRequest } from './client';

export const TRASH_STATUSES = [
  'in_trash',
  'restoring',
  'restored',
  'purge_failed',
  'purged',
] as const;
export type TrashStatus = (typeof TRASH_STATUSES)[number];

export const TRASH_STATUS_LABELS: Record<TrashStatus, string> = {
  in_trash: 'In Trash',
  restoring: 'Being restored',
  restored: 'Restored',
  purge_failed: 'Deletion failed',
  purged: 'Permanently deleted',
};

export const TRASH_SORTS = ['name', 'deleted', 'deadline'] as const;
export type TrashSort = (typeof TRASH_SORTS)[number];

export interface TrashActionsView {
  readonly restore: boolean;
  readonly purge: boolean;
}

export interface TrashEntryView {
  readonly projectId: string;
  readonly appName: string;
  readonly appDescription: string;
  readonly projectType: string;
  readonly workspaceId: string | null;
  readonly stateBeforeDeletion: string;
  readonly deletedAt: string;
  readonly deletedBy: string;
  readonly purgeAfter: string;
  readonly status: TrashStatus;
  readonly retentionDays: number;
  readonly remainingMs: number;
  readonly expired: boolean;
  readonly purgeAttempts: number;
  readonly lastFailureCode: string | null;
  readonly restoredAt: string | null;
  readonly purgedAt: string | null;
  readonly revision: number;
  readonly actions: TrashActionsView;
}

export interface TrashRetentionView {
  readonly retentionDays: number;
  readonly maxPurgeAttempts: number;
  readonly retryBackoffMs: number;
}

export interface TrashPurgePolicyView {
  /** True only when a purge timer is actually armed in this deployment. */
  readonly automatic: boolean;
  readonly intervalSeconds: number;
}

export interface TrashListResult {
  readonly entries: readonly TrashEntryView[];
  readonly retention: TrashRetentionView;
  readonly purge: TrashPurgePolicyView;
}

export interface TrashHistoryView {
  readonly id: string;
  readonly actor: string;
  readonly operation: string;
  readonly result: 'applied' | 'refused' | 'failed';
  readonly failureCode: string | null;
  readonly detail: Record<string, unknown>;
  readonly occurredAt: string;
}

export interface TrashDetailResult {
  readonly entry: TrashEntryView;
  readonly app: {
    readonly name: string;
    readonly projectType: string;
    readonly workspaceId: string | null;
    readonly projectStatus: string;
  } | null;
  readonly history: readonly TrashHistoryView[];
  readonly retention: TrashRetentionView;
}

export interface TrashQuery {
  readonly search?: string;
  readonly status?: TrashStatus | 'all';
  readonly deletedFrom?: string;
  readonly deletedTo?: string;
  readonly sort?: TrashSort;
  readonly direction?: 'asc' | 'desc';
  readonly limit?: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function fail(source: string): never {
  throw new Error(`Invalid Trash payload from ${source}`);
}

function text(value: unknown, source: string): string {
  if (typeof value !== 'string') fail(source);
  return value;
}

function optionalText(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function number(value: unknown, source: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) fail(source);
  return value;
}

function parseStatus(value: unknown, source: string): TrashStatus {
  if (typeof value !== 'string' || !(TRASH_STATUSES as readonly string[]).includes(value)) {
    fail(source);
  }
  return value as TrashStatus;
}

function parseRetention(raw: unknown, source: string): TrashRetentionView {
  if (!isRecord(raw)) fail(source);
  return {
    retentionDays: number(raw['retentionDays'], source),
    maxPurgeAttempts: number(raw['maxPurgeAttempts'], source),
    retryBackoffMs: number(raw['retryBackoffMs'], source),
  };
}

function parsePurgePolicy(raw: unknown): TrashPurgePolicyView {
  if (!isRecord(raw)) return { automatic: false, intervalSeconds: 0 };
  return {
    automatic: raw['automatic'] === true,
    intervalSeconds: typeof raw['intervalSeconds'] === 'number' ? raw['intervalSeconds'] : 0,
  };
}

function parseEntry(raw: unknown, source: string): TrashEntryView {
  if (!isRecord(raw)) fail(source);
  const actions = isRecord(raw['actions']) ? raw['actions'] : {};
  return {
    projectId: text(raw['projectId'], source),
    appName: text(raw['appName'], source),
    appDescription: typeof raw['appDescription'] === 'string' ? raw['appDescription'] : '',
    projectType: typeof raw['projectType'] === 'string' ? raw['projectType'] : 'other',
    workspaceId: optionalText(raw['workspaceId']),
    stateBeforeDeletion:
      typeof raw['stateBeforeDeletion'] === 'string' ? raw['stateBeforeDeletion'] : 'unknown',
    deletedAt: text(raw['deletedAt'], source),
    deletedBy: text(raw['deletedBy'], source),
    purgeAfter: text(raw['purgeAfter'], source),
    status: parseStatus(raw['status'], source),
    retentionDays: typeof raw['retentionDays'] === 'number' ? raw['retentionDays'] : 0,
    remainingMs: number(raw['remainingMs'], source),
    expired: raw['expired'] === true,
    purgeAttempts: typeof raw['purgeAttempts'] === 'number' ? raw['purgeAttempts'] : 0,
    lastFailureCode: optionalText(raw['lastFailureCode']),
    restoredAt: optionalText(raw['restoredAt']),
    purgedAt: optionalText(raw['purgedAt']),
    revision: number(raw['revision'], source),
    actions: { restore: actions['restore'] === true, purge: actions['purge'] === true },
  };
}

function parseHistory(raw: unknown, source: string): TrashHistoryView[] {
  if (!Array.isArray(raw)) fail(source);
  return raw.map((item) => {
    if (!isRecord(item)) fail(source);
    return {
      id: text(item['id'], source),
      actor: text(item['actor'], source),
      operation: text(item['operation'], source),
      result:
        item['result'] === 'refused'
          ? 'refused'
          : item['result'] === 'failed'
            ? 'failed'
            : 'applied',
      failureCode: optionalText(item['failureCode']),
      detail: isRecord(item['detail']) ? (item['detail'] as Record<string, unknown>) : {},
      occurredAt: text(item['occurredAt'], source),
    };
  });
}

export async function listTrash(query: TrashQuery = {}): Promise<TrashListResult> {
  const params = new URLSearchParams();
  if (query.search !== undefined && query.search.trim() !== '') {
    params.set('search', query.search.trim());
  }
  if (query.status !== undefined && query.status !== 'all') params.set('status', query.status);
  if (query.deletedFrom !== undefined && query.deletedFrom !== '') {
    params.set('deletedFrom', query.deletedFrom);
  }
  if (query.deletedTo !== undefined && query.deletedTo !== '') {
    params.set('deletedTo', query.deletedTo);
  }
  if (query.sort !== undefined) params.set('sort', query.sort);
  if (query.direction !== undefined) params.set('direction', query.direction);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const suffix = params.toString() === '' ? '' : `?${params.toString()}`;
  const payload = await apiRequest<unknown>(`/api/trash${suffix}`);
  if (!isRecord(payload) || !Array.isArray(payload['entries'])) fail('trash list');
  return {
    entries: payload['entries'].map((entry) => parseEntry(entry, 'trash list')),
    retention: parseRetention(payload['retention'], 'trash list'),
    purge: parsePurgePolicy(payload['purge']),
  };
}

export async function getTrashEntry(projectId: string): Promise<TrashDetailResult> {
  const payload = await apiRequest<unknown>(`/api/trash/${encodeURIComponent(projectId)}`);
  if (!isRecord(payload) || !isRecord(payload['entry'])) fail('trash detail');
  const app = payload['app'];
  return {
    entry: parseEntry(payload['entry'], 'trash detail'),
    app: isRecord(app)
      ? {
          name: text(app['name'], 'trash detail'),
          projectType: typeof app['projectType'] === 'string' ? app['projectType'] : 'other',
          workspaceId: optionalText(app['workspaceId']),
          projectStatus:
            typeof app['projectStatus'] === 'string' ? app['projectStatus'] : 'unknown',
        }
      : null,
    history: parseHistory(payload['history'], 'trash detail'),
    retention: parseRetention(payload['retention'], 'trash detail'),
  };
}

export interface RestoreResult {
  readonly entry: TrashEntryView;
  /** The server's own words about what a restore did and did not do. */
  readonly note: string;
}

export async function restoreFromTrash(projectId: string): Promise<RestoreResult> {
  const payload = await apiRequest<unknown>(`/api/trash/${encodeURIComponent(projectId)}/restore`, {
    method: 'POST',
    body: {},
  });
  if (!isRecord(payload) || !isRecord(payload['entry'])) fail('trash restore');
  return {
    entry: parseEntry(payload['entry'], 'trash restore'),
    note: typeof payload['note'] === 'string' ? payload['note'] : '',
  };
}

export interface PurgeResult {
  readonly purged: boolean;
  readonly alreadyPurged: boolean;
  readonly unsupported: readonly string[];
  readonly entry: TrashEntryView;
}

export async function purgeFromTrash(
  projectId: string,
  confirmationName: string,
  expectedRevision?: number,
): Promise<PurgeResult> {
  const payload = await apiRequest<unknown>(`/api/trash/${encodeURIComponent(projectId)}/purge`, {
    method: 'POST',
    body: {
      confirmed: true,
      confirmationName,
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
    },
  });
  if (!isRecord(payload) || !isRecord(payload['entry'])) fail('trash purge');
  return {
    purged: payload['purged'] === true,
    alreadyPurged: payload['alreadyPurged'] === true,
    unsupported: Array.isArray(payload['unsupported'])
      ? payload['unsupported'].filter((item): item is string => typeof item === 'string')
      : [],
    entry: parseEntry(payload['entry'], 'trash purge'),
  };
}

/** "29 days left", "6 hours left", "deadline passed" - never a raw millisecond count. */
export function describeRemaining(entry: Pick<TrashEntryView, 'remainingMs' | 'expired'>): string {
  if (entry.expired || entry.remainingMs <= 0) return 'Recovery period ended';
  const days = Math.floor(entry.remainingMs / 86_400_000);
  if (days >= 1) return days === 1 ? '1 day left' : `${days} days left`;
  const hours = Math.floor(entry.remainingMs / 3_600_000);
  if (hours >= 1) return hours === 1 ? '1 hour left' : `${hours} hours left`;
  const minutes = Math.max(1, Math.floor(entry.remainingMs / 60_000));
  return minutes === 1 ? '1 minute left' : `${minutes} minutes left`;
}
