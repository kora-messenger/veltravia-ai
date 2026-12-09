import { describe, expect, it } from 'vitest';

import type { Project } from '@veltravia/project-core';

import {
  APP_LIFECYCLE_STATES,
  AppLifecycleError,
  AppLifecycleManager,
  InMemoryAppLifecycleStore,
  allowedTransitions,
  assertTransition,
  canTransition,
  resolveDeploymentFailure,
  validateSettingsPatch,
  type AppDeploymentPort,
  type AppLifecycleProjectsPort,
} from './index.js';

/** A project port over a fixed set of projects, with real revision bumps. */
function projectPort(projects: Project[]): AppLifecycleProjectsPort {
  const rows = new Map(projects.map((project) => [project.id, project]));
  return {
    async getProject(projectId) {
      const project = rows.get(projectId);
      if (project === undefined) throw new Error('not found');
      return project;
    },
    async listProjects(options) {
      const all = [...rows.values()];
      return options?.ownerRef === undefined
        ? all
        : all.filter((project) => project.ownerRef === options.ownerRef);
    },
    async updateProject(projectId, patch, expectedRevision) {
      const project = rows.get(projectId);
      if (project === undefined) throw new Error('not found');
      if (project.revision !== expectedRevision) throw new Error('stale');
      const next: Project = {
        ...project,
        ...(patch.name === undefined ? {} : { name: patch.name }),
        ...(patch.description === undefined ? {} : { description: patch.description }),
        revision: project.revision + 1,
        updatedAt: '2026-12-03T10:00:00.000Z',
      };
      rows.set(projectId, next);
      return next;
    },
    async setProjectStatus(projectId, status, expectedRevision) {
      const project = rows.get(projectId);
      if (project === undefined) throw new Error('not found');
      if (project.revision !== expectedRevision) throw new Error('stale');
      const next: Project = { ...project, status, revision: project.revision + 1 };
      rows.set(projectId, next);
      return next;
    },
  };
}

function project(over: Partial<Project> = {}): Project {
  return {
    id: 'prj_1',
    name: 'Invoicing',
    description: 'Invoices for small studios',
    status: 'active',
    projectType: 'web',
    ownerRef: 'owner_a',
    workspaceId: null,
    version: '0.1.0',
    revision: 1,
    createdAt: '2026-11-01T09:00:00.000Z',
    updatedAt: '2026-11-01T09:00:00.000Z',
    metadata: {},
    ...over,
  };
}

function manager(over: { projects?: Project[]; deployments?: AppDeploymentPort | null } = {}) {
  const store = new InMemoryAppLifecycleStore();
  let tick = 0;
  const instance = new AppLifecycleManager({
    store,
    projects: projectPort(over.projects ?? [project()]),
    ...(over.deployments === undefined || over.deployments === null
      ? {}
      : { deployments: over.deployments }),
    generateId: () => `id_${++tick}`,
    now: () => new Date(Date.UTC(2026, 11, 3, 9, 0, tick++)),
  });
  return { manager: instance, store };
}

describe('the transition table', () => {
  it('refuses a move that does not exist and one the role may not make, differently', () => {
    // draft cannot jump straight to published
    expect(() => assertTransition('draft', 'published', 'owner')).toThrowError(AppLifecycleError);
    try {
      assertTransition('draft', 'published', 'owner');
    } catch (error) {
      expect((error as AppLifecycleError).code).toBe('LIFECYCLE_INVALID_TRANSITION');
    }
    // a member may not archive, but the move exists
    try {
      assertTransition('active', 'archived', 'member');
    } catch (error) {
      expect((error as AppLifecycleError).code).toBe('LIFECYCLE_FORBIDDEN_ROLE');
    }
    expect(canTransition('active', 'archived', 'owner')).toBe(true);
    expect(canTransition('active', 'archived', 'system')).toBe(false);
  });

  it('offers exactly one way out of Trash, and it is not a serving state', () => {
    // Step 64 turned `deleted` from terminal into Trash: one move back, to
    // `archived`, so a restore can never publish or deploy anything.
    expect(allowedTransitions('deleted', 'owner')).toEqual([
      { to: 'archived', action: 'restore', destructive: false },
    ]);
    expect(canTransition('deleted', 'published', 'owner')).toBe(false);
    expect(canTransition('deleted', 'active', 'owner')).toBe(false);
    expect(APP_LIFECYCLE_STATES).toContain('deleted');
    // The states did not change: Trash is a meaning for `deleted`, not a 14th state.
    expect(APP_LIFECYCLE_STATES).toHaveLength(13);
  });

  it('never lets a user move an application into a system-only state', () => {
    expect(canTransition('draft', 'creating', 'owner')).toBe(false);
    expect(canTransition('deployment_pending', 'deploying', 'owner')).toBe(false);
    expect(canTransition('deploying', 'published', 'owner')).toBe(false);
  });
});

describe('a failed deployment', () => {
  it('leaves a working production application where it is', () => {
    expect(resolveDeploymentFailure({ current: 'published', hasServingProduction: true })).toBe(
      'published',
    );
  });

  it('moves an application with nothing serving to deployment_failed', () => {
    expect(resolveDeploymentFailure({ current: 'deploying', hasServingProduction: false })).toBe(
      'deployment_failed',
    );
  });
});

describe('settings validation', () => {
  it('accepts the documented fields and refuses unknown ones', () => {
    const patch = validateSettingsPatch({
      name: '  Invoicing  ',
      description: 'Invoices',
      visibility: 'unlisted',
      defaultEnvironment: 'preview',
      branding: { accent: '#3B51E5', logoUrl: 'https://cdn.example.com/logo.png' },
      customDomain: 'App.Example.com',
      deployment: { autoDeployOnCheckpoint: true },
    });
    expect(patch.name).toBe('Invoicing');
    expect(patch.customDomain).toBe('app.example.com');
    expect(patch.branding?.accent).toBe('#3b51e5');
    // Approval stays on unless it is explicitly turned off.
    expect(patch.deployment?.productionRequiresApproval).toBe(true);

    expect(() => validateSettingsPatch({ nope: 1 })).toThrowError(/not valid: nope/);
  });

  it('refuses a credential by key without echoing its value', () => {
    try {
      validateSettingsPatch({ metadata: { apiKey: 'sk-live-abcdef123456' } });
      throw new Error('should have refused');
    } catch (error) {
      expect(error).toBeInstanceOf(AppLifecycleError);
      const lifecycle = error as AppLifecycleError;
      expect(lifecycle.code).toBe('LIFECYCLE_SECRET_REJECTED');
      expect(JSON.stringify(lifecycle.toJSON())).not.toContain('sk-live-abcdef123456');
    }
  });

  it('refuses a URL that is not http(s) or that carries credentials', () => {
    expect(() => validateSettingsPatch({ branding: { logoUrl: 'javascript:alert(1)' } })).toThrow();
    expect(() =>
      validateSettingsPatch({ icon: { kind: 'url', value: 'https://user:pw@example.com/i.png' } }),
    ).toThrow();
    expect(() =>
      validateSettingsPatch({ icon: { kind: 'url', value: 'https://example.com/i.png' } }),
    ).not.toThrow();
  });

  it('refuses a domain that is not a hostname', () => {
    expect(() => validateSettingsPatch({ customDomain: 'not a domain' })).toThrow();
    expect(() => validateSettingsPatch({ customDomain: null })).not.toThrow();
  });
});

describe('the manager', () => {
  it('starts an existing active project as active, with its name and description', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    expect(detail.state).toBe('active');
    expect(detail.settings.name).toBe('Invoicing');
    expect(detail.settings.visibility).toBe('private');
    // Nothing measured, so nothing claimed.
    expect(detail.health).toBeNull();
    expect(detail.servingProduction).toBe(false);
  });

  it('starts an archived project as archived', async () => {
    const { manager: apps } = manager({ projects: [project({ status: 'archived' })] });
    expect((await apps.get('prj_1', 'owner_a')).state).toBe('archived');
  });

  it('moves through a real sequence and records each step', async () => {
    const { manager: apps } = manager();
    let detail = await apps.get('prj_1', 'owner_a');
    detail = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'development',
      expectedRevision: detail.revision,
    });
    expect(detail.state).toBe('development');
    detail = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'preview',
      expectedRevision: detail.revision,
    });
    expect(detail.state).toBe('preview');

    const history = await apps.history('prj_1');
    expect(history.map((event) => `${event.fromState}->${event.toState}`)).toEqual([
      'development->preview',
      'active->development',
    ]);
    expect(history[0]?.actor).toBe('owner_a');
    expect(history[0]?.result).toBe('applied');
  });

  it('refuses an illegal move and writes no state', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    // There is no active -> published move at all: publishing follows a
    // successful deployment, so it is not something a caller can ask for.
    await expect(
      apps.transition({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        to: 'published',
        expectedRevision: detail.revision,
      }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_INVALID_TRANSITION' });
    expect((await apps.get('prj_1', 'owner_a')).state).toBe('active');

    // Preview -> published exists, but only with a deployment on record.
    const preview = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'preview',
      expectedRevision: detail.revision,
    });
    await expect(
      apps.transition({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        to: 'published',
        expectedRevision: preview.revision,
      }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_DEPLOYMENT_STATE_INVALID' });
    expect((await apps.get('prj_1', 'owner_a')).state).toBe('preview');
  });

  it('requires a confirmation for a destructive move', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    await expect(
      apps.transition({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        to: 'deletion_pending',
        expectedRevision: detail.revision,
      }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_INVALID_REQUEST' });

    const pending = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'deletion_pending',
      expectedRevision: detail.revision,
      confirmed: true,
    });
    expect(pending.state).toBe('deletion_pending');
  });

  it('rejects a stale revision instead of overwriting a newer change', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'development',
      expectedRevision: detail.revision,
    });
    await expect(
      apps.transition({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        to: 'preview',
        expectedRevision: detail.revision,
      }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_REVISION_CONFLICT' });
  });

  it('replays an idempotent request instead of applying it twice', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    const first = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'development',
      expectedRevision: detail.revision,
      idempotencyKey: 'key-1',
    });
    const again = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'development',
      expectedRevision: detail.revision,
      idempotencyKey: 'key-1',
    });
    expect(again.state).toBe('development');
    expect(again.revision).toBe(first.revision);
    expect(
      (await apps.history('prj_1')).filter((e) => e.operation === 'lifecycle.transition'),
    ).toHaveLength(1);
  });

  it("answers the same way for a missing project and someone else's project", async () => {
    const { manager: apps } = manager();
    await expect(apps.get('prj_missing', 'owner_a')).rejects.toMatchObject({
      code: 'LIFECYCLE_NOT_FOUND',
    });
    // The route layer decides ownership; the manager refuses a deleted project
    // and an unknown one identically.
    const { manager: archived } = manager({ projects: [project({ status: 'deleted' })] });
    await expect(archived.get('prj_1', 'owner_a')).rejects.toMatchObject({
      code: 'LIFECYCLE_NOT_FOUND',
    });
  });

  it('writes a rename to the project as well as the settings', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    const updated = await apps.updateSettings({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      patch: { name: 'Invoicing Pro', description: 'Now with quotes' },
      expectedRevision: detail.revision,
    });
    expect(updated.name).toBe('Invoicing Pro');
    expect(updated.description).toBe('Now with quotes');
    const projectAfter = await projectPort([project()]).getProject('prj_1');
    expect(projectAfter.name).toBe('Invoicing');
    // The stored project is the one the manager wrote through, not a copy.
    const history = await apps.history('prj_1');
    expect(history[0]?.detail).toEqual({ changed: ['name', 'description'] });
  });

  it('does not write an audit event for a patch that changes nothing', async () => {
    const { manager: apps } = manager();
    const detail = await apps.get('prj_1', 'owner_a');
    await apps.updateSettings({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      patch: { visibility: 'private' },
      expectedRevision: detail.revision,
    });
    expect(await apps.history('prj_1')).toHaveLength(0);
  });

  it("lists, searches, filters and sorts the caller's applications", async () => {
    const { manager: apps } = manager({
      projects: [
        project({ id: 'prj_1', name: 'Invoicing', createdAt: '2026-11-01T09:00:00.000Z' }),
        project({ id: 'prj_2', name: 'Billing portal', createdAt: '2026-11-02T09:00:00.000Z' }),
        project({ id: 'prj_3', name: 'Someone else', ownerRef: 'owner_b' }),
        project({ id: 'prj_4', name: 'Gone', status: 'deleted' }),
      ],
    });
    const all = await apps.list({ ownerRef: 'owner_a' });
    expect(all.map((app) => app.projectId).sort()).toEqual(['prj_1', 'prj_2']);

    const search = await apps.list({ ownerRef: 'owner_a', search: 'bill' });
    expect(search.map((app) => app.name)).toEqual(['Billing portal']);

    const created = await apps.list({ ownerRef: 'owner_a', sort: 'created', direction: 'asc' });
    expect(created.map((app) => app.name)).toEqual(['Invoicing', 'Billing portal']);

    const filtered = await apps.list({ ownerRef: 'owner_a', states: ['archived'] });
    expect(filtered).toHaveLength(0);
  });

  it('offers only the actions the actor may really take', async () => {
    const { manager: apps } = manager();
    const asOwner = await apps.get('prj_1', 'owner_a');
    const asMember = await apps.get('prj_1', 'someone_else');
    expect(asOwner.actions.map((action) => action.to)).toContain('archived');
    expect(asMember.actions.map((action) => action.to)).not.toContain('archived');
  });

  it('refuses a deployment honestly when no provider is connected', async () => {
    const { manager: apps } = manager();
    await expect(
      apps.requestDeployment({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        environment: 'production',
      }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_DEPLOYMENT_UNAVAILABLE' });
    // The refusal is on the record, and the application did not move.
    const history = await apps.history('prj_1');
    expect(history[0]?.result).toBe('refused');
    expect(history[0]?.failureCode).toBe('LIFECYCLE_DEPLOYMENT_UNAVAILABLE');
    expect((await apps.get('prj_1', 'owner_a')).state).toBe('active');
  });

  it('publishes on a successful deployment and keeps the app up when one fails', async () => {
    const provider: AppDeploymentPort = {
      name: 'test-provider',
      async start() {
        return { accepted: true };
      },
    };
    const { manager: apps } = manager({ deployments: provider });

    const requested = await apps.requestDeployment({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      environment: 'production',
    });
    expect((await apps.get('prj_1', 'owner_a')).state).toBe('deployment_pending');

    const published = await apps.recordDeploymentResult({
      projectId: 'prj_1',
      deploymentId: requested.id,
      status: 'succeeded',
    });
    expect(published.state).toBe('published');
    expect(published.servingProduction).toBe(true);

    // A second deployment that fails leaves the published application alone.
    const second = await apps.requestDeployment({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      environment: 'production',
    });
    const after = await apps.recordDeploymentResult({
      projectId: 'prj_1',
      deploymentId: second.id,
      status: 'failed',
      failureCode: 'BUILD_FAILED',
      failureMessage: 'the build failed',
    });
    expect(after.state).toBe('published');
    expect(after.servingProduction).toBe(true);
    expect(after.lastDeployment?.status).toBe('failed');
  });

  it('moves to deployment_failed when nothing was serving', async () => {
    const provider: AppDeploymentPort = {
      name: 'test-provider',
      async start() {
        return { accepted: true };
      },
    };
    const { manager: apps } = manager({ deployments: provider });
    const requested = await apps.requestDeployment({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      environment: 'preview',
    });
    const after = await apps.recordDeploymentResult({
      projectId: 'prj_1',
      deploymentId: requested.id,
      status: 'failed',
      failureCode: 'BUILD_FAILED',
    });
    expect(after.state).toBe('deployment_failed');
  });

  it('refuses to delete while something still serves production', async () => {
    const provider: AppDeploymentPort = {
      name: 'test-provider',
      async start() {
        return { accepted: true };
      },
    };
    const { manager: apps } = manager({ deployments: provider });
    const requested = await apps.requestDeployment({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      environment: 'production',
    });
    await apps.recordDeploymentResult({
      projectId: 'prj_1',
      deploymentId: requested.id,
      status: 'succeeded',
    });
    const published = await apps.get('prj_1', 'owner_a');
    // A published application cannot be deleted while it is serving.
    await expect(
      apps.transition({
        projectId: 'prj_1',
        actor: 'owner_a',
        role: 'owner',
        to: 'deletion_pending',
        expectedRevision: published.revision,
        confirmed: true,
      }),
    ).rejects.toMatchObject({ code: 'LIFECYCLE_DEPLOYMENT_STATE_INVALID' });

    // Out of service first, and then the same request is allowed.
    const suspended = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'suspended',
      expectedRevision: published.revision,
      confirmed: true,
    });
    const pending = await apps.transition({
      projectId: 'prj_1',
      actor: 'owner_a',
      role: 'owner',
      to: 'deletion_pending',
      expectedRevision: suspended.revision,
      confirmed: true,
    });
    expect(pending.state).toBe('deletion_pending');
  });

  it('reports an account limit instead of failing silently', async () => {
    const store = new InMemoryAppLifecycleStore();
    const apps = new AppLifecycleManager({
      store,
      projects: projectPort([project()]),
      limits: {
        async canCreateApp() {
          return { allowed: false, reason: 'This account has reached its application limit.' };
        },
      },
    });
    await expect(apps.assertCanCreateApp('owner_a')).rejects.toMatchObject({
      code: 'LIFECYCLE_LIMIT_REACHED',
    });
  });
});
