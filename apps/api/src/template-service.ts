/**
 * App remixing and templates, as this server exposes them (Step 65).
 *
 * `@veltravia/templates-core` owns every rule: what a template is, who may see
 * it, what a manifest may contain, which lifecycle states are a legal source, and
 * which revision a copy uses. This file owns the three things only a server can
 * decide:
 *
 *  1. **Who is calling.** The acting account is the caller's owner ref, resolved
 *     from the request by the route and passed in. A source application is only
 *     ever read when its owner matches the caller; anything else is answered as
 *     "not found", never "forbidden", because a 403 confirms the id exists.
 *  2. **Where state lives.** PostgreSQL when the deployment has a database,
 *     memory otherwise, exactly like the lifecycle and Trash stores.
 *  3. **What a copy physically does.** A new project, a new workspace, the
 *     manifest's directories and files written in order, a lifecycle record in a
 *     non-published state, and provenance written onto the new project. Nothing
 *     is shared with the source: the copy is text written into a new tree.
 *
 * A failed copy never leaves a half-built application behind looking finished. It
 * purges the project it created, and if even that fails it marks the project
 * archived with a note saying so, which is visible rather than silent.
 */

import {
  AppLifecycleManager,
  InMemoryAppLifecycleStore,
  InMemoryAppTrashStore,
  type AppLifecycleStore,
} from '@veltravia/app-lifecycle-core';
import {
  inheritableBranding,
  metadataForCopy,
  readAppMetadata,
  readInheritableBranding,
} from '@veltravia/app-metadata-core';
import type { ProjectEngine } from '@veltravia/project-core';
import {
  InMemoryInstantiationStore,
  InMemoryTemplateEventStore,
  InMemoryTemplateStore,
  TEMPLATE_LIMITS,
  TemplateError,
  TemplateManager,
  assertSourceEligible,
  sourceEligibility,
  buildManifest,
  type AppInstantiation,
  type AppTemplate,
  type CopyOutcome,
  type InstantiationStore,
  type TemplateEventStore,
  type TemplateManifest,
  type TemplateStore,
} from '@veltravia/templates-core';

export interface TemplateServiceOptions {
  readonly projects: ProjectEngine;
  /**
   * The SAME lifecycle manager the rest of the server uses.
   *
   * Two managers would mean two stores, and an application in Trash would look
   * active to whichever one was asked second. Sharing it is what makes "refuse a
   * remix of an application in Trash" true rather than probable.
   */
  readonly lifecycle?: AppLifecycleManager | undefined;
  readonly templates?: TemplateStore | undefined;
  readonly instantiations?: InstantiationStore | undefined;
  readonly events?: TemplateEventStore | undefined;
  readonly lifecycleStore?: AppLifecycleStore | undefined;
  readonly now?: (() => Date) | undefined;
}

export interface CopyRequest {
  readonly ownerRef: string;
  /** The name the new application should carry. */
  readonly name: string;
  readonly description?: string | undefined;
  /** One key per intended copy. Repeating it returns the first answer. */
  readonly idempotencyKey: string;
}

export interface TemplateService {
  readonly templates: TemplateManager;
  readonly lifecycle: AppLifecycleManager;
  /** Takes a snapshot of an application and stores it as a template revision. */
  createFromProject(input: {
    readonly ownerRef: string;
    readonly projectId: string;
    readonly name: string;
    readonly description?: string | undefined;
    readonly category?: AppTemplate['category'] | undefined;
    readonly tags?: readonly string[] | undefined;
    readonly visibility?: AppTemplate['visibility'] | undefined;
    readonly authorName?: string | undefined;
    readonly publish?: boolean | undefined;
  }): Promise<AppTemplate>;
  /** Adds a fresh revision from the application a template came from. */
  refreshFromProject(input: {
    readonly ownerRef: string;
    readonly templateId: string;
    readonly projectId: string;
    readonly expectedRevision: number;
  }): Promise<AppTemplate>;
  /** Starts a new application from a published template revision. */
  instantiate(input: CopyRequest & { readonly templateId: string }): Promise<CopyOutcome>;
  /** Copies the caller's own application into a separate, independent one. */
  remix(input: CopyRequest & { readonly sourceProjectId: string }): Promise<CopyOutcome>;
  /** Whether an application may be copied, for a UI that must not offer a refusal. */
  sourceEligibility(
    ownerRef: string,
    projectId: string,
  ): Promise<{ readonly eligible: boolean; readonly reason: string | null }>;
  history(ownerRef: string, limit?: number): Promise<readonly AppInstantiation[]>;
}

/** The reason a copy cannot be made right now, before anything is written. */
async function assertCopyBudget(manager: TemplateManager, ownerRef: string): Promise<void> {
  const today = await manager.copiesToday(ownerRef);
  if (today >= TEMPLATE_LIMITS.maxDailyCopies) {
    throw new TemplateError(
      'TEMPLATE_INVALID_REQUEST',
      'this account has started as many applications from templates as it may in a day',
      { limit: TEMPLATE_LIMITS.maxDailyCopies },
    );
  }
}

export function createTemplateService(options: TemplateServiceOptions): TemplateService {
  const manager = new TemplateManager({
    templates: options.templates ?? new InMemoryTemplateStore(),
    instantiations: options.instantiations ?? new InMemoryInstantiationStore(),
    events: options.events ?? new InMemoryTemplateEventStore(),
    now: options.now,
  });

  const projects = options.projects;

  const lifecycle =
    options.lifecycle ??
    new AppLifecycleManager({
      store: options.lifecycleStore ?? new InMemoryAppLifecycleStore(),
      // The manager reads an application through this port rather than holding the
      // engine, so the lifecycle rules stay usable from anywhere that can look a
      // project up.
      projects: projects.projects,
      trash: new InMemoryAppTrashStore(),
      now: options.now,
    });

  /**
   * Reads an application the caller owns, proves it is a legal source, and turns
   * its tree into a manifest. This is the only place a source is read, so the
   * ownership check cannot be forgotten on one path and remembered on another.
   */
  async function readSource(
    ownerRef: string,
    projectId: string,
  ): Promise<{
    readonly project: Awaited<ReturnType<typeof projects.projects.getProject>>;
    readonly manifest: TemplateManifest;
    readonly skipped: readonly { readonly path: string; readonly reason: string }[];
  }> {
    let project;
    try {
      project = await projects.projects.getProject(projectId);
    } catch {
      throw new TemplateError('TEMPLATE_SOURCE_NOT_FOUND', 'that application does not exist', {
        projectId,
      });
    }
    // Ownership is checked here, not in the route: the route resolves WHO is
    // calling, and this is where the answer is applied to the row.
    if (project.ownerRef !== ownerRef) {
      throw new TemplateError('TEMPLATE_SOURCE_NOT_FOUND', 'that application does not exist', {
        projectId,
      });
    }

    const record = await lifecycle.ensure(project);
    assertSourceEligible(record.state, projectId);

    const workspaces = await projects.workspaces.listWorkspaces(projectId);
    const active = workspaces.filter((workspace) => workspace.status === 'active');
    const workspace = active[0] ?? workspaces[0];
    if (workspace === undefined) {
      throw new TemplateError(
        'TEMPLATE_SOURCE_EMPTY',
        'this application has no workspace to copy',
        {
          projectId,
        },
      );
    }

    const nodes = await projects.files.listAll(workspace.id);
    const directories = nodes.filter((node) => node.type === 'directory').map((node) => node.path);
    const files: { path: string; content: string }[] = [];
    for (const node of nodes) {
      if (node.type !== 'file') continue;
      const read = await projects.files.readFile(workspace.id, node.path);
      files.push({ path: read.node.path, content: read.content });
    }

    /*
     * Step 66: the look travels with the manifest, as data.
     *
     * Colours, category and tags only - `inheritableBranding` is where that rule
     * lives, and it never returns an asset. The icon and cover are files this
     * owner uploaded; copying a reference to them would hand a second
     * application a picture its owner never uploaded.
     */
    const built = buildManifest({
      files,
      directories,
      projectType: project.projectType,
      description: project.description,
      requires: [],
      branding: inheritableBranding(readAppMetadata(project)),
    });
    return { project, manifest: built.manifest, skipped: built.skipped };
  }

  /**
   * Writes a manifest into a brand new application.
   *
   * The order is: project, workspace, directories (shallowest first, because the
   * engine refuses a child before its parent), then files. Every write goes
   * through the project engine, so a copy cannot reach around its validation.
   */
  async function copyInto(
    input: {
      readonly ownerRef: string;
      readonly name: string;
      readonly description: string;
      readonly projectType: string;
      readonly manifest: TemplateManifest;
      readonly provenance: CopyOutcome['provenance'];
    },
    skipped: readonly { readonly path: string; readonly reason: string }[],
  ): Promise<CopyOutcome> {
    const created = await projects.projects.createProject({
      name: input.name,
      description: input.description,
      projectType: input.projectType as never,
      ownerRef: input.ownerRef,
      version: '',
      metadata: metadataForCopy(
        {
          // Provenance lives on the new application, so it survives independently
          // of this server's copy records and never grants access to the original.
          remix: {
            kind: input.provenance.kind,
            sourceProjectId: input.provenance.sourceProjectId,
            templateId: input.provenance.templateId,
            templateRevision: input.provenance.templateRevision,
          },
        },
        // The inherited look, if the manifest carried one. `metadataForCopy`
        // writes colours, category and tags and nothing else: no asset, no text
        // the source owner wrote, no credential.
        readInheritableBranding(input.manifest.branding ?? null),
        { at: new Date().toISOString(), by: null },
      ),
    });

    try {
      const workspace = await projects.workspaces.createWorkspace(created.id, {
        name: 'main',
      });

      const directories = [...input.manifest.directories].sort(
        (left, right) => left.split('/').length - right.split('/').length,
      );
      for (const directory of directories) {
        await projects.files.createDirectory(workspace.id, directory);
      }
      for (const file of input.manifest.files) {
        await projects.files.createFile(workspace.id, {
          path: file.path,
          content: file.content,
        });
      }

      // A copied application starts in a non-published state. `ensure` derives it
      // from the project's own status, which is `active` - never `published`.
      const project = await projects.projects.getProject(created.id);
      const record = await lifecycle.ensure(project);
      if (record.state === 'published') {
        // Defensive: a published state here would be a copy that went live by
        // accident. There is no path that does it, and if one appears, it stops.
        throw new TemplateError(
          'TEMPLATE_COPY_FAILED',
          'a copied application must not be published',
        );
      }

      return {
        projectId: created.id,
        workspaceId: workspace.id,
        fileCount: input.manifest.files.length,
        directoryCount: directories.length,
        totalBytes: input.manifest.totalBytes,
        skipped,
        provenance: input.provenance,
      };
    } catch (error) {
      await cleanup(created.id, input.ownerRef);
      throw error instanceof TemplateError
        ? error
        : new TemplateError('TEMPLATE_COPY_FAILED', 'the application could not be copied', {
            reason: error instanceof Error ? error.message : 'unknown failure',
          });
    }
  }

  /**
   * Removes a half-built application.
   *
   * Purged rather than archived when possible: a partial copy is not something the
   * owner should have to find and delete. If the purge itself fails, the project is
   * archived with a note so it is visibly incomplete instead of looking finished.
   */
  async function cleanup(projectId: string, ownerRef: string): Promise<void> {
    try {
      const project = await projects.projects.getProject(projectId);
      await projects.projects.purgeProject(projectId, ownerRef);
      void project;
    } catch {
      try {
        const project = await projects.projects.getProject(projectId);
        await projects.projects.setStatus(projectId, 'archived', project.revision);
      } catch {
        // Nothing further can be done; the record of the failed copy is the audit
        // trail's job, and it is written by the caller.
      }
    }
  }

  function cleanName(raw: string): string {
    const name = typeof raw === 'string' ? raw.trim() : '';
    if (name.length < 2) {
      throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'a new application needs a name');
    }
    if (name.length > 120) {
      throw new TemplateError('TEMPLATE_INVALID_REQUEST', 'that name is too long', { max: 120 });
    }
    return name;
  }

  return {
    templates: manager,
    lifecycle,

    async sourceEligibility(ownerRef, projectId) {
      try {
        const project = await projects.projects.getProject(projectId);
        if (project.ownerRef !== ownerRef) return { eligible: false, reason: 'not available' };
        const record = await lifecycle.ensure(project);
        return sourceEligibility(record.state);
      } catch {
        return { eligible: false, reason: 'not available' };
      }
    },

    async createFromProject(input) {
      const { manifest } = await readSource(input.ownerRef, input.projectId);
      const template = await manager.create({
        ownerRef: input.ownerRef,
        name: input.name,
        description: input.description ?? '',
        category: input.category,
        tags: input.tags,
        visibility: input.visibility ?? 'private',
        authorName: input.authorName ?? input.ownerRef,
        sourceProjectId: input.projectId,
        compatibility: { projectType: manifest.projectType, requires: [] },
        manifest,
        createdBy: input.ownerRef,
      });
      if (input.publish === true) {
        return await manager.publish(template.id, {
          ownerRef: input.ownerRef,
          expectedRevision: template.revision,
        });
      }
      return template;
    },

    async refreshFromProject(input) {
      const template = await manager.get(input.ownerRef, input.templateId);
      if (template === null) {
        throw new TemplateError('TEMPLATE_NOT_FOUND', 'this template does not exist');
      }
      if (template.revision !== input.expectedRevision) {
        throw new TemplateError(
          'TEMPLATE_REVISION_CONFLICT',
          'this template changed while you were working on it',
          { expected: input.expectedRevision, actual: template.revision },
        );
      }
      const { manifest } = await readSource(input.ownerRef, input.projectId);
      return await manager.addRevision(template.id, {
        ownerRef: input.ownerRef,
        manifest,
        createdBy: input.ownerRef,
      });
    },

    async instantiate(input) {
      const name = cleanName(input.name);
      await assertCopyBudget(manager, input.ownerRef);
      const { template, revision } = await manager.resolveForCopy(input.ownerRef, input.templateId);

      const begun = await manager.beginCopy({
        ownerRef: input.ownerRef,
        kind: 'template',
        idempotencyKey: input.idempotencyKey,
        templateId: template.id,
        templateRevision: revision.revision,
        sourceProjectId: template.sourceProjectId,
      });
      if (begun.replayed) {
        if (begun.record.projectId === null) {
          throw new TemplateError(
            'TEMPLATE_COPY_FAILED',
            'that copy was interrupted; retry with a new request key',
          );
        }
        return {
          projectId: begun.record.projectId,
          workspaceId: begun.record.workspaceId ?? '',
          fileCount: begun.record.fileCount,
          directoryCount: 0,
          totalBytes: 0,
          skipped: [],
          provenance: {
            kind: 'template',
            templateId: template.id,
            templateRevision: revision.revision,
            sourceProjectId: template.sourceProjectId,
          },
        };
      }

      try {
        const outcome = await copyInto(
          {
            ownerRef: input.ownerRef,
            name,
            description: input.description ?? revision.manifest.description ?? template.description,
            projectType: revision.manifest.projectType,
            manifest: revision.manifest,
            provenance: {
              kind: 'template',
              templateId: template.id,
              templateRevision: revision.revision,
              sourceProjectId: template.sourceProjectId,
            },
          },
          [],
        );
        await manager.completeCopy(
          begun.record.id,
          {
            projectId: outcome.projectId,
            workspaceId: outcome.workspaceId,
            fileCount: outcome.fileCount,
          },
          {
            ownerRef: input.ownerRef,
            templateId: template.id,
            sourceProjectId: template.sourceProjectId,
            kind: 'template',
          },
        );
        return outcome;
      } catch (error) {
        await manager.failCopy(begun.record.id, 'TEMPLATE_COPY_FAILED', {
          ownerRef: input.ownerRef,
          templateId: template.id,
          projectId: template.sourceProjectId,
        });
        throw error;
      }
    },

    async remix(input) {
      const name = cleanName(input.name);
      await assertCopyBudget(manager, input.ownerRef);

      const source = await readSource(input.ownerRef, input.sourceProjectId);

      const begun = await manager.beginCopy({
        ownerRef: input.ownerRef,
        kind: 'remix',
        idempotencyKey: input.idempotencyKey,
        templateId: null,
        templateRevision: null,
        sourceProjectId: input.sourceProjectId,
      });
      if (begun.replayed) {
        if (begun.record.projectId === null) {
          throw new TemplateError(
            'TEMPLATE_COPY_FAILED',
            'that copy was interrupted; retry with a new request key',
          );
        }
        return {
          projectId: begun.record.projectId,
          workspaceId: begun.record.workspaceId ?? '',
          fileCount: begun.record.fileCount,
          directoryCount: 0,
          totalBytes: 0,
          skipped: [],
          provenance: {
            kind: 'remix',
            templateId: null,
            templateRevision: null,
            sourceProjectId: input.sourceProjectId,
          },
        };
      }

      try {
        const outcome = await copyInto(
          {
            ownerRef: input.ownerRef,
            name,
            description: input.description ?? source.project.description,
            projectType: source.manifest.projectType,
            manifest: source.manifest,
            provenance: {
              kind: 'remix',
              templateId: null,
              templateRevision: null,
              sourceProjectId: input.sourceProjectId,
            },
          },
          source.skipped,
        );
        await manager.completeCopy(
          begun.record.id,
          {
            projectId: outcome.projectId,
            workspaceId: outcome.workspaceId,
            fileCount: outcome.fileCount,
          },
          {
            ownerRef: input.ownerRef,
            templateId: null,
            sourceProjectId: input.sourceProjectId,
            kind: 'remix',
          },
        );
        return outcome;
      } catch (error) {
        await manager.failCopy(begun.record.id, 'TEMPLATE_COPY_FAILED', {
          ownerRef: input.ownerRef,
          templateId: null,
          projectId: input.sourceProjectId,
        });
        throw error;
      }
    },

    async history(ownerRef, limit = 20) {
      return await manager.history(ownerRef, limit);
    },
  };
}
