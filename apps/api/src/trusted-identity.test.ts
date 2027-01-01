/**
 * The identity seam (Step 81, Slice 10).
 *
 * These tests prove the shape of the dependency, not that one exists: with no verifier configured
 * every answer is a refusal, and with one configured only a proved, unexpired subject is accepted.
 */
import type { FastifyRequest } from 'fastify';
import { describe, expect, it } from 'vitest';

import {
  createOwnerIdentityResolver,
  type IdentityVerifier,
  type VerifiedIdentity,
} from './trusted-identity.js';

const REQUEST = { headers: {} } as unknown as FastifyRequest;

function verifierOf(answer: VerifiedIdentity | null | (() => never)): IdentityVerifier {
  return {
    verify: () => {
      if (typeof answer === 'function') return answer();
      return answer;
    },
  };
}

describe('trusted identity resolver', () => {
  it('refuses every request when this deployment has no verifier', async () => {
    const resolve = createOwnerIdentityResolver(null);
    expect(await resolve(REQUEST)).toBeNull();
  });

  it('accepts the subject a verifier proved', async () => {
    const resolve = createOwnerIdentityResolver(
      verifierOf({ ownerRef: 'acct_verified', expiresAt: null }),
    );
    expect(await resolve(REQUEST)).toBe('acct_verified');
  });

  it('refuses a proof that has expired', async () => {
    const resolve = createOwnerIdentityResolver(
      verifierOf({ ownerRef: 'acct_verified', expiresAt: 1_000 }),
      { now: () => 2_000 },
    );
    expect(await resolve(REQUEST)).toBeNull();
  });

  it('refuses a verifier that cannot decide, and one that throws', async () => {
    expect(await createOwnerIdentityResolver(verifierOf(null))(REQUEST)).toBeNull();
    expect(
      await createOwnerIdentityResolver(
        verifierOf(() => {
          throw new Error('token store unavailable');
        }),
      )(REQUEST),
    ).toBeNull();
  });

  it('refuses a blank or non-string subject rather than inventing an owner', async () => {
    for (const bad of [
      { ownerRef: '   ', expiresAt: null },
      { ownerRef: '', expiresAt: null },
    ]) {
      const resolve = createOwnerIdentityResolver(verifierOf(bad));
      expect(await resolve(REQUEST)).toBeNull();
    }
    const notAString = {
      verify: () => ({ ownerRef: 42, expiresAt: null }) as unknown as VerifiedIdentity,
    };
    expect(await createOwnerIdentityResolver(notAString)(REQUEST)).toBeNull();
  });

  it('never reads an owner from a caller-set header, even with a verifier present', async () => {
    const spoofed = {
      headers: { 'x-veltravia-owner-ref': 'acct_someone_else' },
    } as unknown as FastifyRequest;
    const resolve = createOwnerIdentityResolver(verifierOf(null));
    expect(await resolve(spoofed)).toBeNull();
  });
});
