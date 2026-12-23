import { describe, expect, it } from 'vitest';

import { EmbedError } from './errors.js';
import { embedFrameHeaders, refusedFramingHeaders } from './csp.js';
import { createEmbedManager, type EmbedManager } from './manager.js';
import {
  frameAncestorsDirective,
  normaliseOrigin,
  normaliseOrigins,
  originAllowed,
} from './origins.js';
import { hashToken, issueToken, looksLikeToken, tokensMatch } from './tokens.js';
import { MemoryEmbedStore, trustedEmbedIdentity, unavailableEmbedIdentity } from './testing.js';

const OWNER = 'acct_owner';
const STRANGER = 'acct_stranger';
const PROJECT = { id: 'prj_1', ownerRef: OWNER, name: 'Invoicer', status: 'active', revision: 3 };
const HTTPS = { requireHttps: true };
/** A configured embed host. Never a default: the point is that it is configuration. */
const EMBED_HOST = 'https://api.veltravia.example';

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(EmbedError);
  expect((error as EmbedError).code).toBe(code);
}

function harness(overrides: { status?: string } = {}) {
  const store = new MemoryEmbedStore();
  const manager = createEmbedManager({
    projects: {
      async getProject(projectId: string) {
        if (projectId !== PROJECT.id) throw new Error('missing');
        return { ...PROJECT, status: overrides.status ?? PROJECT.status };
      },
    },
    store,
    identity: trustedEmbedIdentity([OWNER, STRANGER]),
    publicEmbedBaseUrl: EMBED_HOST,
    now: () => new Date('2026-12-23T10:00:00.000Z'),
    newId: (() => {
      let n = 0;
      return () => `id_${++n}`;
    })(),
  });
  return { store, manager };
}

async function created(manager: EmbedManager) {
  return manager.createEmbed({
    callerProof: OWNER,
    projectId: PROJECT.id,
    name: 'Website',
    origins: ['https://example.com'],
  });
}

describe('tokens', () => {
  it('are 256 bits of base64url and differ every time', () => {
    const first = issueToken();
    const second = issueToken();
    expect(looksLikeToken(first.token)).toBe(true);
    expect(first.token).not.toBe(second.token);
    expect(new Set(Array.from({ length: 200 }, () => issueToken().token)).size).toBe(200);
  });

  it('are stored only as a hash, and compare in constant time', () => {
    const { token, hash } = issueToken();
    expect(hash).toBe(hashToken(token));
    expect(hash).not.toContain(token);
    expect(tokensMatch(token, token)).toBe(true);
    expect(tokensMatch(token, issueToken().token)).toBe(false);
  });

  it('rejects anything that is not token-shaped before a lookup', () => {
    expect(looksLikeToken('prj_1')).toBe(false);
    expect(looksLikeToken('')).toBe(false);
    expect(looksLikeToken('a'.repeat(43))).toBe(true);
    expect(looksLikeToken(42)).toBe(false);
  });
});

describe('origin validation', () => {
  it('normalises an exact https origin', () => {
    expect(normaliseOrigin('https://Example.COM', HTTPS)).toBe('https://example.com');
    expect(normaliseOrigin('https://example.com:443', HTTPS)).toBe('https://example.com');
  });

  it('refuses a wildcard, a path, a query and a credential', () => {
    expect(() => normaliseOrigin('https://*.example.com', HTTPS)).toThrow(/Wildcards/);
    expect(() => normaliseOrigin('https://example.com/app', HTTPS)).toThrow(/origin only/);
    expect(() => normaliseOrigin('https://example.com?a=1', HTTPS)).toThrow(/origin only/);
    expect(() => normaliseOrigin('https://user:pass@example.com', HTTPS)).toThrow(
      /username or password/,
    );
  });

  it('requires https in production and allows http only when told to', () => {
    expect(() => normaliseOrigin('http://example.com', HTTPS)).toThrow(/requires https/);
    expect(normaliseOrigin('http://example.com', { requireHttps: false })).toBe(
      'http://example.com',
    );
    expect(() => normaliseOrigin('ftp://example.com', { requireHttps: false })).toThrow(
      /http and https/,
    );
  });

  it('treats a different port and a different scheme as different origins', () => {
    expect(normaliseOrigin('https://example.com:8443', HTTPS)).toBe('https://example.com:8443');
    expect(originAllowed(['https://example.com'], 'https://example.com:8443')).toBe(false);
    expect(originAllowed(['https://example.com'], 'http://example.com')).toBe(false);
  });

  it('never authorises a deceptive suffix or an unlisted subdomain', () => {
    const approved = ['https://example.com'];
    expect(originAllowed(approved, 'https://evil-example.com')).toBe(false);
    expect(originAllowed(approved, 'https://example.com.evil.test')).toBe(false);
    expect(originAllowed(approved, 'https://sub.example.com')).toBe(false);
    expect(originAllowed(approved, 'https://example.com')).toBe(true);
  });

  it('refuses malformed values and caps the list', () => {
    expect(() => normaliseOrigin('not a url', HTTPS)).toThrow(/not a valid origin/);
    expect(() => normaliseOrigin('https://localhost', HTTPS)).toThrow(/needs a dot/);
    expect(() =>
      normaliseOrigins(
        [
          'https://a.com',
          'https://b.com',
          'https://c.com',
          'https://d.com',
          'https://e.com',
          'https://f.com',
          'https://g.com',
          'https://h.com',
          'https://i.com',
          'https://j.com',
          'https://k.com',
        ],
        HTTPS,
      ),
    ).toThrow(/at most 10/);
    expect(normaliseOrigins(['https://a.com', 'https://a.com'], HTTPS)).toEqual(['https://a.com']);
  });
});

describe('frame headers', () => {
  it('builds frame-ancestors from the exact origins, never a wildcard', () => {
    expect(frameAncestorsDirective(['https://a.com', 'https://b.com'])).toBe(
      'frame-ancestors https://a.com https://b.com',
    );
    expect(frameAncestorsDirective([])).toBe("frame-ancestors 'none'");
    expect(() => frameAncestorsDirective(['https://*.a.com'])).toThrow(/wildcard/);
  });

  it('omits X-Frame-Options on an embed document so the two cannot conflict', () => {
    const headers = embedFrameHeaders(['https://a.com']);
    expect(headers['x-frame-options']).toBeUndefined();
    expect(headers['content-security-policy']).toContain('frame-ancestors https://a.com');
    expect(refusedFramingHeaders()['x-frame-options']).toBe('DENY');
  });
});

describe('the identity boundary', () => {
  it('refuses every owner operation when the deployment cannot verify anyone', async () => {
    const manager = createEmbedManager({
      projects: {
        async getProject() {
          return PROJECT;
        },
      },
      store: new MemoryEmbedStore(),
      identity: unavailableEmbedIdentity('No trusted identity in this deployment.'),
    });
    const capabilities = await manager.capabilities();
    expect(capabilities.enabled).toBe(false);
    expect(capabilities.reason).toContain('No trusted identity');
    await expectCode(
      manager.createEmbed({
        callerProof: 'anything',
        projectId: PROJECT.id,
        name: 'x',
        origins: ['https://a.com'],
      }),
      'EMBED_IDENTITY_UNAVAILABLE',
    );
    await expectCode(manager.listEmbeds(PROJECT.id, 'anything'), 'EMBED_IDENTITY_UNAVAILABLE');
    await expectCode(
      manager.setStatus({
        callerProof: 'x',
        embedId: 'e',
        expectedRevision: 1,
        transition: 'revoke',
      }),
      'EMBED_IDENTITY_UNAVAILABLE',
    );
  });

  it('refuses a caller the identity port cannot resolve', async () => {
    const { manager } = harness();
    await expectCode(manager.listEmbeds(PROJECT.id, 'nobody'), 'EMBED_ACTOR_UNVERIFIED');
  });
});

describe('creating an embed', () => {
  it('returns the token once and stores only its hash', async () => {
    const { manager, store } = harness();
    const result = await created(manager);
    expect(result.embed.status).toBe('pending');
    expect(looksLikeToken(result.token)).toBe(true);
    expect(result.embedUrl).toBe(`${EMBED_HOST}/embed/${result.token}`);
    expect(result.iframeSnippet).toContain(`src="${EMBED_HOST}/embed/${result.token}"`);
    // Never relative: a relative src resolves against the parent page's origin.
    expect(result.iframeSnippet).not.toContain('src="/embed/');
    const stored = [...store.configurations.values()][0];
    expect(stored?.tokenHash).toBe(hashToken(result.token));
    expect(JSON.stringify(stored)).not.toContain(result.token);
  });

  it('keeps the token and its hash out of the audit trail', async () => {
    const { manager, store } = harness();
    const result = await created(manager);
    const audit = JSON.stringify(store.events);
    expect(audit).not.toContain(result.token);
    expect(audit).not.toContain(hashToken(result.token));
    expect(store.events[0]?.kind).toBe('embed.created');
  });

  it('answers a stranger exactly like a missing application', async () => {
    const { manager } = harness();
    await expectCode(
      manager.createEmbed({
        callerProof: STRANGER,
        projectId: PROJECT.id,
        name: 'x',
        origins: ['https://a.com'],
      }),
      'EMBED_NOT_FOUND',
    );
  });

  it('refuses an application that is not active', async () => {
    const { manager } = harness({ status: 'archived' });
    await expectCode(created(manager), 'EMBED_PROJECT_INELIGIBLE');
  });

  it('refuses an embed with no approved origin', async () => {
    const { manager } = harness();
    await expectCode(
      manager.createEmbed({ callerProof: OWNER, projectId: PROJECT.id, name: 'x', origins: [] }),
      'EMBED_ORIGINS_REQUIRED',
    );
  });

  it('does not make a private application public by existing', async () => {
    const { manager } = harness();
    const result = await created(manager);
    expect(result.embed.status).toBe('pending');
    const resolved = await manager.resolveEmbed(result.token);
    expect(resolved.status).toBe('pending');
    expect(resolved.frameAncestors).toBeNull();
  });
});

describe('resolving a token', () => {
  it('serves only an active embed, with its exact ancestor list', async () => {
    const { manager } = harness();
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'Website',
      origins: ['https://example.com', 'https://partner.example.org'],
      activate: true,
    });
    const resolved = await manager.resolveEmbed(result.token);
    expect(resolved.status).toBe('active');
    expect(resolved.applicationName).toBe('Invoicer');
    expect(resolved.frameAncestors).toContain(
      'frame-ancestors https://example.com https://partner.example.org',
    );
    expect(JSON.stringify(resolved)).not.toContain(OWNER);
  });

  it('answers an unknown, malformed or foreign token identically', async () => {
    const { manager } = harness();
    await created(manager);
    for (const token of ['', 'prj_1', 'x'.repeat(43), null, 12]) {
      expect((await manager.resolveEmbed(token)).status).toBe('not_found');
    }
  });

  it('stops serving the instant an embed is disabled or revoked', async () => {
    const { manager } = harness();
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'W',
      origins: ['https://a.com'],
      activate: true,
    });
    const disabled = await manager.setStatus({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 1,
      transition: 'disable',
    });
    expect(disabled.status).toBe('disabled');
    expect((await manager.resolveEmbed(result.token)).status).toBe('disabled');
    await manager.setStatus({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 2,
      transition: 'revoke',
    });
    const revoked = await manager.resolveEmbed(result.token);
    expect(revoked.status).toBe('revoked');
    expect(revoked.frameAncestors).toBeNull();
  });

  it('refuses an expired embed', async () => {
    let clock = new Date('2026-12-23T10:00:00.000Z');
    const store = new MemoryEmbedStore();
    const manager = createEmbedManager({
      projects: {
        async getProject() {
          return PROJECT;
        },
      },
      store,
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: EMBED_HOST,
      now: () => clock,
    });
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'W',
      origins: ['https://a.com'],
      activate: true,
      expiresAt: '2026-12-30T10:00:00.000Z',
    });
    expect((await manager.resolveEmbed(result.token)).status).toBe('active');
    clock = new Date('2027-01-01T00:00:00.000Z');
    expect((await manager.resolveEmbed(result.token)).status).toBe('expired');
  });

  it('refuses a token whose application is gone', async () => {
    const store = new MemoryEmbedStore();
    let gone = false;
    const manager = createEmbedManager({
      projects: {
        async getProject() {
          if (gone) throw new Error('missing');
          return PROJECT;
        },
      },
      store,
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: EMBED_HOST,
    });
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'W',
      origins: ['https://a.com'],
      activate: true,
    });
    expect((await manager.resolveEmbed(result.token)).status).toBe('active');
    gone = true;
    expect((await manager.resolveEmbed(result.token)).status).toBe('unavailable');
  });
});

describe('changing an embed', () => {
  it('protects every change with a revision', async () => {
    const { manager } = harness();
    const result = await created(manager);
    await manager.updateEmbed({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 1,
      name: 'Site',
    });
    await expectCode(
      manager.updateEmbed({
        callerProof: OWNER,
        embedId: result.embed.id,
        expectedRevision: 1,
        name: 'Again',
      }),
      'EMBED_REVISION_CONFLICT',
    );
  });

  it('records a domain change and never allows an empty allowlist', async () => {
    const { manager, store } = harness();
    const result = await created(manager);
    const updated = await manager.updateEmbed({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 1,
      origins: ['https://new.example.com'],
    });
    expect(updated.origins).toEqual(['https://new.example.com']);
    expect(store.events.at(-1)?.kind).toBe('embed.updated');
    await expectCode(
      manager.updateEmbed({
        callerProof: OWNER,
        embedId: result.embed.id,
        expectedRevision: 2,
        origins: [],
      }),
      'EMBED_ORIGINS_REQUIRED',
    );
  });

  it('refuses every transition after revocation, permanently', async () => {
    const { manager } = harness();
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'W',
      origins: ['https://a.com'],
      activate: true,
    });
    await manager.setStatus({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 1,
      transition: 'revoke',
    });
    for (const transition of ['activate', 'enable', 'disable'] as const) {
      await expectCode(
        manager.setStatus({
          callerProof: OWNER,
          embedId: result.embed.id,
          expectedRevision: 2,
          transition,
        }),
        'EMBED_REVOKED',
      );
    }
  });

  it('refuses an expired embed but still allows revocation', async () => {
    let clock = new Date('2026-12-23T10:00:00.000Z');
    const manager = createEmbedManager({
      projects: {
        async getProject() {
          return PROJECT;
        },
      },
      store: new MemoryEmbedStore(),
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: EMBED_HOST,
      now: () => clock,
    });
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'W',
      origins: ['https://a.com'],
      activate: true,
      expiresAt: '2026-12-24T10:00:00.000Z',
    });
    clock = new Date('2027-01-01T00:00:00.000Z');
    await expectCode(
      manager.setStatus({
        callerProof: OWNER,
        embedId: result.embed.id,
        expectedRevision: 1,
        transition: 'disable',
      }),
      'EMBED_EXPIRED',
    );
    const revoked = await manager.setStatus({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 1,
      transition: 'revoke',
    });
    expect(revoked.status).toBe('revoked');
  });

  it('refuses a stranger every read and change', async () => {
    const { manager } = harness();
    const result = await created(manager);
    await expectCode(manager.getEmbed(result.embed.id, STRANGER), 'EMBED_NOT_FOUND');
    await expectCode(manager.history(result.embed.id, STRANGER), 'EMBED_NOT_FOUND');
    await expectCode(
      manager.setStatus({
        callerProof: STRANGER,
        embedId: result.embed.id,
        expectedRevision: 1,
        transition: 'disable',
      }),
      'EMBED_NOT_FOUND',
    );
  });

  it('keeps an append-only history of every decision', async () => {
    const { manager, store } = harness();
    const result = await manager.createEmbed({
      callerProof: OWNER,
      projectId: PROJECT.id,
      name: 'W',
      origins: ['https://a.com'],
      activate: true,
    });
    await manager.setStatus({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 1,
      transition: 'disable',
    });
    await manager.setStatus({
      callerProof: OWNER,
      embedId: result.embed.id,
      expectedRevision: 2,
      transition: 'enable',
    });
    const history = await manager.history(result.embed.id, OWNER);
    expect(history.map((event) => event.kind)).toEqual([
      'embed.created',
      'embed.disabled',
      'embed.enabled',
    ]);
    expect(store.events.length).toBe(3);
  });
});

describe('public embed URL', () => {
  function build(base: string | null, options: { requireHttps?: boolean } = {}) {
    return createEmbedManager({
      projects: {
        async getProject() {
          return PROJECT;
        },
      },
      store: new MemoryEmbedStore(),
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: base,
      ...options,
    });
  }

  it('uses the configured host, and the snippet points at the absolute URL', async () => {
    const result = await created(build('https://embed.veltravia.example'));
    expect(result.embedUrl).toBe(`https://embed.veltravia.example/embed/${result.token}`);
    expect(result.iframeSnippet).toContain(
      `src="https://embed.veltravia.example/embed/${result.token}"`,
    );
  });

  it('keeps a path prefix and drops a trailing slash instead of doubling it', async () => {
    const result = await created(build('https://api.veltravia.example/'));
    expect(result.embedUrl).toBe(`https://api.veltravia.example/embed/${result.token}`);
    const prefixed = await created(build('https://veltravia.example/api/'));
    expect(prefixed.embedUrl).toBe(`https://veltravia.example/api/embed/${prefixed.token}`);
  });

  it('never generates a relative URL, whatever the configuration', async () => {
    const result = await created(build('https://embed.veltravia.example'));
    for (const value of [result.embedUrl, result.iframeSnippet]) {
      expect(value.includes('src="/embed/')).toBe(false);
      expect(value.includes("'/embed/")).toBe(false);
    }
    expect(result.embedUrl.startsWith('https://')).toBe(true);
  });

  it('refuses creation when no public embed host is configured, and writes nothing', async () => {
    const store = new MemoryEmbedStore();
    const manager = createEmbedManager({
      projects: {
        async getProject() {
          return PROJECT;
        },
      },
      store,
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: null,
    });
    await expectCode(created(manager), 'EMBED_PUBLIC_URL_UNAVAILABLE');
    // No orphan row: an embed that could never be framed is not created at all.
    expect(await store.listForProject(PROJECT.id)).toHaveLength(0);
    expect((await manager.capabilities()).publicUrlConfigured).toBe(false);
  });

  it('refuses an insecure, credentialed, query-bearing or malformed host', async () => {
    for (const base of [
      'http://embed.veltravia.example',
      'https://user:secret@embed.veltravia.example',
      'https://embed.veltravia.example/?x=1',
      'https://embed.veltravia.example/#frag',
      'embed.veltravia.example',
      'ftp://embed.veltravia.example',
    ]) {
      await expectCode(created(build(base, HTTPS)), 'EMBED_PUBLIC_URL_UNAVAILABLE');
    }
  });

  it('allows http only for loopback when TLS is not required', async () => {
    // requireHttps defaults to true, so local development opts out explicitly.
    const local = await created(build('http://127.0.0.1:4000', { requireHttps: false }));
    expect(local.embedUrl.startsWith('http://127.0.0.1:4000/embed/')).toBe(true);
    await expectCode(
      created(build('http://127.0.0.1:4000', HTTPS)),
      'EMBED_PUBLIC_URL_UNAVAILABLE',
    );
  });

  it('keeps the token out of the audit trail while the snippet carries it', async () => {
    const store = new MemoryEmbedStore();
    const manager = createEmbedManager({
      projects: {
        async getProject() {
          return PROJECT;
        },
      },
      store,
      identity: trustedEmbedIdentity([OWNER]),
      publicEmbedBaseUrl: EMBED_HOST,
    });
    const result = await created(manager);
    const events = await store.history(result.embed.id);
    const serialised = JSON.stringify(events);
    expect(result.iframeSnippet).toContain(result.token);
    expect(serialised).not.toContain(result.token);
    expect(serialised.toLowerCase()).not.toContain(hashToken(result.token));
  });

  it('reports the configured state in capabilities, without printing the host', async () => {
    const manager = build('https://embed.veltravia.example');
    const capabilities = await manager.capabilities();
    expect(capabilities.publicUrlConfigured).toBe(true);
    expect(JSON.stringify(capabilities)).not.toContain('embed.veltravia.example');
  });
});
