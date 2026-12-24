/**
 * The scheduler worker (Step 76).
 *
 * A loop, not a source of truth. Every decision it makes is made again from
 * PostgreSQL on each pass: which schedules are due, which lease has expired, which
 * retry has come round. That is what makes a restart harmless, and what makes two
 * workers safe rather than merely unlikely to collide.
 *
 * A pass never overlaps itself in one process. Across processes the database is
 * the arbiter: `claim` is atomic, so a second worker either gets the row or is
 * told who has it.
 */
import type { WorkflowManager } from '@veltravia/workflow-core';

export interface SchedulerWorkerOptions {
  readonly manager: Pick<WorkflowManager, 'tickSchedules'>;
  readonly workerId: string;
  /** How often to look. Default 30 seconds. */
  readonly intervalMs?: number;
  readonly log?: (message: string, detail?: Readonly<Record<string, unknown>>) => void;
}

export interface SchedulerWorker {
  start(): void;
  stop(): void;
  /** One pass, for a route or a test that would rather drive it directly. */
  tickOnce(): Promise<boolean>;
  readonly isRunning: boolean;
}

export function createSchedulerWorker(options: SchedulerWorkerOptions): SchedulerWorker {
  const intervalMs = options.intervalMs ?? 30_000;
  const log = options.log ?? (() => {});
  let timer: ReturnType<typeof setInterval> | null = null;
  let busy = false;

  async function tickOnce(): Promise<boolean> {
    if (busy) return false;
    busy = true;
    try {
      const result = await options.manager.tickSchedules({ workerId: options.workerId });
      if (result.started + result.failed + result.recovered + result.retried > 0) {
        log('scheduler pass', { ...result });
      }
      return true;
    } catch (error) {
      // A failed pass is not fatal: the rows are still there, still due, and the
      // next pass will find them. Saying so is more useful than dying.
      log('scheduler pass failed', {
        message: error instanceof Error ? error.message : 'unknown error',
      });
      return false;
    } finally {
      busy = false;
    }
  }

  return {
    start() {
      if (timer !== null) return;
      timer = setInterval(() => void tickOnce(), intervalMs);
      // Do not hold the process open for the sake of a timer.
      timer.unref?.();
      void tickOnce();
    },
    stop() {
      if (timer !== null) clearInterval(timer);
      timer = null;
    },
    tickOnce,
    get isRunning() {
      return timer !== null;
    },
  };
}
