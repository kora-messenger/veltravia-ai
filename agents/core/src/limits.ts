/**
 * Orchestration limits (Step 79).
 *
 * Every limit here is enforced on the server, twice: once by this platform before the engine
 * is called, and once by the engine while it runs. A limit that only exists in the browser is
 * a suggestion, and a limit that only exists in the engine is one a caller can skip.
 */

import type { OrchestrationLimits } from './types.js';

export const DEFAULT_ORCHESTRATION_LIMITS: OrchestrationLimits = {
  maxAgents: 6,
  maxDepth: 2,
  maxConcurrency: 3,
  maxTokens: 24_000,
  maxCredits: 40,
  timeoutSeconds: 120,
  maxRetries: 1,
  tokenBudgetPerTask: 4_000,
};

interface Bound {
  readonly min: number;
  readonly max: number;
}

const BOUNDS: Readonly<Record<keyof OrchestrationLimits, Bound>> = {
  maxAgents: { min: 1, max: 12 },
  maxDepth: { min: 1, max: 4 },
  maxConcurrency: { min: 1, max: 8 },
  maxTokens: { min: 1_000, max: 400_000 },
  maxCredits: { min: 0, max: 1_000 },
  timeoutSeconds: { min: 5, max: 900 },
  maxRetries: { min: 0, max: 3 },
  tokenBudgetPerTask: { min: 100, max: 100_000 },
};

export class LimitError extends Error {
  readonly code = 'ORCHESTRATION_LIMIT_INVALID';

  constructor(
    readonly field: keyof OrchestrationLimits,
    message: string,
  ) {
    super(message);
    this.name = 'LimitError';
  }
}

/** Clamp a caller's request into the platform's bounds, refusing nonsense rather than guessing. */
export function clampLimits(input: Partial<OrchestrationLimits> = {}): OrchestrationLimits {
  const merged: OrchestrationLimits = { ...DEFAULT_ORCHESTRATION_LIMITS, ...input };
  for (const key of Object.keys(BOUNDS) as (keyof OrchestrationLimits)[]) {
    const value = merged[key];
    const bound = BOUNDS[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new LimitError(key, `${key} must be a number.`);
    }
    if (value < bound.min || value > bound.max) {
      throw new LimitError(key, `${key} must be between ${bound.min} and ${bound.max}.`);
    }
  }
  if (merged.tokenBudgetPerTask > merged.maxTokens) {
    throw new LimitError(
      'tokenBudgetPerTask',
      'A single task may not be allowed more tokens than the whole orchestration.',
    );
  }
  if (merged.maxConcurrency > merged.maxAgents) {
    throw new LimitError(
      'maxConcurrency',
      'Concurrency cannot exceed the number of agents, or the extra slots can never be used.',
    );
  }
  return merged;
}

/** Whether a further spend is inside the budget. Used before dispatch, not after. */
export function withinBudget(
  limits: OrchestrationLimits,
  spent: { readonly tokens: number; readonly credits: number },
  next: { readonly tokens: number; readonly credits: number },
): boolean {
  return (
    spent.tokens + next.tokens <= limits.maxTokens &&
    spent.credits + next.credits <= limits.maxCredits
  );
}
