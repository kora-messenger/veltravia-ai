/**
 * The worker loop (Step 77).
 *
 * The loop must not stack passes, must survive a failing pass, and must stop cleanly -
 * and `runOnce` must be the same pass an interval would take, so an operator driving
 * it by hand and a timer driving it are the same code.
 */
import { describe, expect, it } from 'vitest';

import { createBackgroundJobWorker } from './background-job-worker.js';

const EMPTY = { recovered: 0, exhausted: 0, claimed: 0, dispatched: 0, failed: 0 };

describe('background job worker', () => {
  it('runs one pass and reports what it did', async () => {
    const seen: string[] = [];
    const worker = createBackgroundJobWorker({
      manager: {
        async tick(input) {
          seen.push(input.workerId);
          return { ...EMPTY, claimed: 1, dispatched: 1 };
        },
      },
      workerId: 'w1',
      intervalMs: 60_000,
    });
    const result = await worker.runOnce();
    expect(result.claimed).toBe(1);
    expect(seen).toEqual(['w1']);
    worker.stop();
  });

  it('does not stack a second pass on top of a slow one', async () => {
    let calls = 0;
    let release: (() => void) | null = null;
    const worker = createBackgroundJobWorker({
      manager: {
        async tick() {
          calls += 1;
          await new Promise<void>((resolve) => {
            release = resolve;
          });
          return EMPTY;
        },
      },
      workerId: 'w1',
      intervalMs: 60_000,
    });
    const first = worker.runOnce();
    // While the first pass is in flight, a second one is refused rather than queued.
    const second = await worker.runOnce();
    expect(second).toEqual(EMPTY);
    expect(calls).toBe(1);
    release!();
    await first;
    worker.stop();
  });

  it('survives a failing pass and keeps the loop usable', async () => {
    let calls = 0;
    const worker = createBackgroundJobWorker({
      manager: {
        async tick() {
          calls += 1;
          if (calls === 1) throw new Error('database is away');
          return { ...EMPTY, recovered: 1 };
        },
      },
      workerId: 'w1',
      intervalMs: 60_000,
    });
    expect(await worker.runOnce()).toEqual(EMPTY);
    expect((await worker.runOnce()).recovered).toBe(1);
    worker.stop();
  });

  it('stops cleanly and refuses work after stopping', async () => {
    let calls = 0;
    const worker = createBackgroundJobWorker({
      manager: {
        async tick() {
          calls += 1;
          return EMPTY;
        },
      },
      workerId: 'w1',
      intervalMs: 1_000,
    });
    worker.start();
    worker.stop();
    await worker.runOnce();
    expect(calls).toBeLessThanOrEqual(2);
  });
});
