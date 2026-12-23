/** An in-memory store and identity that keep the durable contracts. */
import { EmbedError } from './errors.js';
import type { EmbedConfiguration, EmbedEvent, EmbedIdentityPort, EmbedStore } from './types.js';

export class MemoryEmbedStore implements EmbedStore {
  readonly configurations = new Map<string, EmbedConfiguration>();
  readonly events: EmbedEvent[] = [];

  async create(configuration: EmbedConfiguration, event: EmbedEvent): Promise<EmbedConfiguration> {
    for (const entry of this.configurations.values()) {
      if (entry.tokenHash === configuration.tokenHash) {
        throw new EmbedError('EMBED_INVALID_REQUEST', 'That token already exists.');
      }
    }
    this.configurations.set(configuration.id, configuration);
    this.events.push(event);
    return configuration;
  }

  async get(embedId: string): Promise<EmbedConfiguration | null> {
    return this.configurations.get(embedId) ?? null;
  }

  async findByTokenHash(tokenHash: string): Promise<EmbedConfiguration | null> {
    for (const entry of this.configurations.values()) {
      if (entry.tokenHash === tokenHash) return entry;
    }
    return null;
  }

  async listForProject(projectId: string): Promise<readonly EmbedConfiguration[]> {
    return [...this.configurations.values()].filter((entry) => entry.projectId === projectId);
  }

  async update(
    configuration: EmbedConfiguration,
    expectedRevision: number,
    event: EmbedEvent,
  ): Promise<EmbedConfiguration> {
    const current = this.configurations.get(configuration.id);
    if (current === undefined) throw new EmbedError('EMBED_NOT_FOUND', 'That embed was not found.');
    if (current.revision !== expectedRevision) {
      throw new EmbedError('EMBED_REVISION_CONFLICT', 'This embed changed. Reload it.');
    }
    this.configurations.set(configuration.id, configuration);
    this.events.push(event);
    return configuration;
  }

  async appendEvent(event: EmbedEvent): Promise<void> {
    this.events.push(event);
  }

  async history(embedId: string): Promise<readonly EmbedEvent[]> {
    return this.events.filter((event) => event.embedId === embedId);
  }
}

/** A deployment that cannot verify anyone, like this one. */
export function unavailableEmbedIdentity(reason: string): EmbedIdentityPort {
  return {
    async capabilities() {
      return { enabled: false, reason, verification: 'unavailable' };
    },
    async resolveCaller() {
      return null;
    },
  };
}

/** A deployment with real authentication, for proving the engine underneath. */
export function trustedEmbedIdentity(accounts: readonly string[]): EmbedIdentityPort {
  const known = new Set(accounts);
  return {
    async capabilities() {
      return { enabled: true, reason: null, verification: 'trusted' };
    },
    async resolveCaller(proof) {
      const ref = typeof proof === 'string' ? proof : '';
      return known.has(ref) ? { accountRef: ref } : null;
    },
  };
}
