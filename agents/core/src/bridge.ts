/**
 * The bridge to the Python engine (Step 79).
 *
 * The engine is internal, so it is called with a shared token and nothing else: no owner
 * credential, no browser session, no database access. Every failure mode has its own answer,
 * and none of them is a fabricated success:
 *
 *  - not configured   → `EngineUnavailable('AGENT_ENGINE_NOT_CONFIGURED')`
 *  - timeout          → `EngineUnavailable('AGENT_ENGINE_TIMEOUT')`
 *  - HTTP error       → `EngineUnavailable('AGENT_ENGINE_FAILED')`
 *  - bad contract     → `EngineUnavailable('AGENT_ENGINE_CONTRACT')`
 */

import { ContractError, parseEngineResponse, toWireRequest } from './contracts.js';
import type { EngineOutcome, EngineRequestInput } from './types.js';

export type EngineFailureCode =
  | 'AGENT_ENGINE_NOT_CONFIGURED'
  | 'AGENT_ENGINE_TIMEOUT'
  | 'AGENT_ENGINE_FAILED'
  | 'AGENT_ENGINE_CONTRACT';

export class EngineUnavailable extends Error {
  constructor(
    readonly code: EngineFailureCode,
    message: string,
  ) {
    super(message);
    this.name = 'EngineUnavailable';
  }
}

export interface EngineSettings {
  readonly url: string | null;
  readonly token: string | null;
  readonly timeoutMs: number;
  readonly attempts: number;
}

export function engineSettingsFromEnv(env: NodeJS.ProcessEnv = process.env): EngineSettings {
  const url = (env.VELTRAVIA_ENGINE_URL ?? '').trim();
  const token = (env.VELTRAVIA_ENGINE_TOKEN ?? '').trim();
  const timeout = Number(env.VELTRAVIA_ENGINE_TIMEOUT_MS ?? '150000');
  const attempts = Number(env.VELTRAVIA_ENGINE_ATTEMPTS ?? '2');
  return {
    url: url === '' ? null : url.replace(/\/+$/, ''),
    token: token === '' ? null : token,
    timeoutMs: Number.isFinite(timeout) && timeout > 0 ? timeout : 150_000,
    attempts: Number.isFinite(attempts) && attempts >= 1 ? Math.min(attempts, 3) : 2,
  };
}

export interface EngineClient {
  readonly configured: boolean;
  orchestrate(input: EngineRequestInput): Promise<EngineOutcome>;
}

export function createEngineClient(
  settings: EngineSettings,
  fetchImpl: typeof fetch = fetch,
): EngineClient {
  const configured = settings.url !== null && settings.token !== null;
  return {
    configured,
    async orchestrate(input) {
      if (settings.url === null || settings.token === null) {
        throw new EngineUnavailable(
          'AGENT_ENGINE_NOT_CONFIGURED',
          'No Python engine is configured for this deployment, so nothing was delegated.',
        );
      }
      const body = JSON.stringify(toWireRequest(input));
      let lastError: unknown = null;
      for (let attempt = 1; attempt <= settings.attempts; attempt += 1) {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), settings.timeoutMs);
        try {
          const response = await fetchImpl(`${settings.url}/v1/orchestrate`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              authorization: `Bearer ${settings.token}`,
            },
            body,
            signal: controller.signal,
          });
          if (!response.ok) {
            const text = await response.text().catch(() => '');
            throw new EngineUnavailable(
              'AGENT_ENGINE_FAILED',
              `The engine answered ${response.status}: ${text.slice(0, 300)}`,
            );
          }
          const parsed: unknown = await response.json();
          return parseEngineResponse(parsed);
        } catch (error) {
          lastError = error;
          if (error instanceof ContractError) {
            throw new EngineUnavailable('AGENT_ENGINE_CONTRACT', error.message);
          }
          if (
            error instanceof EngineUnavailable &&
            error.code === 'AGENT_ENGINE_FAILED' &&
            // A 4xx is a request problem: retrying it would repeat the same refusal.
            /answered 4\d\d/.test(error.message)
          ) {
            throw error;
          }
          if (error instanceof Error && error.name === 'AbortError') {
            lastError = new EngineUnavailable(
              'AGENT_ENGINE_TIMEOUT',
              `The engine did not answer within ${settings.timeoutMs}ms.`,
            );
          }
          if (attempt < settings.attempts) continue;
        } finally {
          clearTimeout(timer);
        }
      }
      if (lastError instanceof EngineUnavailable) throw lastError;
      throw new EngineUnavailable(
        'AGENT_ENGINE_FAILED',
        lastError instanceof Error ? lastError.message : 'The engine call failed.',
      );
    },
  };
}
