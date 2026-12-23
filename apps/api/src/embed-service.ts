/**
 * Secure app embedding (Step 71), as this deployment can offer it.
 *
 * **Closed here, on purpose, and for the same reason as Steps 67 to 69.** Letting
 * an owner publish an application into a third-party page needs proof of who
 * that owner is. A caller today is whoever `x-veltravia-owner-ref` says, which is
 * a development stand-in. So no identity provider is passed: every owner-facing
 * call refuses with `EMBED_IDENTITY_UNAVAILABLE` before reading a row, and no
 * embed can be created, activated or revoked on a header.
 *
 * What stays open is the public path, and only for tokens that were minted by a
 * deployment that could verify its owners. A token that does not exist resolves
 * to "not found" with no ancestor list, so the browser frames nothing.
 */
import type { ProjectEngine } from '@veltravia/project-core';

import {
  createEmbedManager,
  MemoryEmbedStore,
  unavailableEmbedIdentity,
  type EmbedIdentityPort,
  type EmbedManager,
  type EmbedStore,
} from '@veltravia/embed-core';

export interface EmbedService {
  readonly manager: EmbedManager;
  readonly identity: EmbedIdentityPort;
  readonly persistent: boolean;
  readonly publicEmbedBaseUrl: string | null;
  proofFor(request: unknown): unknown;
}

export interface CreateEmbedServiceOptions {
  readonly projects: ProjectEngine;
  readonly store?: EmbedStore;
  readonly identity?: EmbedIdentityPort;
  readonly now?: () => Date;
  readonly newId?: () => string;
  readonly requireHttps?: boolean;
  /** Absolute public base of the embed-serving API, or null when unconfigured. */
  readonly publicEmbedBaseUrl?: string | null;
}

export function createEmbedService(options: CreateEmbedServiceOptions): EmbedService {
  const identity =
    options.identity ??
    unavailableEmbedIdentity(
      'Embedding needs a trusted account identity, and this deployment has none: a caller is ' +
        'identified by a request header, which is not proof that anyone owns an account. Creating, ' +
        'changing, activating or revoking an embed is closed until real authentication is connected.',
    );
  const store = options.store ?? new MemoryEmbedStore();
  const manager = createEmbedManager({
    projects: {
      async getProject(projectId: string) {
        const project = await options.projects.projects.getProject(projectId);
        return {
          id: project.id,
          ownerRef: project.ownerRef,
          name: project.name,
          status: project.status,
          revision: project.revision,
        };
      },
    },
    store,
    identity,
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.newId === undefined ? {} : { newId: options.newId }),
    ...(options.requireHttps === undefined ? {} : { requireHttps: options.requireHttps }),
    publicEmbedBaseUrl: options.publicEmbedBaseUrl ?? null,
  });
  return {
    manager,
    identity,
    persistent: options.store !== undefined,
    publicEmbedBaseUrl: options.publicEmbedBaseUrl ?? null,
    proofFor: (request) => ({ request }),
  };
}
