/**
 * The rules of a job, without a server (Step 77).
 *
 * These are the assertions that make the rest of the system safe to read: which moves
 * exist, what a percentage is allowed to claim, how a retry is spaced, and what must
 * never reach a stored record.
 */
import { describe, expect, it } from 'vitest';

import { BackgroundJobError } from './errors.js';
import {
  BACKGROUND_JOB_LIMITS,
  BACKGROUND_JOB_STATUSES,
  assertTransition,
  canTransition,
  creditKey,
  isCancellable,
  isTerminal,
  looksLikeSecret,
  nextAttemptAt,
  normaliseJobDraft,
  progressOf,
  redactDetail,
  redactText,
  retryDelayMs,
  statusSummary,
} from './jobs.js';

const AT = '2026-12-24T10:00:00.000Z';

describe('the lifecycle', () => {
  it('walks the promised path and stops at a terminal state', () => {
    const path = [
      'queued',
      'planning',
      'assigned',
      'running',
      'awaiting_review',
      'completed',
    ] as const;
    for (let index = 0; index < path.length - 1; index += 1) {
      expect(
        canTransition(path[index], path[index + 1]),
        `${path[index]} → ${path[index + 1]}`,
      ).toBe(true);
    }
    expect(canTransition('completed', 'running')).toBe(false);
    expect(canTransition('cancelled', 'queued')).toBe(false);
  });

  it('refuses a move that skips the work, with a code rather than a sentence', () => {
    expect(() => assertTransition('queued', 'completed')).toThrow(BackgroundJobError);
    try {
      assertTransition('queued', 'completed');
    } catch (error) {
      expect((error as BackgroundJobError).code).toBe('BACKGROUND_JOB_TRANSITION_REFUSED');
    }
  });

  it('lets a retry return live work to the queue, and a blocked job back to work', () => {
    expect(canTransition('running', 'queued')).toBe(true);
    expect(canTransition('blocked', 'running')).toBe(true);
    expect(canTransition('awaiting_review', 'running')).toBe(true);
  });

  it('knows what is finished and what may still be cancelled', () => {
    expect(isTerminal('completed')).toBe(true);
    expect(isTerminal('failed')).toBe(true);
    expect(isTerminal('cancelled')).toBe(true);
    expect(isTerminal('running')).toBe(false);
    expect(isCancellable('running')).toBe(true);
    expect(isCancellable('completed')).toBe(false);
    expect(isCancellable('cancelled')).toBe(false);
  });

  it('describes every status, so a screen never has to invent wording', () => {
    for (const status of BACKGROUND_JOB_STATUSES) {
      expect(statusSummary(status).length).toBeGreaterThan(5);
    }
  });
});

describe('progress', () => {
  it('has no percentage until the work says how many stages it has', () => {
    const progress = progressOf({ stage: 'planning', at: AT });
    expect(progress.percent).toBeNull();
    expect(progress.stagesTotal).toBeNull();
  });

  it('never reports 100% for unfinished work', () => {
    const progress = progressOf({
      stage: 'executing',
      stagesCompleted: 4,
      stagesTotal: 4,
      at: AT,
    });
    expect(progress.percent).toBe(99);
  });

  it('refuses impossible counts instead of clamping them silently', () => {
    expect(() =>
      progressOf({ stage: 'executing', stagesCompleted: 5, stagesTotal: 2, at: AT }),
    ).toThrow(/more stages than it declared/);
    expect(() => progressOf({ stage: 'executing', stagesTotal: 500, at: AT })).toThrow(
      /between 0 and 100/,
    );
  });

  it('redacts a note that contains a credential', () => {
    const progress = progressOf({
      stage: 'executing',
      note: 'used sk-abcdefghijklmnopqrstuvwx to call the API',
      at: AT,
    });
    expect(progress.note).not.toContain('sk-abcdefghijklmnopqrstuvwx');
    expect(progress.note).toContain('[redacted]');
  });
});

describe('retries', () => {
  it('spaces attempts further apart and stops doubling', () => {
    expect(retryDelayMs(1, 1_000)).toBe(1_000);
    expect(retryDelayMs(2, 1_000)).toBe(2_000);
    expect(retryDelayMs(3, 1_000)).toBe(4_000);
    expect(retryDelayMs(20, 1_000)).toBe(64_000);
  });

  it('computes the next attempt from the clock it is given', () => {
    expect(nextAttemptAt(2, AT, 1_000)).toBe('2026-12-24T10:00:02.000Z');
  });

  it('gives one reservation per job and attempt', () => {
    expect(creditKey('bgjob_1', 2)).toBe('bgjob:bgjob_1:attempt:2');
    expect(creditKey('bgjob_1', 2)).toBe(creditKey('bgjob_1', 2));
    expect(creditKey('bgjob_1', 2)).not.toBe(creditKey('bgjob_1', 3));
  });
});

describe('validation', () => {
  const valid = { title: 'Audit the settings screen', instruction: 'Check every control.' };

  it('accepts a normal draft and defaults the policy', () => {
    expect(normaliseJobDraft(valid)).toEqual({
      title: 'Audit the settings screen',
      instruction: 'Check every control.',
      priority: 0,
      maxAttempts: BACKGROUND_JOB_LIMITS.maxAttempts,
    });
  });

  it('refuses an empty title or instruction', () => {
    expect(() => normaliseJobDraft({ title: '  ', instruction: 'x' })).toThrow(/needs a title/);
    expect(() => normaliseJobDraft({ title: 'x', instruction: '' })).toThrow(
      /needs an instruction/,
    );
  });

  it('refuses an over-long instruction and an impossible priority', () => {
    expect(() => normaliseJobDraft({ title: 'x', instruction: 'a'.repeat(9000) })).toThrow(
      /at most 8000/,
    );
    expect(() => normaliseJobDraft({ ...valid, priority: 99 })).toThrow(/Priority must be/);
    expect(() => normaliseJobDraft({ ...valid, priority: 1.5 })).toThrow(/Priority must be/);
    expect(() => normaliseJobDraft({ ...valid, maxAttempts: 9 })).toThrow(/between 1 and 3/);
  });

  it('refuses an instruction that carries a credential', () => {
    expect(() =>
      normaliseJobDraft({ title: 'x', instruction: 'use sk-abcdefghijklmnopqrstuvwx please' }),
    ).toThrow(/never store secrets/);
    expect(looksLikeSecret('ghp_abcdefghijklmnopqrstuvwxyz0123')).toBe(true);
    expect(looksLikeSecret('a normal sentence')).toBe(false);
  });
});

describe('redaction', () => {
  it('takes secrets out of text and bounds it', () => {
    expect(redactText('token: sk-abcdefghijklmnopqrstuvwx')).toContain('[redacted]');
    expect(redactText('x'.repeat(600)).length).toBe(BACKGROUND_JOB_LIMITS.noteMaxLength);
    expect(redactText('  spaced   out \n note ')).toBe('spaced out note');
  });

  it('walks a detail object so a secret cannot hide a level down', () => {
    const redacted = redactDetail({
      apiKey: 'sk-abcdefghijklmnopqrstuvwx',
      nested: { authorization: 'Bearer abc', note: 'fine' },
      list: ['ok', 'sk-abcdefghijklmnopqrstuvwx'],
    });
    expect(redacted['apiKey']).toBe('[redacted]');
    expect((redacted['nested'] as Record<string, unknown>)['authorization']).toBe('[redacted]');
    expect((redacted['nested'] as Record<string, unknown>)['note']).toBe('fine');
    expect((redacted['list'] as string[])[1]).toBe('[redacted]');
  });
});
