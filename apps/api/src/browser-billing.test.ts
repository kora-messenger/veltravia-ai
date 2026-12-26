/**
 * Browser credits (Step 81, Slice 6).
 *
 * The wallet and the credit service here are the real Step 53 wallet over its in-memory store and
 * the real Step 56 service: holds, idempotency keys, settlements and releases all run through the
 * shipped code. What these tests pin down is the decision this slice adds - a browser call that
 * did not execute is not charged, and a call whose outcome is unknown keeps its hold.
 */
import { describe, expect, it } from 'vitest';

import { createWalletService } from './wallet-service.js';
import { createIntegrationCreditService } from './integration-credit-service.js';
import {
  BROWSER_BILLING_OPERATIONS,
  browserIdempotencyKey,
  browserOperationIsBillable,
  createBrowserBilling,
} from './browser-billing.js';

const paidPlan = async () => 'paid';

async function harness(funded = 500) {
  const wallet = createWalletService({ env: {} as NodeJS.ProcessEnv });
  const credits = createIntegrationCreditService({
    wallet,
    planOf: paidPlan,
    env: { VELTRAVIA_INTEGRATION_HOLD_TTL_SECONDS: '30' } as NodeJS.ProcessEnv,
  });
  const billing = createBrowserBilling(credits);
  const ownerRef = 'owner-browser';
  if (funded > 0) {
    await wallet.credit({
      ownerRef,
      amount: funded,
      kind: 'grant',
      actor: 'test',
      reason: 'test float',
      idempotencyKey: `fund:${ownerRef}:${funded}`,
    });
  }
  const available = async () => (await wallet.overview({ ownerRef })).wallet.available;
  return { wallet, credits, billing, ownerRef, available };
}

const executed = { action: 'browser.navigate', status: 'completed' as const };
const awaiting = { action: 'browser.element.click', status: 'awaiting_approval' as const };

describe('browser billing: pricing table', () => {
  it('charges page actions and not platform reads', () => {
    expect(browserOperationIsBillable('browser.navigate')).toBe(true);
    expect(browserOperationIsBillable('browser.screenshot.capture')).toBe(true);
    expect(browserOperationIsBillable('session.create')).toBe(true);
    expect(browserOperationIsBillable('session.list')).toBe(false);
    expect(browserOperationIsBillable('approval.decide')).toBe(false);
    expect(browserOperationIsBillable('file.metadata')).toBe(false);
    expect(browserOperationIsBillable('browser.file.download')).toBe(false);
  });

  it('prices every action the engine actually exposes', async () => {
    /*
     * The engine's own names, imported rather than retyped: a price list keyed on a name the
     * engine never sends would silently make every real action free.
     */
    const { BROWSER_ACTION_NAMES } = await import('./browser-service.js');
    for (const name of BROWSER_ACTION_NAMES) {
      expect(browserOperationIsBillable(name), `${name} must be billable`).toBe(true);
    }
  });

  it('names every operation once', () => {
    const ids = BROWSER_BILLING_OPERATIONS.map((entry) => entry.id);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it('prices from the existing policy table rather than a browser-specific number', async () => {
    const { billing, ownerRef } = await harness();
    const estimate = await billing.estimate({
      ownerRef,
      sessionId: 'brs_1',
      operation: 'browser.navigate',
    });
    expect(estimate.billable).toBe(true);
    expect(estimate.estimateCredits).toBeGreaterThan(0);
    expect(estimate.affordable).toBe(true);
  });

  it('lists a cost for every operation, free ones included', async () => {
    const { billing, ownerRef } = await harness();
    const costs = await billing.costs(ownerRef);
    expect(costs).toHaveLength(BROWSER_BILLING_OPERATIONS.length);
    const free = costs.find((entry) => entry.operationId === 'session.list');
    expect(free?.billable).toBe(false);
    expect(free?.reason).toBeTruthy();
  });
});

describe('browser billing: lifecycle', () => {
  it('holds, executes and commits once for an action that ran', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    const run = await billing.run(
      { ownerRef, sessionId: 'brs_1', operation: 'browser.navigate', correlationId: 'c1' },
      async () => executed,
      () => 'executed',
    );
    expect(run.billing.outcome).toBe('charged');
    expect(run.billing.chargedCredits).toBeGreaterThan(0);
    expect(await available()).toBe(before - run.billing.chargedCredits);
  });

  it('refuses an operation the balance cannot cover, before it runs', async () => {
    const { billing, ownerRef } = await harness(0);
    let ran = false;
    await expect(
      billing.run(
        { ownerRef, sessionId: 'brs_1', operation: 'browser.navigate' },
        async () => {
          ran = true;
          return executed;
        },
        () => 'executed',
      ),
    ).rejects.toMatchObject({ code: 'INSUFFICIENT_CREDITS' });
    expect(ran).toBe(false);
  });

  it('releases the hold when the engine fails', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    await expect(
      billing.run(
        { ownerRef, sessionId: 'brs_1', operation: 'browser.navigate' },
        async () => {
          throw new Error('engine unavailable');
        },
        () => 'executed',
      ),
    ).rejects.toMatchObject({ code: 'BROWSER_ACTION_FAILED' });
    expect(await available()).toBe(before);
  });

  it('does not charge an action that is waiting for approval', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    const run = await billing.run(
      { ownerRef, sessionId: 'brs_1', operation: 'browser.element.click' },
      async () => awaiting,
      () => 'not-executed',
    );
    expect(run.billing.outcome).toBe('released');
    expect(run.billing.chargedCredits).toBe(0);
    expect(await available()).toBe(before);
  });

  it('does not charge an action the engine refused', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    const run = await billing.run(
      { ownerRef, sessionId: 'brs_1', operation: 'browser.form.fill' },
      async () => ({ action: 'browser.form.fill', status: 'refused' as const }),
      () => 'not-executed',
    );
    expect(run.billing.outcome).toBe('released');
    expect(await available()).toBe(before);
  });

  it('keeps the hold open when the outcome is unknown', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    const run = await billing.run(
      { ownerRef, sessionId: 'brs_1', operation: 'browser.page.scroll' },
      async () => ({ action: 'browser.page.scroll', status: 'mystery' }),
      () => 'uncertain',
    );
    expect(run.billing.outcome).toBe('uncertain');
    expect(run.billing.chargedCredits).toBe(0);
    // Held, not spent and not returned: reconciliation decides.
    expect(await available()).toBeLessThan(before);
    expect(await available()).toBeGreaterThanOrEqual(before - run.billing.estimateCredits);
  });

  it('never charges a free operation', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    const run = await billing.run(
      { ownerRef, sessionId: 'brs_1', operation: 'session.list' },
      async () => ({ sessions: [] }),
      () => 'executed',
    );
    expect(run.billing.outcome).toBe('not-billable');
    expect(await available()).toBe(before);
  });
});

describe('browser billing: idempotency', () => {
  it('derives the key from the session and the caller correlation id', () => {
    expect(
      browserIdempotencyKey({
        ownerRef: 'o',
        sessionId: 'brs_1',
        operation: 'x',
        correlationId: 'c1',
      }),
    ).toBe('browser:brs_1:c1');
    // No correlation id: a key is still minted, but it is unique to this attempt.
    expect(browserIdempotencyKey({ ownerRef: 'o', sessionId: 'brs_1', operation: 'x' })).toMatch(
      /^browser:brs_1:x:/,
    );
  });

  it('charges a retried request once when it reuses its correlation id', async () => {
    const { billing, ownerRef, available } = await harness();
    const before = await available();
    const context = {
      ownerRef,
      sessionId: 'brs_1',
      operation: 'browser.navigate',
      correlationId: 'retry-1',
    };
    const first = await billing.run(
      context,
      async () => executed,
      () => 'executed',
    );
    const second = await billing.run(
      context,
      async () => executed,
      () => 'executed',
    );
    expect(first.billing.chargeId).toBe(second.billing.chargeId);
    expect(await available()).toBe(before - first.billing.chargedCredits);
  });

  it('refuses a duplicate that arrives while the first is still running', async () => {
    const { billing, ownerRef } = await harness();
    let release: (() => void) | undefined;
    const context = {
      ownerRef,
      sessionId: 'brs_1',
      operation: 'browser.navigate',
      correlationId: 'concurrent-1',
    };
    const first = billing.run(
      context,
      () =>
        new Promise<typeof executed>((resolve) => {
          release = () => resolve(executed);
        }),
      () => 'executed',
    );
    await expect(
      billing.run(
        context,
        async () => executed,
        () => 'executed',
      ),
    ).rejects.toMatchObject({ code: 'DUPLICATE_IN_FLIGHT', status: 409 });
    // The first request reaches its execute() only after the hold is written.
    await new Promise((resolve) => setTimeout(resolve, 25));
    release?.();
    await first;
  });

  it('keeps two owners apart', async () => {
    const { billing, wallet, ownerRef } = await harness();
    await wallet.credit({
      ownerRef: 'other-owner',
      amount: 500,
      kind: 'grant',
      actor: 'test',
      reason: 'test float',
      idempotencyKey: 'fund:other-owner:500',
    });
    const mine = await billing.run(
      { ownerRef, sessionId: 'brs_1', operation: 'browser.navigate' },
      async () => executed,
      () => 'executed',
    );
    const theirs = await billing.run(
      { ownerRef: 'other-owner', sessionId: 'brs_1', operation: 'browser.navigate' },
      async () => executed,
      () => 'executed',
    );
    expect(mine.billing.chargeId).not.toBe(theirs.billing.chargeId);
  });
});
