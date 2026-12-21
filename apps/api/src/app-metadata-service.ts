/**
 * App metadata and branding (Step 66).
 *
 * This service owns the rules, and it is deliberately thin on storage: the
 * document lives in `projects.metadata.app` and is written through the project
 * engine, so every write is a compare-and-set on the project revision and a
 * stale edit is refused instead of silently winning. Nothing here creates a
 * second project record, and nothing here keeps a second copy of a name.
 *
 * The four guarantees this file exists to provide:
 *
 *  1. OWNERSHIP ON EVERY PATH. The owner comes from the resolved caller and is
 *     compared against the project row before anything is read or written. A
 *     project id from somewhere else answers "not found", which is the same
 *     answer as a project that does not exist - the difference is not ours to
 *     disclose.
 *  2. ONE ATOMIC WRITE. The name lives on the project row and the rest in the
 *     row's metadata; both are written by a single engine call, so a failed
 *     update leaves the application exactly as it was. There is no window in
 *     which the card says one name and the settings page another.
 *  3. ASSETS ARE REFERENCES, NOT BYTES. An icon or cover is uploaded through the
 *     file service, which sniffs the content, bounds the size and binds the file
 *     to the owner who uploaded it. The metadata stores the file id and nothing
 *     else, so there is no second copy of an image and no private URL in a
 *     response.
 *  4. AUDIT AFTER SUCCESS. The event is appended only once the write returned,
 *     and it records field NAMES. A failed write leaves no event, because an
 *     event for a change that did not happen is worse than no event.
 */

import {
  AppMetadataError,
  InMemoryAppMetadataEventStore,
  METADATA_LIMITS,
  METADATA_NAMESPACE,
  defaultBranding,
  inheritableBranding,
  mergeAppMetadata,
  readAppMetadata,
  toStoredDocument,
  validateAppMetadataPatch,
  type AppMetadata,
  type AppMetadataPatch,
  type BrandAsset,
  type InheritableBranding,
  type MetadataEvent,
  type MetadataEventAction,
} from '@veltravia/app-metadata-core';
import type { AppMetadataEventStore } from '@veltravia/app-metadata-core';
import { RevisionConflictError } from '@veltravia/project-core';

/** The slice of the project engine this service uses. Narrow on purpose: a
 *  service that could call everything would eventually call everything. */
export interface MetadataProjectsPort {
  getProject(projectId: string): Promise<{
    readonly id: string;
    readonly ownerRef: string;
    readonly name: string;
    readonly description: string;
    readonly revision: number;
    readonly metadata: Record<string, unknown>;
    readonly updatedAt: string;
  }>;
  updateProject(
    projectId: string,
    patch: { name?: string; description?: string; metadata?: Record<string, unknown> },
    expectedRevision: number,
  ): Promise<unknown>;
}

/** The slice of the file service this service uses. */
export interface MetadataFilesPort {
  registerFile(input: {
    filename: string;
    declaredMimeType?: string | undefined;
    bytes: Uint8Array;
    source: 'user_upload';
    scope: { ownerRef: string; projectId: string | null; workspaceId: string | null };
  }): Promise<{
    id: string;
    metadata: { detectedMimeType: string; byteSize: number };
  }>;
  /**
   * The picture bytes, under the caller's own owner scope.
   *
   * Read through this port rather than by handing the browser a file URL: the
   * file routes resolve the owner from the deployment's configured default,
   * while every project route resolves it from the request. Serving the icon
   * here means one rule decides who may look at it, not two that can disagree.
   */
  imageBytes(
    id: string,
    principal: { ownerRef: string },
  ): Promise<{ bytes: Uint8Array; mimeType: string }>;
}

export interface AppMetadataView {
  readonly projectId: string;
  readonly metadata: AppMetadata;
  readonly revision: number;
  readonly updatedAt: string;
  /** Where the pictures can be fetched. Owner-authorized routes, never a bucket
   *  URL: the file service decides who may read a file. */
  readonly assets: {
    readonly iconUrl: string | null;
    readonly coverUrl: string | null;
  };
}

export interface UpdateMetadataInput {
  readonly ownerRef: string;
  readonly projectId: string;
  readonly patch: unknown;
  readonly expectedRevision: number;
  readonly actor?: string | null;
}

export interface UploadAssetInput {
  readonly ownerRef: string;
  readonly projectId: string;
  readonly kind: 'icon' | 'cover';
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Uint8Array;
  readonly expectedRevision: number;
  readonly actor?: string | null;
}

export interface ResetBrandingInput {
  readonly ownerRef: string;
  readonly projectId: string;
  readonly expectedRevision: number;
  readonly actor?: string | null;
}

export interface AppMetadataServiceOptions {
  readonly projects: MetadataProjectsPort;
  readonly files?: MetadataFilesPort | undefined;
  readonly events?: AppMetadataEventStore | undefined;
  readonly now?: (() => Date) | undefined;
  readonly newId?: (() => string) | undefined;
}

const ASSET_PATH = (projectId: string, kind: 'icon' | 'cover'): string =>
  `/api/projects/${encodeURIComponent(projectId)}/metadata/${kind}`;

export interface AppMetadataService {
  get(ownerRef: string, projectId: string): Promise<AppMetadataView>;
  update(input: UpdateMetadataInput): Promise<AppMetadataView>;
  uploadAsset(input: UploadAssetInput): Promise<AppMetadataView>;
  clearAsset(input: {
    ownerRef: string;
    projectId: string;
    kind: 'icon' | 'cover';
    expectedRevision: number;
    actor?: string | null;
  }): Promise<AppMetadataView>;
  resetBranding(input: ResetBrandingInput): Promise<AppMetadataView>;
  history(ownerRef: string, projectId: string, limit?: number): Promise<readonly MetadataEvent[]>;
  /** The bytes of one picture, or a 404 when there is none. */
  assetBytes(
    ownerRef: string,
    projectId: string,
    kind: 'icon' | 'cover',
  ): Promise<{ bytes: Uint8Array; mimeType: string }>;
  /** What a copy of this application may inherit. Read-only, owner-checked. */
  inheritable(ownerRef: string, projectId: string): Promise<InheritableBranding>;
}

export function createAppMetadataService(options: AppMetadataServiceOptions): AppMetadataService {
  const now = options.now ?? (() => new Date());
  // Without a configured store the audit trail lives in this process. A missing
  // store must not mean a silent gap in the trail, so the default records rather
  // than skipping.
  const events = options.events ?? new InMemoryAppMetadataEventStore();
  const newId = options.newId ?? (() => `meta_${Math.random().toString(36).slice(2, 12)}`);

  /**
   * The one read path. Every public method starts here, so ownership is checked
   * once and in one place, and a caller cannot reach a project it does not own
   * through a path that forgot to ask.
   */
  async function readOwned(ownerRef: string, projectId: string) {
    if (typeof projectId !== 'string' || projectId === '')
      throw new AppMetadataError('METADATA_INVALID_REQUEST', 'an application id is required');
    let project;
    try {
      project = await options.projects.getProject(projectId);
    } catch {
      throw new AppMetadataError('METADATA_INVALID_REQUEST', 'that application does not exist');
    }
    // A project belonging to someone else answers exactly like one that does not
    // exist. Saying "not yours" would confirm the id is real.
    if (project.ownerRef !== ownerRef)
      throw new AppMetadataError('METADATA_INVALID_REQUEST', 'that application does not exist');
    return project;
  }

  function view(
    project: {
      readonly id: string;
      readonly name: string;
      readonly description: string;
      readonly metadata: Record<string, unknown>;
      readonly revision: number;
      readonly updatedAt: string;
    },
    document: AppMetadata,
  ): AppMetadataView {
    const icon = document.branding.icon;
    const cover = document.branding.cover;
    return {
      projectId: project.id,
      metadata: document,
      revision: project.revision,
      updatedAt: project.updatedAt,
      assets: {
        iconUrl: icon === null ? null : ASSET_PATH(project.id, 'icon'),
        coverUrl: cover === null ? null : ASSET_PATH(project.id, 'cover'),
      },
    };
  }

  async function record(
    ownerRef: string,
    projectId: string,
    action: MetadataEventAction,
    revision: number,
    changedFields: readonly string[],
    actor: string | null | undefined,
  ): Promise<void> {
    await events.append({
      id: newId(),
      projectId,
      ownerRef,
      action,
      revision,
      changedFields: [...changedFields],
      actor: actor ?? null,
      occurredAt: now().toISOString(),
    });
  }

  /**
   * Writes the next document. The name is copied to the project's own column in
   * the SAME change-set, because a listing reads the column and the settings
   * page reads the document: if only one moved, the application would show two
   * different names in two places, and neither would be wrong.
   */
  async function write(
    ownerRef: string,
    project: {
      readonly id: string;
      readonly name: string;
      readonly revision: number;
      readonly metadata: Record<string, unknown>;
    },
    current: AppMetadata,
    patch: AppMetadataPatch,
    expectedRevision: number,
    actor: string | null | undefined,
  ): Promise<{ document: AppMetadata; changed: readonly string[] }> {
    if (!Number.isInteger(expectedRevision) || expectedRevision < 1)
      throw new AppMetadataError(
        'METADATA_INVALID_REQUEST',
        'expectedRevision must be the revision you last read',
      );
    if (expectedRevision !== project.revision)
      throw new RevisionConflictError('project', expectedRevision, project.revision);

    const { next, changed } = mergeAppMetadata(current, patch, {
      at: now().toISOString(),
      by: actor ?? null,
    });

    const metadata = {
      ...project.metadata,
      [METADATA_NAMESPACE]: toStoredDocument(next),
    };

    await options.projects.updateProject(
      project.id,
      {
        ...(next.name !== project.name ? { name: next.name } : {}),
        metadata,
      },
      expectedRevision,
    );
    return { document: next, changed };
  }

  function checkAssetBytes(kind: 'icon' | 'cover', bytes: Uint8Array): void {
    const limit = kind === 'icon' ? METADATA_LIMITS.iconMaxBytes : METADATA_LIMITS.coverMaxBytes;
    if (bytes.length === 0)
      throw new AppMetadataError('METADATA_ASSET_INVALID', 'the image is empty');
    if (bytes.length > limit)
      throw new AppMetadataError(
        'METADATA_ASSET_TOO_LARGE',
        `an ${kind} must be at most ${Math.floor(limit / 1024)} KiB`,
      );
  }

  return {
    async get(ownerRef, projectId) {
      const project = await readOwned(ownerRef, projectId);
      return view(project, readAppMetadata(project));
    },

    async update(input) {
      const project = await readOwned(input.ownerRef, input.projectId);
      const current = readAppMetadata(project);
      const patch = validateAppMetadataPatch(input.patch);
      const { document, changed } = await write(
        input.ownerRef,
        project,
        current,
        patch,
        input.expectedRevision,
        input.actor,
      );
      if (changed.length > 0)
        await record(
          input.ownerRef,
          project.id,
          'metadata.updated',
          input.expectedRevision + 1,
          changed,
          input.actor,
        );
      const after = await options.projects.getProject(project.id);
      return view(after, document);
    },

    async uploadAsset(input) {
      if (options.files === undefined)
        throw new AppMetadataError(
          'METADATA_ASSET_INVALID',
          'image storage is not configured on this deployment',
        );
      checkAssetBytes(input.kind, input.bytes);
      const project = await readOwned(input.ownerRef, input.projectId);
      const current = readAppMetadata(project);
      if (input.expectedRevision !== project.revision)
        throw new RevisionConflictError('project', input.expectedRevision, project.revision);

      // The file service sniffs the bytes, so a file that claims to be a PNG and
      // is not never reaches metadata: the reference would otherwise point at
      // something the image route refuses to serve.
      const file = await options.files.registerFile({
        filename: input.filename,
        declaredMimeType: input.contentType,
        bytes: input.bytes,
        source: 'user_upload',
        // Owner-scoped, not project-scoped. The picture is shown by an <img>,
        // which carries no project header, and the ownership rule that matters
        // is that only this owner may read it - which the owner scope already
        // enforces. The document records which application it belongs to.
        scope: { ownerRef: input.ownerRef, projectId: null, workspaceId: null },
      });
      const detected = file.metadata.detectedMimeType;
      if (!detected.startsWith('image/') || detected === 'image/svg+xml')
        throw new AppMetadataError(
          'METADATA_ASSET_INVALID',
          'an icon or cover must be a PNG, JPEG or WebP image',
        );

      const asset: BrandAsset = {
        fileId: file.id,
        contentType: detected,
        bytes: file.metadata.byteSize,
        uploadedAt: now().toISOString(),
      };
      const { document } = await write(
        input.ownerRef,
        project,
        current,
        { [input.kind]: asset } as AppMetadataPatch,
        input.expectedRevision,
        input.actor,
      );
      await record(
        input.ownerRef,
        project.id,
        input.kind === 'icon' ? 'metadata.icon_set' : 'metadata.cover_set',
        input.expectedRevision + 1,
        [input.kind],
        input.actor,
      );
      const after = await options.projects.getProject(project.id);
      return view(after, document);
    },

    async clearAsset(input) {
      const project = await readOwned(input.ownerRef, input.projectId);
      const current = readAppMetadata(project);
      const { document } = await write(
        input.ownerRef,
        project,
        current,
        { [input.kind]: null } as AppMetadataPatch,
        input.expectedRevision,
        input.actor,
      );
      await record(
        input.ownerRef,
        project.id,
        input.kind === 'icon' ? 'metadata.icon_cleared' : 'metadata.cover_cleared',
        input.expectedRevision + 1,
        [input.kind],
        input.actor,
      );
      const after = await options.projects.getProject(project.id);
      return view(after, document);
    },

    /**
     * Back to the platform's own look.
     *
     * Colours and pictures only. The name, the descriptions, the category and
     * the tags are the owner's writing, not decoration, and a button labelled
     * "reset branding" that deleted a description would be a trap.
     */
    async resetBranding(input) {
      const project = await readOwned(input.ownerRef, input.projectId);
      const current = readAppMetadata(project);
      const defaults = defaultBranding();
      const { document } = await write(
        input.ownerRef,
        project,
        current,
        {
          brandColor: defaults.brandColor,
          accentColor: defaults.accentColor,
          icon: null,
          cover: null,
        },
        input.expectedRevision,
        input.actor,
      );
      await record(
        input.ownerRef,
        project.id,
        'metadata.branding_reset',
        input.expectedRevision + 1,
        ['brandColor', 'accentColor', 'icon', 'cover'],
        input.actor,
      );
      const after = await options.projects.getProject(project.id);
      return view(after, document);
    },

    async history(ownerRef, projectId, limit = 50) {
      const project = await readOwned(ownerRef, projectId);
      return events.list(project.id, ownerRef, limit);
    },

    async assetBytes(ownerRef, projectId, kind) {
      const project = await readOwned(ownerRef, projectId);
      const document = readAppMetadata(project);
      const asset = kind === 'icon' ? document.branding.icon : document.branding.cover;
      if (asset === null)
        throw new AppMetadataError(
          'METADATA_ASSET_NOT_FOUND',
          'this application has no such image',
        );
      if (options.files === undefined)
        throw new AppMetadataError(
          'METADATA_ASSET_NOT_FOUND',
          'image storage is not configured on this deployment',
        );
      try {
        return await options.files.imageBytes(asset.fileId, { ownerRef });
      } catch {
        // The reference is stale: the file was deleted or never belonged to this
        // owner. The document keeps the reference until the owner clears it, but
        // the answer here is "there is no picture", not a stack trace.
        throw new AppMetadataError(
          'METADATA_ASSET_NOT_FOUND',
          'this image is no longer available; upload it again',
        );
      }
    },

    async inheritable(ownerRef, projectId) {
      const project = await readOwned(ownerRef, projectId);
      return inheritableBranding(readAppMetadata(project));
    },
  };
}
