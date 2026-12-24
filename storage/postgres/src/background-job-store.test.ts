/**
 * Background jobs against a real PostgreSQL server (Step 77).
 *
 * What only a database can prove: several workers asking at once are given different
 * jobs, a claim is never handed out twice, an expired lease is recovered while a live
 * one is respected, the attempt ceiling is enforced by the schema, the audit table
 * refuses to be rewritten, and one owner's job is invisible to another.
 *
 * Skipped without VELTRAVIA_TEST_DATABASE_URL.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  BACKGROUND_JOB_LIMITS,
  createBackgroundJobManager,
  memoryApprovals,
  memoryCredits,
  progressOf,
  trustedBackgroundJobIdentity,
  type BackgroundJob,
  type BackgroundJobManager,
} from '@veltravia/background-jobs-core';

import {
  createDatabase,
  createPostgresStores,
  migrate,
  parseDatabaseUrl,
  type Database,
  type PostgresStores,
} from './index.js';

const url = process.env.VELTRAVIA_TEST_DATABASE_URL ?? '';
const describeDb = url === '' ? describe.skip : describe;
const OWNER = 'owner:bgjob-db';
const OTHER = 'owner:bgjob-db-other';
const SUFFIX = `${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
const PROJECT = 'prj_bgjob';

describeDb('background job store (PostgreSQL)', () => {
  let database: Database;
  let stores: PostgresStores;
  let manager: BackgroundJobManager;

  beforeAll(async () => {
    database = createDatabase(parseDatabaseUrl(url, { maxConnections: 8 }));
    await migrate(database);
    stores = createPostgresStores(database);
    // Ids are unique per run: the database outlives this file between runs.
    let counter = 0;
    manager = createBackgroundJobManager({
      newId: (prefix: string) => `${prefix}_${SUFFIX}_${++counter}`,
      store: stores.backgroundJobs,
      identity: trustedBackgroundJobIdentity([OWNER, OTHER]),
      projects: {
        async getProject(projectId: string) {
          return projectId === PROJECT
            ? { id: PROJECT, ownerRef: OWNER, name: 'Storefront', status: 'active' }
            : null;
        },
      },
      credits: memoryCredits(10_000).port,
      approvals: memoryApprovals().port,
      tasks: {
        async dispatch(input) {
          return { taskId: `task_${input.jobId}` };
        },
        async cancel() {},
      },
    });
  }, 60_000);

  afterAll(async () => {
    await database?.close();
  });

  async function submit(title: string, priority = 0): Promise<BackgroundJob> {
    return manager.submit({
      callerProof: OWNER,
      projectId: PROJECT,
      title: `${title} ${SUFFIX}`,
      instruction: 'Check the settings screen and report dead controls.',
      priority,
    });
  }

  it('applies migration 033 and stores a submitted job with its progress', async () => {
    const job = await submit('Stored');
    const row = await database.query<{
      status: string;
      attempts: number;
      progress: { percent: number | null };
    }>('select status, attempts, progress from background_jobs where id = $1', [job.id]);
    expect(row.rows[0]?.status).toBe('queued');
    expect(row.rows[0]?.attempts).toBe(0);
    expect(row.rows[0]?.progress.percent).toBeNull();
  });

  it('gives each of several workers a different job, never the same one', async () => {
    const jobs = await Promise.all([submit('Race A'), submit('Race B'), submit('Race C')]);
    const claims = await Promise.all(
      ['w1', 'w2', 'w3', 'w4'].map((workerId) =>
        stores.backgroundJobs.claim({
          workerId,
          claimToken: `token_${workerId}_${SUFFIX}`,
          nowIso: new Date().toISOString(),
          leaseMs: 60_000,
        }),
      ),
    );
    const claimed = claims
      .map((claim) => claim.job?.id)
      .filter((id): id is string => id !== undefined);
    expect(new Set(claimed).size).toBe(claimed.length);
    expect(claimed.length).toBeGreaterThanOrEqual(3);
    for (const job of jobs) {
      expect(claimed).toContain(job.id);
    }
    const rows = await database.query<{ count: string }>(
      `select count(*)::text as count from background_jobs
       where id = any($1::text[]) and status = 'planning' and attempts = 1`,
      [jobs.map((job) => job.id)],
    );
    expect(rows.rows[0]?.count).toBe('3');
  });

  it('recovers an expired lease and leaves a live one alone', async () => {
    const job = await submit('Lease');
    const now = new Date();
    const claim = await stores.backgroundJobs.claim({
      workerId: 'dead-worker',
      claimToken: `dead_${SUFFIX}`,
      nowIso: now.toISOString(),
      leaseMs: 60_000,
    });
    expect(claim.job?.id).toBe(job.id);

    const early = await stores.backgroundJobs.recover({
      nowIso: now.toISOString(),
      backoffMs: 1_000,
    });
    expect(early.recovered.map((entry) => entry.id)).not.toContain(job.id);

    const later = await stores.backgroundJobs.recover({
      nowIso: new Date(now.getTime() + 61_000).toISOString(),
      backoffMs: 1_000,
    });
    expect(later.recovered.map((entry) => entry.id)).toContain(job.id);
    const recovered = await stores.backgroundJobs.get(OWNER, job.id);
    expect(recovered?.status).toBe('queued');
    expect(recovered?.claimOwner).toBeNull();
    expect(recovered?.nextAttemptAt).not.toBeNull();
    // Recovering again finds nothing: the job is no longer leased.
    const again = await stores.backgroundJobs.recover({
      nowIso: new Date(now.getTime() + 120_000).toISOString(),
      backoffMs: 1_000,
    });
    expect(again.recovered.map((entry) => entry.id)).not.toContain(job.id);
  });

  it('fails work that exhausted its attempts rather than requeueing it', async () => {
    const job = await submit('Exhausted');
    const now = Date.now();
    // Three claims, each abandoned, exactly as three crashed workers would.
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await database.query(
        `update background_jobs set status = 'running', attempts = $2,
           lease_expires_at = $3, claim_owner = 'dead', claim_token = 'dead'
         where id = $1`,
        [job.id, attempt, new Date(now - 1_000).toISOString()],
      );
    }
    const pass = await stores.backgroundJobs.recover({
      nowIso: new Date(now).toISOString(),
      backoffMs: 1_000,
    });
    expect(pass.exhausted.map((entry) => entry.id)).toContain(job.id);
    const failed = await stores.backgroundJobs.get(OWNER, job.id);
    expect(failed?.status).toBe('failed');
    expect(failed?.errorCode).toBe('BACKGROUND_JOB_ATTEMPTS_EXHAUSTED');
  });

  it('loses a compare-and-set race instead of overwriting the winner', async () => {
    const job = await submit('Conflict');
    const first = await stores.backgroundJobs.update(OWNER, job.id, job.revision, {
      status: 'planning',
      updatedAt: new Date().toISOString(),
    });
    expect(first).not.toBeNull();
    const second = await stores.backgroundJobs.update(OWNER, job.id, job.revision, {
      status: 'cancelled',
      updatedAt: new Date().toISOString(),
    });
    expect(second).toBeNull();
    expect((await stores.backgroundJobs.get(OWNER, job.id))?.status).toBe('planning');
  });

  it('refuses a job whose attempt ceiling the schema does not allow', async () => {
    const job = await submit('Ceiling');
    await expect(
      database.query('update background_jobs set max_attempts = 9 where id = $1', [job.id]),
    ).rejects.toThrow();
  });

  it('keeps the audit append-only and after the job is gone', async () => {
    const job = await submit('Audit');
    await expect(
      database.query('update background_job_events set kind = $1 where job_id = $2', [
        'failed',
        job.id,
      ]),
    ).rejects.toThrow();
    const untouched = await database.query<{ kind: string }>(
      'select kind from background_job_events where job_id = $1',
      [job.id],
    );
    expect(untouched.rows[0]?.kind).toBe('submitted');

    await database.query('delete from background_jobs where id = $1', [job.id]);
    const left = await database.query<{ count: string }>(
      'select count(*)::text as count from background_job_events where job_id = $1',
      [job.id],
    );
    // The submission is still on record although the job row is gone.
    expect(left.rows[0]?.count).toBe('1');
  });

  it('hides one owner’s job from another, including its events', async () => {
    const job = await submit('Private');
    expect(await stores.backgroundJobs.get(OTHER, job.id)).toBeNull();
    expect(await stores.backgroundJobs.list(OTHER)).toEqual([]);
    expect(await stores.backgroundJobs.listEvents(OTHER, job.id)).toEqual([]);
    expect(
      await stores.backgroundJobs.update(OTHER, job.id, job.revision, { status: 'cancelled' }),
    ).toBeNull();
    expect((await stores.backgroundJobs.get(OWNER, job.id))?.status).toBe('queued');
  });

  it('runs a job through claim, progress and hand-in against the real database', async () => {
    const job = await submit('Lifecycle');
    // Only this job is left in the queue, so the pass that claims is about this job.
    await database.query(
      `update background_jobs set status = 'cancelled'
       where owner_ref = $1 and status = 'queued' and id <> $2`,
      [OWNER, job.id],
    );
    const pass = await manager.tick({ workerId: 'db-worker', limit: 1 });
    expect(pass.claimed).toBe(1);
    const held = (await stores.backgroundJobs.get(OWNER, job.id))!;
    expect(held.status).toBe('assigned');
    expect(held.taskId).toBe(`task_${job.id}`);

    const progressed = await manager.recordProgress({
      workerId: 'db-worker',
      jobId: job.id,
      claimToken: held.claimToken!,
      stage: 'executing',
      stagesCompleted: 2,
      stagesTotal: 4,
      note: 'Halfway through the controls.',
    });
    expect(progressed.progress.percent).toBe(50);
    const stored = await database.query<{ progress: { percent: number } }>(
      'select progress from background_jobs where id = $1',
      [job.id],
    );
    expect(stored.rows[0]?.progress.percent).toBe(50);

    const handed = await manager.complete({
      workerId: 'db-worker',
      jobId: job.id,
      claimToken: held.claimToken!,
      result: {
        summary: 'Two controls do nothing.',
        deliverables: ['src/settings.ts'],
        verificationRunId: null,
      },
      inputTokens: 900,
      outputTokens: 300,
    });
    expect(handed.status).toBe('awaiting_review');
    const reviewed = await manager.review({
      callerProof: OWNER,
      jobId: job.id,
      decision: 'accept',
    });
    expect(reviewed.status).toBe('completed');
    const events = await stores.backgroundJobs.listEvents(OWNER, job.id);
    expect(events.map((event) => event.kind)).toContain('usage_settled');
    expect(BACKGROUND_JOB_LIMITS.maxAttempts).toBe(3);
    expect(progressOf({ stage: 'executing', at: new Date().toISOString() }).percent).toBeNull();
  });
});
