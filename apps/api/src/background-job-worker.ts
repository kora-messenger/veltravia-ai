/**
 * The background job worker loop (Step 77).
 *
 * It is a loop over PostgreSQL, not a queue of its own: each pass recovers abandoned
 * leases, runs due retries and claims what is due, and every claim is a single
 * statement. Two processes running this loop are safe - they are given different jobs,
 * never the same one - which is why a restart needs nothing beyond the next pass.
 *
 * The interval is off unless the deployment configures it. A worker that starts
 * unasked would begin spending credits on its own.
 */
export interface BackgroundJobWorkerOptions {
  readonly manager: {
    tick(input: { workerId: string; limit?: number }): Promise<{
      recovered: number;
      exhausted: number;
      claimed: number;
      dispatched: number;
      failed: number;
    }>;
  };
  readonly workerId: string;
  readonly intervalMs: number;
  readonly batchSize?: number;
  readonly log?: (message: string, detail: Readonly<Record<string, unknown>>) => void;
}

export interface BackgroundJobWorker {
  start(): void;
  stop(): void;
  /** One pass, for tests and for an operator who wants to drive it by hand. */
  runOnce(): Promise<Awaited<ReturnType<BackgroundJobWorkerOptions['manager']['tick']>>>;
}

export function createBackgroundJobWorker(
  options: BackgroundJobWorkerOptions,
): BackgroundJobWorker {
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  let stopped = false;

  const pass = async () => {
    // One pass at a time: a slow pass must not stack up behind itself.
    if (running || stopped) return null;
    running = true;
    try {
      const result = await options.manager.tick({
        workerId: options.workerId,
        ...(options.batchSize === undefined ? {} : { limit: options.batchSize }),
      });
      if (result.claimed > 0 || result.recovered > 0 || result.exhausted > 0) {
        options.log?.('background job pass', { ...result });
      }
      return result;
    } catch (error) {
      options.log?.('background job pass failed', {
        message: error instanceof Error ? error.message : 'unknown',
      });
      return null;
    } finally {
      running = false;
    }
  };

  return {
    start() {
      if (timer !== null) return;
      stopped = false;
      timer = setInterval(() => {
        void pass();
      }, options.intervalMs);
      // A worker must not keep the process alive on its own.
      if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
        (timer as { unref: () => void }).unref();
      }
      void pass();
    },
    stop() {
      stopped = true;
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    },
    async runOnce() {
      const result = await pass();
      if (result === null) {
        return { recovered: 0, exhausted: 0, claimed: 0, dispatched: 0, failed: 0 };
      }
      return result;
    },
  };
}
