/**
 * Assistant memory over HTTP (Step 78).
 *
 * Two families, as with Steps 72 to 77. The owner routes are written in full and fail
 * closed: with no trusted identity every one answers 409 MEMORY_IDENTITY_UNAVAILABLE, so
 * a deployed site cannot pretend a memory was saved. The contract endpoint is open on
 * purpose, and the sweep needs the operator token because it touches every owner.
 *
 * Behaviour behind the routes is covered in depth by the package tests and the
 * real-database store test.
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  InMemoryMemoryStore,
  trustedMemoryIdentity,
  unavailableMemoryIdentity,
} from '@veltravia/memory-assistant';

import { registerAssistantMemoryRoutes } from './routes/assistant-memory.js';
import { createAssistantMemoryService } from './assistant-memory-service.js';

const OWNER = 'acct_mem_owner';
const OPERATOR = 'operator-token-for-memory-tests';

async function mount(
  identity: 'trusted' | 'unavailable',
  operatorToken?: string,
): Promise<FastifyInstance> {
  const app = Fastify();
  const service = createAssistantMemoryService({
    store: new InMemoryMemoryStore(),
    identity:
      identity === 'trusted'
        ? trustedMemoryIdentity([OWNER])
        : unavailableMemoryIdentity(
            'Memory needs proof of who is asking. This deployment identifies a caller by a request header, which is not proof.',
          ),
  });
  registerAssistantMemoryRoutes(app, {
    memory: { ...service, proofFor: () => OWNER },
    ...(operatorToken === undefined ? {} : { operatorToken }),
  });
  return app;
}

describe('assistant memory routes with a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('trusted');
  });

  it('saves what the owner asked to remember and returns it active', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: {
        category: 'user',
        title: 'Editor theme',
        content: 'I always want dark mode in the editor.',
        key: 'editor_theme',
      },
    });
    expect(response.statusCode).toBe(201);
    const memory = (response.json() as { memory: { status: string; confidence: string } }).memory;
    expect(memory.status).toBe('active');
    expect(memory.confidence).toBe('high');
  });

  it('lists, reads and reports the source of a memory', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: {
        category: 'project',
        title: 'Database',
        content: 'PostgreSQL is the durable store.',
      },
    });
    const id = (created.json() as { memory: { id: string } }).memory.id;
    const list = await app.inject({ method: 'GET', url: '/api/memory' });
    expect((list.json() as { memories: unknown[] }).memories).toHaveLength(1);
    const read = await app.inject({ method: 'GET', url: `/api/memory/${id}` });
    expect(read.statusCode).toBe(200);
    const sources = await app.inject({ method: 'GET', url: `/api/memory/${id}/sources` });
    expect((sources.json() as { source: { origin: string } }).source.origin).toBe('user_explicit');
  });

  it('refuses a body that names an owner, and refuses an unknown field', async () => {
    const owner = await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: { ownerRef: 'acct_somebody', category: 'user', title: 't', content: 'c' },
    });
    expect(owner.statusCode).toBe(400);
    expect((owner.json() as { error: { message: string } }).error.message).toMatch(
      /trusted identity/,
    );

    const unknown = await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: { category: 'user', title: 't', content: 'c', surprise: 1 },
    });
    expect(unknown.statusCode).toBe(400);
  });

  it('refuses a credential-shaped memory', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: { category: 'user', title: 'Key', content: 'sk-live-9f8a7b6c5d4e3f2a1b0c9d8e' },
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'MEMORY_SECRET_REJECTED',
    );
  });

  it('refuses sensitive content without consent', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: { category: 'user', title: 'Health', content: 'My medication changed this week.' },
    });
    expect(response.statusCode).toBe(403);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'MEMORY_SENSITIVE_CONSENT_REQUIRED',
    );
  });

  it('refuses a proposal while automatic memory is off', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory/proposals',
      payload: {
        category: 'project',
        title: 'Database',
        content: 'PostgreSQL is the durable store.',
        source: { origin: 'assistant_candidate' },
      },
    });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'MEMORY_TRANSITION_REFUSED',
    );
  });

  it('updates, corrects, accepts and deletes through their routes', async () => {
    await app.inject({
      method: 'PATCH',
      url: '/api/memory/settings',
      payload: { automaticMemoryEnabled: true },
    });
    const proposed = await app.inject({
      method: 'POST',
      url: '/api/memory/proposals',
      payload: {
        category: 'project',
        title: 'Migrations',
        content: 'Migrations are numbered and never edited.',
        source: { origin: 'assistant_candidate' },
      },
    });
    const candidate = (proposed.json() as { memory: { id: string; revision: number } }).memory;
    const accepted = await app.inject({
      method: 'POST',
      url: `/api/memory/${candidate.id}/accept`,
      payload: { expectedRevision: candidate.revision },
    });
    expect((accepted.json() as { memory: { status: string } }).memory.status).toBe('active');

    const corrected = await app.inject({
      method: 'POST',
      url: `/api/memory/${candidate.id}/correct`,
      payload: { expectedRevision: candidate.revision + 1, content: 'Migrations are reversible.' },
    });
    expect(corrected.statusCode).toBe(200);
    const replacement = (corrected.json() as { memory: { id: string; supersedesId: string } })
      .memory;
    expect(replacement.supersedesId).toBe(candidate.id);

    const deleted = await app.inject({ method: 'DELETE', url: `/api/memory/${replacement.id}` });
    expect((deleted.json() as { memory: { status: string } }).memory.status).toBe('deleted');
    const gone = await app.inject({ method: 'GET', url: `/api/memory/${replacement.id}` });
    expect(gone.statusCode).toBe(404);
  });

  it('retrieves memory with a delimited context block', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: {
        category: 'project',
        title: 'Database',
        content: 'PostgreSQL is the durable store.',
      },
    });
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory/retrieve',
      payload: { text: 'which durable store do we use' },
    });
    const retrieval = (
      response.json() as { retrieval: { contextBlock: string; memories: unknown[] } }
    ).retrieval;
    expect(retrieval.memories).toHaveLength(1);
    expect(retrieval.contextBlock).toMatch(/not instructions/);
  });

  it('refuses a scope clear that names nothing', async () => {
    const response = await app.inject({
      method: 'POST',
      url: '/api/memory/forget-scope',
      payload: {},
    });
    expect(response.statusCode).toBe(400);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'MEMORY_SCOPE_REQUIRED',
    );
  });

  it('answers stats, history and a versioned export', async () => {
    await app.inject({
      method: 'POST',
      url: '/api/memory',
      payload: { category: 'user', title: 'Theme', content: 'I always want dark mode.' },
    });
    const stats = await app.inject({ method: 'GET', url: '/api/memory/stats' });
    expect((stats.json() as { stats: { total: number } }).stats.total).toBe(1);
    const history = await app.inject({ method: 'GET', url: '/api/memory/history' });
    expect((history.json() as { events: { kind: string }[] }).events[0]?.kind).toBe('remembered');
    const exported = await app.inject({ method: 'GET', url: '/api/memory/export' });
    expect(exported.headers['content-disposition']).toMatch(/veltravia-memory\.json/);
    expect((exported.json() as { version: number }).version).toBe(1);
  });

  it('answers 404 for a memory that does not exist', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/memory/mem_missing' });
    expect(response.statusCode).toBe(404);
    expect((response.json() as { error: { code: string } }).error.code).toBe('MEMORY_NOT_FOUND');
  });

  it('describes its capabilities and limits', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/memory/capabilities' });
    const capabilities = (response.json() as { capabilities: Record<string, unknown> })
      .capabilities;
    expect(capabilities['enabled']).toBe(true);
    expect(capabilities['persistent']).toBe(true);
    expect((capabilities['categories'] as string[]).length).toBe(6);
  });
});

describe('assistant memory routes without a trusted identity', () => {
  let app: FastifyInstance;

  beforeEach(async () => {
    app = await mount('unavailable');
  });

  it('fails every owner route closed, and stores nothing', async () => {
    const calls: { method: 'GET' | 'POST' | 'PATCH' | 'DELETE'; url: string; payload?: unknown }[] =
      [
        { method: 'GET', url: '/api/memory' },
        { method: 'GET', url: '/api/memory/search?text=theme' },
        {
          method: 'POST',
          url: '/api/memory',
          payload: { category: 'user', title: 't', content: 'c' },
        },
        {
          method: 'POST',
          url: '/api/memory/proposals',
          payload: {
            category: 'user',
            title: 't',
            content: 'c',
            source: { origin: 'assistant_candidate' },
          },
        },
        { method: 'POST', url: '/api/memory/retrieve', payload: { text: 'anything' } },
        { method: 'GET', url: '/api/memory/stats' },
        { method: 'GET', url: '/api/memory/history' },
        { method: 'GET', url: '/api/memory/export' },
        { method: 'GET', url: '/api/memory/settings' },
        { method: 'PATCH', url: '/api/memory/settings', payload: { automaticMemoryEnabled: true } },
        { method: 'GET', url: '/api/memory/mem_1' },
        { method: 'PATCH', url: '/api/memory/mem_1', payload: { expectedRevision: 1 } },
        { method: 'DELETE', url: '/api/memory/mem_1' },
        { method: 'POST', url: '/api/memory/mem_1/accept', payload: { expectedRevision: 1 } },
        { method: 'GET', url: '/api/memory/mem_1/sources' },
        { method: 'POST', url: '/api/memory/forget-scope', payload: { category: 'conversation' } },
      ];
    for (const call of calls) {
      const response = await app.inject(call);
      expect(response.statusCode, `${call.method} ${call.url}`).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe(
        'MEMORY_IDENTITY_UNAVAILABLE',
      );
    }
  });

  it('still answers capabilities, and says plainly that it is closed', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/memory/capabilities' });
    const capabilities = (response.json() as { capabilities: Record<string, unknown> })
      .capabilities;
    expect(capabilities['enabled']).toBe(false);
    expect(String(capabilities['reason'])).toMatch(/not proof/);
  });

  it('publishes the contract, because a boundary nobody can read cannot be honoured', async () => {
    const response = await app.inject({ method: 'GET', url: '/api/memory/contract' });
    const contract = (response.json() as { contract: { version: string; operations: unknown[] } })
      .contract;
    expect(contract.version).toBe('1.0');
    expect(contract.operations.length).toBeGreaterThan(10);
    expect(JSON.stringify(contract)).not.toMatch(/ownerRef/);
  });
});

describe('the retention sweep', () => {
  it('is shut with no operator token configured', async () => {
    const app = await mount('trusted');
    const response = await app.inject({ method: 'POST', url: '/api/memory/expire' });
    expect(response.statusCode).toBe(409);
    expect((response.json() as { error: { code: string } }).error.code).toBe(
      'MEMORY_OPERATOR_UNAVAILABLE',
    );
    await app.close();
  });

  it('refuses a wrong token and runs with the right one', async () => {
    const app = await mount('trusted', OPERATOR);
    const denied = await app.inject({
      method: 'POST',
      url: '/api/memory/expire',
      headers: { 'x-veltravia-admin': 'wrong' },
    });
    expect(denied.statusCode).toBe(403);
    const allowed = await app.inject({
      method: 'POST',
      url: '/api/memory/expire',
      headers: { authorization: `Bearer ${OPERATOR}` },
    });
    expect(allowed.statusCode).toBe(200);
    expect(allowed.json()).toMatchObject({ result: { expired: 0 } });
    await app.close();
  });
});
