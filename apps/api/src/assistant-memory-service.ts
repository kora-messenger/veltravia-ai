/**
 * Assistant memory, as this deployment can offer it (Step 78).
 *
 * **Closed on purpose, for the same reason as Steps 67 to 77.** Reading somebody's
 * remembered details is the most personal thing this product does, and it needs proof of
 * who is asking. A caller today is whoever `x-veltravia-owner-ref` says, which is a
 * development stand-in, so no identity provider is passed here: every owner-facing memory
 * call refuses with `MEMORY_IDENTITY_UNAVAILABLE` before reading a row.
 *
 * The engine itself is complete and tested: categories, provenance, confidence,
 * versions, retention, safe deletion, an append-only audit and prompt-injection-safe
 * retrieval. What is missing is the identity provider, and memory without it would mean
 * trusting a header with the most sensitive rows in the product.
 *
 * This is the Step 78 subsystem. The Step 15 project-memory service lives next door in
 * `memory-service.ts` and is untouched: it answers "what does this project know", while
 * this answers "what has the assistant been told, by whom, and is it still true".
 */
import {
  createMemoryService,
  unavailableMemoryIdentity,
  type MemoryIdentityPort,
  type MemoryService,
  type MemoryStore,
} from '@veltravia/memory-assistant';

export interface AssistantMemoryApiService {
  readonly service: MemoryService;
  readonly persistent: boolean;
  /** Opaque proof for the identity port. Never an owner name from a header. */
  proofFor(request: unknown): unknown;
}

export interface CreateAssistantMemoryServiceOptions {
  readonly store?: MemoryStore;
  readonly identity?: MemoryIdentityPort;
}

export function createAssistantMemoryService(
  options: CreateAssistantMemoryServiceOptions = {},
): AssistantMemoryApiService {
  const service = createMemoryService({
    ...(options.store === undefined ? {} : { store: options.store }),
    identity:
      options.identity ??
      unavailableMemoryIdentity(
        'Memory needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.',
      ),
  });
  return {
    service,
    persistent: options.store !== undefined,
    /** No proof exists in this deployment, and none is invented. */
    proofFor() {
      return undefined;
    },
  };
}
