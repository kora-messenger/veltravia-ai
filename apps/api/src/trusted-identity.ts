/**
 * Who is asking, when the deployment can prove it (Step 81, Slice 10).
 *
 * Every owner-facing route needs an owner. Today this process has no way to prove one: the only
 * caller identity anywhere in the backend is the `x-veltravia-owner-ref` header, which the caller
 * sets itself, or `VELTRAVIA_DEFAULT_OWNER_REF` when the header is absent. Neither is proof, so the
 * browser routes refuse with 409 AGENT_IDENTITY_UNAVAILABLE rather than pretend otherwise.
 *
 * This module is the one seam where a real verifier plugs in. It deliberately contains no provider:
 * a resolver built without a verifier answers `null` for every request, which is the fail-closed
 * answer the browser routes already give. What it adds is that the dependency is explicit, single,
 * and testable - the moment a verifier is supplied, owner identity flows to every route that uses
 * this resolver and nowhere else, and an expired or malformed identity is refused here rather than
 * somewhere downstream.
 *
 * The verifier must derive the subject from something the caller cannot forge (a signed session, a
 * platform-issued token, an mTLS principal). It must never read an owner from the request body, the
 * query, or a caller-set header such as `x-veltravia-owner-ref`.
 */
import type { FastifyRequest } from 'fastify';

/** A subject the verifier has proved, and when that proof stops being valid. */
export interface VerifiedIdentity {
  readonly ownerRef: string;
  /** Epoch milliseconds, or null when the proof does not expire. */
  readonly expiresAt: number | null;
}

/**
 * The dependency this deployment does not yet have. Implementations must throw or return null when
 * they cannot prove a caller; they must never fall back to a header, a default or a body field.
 */
export interface IdentityVerifier {
  verify(request: FastifyRequest): Promise<VerifiedIdentity | null> | VerifiedIdentity | null;
}

/** What a route asks for: the owner, or null when this deployment cannot prove one. */
export type OwnerIdentityResolver = (request: FastifyRequest) => Promise<string | null>;

export interface ResolverOptions {
  /** Injected so expiry is testable without waiting. */
  readonly now?: () => number;
}

/**
 * Build the resolver a route uses. Without a verifier every answer is null, which is a refusal and
 * never an anonymous owner: an invented owner would be an unauthenticated account.
 */
export function createOwnerIdentityResolver(
  verifier: IdentityVerifier | null,
  options: ResolverOptions = {},
): OwnerIdentityResolver {
  const now = options.now ?? (() => Date.now());
  return async (request) => {
    if (verifier === null) return null;
    let identity: VerifiedIdentity | null;
    try {
      identity = await verifier.verify(request);
    } catch {
      // A verifier that fails is a caller that is not proved. Never fall through to a header.
      return null;
    }
    if (identity === null || typeof identity.ownerRef !== 'string') return null;
    const ownerRef = identity.ownerRef.trim();
    if (ownerRef === '') return null;
    if (identity.expiresAt !== null && identity.expiresAt <= now()) return null;
    return ownerRef;
  };
}
