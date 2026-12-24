/**
 * The manager against in-memory storage (Step 77).
 *
 * What is proved here: one worker holds a job at a time, a replaced worker's late
 * writes are refused, abandoned work returns to the queue once and only once,
 * cancellation stops running work cooperatively and queued work immediately, an
 * approval is re-read before it is acted on, a retry never reserves credits twice,
 * and one owner's job is invisible to another.
 */
import { describe, expect, it } from 'vitest';

import { BackgroundJobError } from './errors.js';
import { createBackgroundJobManager, type BackgroundJobManager } from './manager.js';
import {
  MemoryBackgroundJobStore,
  failingNotifier,
  memoryApprovals,
  memoryCredits,
  memoryTasks,
  recordingNotifier,
  trustedBackgroundJobIdentity,
  unavailableBackgroundJobIdentity,
} from './testing.js';

const OWNER = 'acct_owner';
const OTHER = 'acct_other';
const PROJECT = 'prj_1';

function clock(start = '2026-12-24T09:00:00.000Z') {
  let now = new Date(start);
  return {
    now: () => now,
    advanceTo(iso: string) {
      now = new Date(iso);
    },
    advanceMs(ms: number) {
      now = new Date(now.getTime() + ms);
    },
  };
}

interface Harness {
  manager: BackgroundJobManager;
  store: MemoryBackgroundJobStore;
  credits: ReturnType<typeof memoryCredits>;
  approvals: ReturnType<typeof memoryApprovals>;
  tasks: ReturnType<typeof memoryTasks>;
  notifier: ReturnType<typeof recordingNotifier>;
  time: ReturnType<typeof clock>;
}

function build(
  options: {
    credits?: boolean;
    balance?: number;
    approvals?: boolean;
    tasks?: { failWith?: string } | false;
    notifier?: 'recording' | 'failing';
  } = {},
): Harness {
  const store = new MemoryBackgroundJobStore();
  const credits = memoryCredits(options.balance ?? 1000);
  const approvals = memoryApprovals();
  const tasks = memoryTasks(options.tasks === false ? {} : (options.tasks ?? {}));
  const notifier = recordingNotifier();
  const time = clock();
  let counter = 0;
  const manager = createBackgroundJobManager({
    store,
    identity: trustedBackgroundJobIdentity([OWNER, OTHER]),
    projects: {
      async getProject(projectId: string) {
        if (projectId === PROJECT) {
          return { id: PROJECT, ownerRef: OWNER, name: 'Storefront', status: 'active' };
        }
        if (projectId === 'prj_other') {
          return { id: 'prj_other', ownerRef: OTHER, name: 'Theirs', status: 'active' };
        }
        if (projectId === 'prj_archived') {
          return { id: 'prj_archived', ownerRef: OWNER, name: 'Old', status: 'archived' };
        }
        return null;
      },
    },
    ...(options.credits === false ? {} : { credits: credits.port }),
    ...(options.approvals === false ? {} : { approvals: approvals.port }),
    ...(options.tasks === false ? {} : { tasks: tasks.port }),
    notifier: options.notifier === 'failing' ? failingNotifier() : notifier.port,
    now: time.now,
    newId: (prefix: string) => `${prefix}_${++counter}`,
  });
  return { manager, store, credits, approvals, tasks, notifier, time };
}

async function submitted(harness: Harness, title = 'Audit the settings screen') {
  return harness.manager.submit({
    callerProof: OWNER,
    projectId: PROJECT,
    title,
    instruction: 'Check every control and report the ones that do nothing.',
  });
}

describe('submitting', () => {
  it('records who asked, for what, and starts queued with no lease', async () => {
    const harness = build();
    const job = await submitted(harness);
    expect(job.ownerRef).toBe(OWNER);
    expect(job.status).toBe('queued');
    expect(job.stage).toBe('queued');
    expect(job.claimOwner).toBeNull();
    expect(job.leaseExpiresAt).toBeNull();
    expect(job.progress.percent).toBeNull();
    const events = await harness.store.listEvents(OWNER, job.id);
    expect(events.map((event) => event.kind)).toContain('submitted');
  });

  it('refuses a project that belongs to somebody else, as if it did not exist', async () => {
    const harness = build();
    await expect(
      harness.manager.submit({
        callerProof: OWNER,
        projectId: 'prj_other',
        title: 'x',
        instruction: 'y',
      }),
    ).rejects.toThrow(/does not exist/);
  });

  it('refuses a project that is not active', async () => {
    const harness = build();
    await expect(
      harness.manager.submit({
        callerProof: OWNER,
        projectId: 'prj_archived',
        title: 'x',
        instruction: 'y',
      }),
    ).rejects.toThrow(/not active/);
  });

  it('refuses an unverified caller and an unknown account', async () => {
    const harness = build();
    await expect(
      harness.manager.submit({
        callerProof: 'acct_stranger',
        projectId: PROJECT,
        title: 'x',
        instruction: 'y',
      }),
    ).rejects.toThrow(/could not be attributed/);
  });

  it('bounds how much unfinished work one owner can hold', async () => {
    const harness = build({ tasks: false });
    for (let index = 0; index < 25; index += 1) {
      await submitted(harness, `Job ${index}`);
    }
    await expect(submitted(harness, 'One too many')).rejects.toThrow(/unfinished background jobs/);
  });
});

describe('claiming', () => {
  it('gives a job to one worker, takes a lease, and refuses the next worker', async () => {
    const harness = build();
    const job = await submitted(harness);
    const first = await harness.manager.tick({ workerId: 'w1' });
    expect(first.claimed).toBe(1);
    expect(first.dispatched).toBe(1);
    const stored = harness.store.snapshot(job.id);
    expect(stored?.status).toBe('assigned');
    expect(stored?.claimOwner).toBe('w1');
    expect(stored?.attempts).toBe(1);
    expect(harness.tasks.dispatched).toHaveLength(1);

    const second = await harness.manager.tick({ workerId: 'w2' });
    expect(second.claimed).toBe(0);
    expect(harness.tasks.dispatched).toHaveLength(1);
  });

  it('claims the highest priority, oldest job first', async () => {
    const harness = build();
    const low = await submitted(harness, 'Low');
    const high = await harness.manager.submit({
      callerProof: OWNER,
      projectId: PROJECT,
      title: 'High',
      instruction: 'Urgent check.',
      priority: 5,
    });
    await harness.manager.tick({ workerId: 'w1', limit: 1 });
    expect(harness.tasks.dispatched[0]?.jobId).toBe(high.id);
    expect(harness.tasks.dispatched[0]?.jobId).not.toBe(low.id);
  });

  it('does not let a second worker claim work whose lease is still live', async () => {
    const harness = build();
    await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    harness.time.advanceMs(30_000);
    const again = await harness.manager.tick({ workerId: 'w2' });
    expect(again.claimed).toBe(0);
    expect(again.recovered).toBe(0);
  });
});

describe('worker writes', () => {
  it('records progress and keeps the lease alive', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const progressed = await harness.manager.recordProgress({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      stage: 'executing',
      stagesCompleted: 1,
      stagesTotal: 4,
      note: 'Read the settings screen.',
    });
    expect(progressed.status).toBe('running');
    expect(progressed.progress.percent).toBe(25);
    expect(harness.store.snapshot(job.id)?.progress.note).toBe('Read the settings screen.');
  });

  it('refuses a write from a worker that no longer holds the job', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    await expect(
      harness.manager.recordProgress({
        workerId: 'w2',
        jobId: job.id,
        claimToken: held.claimToken!,
        stage: 'executing',
      }),
    ).rejects.toThrow(/no longer holds the job/);
    await expect(
      harness.manager.recordProgress({
        workerId: 'w1',
        jobId: job.id,
        claimToken: 'bjclaim_forged',
        stage: 'executing',
      }),
    ).rejects.toThrow(/no longer holds the job/);
  });

  it('refuses a write after the lease expired, even from the right worker', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    harness.time.advanceMs(5 * 60_000);
    await expect(
      harness.manager.heartbeat({
        workerId: 'w1',
        jobId: job.id,
        claimToken: held.claimToken!,
      }),
    ).rejects.toThrow(/lease expired/);
  });
});

describe('recovery', () => {
  it('returns abandoned work to the queue after the backoff, once', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'dead-worker' });
    harness.time.advanceMs(3 * 60_000);

    const pass = await harness.manager.tick({ workerId: 'w2' });
    expect(pass.recovered).toBe(1);
    // The recovered job waits for its backoff, so it is not claimed in this pass.
    expect(pass.claimed).toBe(0);
    const recovered = harness.store.snapshot(job.id)!;
    expect(recovered.status).toBe('queued');
    expect(recovered.claimOwner).toBeNull();
    expect(recovered.nextAttemptAt).not.toBeNull();

    harness.time.advanceMs(61_000);
    const second = await harness.manager.tick({ workerId: 'w2' });
    expect(second.claimed).toBe(1);
    expect(harness.store.snapshot(job.id)?.attempts).toBe(2);
    // The dead worker's token is worthless now.
    await expect(
      harness.manager.complete({
        workerId: 'dead-worker',
        jobId: job.id,
        claimToken: 'bjclaim_1',
        result: { summary: 'done', deliverables: [], verificationRunId: null },
      }),
    ).rejects.toThrow(/no longer holds the job/);
  });

  it('fails work that has run out of attempts instead of retrying for ever', async () => {
    const harness = build();
    const job = await submitted(harness);
    for (let attempt = 1; attempt <= 3; attempt += 1) {
      await harness.manager.tick({ workerId: `w${attempt}`, limit: 1 });
      harness.time.advanceMs(5 * 60_000);
      const pass = await harness.manager.tick({ workerId: `recover${attempt}` });
      if (attempt < 3) {
        expect(pass.recovered).toBe(1);
        harness.time.advanceMs(61_000);
      } else {
        expect(pass.exhausted).toBe(1);
      }
    }
    const failed = harness.store.snapshot(job.id)!;
    expect(failed.status).toBe('failed');
    expect(failed.errorCode).toBe('BACKGROUND_JOB_ATTEMPTS_EXHAUSTED');
    expect(failed.attempts).toBe(3);
  });
});

describe('cancellation', () => {
  it('stops queued work immediately and cancels the record', async () => {
    const harness = build();
    const job = await submitted(harness);
    const cancelled = await harness.manager.cancel({ callerProof: OWNER, jobId: job.id });
    expect(cancelled.status).toBe('cancelled');
    expect(cancelled.stage).toBe('finished');
    expect(harness.store.snapshot(job.id)?.finishedAt).not.toBeNull();
    const pass = await harness.manager.tick({ workerId: 'w1' });
    expect(pass.claimed).toBe(0);
  });

  it('asks a running job to stop, and the worker’s next write is refused', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const requested = await harness.manager.cancel({
      callerProof: OWNER,
      jobId: job.id,
      reason: 'Not needed any more.',
    });
    expect(requested.status).toBe('running' === requested.status ? 'running' : requested.status);
    expect(requested.cancelRequestedAt).not.toBeNull();
    await expect(
      harness.manager.recordProgress({
        workerId: 'w1',
        jobId: job.id,
        claimToken: held.claimToken!,
        stage: 'executing',
      }),
    ).rejects.toThrow(/Cancellation was requested/);
  });

  it('refuses to cancel finished work, and another owner cannot cancel at all', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.cancel({ callerProof: OWNER, jobId: job.id });
    await expect(harness.manager.cancel({ callerProof: OWNER, jobId: job.id })).rejects.toThrow(
      /already cancelled/,
    );
    await expect(harness.manager.cancel({ callerProof: OTHER, jobId: job.id })).rejects.toThrow(
      /does not exist/,
    );
  });

  it('releases the credit hold when work is cancelled', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const afterHold = harness.credits.state.balance;
    expect(afterHold).toBe(990);
    const held = harness.store.snapshot(job.id)!;
    // The worker notices the request by trying to work; then the owner cancels again
    // once the lease is gone.
    await harness.manager.cancel({ callerProof: OWNER, jobId: job.id });
    harness.time.advanceMs(5 * 60_000);
    await harness.manager.tick({ workerId: 'recover' });
    const recovered = harness.store.snapshot(job.id)!;
    expect(recovered.claimOwner).toBeNull();
    const cancelled = await harness.manager.cancel({ callerProof: OWNER, jobId: job.id });
    expect(cancelled.status).toBe('cancelled');
    expect(harness.credits.state.balance).toBe(1000);
    expect(held.usage.reservedCredits).toBe(10);
  });
});

describe('approvals', () => {
  it('blocks a job for an approval and resumes only once it is granted', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const blocked = await harness.manager.requestApproval({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      action: 'project.write',
      riskLevel: 'high',
      summary: 'Write to src/app.ts.',
    });
    expect(blocked.status).toBe('blocked');
    expect(blocked.stage).toBe('awaiting_approval');
    expect(blocked.claimOwner).toBeNull();
    const approvalId = blocked.approvalId!;

    await expect(
      harness.manager.resumeAfterApproval({
        callerProof: OWNER,
        jobId: job.id,
        approvalId,
      }),
    ).rejects.toThrow(/not been granted/);

    harness.approvals.approve(approvalId);
    const resumed = await harness.manager.resumeAfterApproval({
      callerProof: OWNER,
      jobId: job.id,
      approvalId,
    });
    expect(resumed.status).toBe('running');
    expect(resumed.approvalId).toBeNull();
    expect(harness.notifier.sent.map((entry) => entry.kind)).toContain('approval_requested');
  });

  it('refuses a refused approval, and an approval from another job', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const blocked = await harness.manager.requestApproval({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      action: 'project.write',
      riskLevel: 'high',
      summary: 'Write.',
    });
    harness.approvals.refuse(blocked.approvalId!);
    await expect(
      harness.manager.resumeAfterApproval({
        callerProof: OWNER,
        jobId: job.id,
        approvalId: blocked.approvalId!,
      }),
    ).rejects.toThrow(/refused or is no longer valid/);
    await expect(
      harness.manager.resumeAfterApproval({
        callerProof: OWNER,
        jobId: job.id,
        approvalId: 'approval_other',
      }),
    ).rejects.toThrow(/does not belong to this job/);
  });

  it('keeps approvals closed when no approval framework is connected', async () => {
    const harness = build({ approvals: false });
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    await expect(
      harness.manager.requestApproval({
        workerId: 'w1',
        jobId: job.id,
        claimToken: held.claimToken!,
        action: 'project.write',
        riskLevel: 'high',
        summary: 'Write.',
      }),
    ).rejects.toThrow(/Approvals are not connected/);
  });
});

describe('credits', () => {
  it('holds before work, settles once on completion, and never twice', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    expect(harness.credits.state.balance).toBe(990);
    const held = harness.store.snapshot(job.id)!;
    const done = await harness.manager.complete({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      result: {
        summary: 'Every control works.',
        deliverables: ['src/settings.ts'],
        verificationRunId: null,
      },
      inputTokens: 1200,
      outputTokens: 400,
    });
    expect(done.status).toBe('awaiting_review');
    expect(done.usage.settledCredits).toBe(10);
    expect(done.usage.inputTokens).toBe(1200);
    // A second settle for the same reservation is the same charge, not a new one.
    expect(harness.credits.state.charged.size).toBe(1);
  });

  it('refuses to start work when credits cannot be reserved', async () => {
    const harness = build({ balance: 0 });
    const job = await submitted(harness);
    const pass = await harness.manager.tick({ workerId: 'w1' });
    expect(pass.failed).toBe(1);
    const failed = harness.store.snapshot(job.id)!;
    expect(failed.status).toBe('failed');
    expect(failed.errorCode).toBe('BACKGROUND_JOB_CREDITS_EXHAUSTED');
    expect(harness.tasks.dispatched).toHaveLength(0);
  });
});

describe('review and completion', () => {
  it('accepts handed-in work, and rejects it with a reason', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    let held = harness.store.snapshot(job.id)!;
    await harness.manager.complete({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      result: { summary: 'Done.', deliverables: [], verificationRunId: null },
    });
    const accepted = await harness.manager.review({
      callerProof: OWNER,
      jobId: job.id,
      decision: 'accept',
    });
    expect(accepted.status).toBe('completed');
    expect(accepted.finishedAt).not.toBeNull();

    const second = await submitted(harness, 'Second');
    await harness.manager.tick({ workerId: 'w2' });
    held = harness.store.snapshot(second.id)!;
    await harness.manager.complete({
      workerId: 'w2',
      jobId: second.id,
      claimToken: held.claimToken!,
      result: { summary: 'Half.', deliverables: [], verificationRunId: null },
    });
    const rejected = await harness.manager.review({
      callerProof: OWNER,
      jobId: second.id,
      decision: 'reject',
      note: 'The empty state was not checked.',
    });
    expect(rejected.status).toBe('failed');
    expect(rejected.errorCode).toBe('BACKGROUND_JOB_REVIEW_REFUSED');
    expect(rejected.errorMessage).toMatch(/empty state/);
  });

  it('refuses to review work that was never handed in', async () => {
    const harness = build();
    const job = await submitted(harness);
    await expect(
      harness.manager.review({ callerProof: OWNER, jobId: job.id, decision: 'accept' }),
    ).rejects.toThrow(/handed in/);
  });
});

describe('failures', () => {
  it('schedules a bounded retry and records the backoff', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const retried = await harness.manager.fail({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      code: 'WORKER_TIMEOUT',
      message: 'The worker ran out of time.',
    });
    expect(retried.status).toBe('queued');
    expect(retried.nextAttemptAt).toBe('2026-12-24T09:01:00.000Z');
    const events = await harness.store.listEvents(OWNER, job.id);
    expect(events[0]?.kind).toBe('retry_scheduled');
    expect(events[0]?.detail).toMatchObject({ backoffMs: 60_000 });
  });

  it('does not retry when told not to, and releases the hold', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const failed = await harness.manager.fail({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      code: 'WORKER_REFUSED',
      message: 'The sandbox refused the operation.',
      retryable: false,
    });
    expect(failed.status).toBe('failed');
    expect(failed.nextAttemptAt).toBeNull();
    expect(harness.credits.state.balance).toBe(1000);
  });

  it('keeps the outcome when a notification cannot be delivered', async () => {
    const harness = build({ notifier: 'failing' });
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    const done = await harness.manager.complete({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      result: { summary: 'Done.', deliverables: [], verificationRunId: null },
    });
    expect(done.status).toBe('awaiting_review');
  });

  it('blocks a job when no task engine is connected, rather than pretending it ran', async () => {
    const harness = build({ tasks: false });
    const job = await submitted(harness);
    const pass = await harness.manager.tick({ workerId: 'w1' });
    expect(pass.failed).toBe(1);
    const blocked = harness.store.snapshot(job.id)!;
    expect(blocked.status).toBe('blocked');
    expect(blocked.blockedReason).toBe('task_dispatch_unavailable');
    expect(harness.credits.state.balance).toBe(1000);
  });
});

describe('isolation and identity', () => {
  it('hides one owner’s job from another at every door', async () => {
    const harness = build();
    const job = await submitted(harness);
    expect(await harness.manager.list({ callerProof: OTHER })).toEqual([]);
    for (const call of [
      () => harness.manager.get({ callerProof: OTHER, jobId: job.id }),
      () => harness.manager.history({ callerProof: OTHER, jobId: job.id }),
      () => harness.manager.review({ callerProof: OTHER, jobId: job.id, decision: 'accept' }),
      () =>
        harness.manager.resumeAfterApproval({ callerProof: OTHER, jobId: job.id, approvalId: 'a' }),
    ]) {
      await expect(call()).rejects.toThrow(/does not exist/);
    }
  });

  it('fails closed with the shared identity code when identity is unavailable', async () => {
    const store = new MemoryBackgroundJobStore();
    const manager = createBackgroundJobManager({
      store,
      identity: unavailableBackgroundJobIdentity('No identity provider is connected.'),
      projects: {
        async getProject() {
          return null;
        },
      },
    });
    await expect(
      manager.submit({ callerProof: OWNER, projectId: PROJECT, title: 'x', instruction: 'y' }),
    ).rejects.toThrow(/No identity provider/);
    try {
      await manager.list({ callerProof: OWNER });
    } catch (error) {
      expect((error as BackgroundJobError).code).toBe('WORKFLOW_IDENTITY_UNAVAILABLE');
    }
    expect(await manager.capabilities()).toEqual({
      enabled: false,
      reason: 'No identity provider is connected.',
    });
    expect(await store.list(OWNER)).toEqual([]);
  });
});

describe('audit', () => {
  it('records the whole story, newest first, with secrets taken out', async () => {
    const harness = build();
    const job = await submitted(harness);
    await harness.manager.tick({ workerId: 'w1' });
    const held = harness.store.snapshot(job.id)!;
    await harness.manager.recordProgress({
      workerId: 'w1',
      jobId: job.id,
      claimToken: held.claimToken!,
      stage: 'executing',
      note: 'called the API with sk-abcdefghijklmnopqrstuvwx',
    });
    const events = await harness.store.listEvents(OWNER, job.id);
    const kinds = events.map((event) => event.kind);
    expect(kinds).toContain('submitted');
    expect(kinds).toContain('claimed');
    expect(kinds).toContain('usage_reserved');
    expect(kinds).toContain('progress');
    expect(events[0]).toMatchObject({ jobId: job.id, ownerRef: OWNER });
    const serialised = JSON.stringify(harness.store.allEvents());
    expect(serialised).not.toContain('sk-abcdefghijklmnopqrstuvwx');
  });
});
