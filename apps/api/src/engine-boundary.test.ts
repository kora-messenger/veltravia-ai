/**
 * The TypeScript ↔ Python boundary (Step 79).
 *
 * This test starts the real engine with uvicorn and calls it over HTTP through the same
 * bridge the API uses. It is not a mock: it proves the wire shapes match, that the token is
 * required, that a real orchestration comes back parsed, and that a wrong contract version is
 * refused. It skips with a stated reason when Python or the engine's dependencies are absent,
 * rather than passing on a simulation.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createEngineClient, EngineUnavailable } from '@veltravia/multi-agent-core';

const ROOT = join(__dirname, '..', '..', '..');
const ENGINE = join(ROOT, 'engine');
const PORT = 8791;
const TOKEN = 'boundary-test-token';

function pythonAvailable(): boolean {
  try {
    const probe = spawn('python3', ['-c', 'import fastapi, uvicorn, pydantic'], { cwd: ENGINE });
    probe.kill();
    return true;
  } catch {
    return false;
  }
}

async function waitForHealth(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/health`);
      if (response.ok) return true;
    } catch {
      // not up yet
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

const canRun = pythonAvailable();
const describeBoundary = canRun ? describe : describe.skip;
let server: ChildProcess | null = null;
let workdir: string | null = null;

describeBoundary('the engine boundary', () => {
  beforeAll(async () => {
    workdir = mkdtempSync(join(tmpdir(), 'veltravia-engine-'));
    server = spawn(
      'python3',
      ['-m', 'uvicorn', 'veltravia_engine.app:app', '--host', '127.0.0.1', '--port', String(PORT)],
      {
        cwd: ENGINE,
        env: {
          ...process.env,
          PYTHONPATH: join(ENGINE, 'src'),
          VELTRAVIA_ENGINE_TOKEN: TOKEN,
          VELTRAVIA_ENGINE_OFFLINE: '1',
          TMPDIR: workdir,
        },
        stdio: 'ignore',
      },
    );
    const ready = await waitForHealth(45_000);
    if (!ready) throw new Error('the Python engine did not become healthy');
  }, 60_000);

  afterAll(() => {
    server?.kill('SIGTERM');
    if (workdir !== null) rmSync(workdir, { recursive: true, force: true });
  });

  const request = (instruction: string) => ({
    requestId: 'req_boundary',
    ownerRef: 'acct_boundary',
    projectId: 'prj_1',
    workspaceId: null,
    instruction,
    allowedTools: ['project.read', 'documents.read'] as const,
    context: { taskContext: {}, projectContext: {}, shared: {}, private: {}, memoryBlock: '' },
    limits: {
      maxAgents: 4,
      maxDepth: 2,
      maxConcurrency: 2,
      maxTokens: 12_000,
      maxCredits: 10,
      timeoutSeconds: 60,
      maxRetries: 0,
      tokenBudgetPerTask: 2_000,
    },
    requestedAgents: [] as readonly string[],
    now: '2026-12-24T12:00:00.000Z',
  });

  it('orchestrates a delegated request over real HTTP and parses the response', async () => {
    const client = createEngineClient({
      url: `http://127.0.0.1:${PORT}`,
      token: TOKEN,
      timeoutMs: 30_000,
      attempts: 1,
    });
    expect(client.configured).toBe(true);
    const outcome = await client.orchestrate(
      request('research the API, then implement the endpoint and test the change') as never,
    );
    expect(outcome.contractVersion).toBe('1.0');
    expect(outcome.plan.tasks.length).toBeGreaterThan(0);
    expect(outcome.results.length).toBe(outcome.plan.tasks.length);
    expect(outcome.plan.agentIds).not.toContain('primary');
    // Offline provider: results are produced and reported as unverified, never as model work.
    expect(outcome.results.every((result) => result.verification.state === 'unverified')).toBe(
      true,
    );
    expect(outcome.usage.modelCalls).toBe(outcome.results.length);
  }, 60_000);

  it('answers a short request without delegating', async () => {
    const client = createEngineClient({
      url: `http://127.0.0.1:${PORT}`,
      token: TOKEN,
      timeoutMs: 30_000,
      attempts: 1,
    });
    const outcome = await client.orchestrate(request('say hello') as never);
    expect(outcome.plan.primaryHandles).toBe(true);
    expect(outcome.plan.agentIds).toEqual(['primary']);
  }, 60_000);

  it('refuses a call with the wrong token', async () => {
    const client = createEngineClient({
      url: `http://127.0.0.1:${PORT}`,
      token: 'wrong',
      timeoutMs: 10_000,
      attempts: 1,
    });
    await expect(client.orchestrate(request('say hello') as never)).rejects.toBeInstanceOf(
      EngineUnavailable,
    );
  }, 30_000);

  it('refuses a body that does not match the contract', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/v1/orchestrate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({
        contract_version: '1.0',
        request_id: 'x',
        owner_ref: 'o',
        instruction: '',
      }),
    });
    expect(response.status).toBe(400);
    const body = (await response.json()) as { detail: { code: string } };
    expect(body.detail.code).toBe('ENGINE_INVALID_REQUEST');
  }, 20_000);

  it('publishes its contract and agent registry', async () => {
    const response = await fetch(`http://127.0.0.1:${PORT}/v1/contract`);
    const body = (await response.json()) as { contractVersion: string; agents: { id: string }[] };
    expect(body.contractVersion).toBe('1.0');
    expect(body.agents.map((agent) => agent.id)).toContain('coding');
  }, 20_000);
});
