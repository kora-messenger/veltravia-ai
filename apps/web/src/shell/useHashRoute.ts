import { useCallback, useEffect, useState } from 'react';

/**
 * Minimal hash routing (#/dashboard, #/projects, #/projects/<id>,
 * #/projects/<id>/workspace, #/settings). Future steps can replace this
 * with a fuller router without touching the shell contract:
 * (route, navigate).
 */

export interface RouteDef {
  id: string;
  hash: string;
  title: string;
}

export const ROUTES: readonly RouteDef[] = [
  { id: 'chat', hash: '#/chat', title: 'Chat' },
  { id: 'dashboard', hash: '#/dashboard', title: 'Dashboard' },
  { id: 'projects', hash: '#/projects', title: 'Projects' },
  { id: 'templates', hash: '#/templates', title: 'Templates' },
  { id: 'trash', hash: '#/trash', title: 'Trash' },
  { id: 'groups', hash: '#/groups', title: 'Workspace groups' },
  { id: 'access-requests', hash: '#/access-requests', title: 'Access requests' },
  { id: 'workflows', hash: '#/workflows', title: 'Automations' },
  { id: 'api-docs', hash: '#/api-docs', title: 'API documentation' },
  { id: 'integrations', hash: '#/integrations', title: 'Integrations' },
  { id: 'files', hash: '#/files', title: 'Files & artifacts' },
  { id: 'browser', hash: '#/browser', title: 'Browser workspace' },
  { id: 'audio', hash: '#/audio', title: 'Audio intelligence' },
  { id: 'video', hash: '#/video', title: 'Video intelligence' },
  { id: 'image', hash: '#/image', title: 'Image intelligence' },
  { id: 'documents', hash: '#/documents', title: 'Document intelligence' },
  { id: 'connections', hash: '#/connections', title: 'Connected Apps' },
  { id: 'intelligence', hash: '#/intelligence', title: 'Knowledge synthesis' },
  { id: 'reasoning', hash: '#/reasoning', title: 'Reasoning workspace' },
  { id: 'execute', hash: '#/execute', title: 'Model runs' },
  { id: 'operations', hash: '#/operations', title: 'Superagent operations' },
  { id: 'usage', hash: '#/usage', title: 'Usage & cost' },
  { id: 'plan', hash: '#/plan', title: 'Plan & subscription' },
  { id: 'billing', hash: '#/billing', title: 'Billing' },
  { id: 'ai-providers', hash: '#/settings/ai-providers', title: 'AI providers' },
  { id: 'model-routing', hash: '#/settings/models', title: 'Model routing' },
  { id: 'builder', hash: '#/builder', title: 'App Builder' },
  { id: 'settings', hash: '#/settings', title: 'Settings' },
] as const;

/**
 * The AI tools, gathered under one "AI workspace" group in both menus. One list
 * so the desktop sidebar and the phone drawer cannot drift apart. Order is the
 * order they are shown. Every id is a real route above; none is invented.
 */
export const AI_WORKSPACE_IDS = [
  'reasoning',
  'execute',
  'intelligence',
  'connections',
  'documents',
  'image',
  'video',
  'audio',
  'integrations',
  'ai-providers',
  'builder',
  'files',
] as const;

export const AI_WORKSPACE_LABEL = 'AI workspace';

/** True when the route belongs inside the AI workspace group. */
export function isAiWorkspaceRoute(id: string): boolean {
  return (AI_WORKSPACE_IDS as readonly string[]).includes(id);
}

export type RouteId =
  | 'chat'
  | 'dashboard'
  | 'projects'
  | 'templates'
  | 'trash'
  | 'groups'
  | 'access-requests'
  | 'workflows'
  | 'workflow-builder'
  | 'schedules'
  | 'background-jobs'
  | 'memory'
  | 'orchestrations'
  | 'agent-monitoring'
  | 'browser'
  | 'api-docs'
  | 'integrations'
  | 'files'
  | 'audio'
  | 'image'
  | 'video'
  | 'documents'
  | 'connections'
  | 'intelligence'
  | 'reasoning'
  | 'execute'
  | 'operations'
  | 'usage'
  | 'plan'
  | 'billing'
  | 'project-detail'
  | 'project-workspace'
  | 'project-builder'
  | 'project-backend'
  | 'project-testing'
  | 'project-export'
  | 'project-github'
  | 'project-app'
  | 'project-lifecycle'
  | 'project-embedding'
  | 'project-settings'
  | 'ai-providers'
  | 'model-routing'
  | 'builder'
  | 'settings';

/** The currently active route, with route parameters when present. */
export interface RouteState {
  readonly id: RouteId;
  readonly title: string;
  readonly projectId: string | null;
  /** Set only on the workflow builder: the workflow being edited, or null for a new one. */
  readonly workflowId?: string | null;
}

const BILLING_PATTERN = /^#\/billing(?:\?.*)?$/;
const PROJECT_ID_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)$/;
const WORKSPACE_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/workspace$/;
const BUILDER_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/builder$/;
const BACKEND_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/backend$/;
const TESTING_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/testing$/;
const EXPORT_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/export$/;
const GITHUB_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/github$/;
const APP_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/app$/;
const LIFECYCLE_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/lifecycle$/;
/** Step 66: metadata and branding for one application. */
const APP_SETTINGS_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/settings$/;
/** Step 71: embedding configuration for one application. */
/** Step 73: the visual builder, for a new workflow or an existing one. */
const WORKFLOW_BUILDER_PATTERN = /^#\/workflows\/([A-Za-z0-9][A-Za-z0-9._-]*)\/edit$/;
const WORKFLOW_NEW_PATTERN = /^#\/workflows\/new(?:\?project=([A-Za-z0-9][A-Za-z0-9._-]*))?$/;
const EMBEDDING_PATTERN = /^#\/projects\/([A-Za-z0-9][A-Za-z0-9._-]*)\/embedding$/;

function routeForHash(hash: string): RouteState {
  // The assistant is the front door: an empty hash lands on the chat.
  if (hash === '' || hash === '#' || hash === '#/chat') {
    return { id: 'chat', title: 'Chat', projectId: null };
  }
  if (hash === '#/dashboard') {
    return { id: 'dashboard', title: 'Dashboard', projectId: null };
  }
  if (hash === '#/projects') {
    return { id: 'projects', title: 'Projects', projectId: null };
  }
  if (hash === '#/templates') return { id: 'templates', title: 'Templates', projectId: null };
  if (hash === '#/api-docs') {
    return { id: 'api-docs', title: 'API documentation', projectId: null };
  }
  if (hash === '#/workflows') {
    return { id: 'workflows', title: 'Automations', projectId: null };
  }
  if (hash === '#/schedules') {
    return { id: 'schedules', title: 'Scheduled tasks', projectId: null };
  }
  if (hash === '#/jobs') {
    return { id: 'background-jobs', title: 'Background jobs', projectId: null };
  }
  if (hash === '#/memory') {
    return { id: 'memory', title: 'Memory', projectId: null };
  }
  if (hash === '#/orchestrations') {
    return { id: 'orchestrations', title: 'Agent orchestration', projectId: null };
  }
  if (hash === '#/agent-monitoring') {
    return { id: 'agent-monitoring', title: 'Agent monitoring', projectId: null };
  }
  if (hash === '#/browser') {
    return { id: 'browser', title: 'Browser workspace', projectId: null };
  }
  const newWorkflow = WORKFLOW_NEW_PATTERN.exec(hash);
  if (newWorkflow !== null) {
    return {
      id: 'workflow-builder',
      title: 'Workflow builder',
      projectId: newWorkflow[1] ?? null,
      workflowId: null,
    };
  }
  const editWorkflow = WORKFLOW_BUILDER_PATTERN.exec(hash);
  if (editWorkflow !== null) {
    return {
      id: 'workflow-builder',
      title: 'Workflow builder',
      projectId: null,
      workflowId: editWorkflow[1] as string,
    };
  }
  if (hash === '#/access-requests') {
    return { id: 'access-requests', title: 'Access requests', projectId: null };
  }
  if (hash === '#/trash') {
    return { id: 'trash', title: 'Trash', projectId: null };
  }
  if (hash === '#/groups') {
    return { id: 'groups', title: 'Workspace groups', projectId: null };
  }
  if (hash === '#/integrations') {
    return { id: 'integrations', title: 'Integrations', projectId: null };
  }
  if (hash === '#/files') {
    return { id: 'files', title: 'Files & artifacts', projectId: null };
  }
  if (hash === '#/audio') {
    return { id: 'audio', title: 'Audio intelligence', projectId: null };
  }
  if (hash === '#/video') return { id: 'video', title: 'Video intelligence', projectId: null };
  if (hash === '#/image') {
    return { id: 'image', title: 'Image intelligence', projectId: null };
  }
  if (hash === '#/documents') {
    return { id: 'documents', title: 'Document intelligence', projectId: null };
  }
  if (hash === '#/connections') {
    return { id: 'connections', title: 'Connected Apps', projectId: null };
  }
  if (hash === '#/intelligence') {
    return { id: 'intelligence', title: 'Knowledge synthesis', projectId: null };
  }
  if (hash === '#/builder') {
    return { id: 'builder', title: 'App Builder', projectId: null };
  }
  if (hash === '#/reasoning') {
    return { id: 'reasoning', title: 'Reasoning workspace', projectId: null };
  }
  if (hash === '#/execute') {
    return { id: 'execute', title: 'Model runs', projectId: null };
  }
  if (hash === '#/operations') {
    return { id: 'operations', title: 'Superagent operations', projectId: null };
  }
  if (hash === '#/usage') {
    return { id: 'usage', title: 'Usage & cost', projectId: null };
  }
  if (hash === '#/plan') {
    return { id: 'plan', title: 'Plan & subscription', projectId: null };
  }
  // A provider sends the customer back with `?reference=`; the query is part of
  // the address but not of the route.
  if (BILLING_PATTERN.test(hash)) {
    return { id: 'billing', title: 'Billing', projectId: null };
  }
  if (hash === '#/settings/ai-providers') {
    return { id: 'ai-providers', title: 'AI providers', projectId: null };
  }
  if (hash === '#/settings/models') {
    return { id: 'model-routing', title: 'Model routing', projectId: null };
  }
  if (hash === '#/settings') {
    return { id: 'settings', title: 'Settings', projectId: null };
  }
  const lifecycleMatch = LIFECYCLE_PATTERN.exec(hash);
  if (lifecycleMatch !== null) {
    return {
      id: 'project-lifecycle',
      title: 'Application settings',
      projectId: lifecycleMatch[1] ?? null,
    };
  }
  const embeddingMatch = EMBEDDING_PATTERN.exec(hash);
  if (embeddingMatch !== null) {
    return {
      id: 'project-embedding',
      title: 'Embedding',
      projectId: embeddingMatch[1] ?? null,
    };
  }
  const settingsMatch = APP_SETTINGS_PATTERN.exec(hash);
  if (settingsMatch !== null) {
    return {
      id: 'project-settings',
      title: 'App settings',
      projectId: settingsMatch[1] ?? null,
    };
  }
  const appMatch = APP_PATTERN.exec(hash);
  if (appMatch !== null) {
    return {
      id: 'project-app',
      title: 'Application workspace',
      projectId: appMatch[1] ?? null,
    };
  }
  const builderMatch = BUILDER_PATTERN.exec(hash);
  if (builderMatch !== null) {
    return {
      id: 'project-builder',
      title: 'Frontend builder',
      projectId: builderMatch[1] ?? null,
    };
  }
  const backendMatch = BACKEND_PATTERN.exec(hash);
  if (backendMatch !== null) {
    return {
      id: 'project-backend',
      title: 'Backend builder',
      projectId: backendMatch[1] ?? null,
    };
  }
  const testingMatch = TESTING_PATTERN.exec(hash);
  if (testingMatch !== null) {
    return {
      id: 'project-testing',
      title: 'Application testing',
      projectId: testingMatch[1] ?? null,
    };
  }
  const exportMatch = EXPORT_PATTERN.exec(hash);
  if (exportMatch !== null) {
    return {
      id: 'project-export',
      title: 'Export source code',
      projectId: exportMatch[1] ?? null,
    };
  }
  const githubMatch = GITHUB_PATTERN.exec(hash);
  if (githubMatch !== null) {
    return {
      id: 'project-github',
      title: 'GitHub sync',
      projectId: githubMatch[1] ?? null,
    };
  }
  const workspaceMatch = WORKSPACE_PATTERN.exec(hash);
  if (workspaceMatch !== null) {
    return {
      id: 'project-workspace',
      title: 'Workspace',
      projectId: workspaceMatch[1] ?? null,
    };
  }
  const projectMatch = PROJECT_ID_PATTERN.exec(hash);
  if (projectMatch !== null) {
    return {
      id: 'project-detail',
      title: 'Project details',
      projectId: projectMatch[1] ?? null,
    };
  }
  return { id: 'chat', title: 'Chat', projectId: null };
}

export function useHashRoute() {
  const [route, setRoute] = useState<RouteState>(() => routeForHash(window.location.hash));

  useEffect(() => {
    const onHashChange = () => setRoute(routeForHash(window.location.hash));
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  }, []);

  /** Navigates to any supported hash, updating state immediately. */
  const navigateTo = useCallback((hash: string) => {
    setRoute(routeForHash(hash));
    if (window.location.hash !== hash) {
      window.location.hash = hash;
    }
  }, []);

  /** Navigates to a registered route (sidebar navigation). */
  const navigate = useCallback(
    (next: RouteDef) => {
      navigateTo(next.hash);
    },
    [navigateTo],
  );

  return { route, navigate, navigateTo };
}

/**
 * Navigates from anywhere in the app. The hash change re-syncs the shell's
 * route state through its `hashchange` listener.
 */
export function navigateToHash(hash: string): void {
  if (window.location.hash !== hash) {
    window.location.hash = hash;
  }
}
