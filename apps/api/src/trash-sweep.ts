/**
 * The scheduled purge of expired Trash entries (Step 64).
 *
 * A retention window is a promise, and a promise that depends on somebody opening
 * a screen is not one. Every `VELTRAVIA_TRASH_SWEEP_INTERVAL_SECONDS` this timer
 * asks the Trash store which entries are past their deadline and purges them, one
 * account at a time so the work stays inside the same owner-scoped stores every
 * request uses.
 *
 * Four rules keep a destructive background job from becoming a background problem:
 *
 *  1. **It only ever touches expired entries.** The store's `listDue` is the only
 *     selection, and it filters on `purge_after <= now`.
 *  2. **It respects the attempt ceiling and the backoff.** An application whose
 *     storage cannot be deleted is retried a bounded number of times and then left
 *     for a person, with the failure on record.
 *  3. **Ticks do not stack.** A slow sweep keeps the next tick from starting.
 *  4. **It is off unless configured.** The default interval is 0, so a test harness
 *     or a desktop build never deletes anything on a timer; the deployment that
 *     wants automatic purging sets the interval and can see it in `/api/trash`.
 *
 * A failed tick is reported and the timer stays armed.
 */

import { runWithOwner } from '@veltravia/storage-postgres';

import type { AppLifecycleService } from './app-lifecycle-service.js';

/** One hour: a deadline is a day-scale thing, so checking hourly is plenty. */
export const DEFAULT_TRASH_SWEEP_INTERVAL_SECONDS = 3600;

export interface TrashSweepResult {
  /** Accounts that had at least one entry due. */
  readonly owners: number;
  readonly examined: number;
  readonly purged: number;
  readonly failed: number;
  readonly deferred: number;
}

export interface TrashSweep {
  readonly intervalSeconds: number;
  runOnce(): Promise<TrashSweepResult>;
  stop(): void;
}

interface SweepTimers {
  setInterval(handler: () => void, milliseconds: number): unknown;
  clearInterval(handle: unknown): void;
  unref(handle: unknown): void;
}

const nodeTimers: SweepTimers = {
  setInterval: (handler, milliseconds) => setInterval(handler, milliseconds),
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  unref: (handle) => {
    const timer = handle as { unref?: () => void };
    timer.unref?.();
  },
};

/**
 * The configured interval in seconds.
 *
 * `0` disables the sweep. A negative or non-numeric value is treated as `0` rather
 * than quietly falling back to a default the operator did not ask for - the same
 * rule the hold sweep uses.
 */
export function trashSweepIntervalSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const raw = env['VELTRAVIA_TRASH_SWEEP_INTERVAL_SECONDS'];
  if (raw === undefined || raw.trim() === '') return 0;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) return 0;
  return Math.floor(parsed);
}

export interface TrashSweepOptions {
  readonly lifecycle: Pick<AppLifecycleService, 'apps'>;
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly onRun?: ((result: TrashSweepResult) => void) | undefined;
  readonly onError?: ((error: unknown) => void) | undefined;
  readonly timers?: SweepTimers | undefined;
}

export function startTrashSweep(options: TrashSweepOptions): TrashSweep | null {
  const intervalSeconds = trashSweepIntervalSeconds(options.env);
  if (intervalSeconds === 0) return null;

  const timers = options.timers ?? nodeTimers;
  let handle: unknown = null;
  let stopped = false;
  let running = false;

  const runOnce = async (): Promise<TrashSweepResult> => {
    const now = new Date().toISOString();
    const owners = await options.lifecycle.apps.dueTrashOwners(now);
    const totals = { owners: owners.length, examined: 0, purged: 0, failed: 0, deferred: 0 };
    for (const owner of owners) {
      // Every store call is owner-scoped, so the timer enters each account's scope
      // rather than asking for a cross-account write.
      const swept = await runWithOwner(owner, () =>
        options.lifecycle.apps.sweepTrash({ ownerRef: owner }),
      );
      totals.examined += swept.examined;
      totals.purged += swept.purged;
      totals.failed += swept.failed;
      totals.deferred += swept.deferred;
    }
    return totals;
  };

  const tick = async (): Promise<void> => {
    if (running || stopped) return;
    running = true;
    try {
      options.onRun?.(await runOnce());
    } catch (error) {
      options.onError?.(error);
    } finally {
      running = false;
    }
  };

  handle = timers.setInterval(() => {
    void tick();
  }, intervalSeconds * 1000);
  timers.unref(handle);

  return {
    intervalSeconds,
    runOnce,
    stop() {
      if (stopped) return;
      stopped = true;
      if (handle !== null) timers.clearInterval(handle);
      handle = null;
    },
  };
}

/** A one-line summary for a log sink. */
export function describeTrashSweep(result: TrashSweepResult, at: Date = new Date()): string {
  return `trash sweep at ${at.toISOString()}: ${result.owners} account(s), ${result.purged} purged, ${result.failed} failed, ${result.deferred} deferred`;
}
