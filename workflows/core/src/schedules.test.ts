/**
 * Schedules (Step 76).
 *
 * The claims held here are the ones that decide whether a scheduler is safe to
 * leave running: the cron parser refuses what it does not understand, a local
 * time is turned into an instant by one documented rule, and the two daylight
 * transitions behave the way the documentation says they do.
 */
import { describe, expect, it } from 'vitest';

import { WorkflowError } from './errors.js';
import {
  dueAt,
  isValidTimeZone,
  nextOccurrence,
  occurrenceKey,
  parseCron,
  resolveLocalTime,
} from './schedules.js';

function throwsCode(run: () => unknown, code: string): void {
  try {
    run();
    throw new Error(`expected ${code}`);
  } catch (error) {
    expect(error).toBeInstanceOf(WorkflowError);
    expect((error as WorkflowError).code).toBe(code);
  }
}

const daily = {
  rule: { kind: 'cron' as const, expression: '30 2 * * *' },
  timeZone: 'Africa/Lagos',
  startsAt: null,
  endsAt: null,
};

describe('cron parsing', () => {
  it('reads the five fields, with ranges, steps and lists', () => {
    const parsed = parseCron('*/15 9-17 1,15 * MON-FRI');
    expect(parsed.minutes).toEqual([0, 15, 30, 45]);
    expect(parsed.hours).toEqual([9, 10, 11, 12, 13, 14, 15, 16, 17]);
    expect(parsed.daysOfMonth).toEqual([1, 15]);
    expect(parsed.months.length).toBe(12);
    expect(parsed.daysOfWeek).toEqual([1, 2, 3, 4, 5]);
    expect(parsed.dayOfMonthWildcard).toBe(false);
    expect(parsed.dayOfWeekWildcard).toBe(false);
  });

  it('accepts names and 7 for Sunday', () => {
    expect(parseCron('0 0 * JAN SUN').months).toEqual([1]);
    expect(parseCron('0 0 * * 7').daysOfWeek).toEqual([0]);
    expect(parseCron('0 0 * * SUN').daysOfWeek).toEqual([0]);
  });

  it('reads "5/15" as from 5 to the end, every 15', () => {
    expect(parseCron('5/15 * * * *').minutes).toEqual([5, 20, 35, 50]);
  });

  it('refuses what it cannot read, with a sentence', () => {
    throwsCode(() => parseCron(''), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('* * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('60 * * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('* 24 * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('* * 0 * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('* * * 13 *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('5-1 * * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('*/0 * * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('1-2-3 * * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('* * * * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('a * * * *'), 'WORKFLOW_SCHEDULE_INVALID');
    throwsCode(() => parseCron('@daily'), 'WORKFLOW_SCHEDULE_INVALID');
  });
});

describe('timezones', () => {
  it('knows real zones and refuses offsets pretending to be zones', () => {
    expect(isValidTimeZone('Africa/Lagos')).toBe(true);
    expect(isValidTimeZone('Europe/London')).toBe(true);
    expect(isValidTimeZone('')).toBe(false);
    expect(isValidTimeZone('Mars/Olympus')).toBe(false);
  });

  it('resolves a plain local time to the zone it was written in', () => {
    // Lagos is UTC+1 all year, so 09:00 local is 08:00Z.
    const resolved = resolveLocalTime(
      { year: 2027, month: 3, day: 1, hour: 9, minute: 0 },
      'Africa/Lagos',
    );
    expect(resolved).toEqual({ instant: '2027-03-01T08:00:00.000Z', kind: 'unique' });
  });
});

describe('daylight saving', () => {
  // London: 2027-03-28 01:00Z springs forward, 2027-10-31 01:00Z falls back.
  it('skips a local time that does not exist, and fires the next day', () => {
    const spring = {
      rule: { kind: 'cron' as const, expression: '30 1 * * *' },
      timeZone: 'Europe/London',
      startsAt: null,
      endsAt: null,
    };
    // The clocks go 01:00 -> 02:00, so 01:30 never happens that day: the schedule
    // skips it and fires the next day at 01:30 BST.
    const beforeGap = nextOccurrence(spring, '2027-03-27T12:00:00.000Z');
    expect(beforeGap).toBe('2027-03-29T00:30:00.000Z');
    const next = nextOccurrence(spring, beforeGap as string);
    expect(next).toBe('2027-03-30T00:30:00.000Z');
    expect(
      resolveLocalTime({ year: 2027, month: 3, day: 28, hour: 1, minute: 30 }, 'Europe/London'),
    ).toBeNull();
  });

  it('fires an ambiguous local time once, at the earlier instant', () => {
    const autumn = {
      rule: { kind: 'cron' as const, expression: '30 1 * * *' },
      timeZone: 'Europe/London',
      startsAt: null,
      endsAt: null,
    };
    const first = nextOccurrence(autumn, '2027-10-30T12:00:00.000Z');
    expect(first).toBe('2027-10-31T00:30:00.000Z'); // BST, the first 01:30
    const second = nextOccurrence(autumn, first as string);
    expect(second).toBe('2027-11-01T01:30:00.000Z'); // GMT, the next day
    const resolved = resolveLocalTime(
      { year: 2027, month: 10, day: 31, hour: 1, minute: 30 },
      'Europe/London',
    );
    expect(resolved?.kind).toBe('ambiguous');
    expect(resolved?.instant).toBe('2027-10-31T00:30:00.000Z');
  });

  it('keeps the local time constant across a transition', () => {
    const schedule = {
      rule: { kind: 'cron' as const, expression: '0 9 * * *' },
      timeZone: 'Europe/London',
      startsAt: null,
      endsAt: null,
    };
    // 09:00 local is 08:00Z in winter and 08:00Z in summer: BST is 09:00 local.
    expect(nextOccurrence(schedule, '2027-03-26T00:00:00.000Z')).toBe('2027-03-26T09:00:00.000Z');
    expect(nextOccurrence(schedule, '2027-03-28T00:00:00.000Z')).toBe('2027-03-28T08:00:00.000Z');
  });
});

describe('occurrences', () => {
  it('walks a daily schedule forward one occurrence at a time', () => {
    const first = nextOccurrence(daily, '2027-01-01T00:00:00.000Z');
    expect(first).toBe('2027-01-01T01:30:00.000Z'); // 02:30 local, UTC+1
    expect(nextOccurrence(daily, first as string)).toBe('2027-01-02T01:30:00.000Z');
  });

  it('runs a one-time schedule once, then never again', () => {
    const once = {
      rule: { kind: 'once' as const, at: '2027-05-01T10:00:00.000Z' },
      timeZone: 'UTC',
      startsAt: null,
      endsAt: null,
    };
    expect(nextOccurrence(once, '2027-04-30T00:00:00.000Z')).toBe('2027-05-01T10:00:00.000Z');
    expect(nextOccurrence(once, '2027-05-01T10:00:00.000Z')).toBeNull();
  });

  it('respects a start date and an end date', () => {
    const bounded = {
      ...daily,
      startsAt: '2027-02-01T00:00:00.000Z',
      endsAt: '2027-02-03T00:00:00.000Z',
    };
    expect(nextOccurrence(bounded, '2027-01-01T00:00:00.000Z')).toBe('2027-02-01T01:30:00.000Z');
    expect(nextOccurrence(bounded, '2027-02-01T01:30:00.000Z')).toBe('2027-02-02T01:30:00.000Z');
    // The end is exclusive: an occurrence at or after it is not run.
    expect(nextOccurrence(bounded, '2027-02-02T01:30:00.000Z')).toBeNull();
  });

  it('treats a restricted day-of-month and day-of-week as either, like cron does', () => {
    const either = {
      rule: { kind: 'cron' as const, expression: '0 12 1 * MON' },
      timeZone: 'UTC',
      startsAt: null,
      endsAt: null,
    };
    // 2027-02-01 is a Monday; 2027-02-08 is the next Monday; the 1st of March follows.
    expect(nextOccurrence(either, '2027-01-31T00:00:00.000Z')).toBe('2027-02-01T12:00:00.000Z');
    expect(nextOccurrence(either, '2027-02-02T00:00:00.000Z')).toBe('2027-02-08T12:00:00.000Z');
    // Every Monday matches too, so the 15th comes before the 1st of March.
    expect(nextOccurrence(either, '2027-02-09T00:00:00.000Z')).toBe('2027-02-15T12:00:00.000Z');
  });

  it('gives one key per firing, whatever the caller', () => {
    expect(occurrenceKey('sch_1', '2027-01-01T01:30:00.000Z')).toBe(
      'schedule:sch_1:2027-01-01T01:30:00.000Z',
    );
    expect(occurrenceKey('sch_1', '2027-01-01T01:30:00Z')).toBe(
      'schedule:sch_1:2027-01-01T01:30:00.000Z',
    );
  });
});

describe('due decisions', () => {
  const base = { ...daily, lastRunAt: null };

  it('is due once its next occurrence has arrived', () => {
    const decision = dueAt({ ...base, status: 'active' }, '2027-01-01T02:00:00.000Z');
    expect(decision).toEqual({ due: true, reason: 'ok', occurrenceAt: '2027-01-01T01:30:00.000Z' });
  });

  it('is not due before its occurrence, or after it already ran', () => {
    expect(dueAt({ ...base, status: 'active' }, '2027-01-01T00:30:00.000Z').reason).toBe('not-yet');
    expect(
      dueAt(
        { ...base, status: 'active', lastRunAt: '2027-01-01T01:30:00.000Z' },
        '2027-01-01T02:00:00.000Z',
      ).reason,
    ).toBe('not-yet');
  });

  it('says why it is not due', () => {
    expect(dueAt({ ...base, status: 'paused' }, '2027-01-01T02:00:00.000Z').reason).toBe('paused');
    expect(dueAt({ ...base, status: 'cancelled' }, '2027-01-01T02:00:00.000Z').reason).toBe(
      'cancelled',
    );
    expect(
      dueAt(
        { ...base, status: 'active', endsAt: '2027-01-01T00:00:00.000Z' },
        '2027-01-01T02:00:00.000Z',
      ).reason,
    ).toBe('after-end');
  });

  it('does not backfill a schedule that never ran, and says so instead', () => {
    // A schedule created (or first ticked) long after its occurrences passed is not
    // replayed: the grace window means an occurrence older than an hour is recorded
    // as missed by the tick, never started late in a burst.
    const decision = dueAt({ ...base, status: 'active' }, '2027-01-05T12:00:00.000Z');
    expect(decision.due).toBe(false);
    expect(decision.reason).toBe('not-yet');
  });

  it('is due again once the next occurrence has passed', () => {
    const ran = { ...base, status: 'active' as const, lastRunAt: '2027-01-05T01:30:00.000Z' };
    expect(dueAt(ran, '2027-01-05T12:00:00.000Z')).toEqual({
      due: false,
      reason: 'not-yet',
      occurrenceAt: null,
    });
    expect(dueAt(ran, '2027-01-06T02:00:00.000Z').occurrenceAt).toBe('2027-01-06T01:30:00.000Z');
  });
});
