/**
 * Templates and remixing, as the web app sees them (Step 65).
 *
 * The same rule the Trash and lifecycle clients follow: every payload is parsed
 * into a view before a component sees it, so an unknown category or a missing
 * count is a typed default rather than a badge rendering "undefined". The server
 * decides what the caller may do (`actions`), and this client never grants a
 * permission to itself.
 */
import { apiRequest } from './client';

export const TEMPLATE_CATEGORIES = [
  'starter',
  'web-app',
  'mobile-app',
  'backend-api',
  'dashboard',
  'store',
  'content',
  'automation',
  'other',
] as const;
export type TemplateCategory = (typeof TEMPLATE_CATEGORIES)[number];

export const TEMPLATE_CATEGORY_LABELS: Record<TemplateCategory, string> = {
  starter: 'Starter',
  'web-app': 'Web app',
  'mobile-app': 'Mobile app',
  'backend-api': 'Backend API',
  dashboard: 'Dashboard',
  store: 'Store',
  content: 'Content',
  automation: 'Automation',
  other: 'Other',
};

export const TEMPLATE_SORTS = ['recent', 'name', 'popular'] as const;
export type TemplateSort = (typeof TEMPLATE_SORTS)[number];

export const TEMPLATE_SORT_LABELS: Record<TemplateSort, string> = {
  recent: 'Recently updated',
  name: 'Name',
  popular: 'Most used',
};

export type TemplateStatus = 'draft' | 'published' | 'archived';
export type TemplateVisibility = 'private' | 'public' | 'official';

export interface TemplateActions {
  readonly update: boolean;
  readonly addRevision: boolean;
  readonly publish: boolean;
  readonly unpublish: boolean;
  readonly archive: boolean;
  readonly use: boolean;
}

export interface TemplateView {
  readonly id: string;
  readonly name: string;
  readonly description: string;
  readonly category: TemplateCategory;
  readonly tags: readonly string[];
  readonly visibility: TemplateVisibility;
  readonly status: TemplateStatus;
  readonly authorName: string;
  readonly ownerRef: string;
  readonly isOwned: boolean;
  readonly sourceProjectId: string | null;
  readonly latestRevision: number | null;
  readonly revisionCount: number;
  readonly revision: number;
  readonly compatibility: { readonly projectType: string; readonly requires: readonly string[] };
  readonly useCount: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly actions: TemplateActions;
  /** Set by the listing: whether this caller may start an app from it now. */
  readonly usable: boolean;
  /** Why not, when `usable` is false. */
  readonly unusableReason: string | null;
}

export interface TemplatePage {
  readonly templates: readonly TemplateView[];
  readonly total: number;
  readonly nextCursor: string | null;
  readonly categories: readonly { readonly id: TemplateCategory; readonly count: number }[];
  readonly tags: readonly { readonly id: string; readonly count: number }[];
}

export interface TemplateQuery {
  readonly search?: string;
  readonly category?: TemplateCategory;
  readonly tags?: readonly string[];
  readonly sort?: TemplateSort;
  readonly includeDrafts?: boolean;
  readonly cursor?: string;
  readonly limit?: number;
}

export interface CopyOutcome {
  readonly projectId: string;
  readonly workspaceId: string;
  readonly fileCount: number;
  readonly directoryCount: number;
  readonly totalBytes: number;
  readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  readonly provenance: {
    readonly kind: 'template' | 'remix';
    readonly templateId: string | null;
    readonly templateRevision: number | null;
    readonly sourceProjectId: string | null;
  };
}

const NO_ACTIONS: TemplateActions = {
  update: false,
  addRevision: false,
  publish: false,
  unpublish: false,
  archive: false,
  use: false,
};

function asCategory(value: unknown): TemplateCategory {
  return TEMPLATE_CATEGORIES.includes(value as TemplateCategory)
    ? (value as TemplateCategory)
    : 'other';
}

function asStatus(value: unknown): TemplateStatus {
  return value === 'published' || value === 'archived' ? value : 'draft';
}

function asVisibility(value: unknown): TemplateVisibility {
  return value === 'public' || value === 'official' ? value : 'private';
}

/** Parses one template. Unknown shapes become safe defaults, never "undefined". */
export function parseTemplate(raw: unknown): TemplateView | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const value = raw as Record<string, unknown>;
  const id = typeof value.id === 'string' ? value.id : '';
  if (id === '') return null;
  const actions = (value.actions ?? {}) as Partial<TemplateActions>;
  const compatibility = (value.compatibility ?? {}) as {
    projectType?: unknown;
    requires?: unknown;
  };
  return {
    id,
    name: typeof value.name === 'string' ? value.name : 'Untitled template',
    description: typeof value.description === 'string' ? value.description : '',
    category: asCategory(value.category),
    tags: Array.isArray(value.tags) ? value.tags.map(String) : [],
    visibility: asVisibility(value.visibility),
    status: asStatus(value.status),
    authorName: typeof value.authorName === 'string' ? value.authorName : '',
    ownerRef: typeof value.ownerRef === 'string' ? value.ownerRef : '',
    isOwned: value.isOwned === true,
    sourceProjectId: typeof value.sourceProjectId === 'string' ? value.sourceProjectId : null,
    latestRevision: typeof value.latestRevision === 'number' ? value.latestRevision : null,
    revisionCount: typeof value.revisionCount === 'number' ? value.revisionCount : 0,
    revision: typeof value.revision === 'number' ? value.revision : 1,
    compatibility: {
      projectType:
        typeof compatibility.projectType === 'string' ? compatibility.projectType : 'other',
      requires: Array.isArray(compatibility.requires) ? compatibility.requires.map(String) : [],
    },
    useCount: typeof value.useCount === 'number' ? value.useCount : 0,
    createdAt: typeof value.createdAt === 'string' ? value.createdAt : '',
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : '',
    actions: {
      update: actions.update === true,
      addRevision: actions.addRevision === true,
      publish: actions.publish === true,
      unpublish: actions.unpublish === true,
      archive: actions.archive === true,
      use: actions.use === true,
    },
    usable: value.usable === true,
    unusableReason: typeof value.unusableReason === 'string' ? value.unusableReason : null,
  };
}

function queryString(query: TemplateQuery): string {
  const params = new URLSearchParams();
  if (query.search !== undefined && query.search.trim() !== '')
    params.set('search', query.search.trim());
  if (query.category !== undefined) params.set('category', query.category);
  if (query.tags !== undefined && query.tags.length > 0) params.set('tags', query.tags.join(','));
  if (query.sort !== undefined) params.set('sort', query.sort);
  if (query.includeDrafts === true) params.set('includeDrafts', 'true');
  if (query.cursor !== undefined) params.set('cursor', query.cursor);
  if (query.limit !== undefined) params.set('limit', String(query.limit));
  const text = params.toString();
  return text === '' ? '' : `?${text}`;
}

export async function listTemplates(
  query: TemplateQuery = {},
  fetchImpl?: typeof fetch,
): Promise<TemplatePage> {
  const raw = await apiRequest<{
    templates?: unknown[];
    total?: number;
    nextCursor?: string | null;
    categories?: { id?: unknown; count?: unknown }[];
    tags?: { id?: unknown; count?: unknown }[];
  }>(`/api/templates${queryString(query)}`, fetchImpl === undefined ? {} : { fetchImpl });
  const templates = (raw.templates ?? [])
    .map(parseTemplate)
    .filter((entry): entry is TemplateView => entry !== null);
  return {
    templates,
    total: typeof raw.total === 'number' ? raw.total : templates.length,
    nextCursor: typeof raw.nextCursor === 'string' ? raw.nextCursor : null,
    categories: (raw.categories ?? [])
      .filter((entry) => typeof entry.id === 'string')
      .map((entry) => ({
        id: asCategory(entry.id),
        count: typeof entry.count === 'number' ? entry.count : 0,
      })),
    tags: (raw.tags ?? [])
      .filter((entry) => typeof entry.id === 'string')
      .map((entry) => ({
        id: String(entry.id),
        count: typeof entry.count === 'number' ? entry.count : 0,
      })),
  };
}

export async function getTemplate(
  templateId: string,
  fetchImpl?: typeof fetch,
): Promise<TemplateView | null> {
  const raw = await apiRequest<{ template?: unknown }>(
    `/api/templates/${encodeURIComponent(templateId)}`,
    fetchImpl === undefined ? {} : { fetchImpl },
  );
  return parseTemplate(raw.template);
}

export async function createTemplateFromProject(
  input: {
    readonly projectId: string;
    readonly name: string;
    readonly description?: string;
    readonly category?: TemplateCategory;
    readonly tags?: readonly string[];
    readonly visibility?: TemplateVisibility;
    readonly publish?: boolean;
  },
  fetchImpl?: typeof fetch,
): Promise<TemplateView | null> {
  const raw = await apiRequest<{ template?: unknown }>('/api/templates', {
    method: 'POST',
    body: input,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  return parseTemplate(raw.template);
}

export async function publishTemplate(
  templateId: string,
  expectedRevision: number,
  fetchImpl?: typeof fetch,
): Promise<TemplateView | null> {
  const raw = await apiRequest<{ template?: unknown }>(
    `/api/templates/${encodeURIComponent(templateId)}/publish`,
    {
      method: 'POST',
      body: { expectedRevision },
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    },
  );
  return parseTemplate(raw.template);
}

export async function archiveTemplate(
  templateId: string,
  expectedRevision: number,
  fetchImpl?: typeof fetch,
): Promise<TemplateView | null> {
  const raw = await apiRequest<{ template?: unknown }>(
    `/api/templates/${encodeURIComponent(templateId)}/archive`,
    {
      method: 'POST',
      body: { expectedRevision },
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    },
  );
  return parseTemplate(raw.template);
}

/** One key per intended copy, so a double tap cannot build two applications. */
export function newCopyKey(): string {
  const random =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return `copy-${random}`;
}

export async function useTemplate(
  templateId: string,
  input: { readonly name: string; readonly idempotencyKey: string },
  fetchImpl?: typeof fetch,
): Promise<CopyOutcome> {
  const raw = await apiRequest<{ application?: CopyOutcome }>(
    `/api/templates/${encodeURIComponent(templateId)}/use`,
    {
      method: 'POST',
      body: { name: input.name, idempotencyKey: input.idempotencyKey },
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    },
  );
  if (raw.application === undefined) {
    throw new Error('the application was not created');
  }
  return raw.application;
}

export async function remixProject(
  input: {
    readonly sourceProjectId: string;
    readonly name: string;
    readonly idempotencyKey: string;
  },
  fetchImpl?: typeof fetch,
): Promise<CopyOutcome> {
  const raw = await apiRequest<{ application?: CopyOutcome }>('/api/remixes', {
    method: 'POST',
    body: input,
    ...(fetchImpl === undefined ? {} : { fetchImpl }),
  });
  if (raw.application === undefined) {
    throw new Error('the application was not created');
  }
  return raw.application;
}

export async function remixEligibility(
  projectId: string,
  fetchImpl?: typeof fetch,
): Promise<{ readonly eligible: boolean; readonly reason: string | null }> {
  const raw = await apiRequest<{ eligible?: boolean; reason?: string | null }>(
    `/api/projects/${encodeURIComponent(projectId)}/remix`,
    fetchImpl === undefined ? {} : { fetchImpl },
  );
  return {
    eligible: raw.eligible === true,
    reason: typeof raw.reason === 'string' ? raw.reason : null,
  };
}

export { NO_ACTIONS };
