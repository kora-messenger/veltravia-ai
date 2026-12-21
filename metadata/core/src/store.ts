/**
 * Where the audit rows go.
 *
 * A port, not a table: the API can run against memory in tests and against
 * Postgres in a deployment without either knowing about the other. The rules
 * above this file (who may write, what counts as a change) do not live here,
 * because a store that also enforced policy would be a second place to look.
 */

import type { MetadataEvent } from './types.js';

export interface AppMetadataEventStore {
  append(event: MetadataEvent): Promise<void>;
  list(projectId: string, ownerRef: string, limit?: number): Promise<MetadataEvent[]>;
}

/** Test and single-process default. Ordering is append order, not clock order:
 *  two events written in the same millisecond still read in the order they
 *  happened. */
export class InMemoryAppMetadataEventStore implements AppMetadataEventStore {
  readonly #byProject = new Map<string, MetadataEvent[]>();

  async append(event: MetadataEvent): Promise<void> {
    const key = `${event.ownerRef}:${event.projectId}`;
    const list = this.#byProject.get(key) ?? [];
    list.push(event);
    this.#byProject.set(key, list);
  }

  async list(projectId: string, ownerRef: string, limit = 50): Promise<MetadataEvent[]> {
    const list = this.#byProject.get(`${ownerRef}:${projectId}`) ?? [];
    return list.slice(-Math.max(1, Math.min(limit, 200))).reverse();
  }
}
