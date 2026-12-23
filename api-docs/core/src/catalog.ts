/**
 * How the routes are grouped, and which of them are closed in this deployment.
 *
 * This file is presentation, not a route list. A category that names a prefix
 * with no routes simply produces nothing, and a route no category claims falls
 * into "Other" - which a test fails on, so the catalogue cannot silently rot.
 */

import type { CategorySpec, ClosedFeature } from './types.js';

export const CATEGORIES: readonly CategorySpec[] = [
  {
    tag: 'service',
    title: 'Service health',
    description:
      'Liveness and readiness. Readiness answers 503 with named checks when a dependency is down.',
    prefixes: ['/health', '/ready'],
  },
  {
    tag: 'projects',
    title: 'Projects and workspaces',
    description:
      'Creating and reading projects and workspaces, and every route scoped to one. Every route under ' +
      '/api/projects/:projectId passes the central access guard, which answers 404 for a project the caller ' +
      'does not own - the same answer as a project that does not exist.',
    prefixes: [
      '/api/projects',
      '/api/workspaces',
      '/api/change-sets',
      '/api/change-integration',
      '/api/backend',
    ],
  },
  {
    tag: 'files',
    title: 'Files, source and exports',
    description: 'Uploads, source trees, file history and export archives.',
    prefixes: ['/api/files', '/api/artifacts', '/api/exports'],
  },
  {
    tag: 'ai',
    title: 'AI gateway and agents',
    description:
      'Provider connections, model routing, generation and the account agent. A provider call needs a key ' +
      'this deployment holds or the caller supplied; without one the route refuses rather than answering ' +
      'with invented output.',
    prefixes: [
      '/api/ai',
      '/api/agents',
      '/api/agent-profile',
      '/api/connectors',
      '/api/tools',
      '/api/orchestration',
    ],
  },
  {
    tag: 'coding',
    title: 'Coding, execution and sandboxes',
    description:
      'Coding runs, model executions and sandboxes. The coding agent and the sandbox are scripted stand-ins ' +
      'in this deployment: they report what they simulated and never claim a real command ran.',
    prefixes: ['/api/coding', '/api/executions', '/api/sandboxes'],
    availability: 'simulated',
    note: 'Scripted or in-memory: no real model or operating-system sandbox is connected.',
  },
  {
    tag: 'builder',
    title: 'App generation and builders',
    description:
      'Generation plans, the unified builder views, frontend and backend inspection, templates and remixes.',
    prefixes: ['/api/app-generations', '/api/app-builder', '/api/templates', '/api/remixes'],
  },
  {
    tag: 'testing',
    title: 'Testing, verification and reliability',
    description:
      'The application testing agent, verification runs and reliability checks. The testing sandbox is a ' +
      'stand-in: a run can never reach PASSED, and it says so.',
    prefixes: ['/api/app-testing', '/api/testing', '/api/verification', '/api/reliability'],
    availability: 'simulated',
    note: 'Static inspection and a scripted sandbox; no code is executed.',
  },
  {
    tag: 'integrations',
    title: 'Integrations and connected services',
    description: 'Integration catalogues, connections and the GitHub connector.',
    prefixes: ['/api/integrations', '/api/integration', '/api/connections', '/api/github'],
  },
  {
    tag: 'sync',
    title: 'GitHub synchronisation',
    description: 'Comparing a project with a repository and committing the difference.',
    prefixes: ['/api/sync'],
  },
  {
    tag: 'lifecycle',
    title: 'Application lifecycle and metadata',
    description: 'Lifecycle states, deployments, app metadata and branding.',
    prefixes: ['/api/apps'],
  },
  {
    tag: 'recovery',
    title: 'Trash and recovery',
    description:
      'The Trash surface, restoration and purge. A deleted project is refused by every ordinary route.',
    prefixes: ['/api/trash', '/api/recovery'],
  },
  {
    tag: 'transfers',
    title: 'Ownership transfers',
    description: 'Handing an application to another account.',
    prefixes: ['/api/transfers', '/api/ownership', '/api/projects/:projectId/transfers'],
  },
  {
    tag: 'sharing',
    title: 'Sharing and workspace groups',
    description: 'Direct shares, invitations, roles and groups of accounts.',
    prefixes: ['/api/sharing', '/api/groups', '/api/projects/:projectId/sharing'],
  },
  {
    tag: 'access',
    title: 'Access requests and collaborators',
    description: 'Asking an owner for access, deciding a request, and managing collaborators.',
    prefixes: [
      '/api/access-requests',
      '/api/access',
      '/api/projects/:projectId/access-requests',
      '/api/projects/:projectId/collaborators',
    ],
  },
  {
    tag: 'usage',
    title: 'Usage, credits and limits',
    description:
      'Metering, wallets, message and integration credits, allocations and spending limits.',
    prefixes: [
      '/api/usage',
      '/api/usage-history',
      '/api/wallet',
      '/api/message-credits',
      '/api/integration-credits',
      '/api/allocations',
      '/api/spending-limits',
    ],
  },
  {
    tag: 'billing',
    title: 'Subscriptions, billing and payments',
    description:
      'Plans, subscriptions, checkout, webhooks and invoices. No payment provider credential is configured in ' +
      'this deployment, so checkout refuses instead of pretending a charge happened.',
    prefixes: ['/api/subscriptions', '/api/payments', '/api/billing'],
  },
  {
    tag: 'account',
    title: 'Account',
    description: "The account summary and the tools the chat may call on the owner's behalf.",
    prefixes: ['/api/account'],
  },
  {
    tag: 'media',
    title: 'Media and document intelligence',
    description: 'Audio, video, image and document analysis, and cross-source synthesis.',
    prefixes: ['/api/audio', '/api/video', '/api/image', '/api/documents', '/api/intelligence'],
  },
  {
    tag: 'orchestration',
    title: 'Tasks, workers and orchestration',
    description: 'Task graphs, worker hand-offs, scheduling and review.',
    prefixes: ['/api/tasks', '/api/workers', '/api/worker-orchestration', '/api/scheduler'],
  },
  {
    tag: 'reasoning',
    title: 'Reasoning',
    description: 'Bounded reasoning runs, tool use and confirmations.',
    prefixes: ['/api/reasoning'],
  },
  {
    tag: 'workflows',
    title: 'Workflow automation',
    description:
      'Saved workflow definitions, their lifecycle, and the runs they produce. A run is dispatched ' +
      'into the same task graph every other route uses, so it appears where all other work appears.',
    prefixes: ['/api/workflows'],
  },
  {
    tag: 'docs',
    title: 'API documentation',
    description: 'This reference and its machine-readable specification.',
    prefixes: ['/api/docs'],
  },
];

/**
 * Features that are implemented but closed here, because the deployment cannot
 * prove who is calling. The mutating routes refuse with these codes; the reads
 * still answer for the caller the development header names.
 */
export const CLOSED_FEATURES: readonly ClosedFeature[] = [
  {
    prefixes: ['/api/transfers', '/api/ownership', '/api/projects/:projectId/transfers'],
    methods: ['POST', 'PATCH', 'PUT', 'DELETE'],
    code: 'TRANSFER_IDENTITY_UNAVAILABLE',
    reason:
      'A transfer needs two facts this deployment cannot establish: that the caller is the account they claim ' +
      'to be, and that the recipient account exists and is verified.',
  },
  {
    prefixes: ['/api/sharing', '/api/groups', '/api/projects/:projectId/sharing'],
    methods: ['POST', 'PATCH', 'PUT', 'DELETE'],
    code: 'SHARING_IDENTITY_UNAVAILABLE',
    reason:
      'Sharing needs a trusted caller and a verified recipient. Granting access on the strength of a request ' +
      "header would let anyone who can set one read or edit someone else's work.",
  },
  {
    prefixes: [
      '/api/access-requests',
      '/api/access',
      '/api/projects/:projectId/access-requests',
      '/api/projects/:projectId/collaborators',
    ],
    methods: ['POST', 'PATCH', 'PUT', 'DELETE'],
    code: 'ACCESS_IDENTITY_UNAVAILABLE',
    reason:
      'An access request names an applicant and a reviewer. Neither can be verified here, so the mutation is ' +
      'refused rather than granted on an unverified identity.',
  },

  {
    prefixes: ['/api/workflows'],
    // The catalogue routes describe the engine and carry no owner data, so they
    // stay open; only the routes that read or change an owner's workflows close.
    exclude: ['/api/workflows/capabilities', '/api/workflows/actions', '/api/workflows/validate'],
    methods: ['POST', 'PATCH', 'PUT', 'DELETE'],
    code: 'WORKFLOW_IDENTITY_UNAVAILABLE',
    reason:
      'Running an automation on an application needs proof of who is asking. A caller here is whoever a ' +
      'request header names, which is a development stand-in, so creating, editing, activating and running ' +
      'a workflow is refused rather than performed on an unverified identity.',
  },
];

export const FALLBACK_CATEGORY: CategorySpec = {
  tag: 'other',
  title: 'Other',
  description: 'Routes that no category has claimed. A test fails while this list is non-empty.',
  prefixes: [],
};
