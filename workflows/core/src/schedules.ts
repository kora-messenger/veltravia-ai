/**
 * Scheduled tasks (Step 76).
 *
 * A schedule is a rule that says *when* to run a workflow that already exists.
 * It never holds a copy of the workflow, so a schedule cannot run a definition
 * the builder never validated: every firing goes through the same run path as a
 * person pressing Run, and the same version compare-and-set decides which
 * definition that is.
 *
 * Everything here is pure: parsing, validation and the arithmetic that turns a
 * rule plus a timezone into the next instant. Nothing reads a clock or a database,
 * so the daylight-saving behaviour below is decided once, in one place, and can be
 * asserted rather than hoped for.
 */

import { WorkflowError } from './errors.js';

export const SCHEDULE_LIMITS = {
  /** Occurrences one read may return. */
  maxOccurrences: 100,
  /** How far ahead `nextOccurrence` will search before giving up. */
  maxSearchDays: 366,
  /** Attempts per occurrence, including the first. */
  maxAttempts: 3,
  /** A claim older than this is considered abandoned and may be retaken. */
  leaseMs: 5 * 60_000,
  /** How late an occurrence may still start before it counts as missed. */
  missedGraceMs: 60 * 60_000,
  maxNameLength: 80,
} as const;

export type ScheduleStatus = 'active' | 'paused' | 'completed' | 'cancelled';

export type CronField = 'minute' | 'hour' | 'dayOfMonth' | 'month' | 'dayOfWeek';

export interface CronExpression {
  readonly source: string;
  readonly minutes: readonly number[];
  readonly hours: readonly number[];
  readonly daysOfMonth: readonly number[];
  readonly months: readonly number[];
  readonly daysOfWeek: readonly number[];
  /** True when the field was `*`, which changes how day-of-month and day-of-week combine. */
  readonly dayOfMonthWildcard: boolean;
  readonly dayOfWeekWildcard: boolean;
}

export type ScheduleRule =
  | { readonly kind: 'once'; readonly at: string }
  | { readonly kind: 'cron'; readonly expression: string };

/** How a failed occurrence is retried. Bounded, and never unbounded backoff. */
export interface ScheduleRetryPolicy {
  /** Attempts per occurrence, including the first. */
  readonly maxAttempts: number;
  /** Delay before the next attempt; doubled on each further attempt. */
  readonly backoffMs: number;
}

export const DEFAULT_RETRY_POLICY: ScheduleRetryPolicy = { maxAttempts: 3, backoffMs: 60_000 };

/** What a person supplies when they create or edit a schedule. */
export interface ScheduleDraftInput {
  readonly name: string;
  readonly description?: string | null;
  readonly rule: ScheduleRule;
  readonly timeZone: string;
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
  readonly retry?: { readonly maxAttempts?: number; readonly backoffMs?: number };
}

export interface WorkflowSchedule {
  readonly id: string;
  readonly workflowId: string;
  /**
   * The workflow revision this schedule was armed against. A schedule never
   * follows a later edit on its own: a mismatch stops the occurrence and says so.
   */
  readonly workflowRevision: number;
  readonly ownerRef: string;
  readonly projectId: string;
  readonly name: string;
  readonly description: string;
  /** IANA zone, e.g. `Africa/Lagos`. Never an offset: an offset cannot follow DST. */
  readonly timeZone: string;
  readonly rule: ScheduleRule;
  readonly status: ScheduleStatus;
  readonly startsAt: string | null;
  readonly endsAt: string | null;
  readonly revision: number;
  readonly createdBy: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Cached for display only; the scheduler recomputes it when it claims. */
  readonly nextRunAt: string | null;
  readonly lastRunAt: string | null;
  readonly retry: ScheduleRetryPolicy;
  /** The last thing that went wrong, kept for the screen and the next reader. */
  readonly lastError: string | null;
}

const FIELD_RANGES: Readonly<Record<CronField, { readonly min: number; readonly max: number }>> = {
  minute: { min: 0, max: 59 },
  hour: { min: 0, max: 23 },
  dayOfMonth: { min: 1, max: 31 },
  month: { min: 1, max: 12 },
  dayOfWeek: { min: 0, max: 6 },
};

const MONTH_NAMES = [
  'JAN',
  'FEB',
  'MAR',
  'APR',
  'MAY',
  'JUN',
  'JUL',
  'AUG',
  'SEP',
  'OCT',
  'NOV',
  'DEC',
];
const DAY_NAMES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];

function bad(message: string, detail: Readonly<Record<string, unknown>> = {}): never {
  throw new WorkflowError('WORKFLOW_SCHEDULE_INVALID', message, detail);
}

function parseValue(raw: string, field: CronField): number {
  const range = FIELD_RANGES[field];
  const text = raw.trim().toUpperCase();
  if (text.length === 0) bad(`The ${field} field is empty.`);
  const named = MONTH_NAMES.indexOf(text);
  if (named >= 0 && field === 'month') return named + 1;
  const day = DAY_NAMES.indexOf(text);
  if (day >= 0 && field === 'dayOfWeek') return day;
  if (text === '7' && field === 'dayOfWeek') return 0; // Sunday may be 0 or 7.
  if (!/^\d{1,2}$/.test(text)) bad(`"${raw}" is not a number this ${field} field understands.`);
  const value = Number(text);
  if (value < range.min || value > range.max) {
    bad(`The ${field} field must be between ${range.min} and ${range.max}, not ${value}.`);
  }
  return value;
}

function parseField(raw: string, field: CronField): number[] {
  const values = new Set<number>();
  for (const part of raw.split(',')) {
    const [rangePart, stepPart, ...rest] = part.split('/');
    if (rest.length > 0) bad(`"${part}" has more than one "/" in the ${field} field.`);
    let step = 1;
    if (stepPart !== undefined) {
      if (!/^\d{1,2}$/.test(stepPart)) bad(`"${stepPart}" is not a step in the ${field} field.`);
      step = Number(stepPart);
      if (step < 1) bad(`A step in the ${field} field must be at least 1.`);
    }
    let from: number;
    let to: number;
    if (rangePart === '*') {
      from = FIELD_RANGES[field].min;
      to = FIELD_RANGES[field].max;
    } else if (rangePart !== undefined && rangePart.includes('-')) {
      const [left, right, ...extra] = rangePart.split('-');
      if (extra.length > 0) bad(`"${rangePart}" has more than one "-" in the ${field} field.`);
      from = parseValue(left ?? '', field);
      to = parseValue(right ?? '', field);
      if (from > to) bad(`"${rangePart}" runs backwards in the ${field} field.`);
    } else {
      from = parseValue(rangePart ?? '', field);
      // `5/15` means "from 5 to the end of the range, every 15".
      to = stepPart === undefined ? from : FIELD_RANGES[field].max;
    }
    for (let value = from; value <= to; value += step) values.add(value);
  }
  return [...values].sort((left, right) => left - right);
}

/**
 * Parse a five-field cron expression: minute, hour, day of month, month, day of
 * week. No seconds, no `@yearly` macros, no `L`/`W`/`#`: a schedule someone cannot
 * read is a schedule they cannot check.
 */
export function parseCron(expression: string): CronExpression {
  const source = expression.trim();
  if (source.length === 0) bad('A cron expression cannot be empty.');
  if (source.length > 120) bad('That cron expression is too long.');
  const fields = source.split(/\s+/);
  if (fields.length !== 5) {
    bad(
      `A cron expression needs five fields (minute hour day-of-month month day-of-week), not ${fields.length}.`,
      { expression: source },
    );
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const parsed: CronExpression = {
    source,
    minutes: parseField(minute, 'minute'),
    hours: parseField(hour, 'hour'),
    daysOfMonth: parseField(dayOfMonth, 'dayOfMonth'),
    months: parseField(month, 'month'),
    daysOfWeek: parseField(dayOfWeek, 'dayOfWeek'),
    dayOfMonthWildcard: dayOfMonth.trim() === '*',
    dayOfWeekWildcard: dayOfWeek.trim() === '*',
  };
  if (parsed.minutes.length === 0 || parsed.hours.length === 0) {
    bad('That cron expression can never match a time.');
  }
  return parsed;
}

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatterFor(timeZone: string): Intl.DateTimeFormat {
  const existing = formatters.get(timeZone);
  if (existing !== undefined) return existing;
  const created = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hour12: false,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  });
  formatters.set(timeZone, created);
  return created;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (timeZone.trim().length === 0) return false;
  try {
    formatterFor(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface LocalParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
}

function localPartsOf(instantMs: number, timeZone: string): LocalParts {
  const parts = formatterFor(timeZone).formatToParts(new Date(instantMs));
  const value = (type: string): number => {
    const found = parts.find((part) => part.type === type);
    return found === undefined ? 0 : Number(found.value);
  };
  // Intl renders midnight as 24 in some locales; the clock value is still 0.
  const hour = value('hour');
  return {
    year: value('year'),
    month: value('month'),
    day: value('day'),
    hour: hour === 24 ? 0 : hour,
    minute: value('minute'),
    second: value('second'),
  };
}

/** The zone's offset from UTC at one instant, in milliseconds. */
function offsetAt(instantMs: number, timeZone: string): number {
  const parts = localPartsOf(instantMs, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - (instantMs - (instantMs % 1000));
}

export type LocalResolution = 'unique' | 'ambiguous' | 'nonexistent';

export interface ResolvedLocalTime {
  /** The instant to use. For an ambiguous time this is the earlier of the two. */
  readonly instant: string;
  readonly kind: LocalResolution;
}

/**
 * Turn a wall-clock time in a zone into an instant.
 *
 * The two awkward cases are named rather than smoothed over, because a scheduler
 * that guesses is a scheduler that runs things twice or not at all:
 *
 *  - **Nonexistent** (spring forward): the local time does not exist. The caller
 *    skips it; a daily 02:30 schedule simply does not fire that day.
 *  - **Ambiguous** (fall back): the local time happens twice. This picks the
 *    earlier instant, so a daily 01:30 schedule fires once, at the first 01:30.
 */
export function resolveLocalTime(
  wall: {
    readonly year: number;
    readonly month: number;
    readonly day: number;
    readonly hour: number;
    readonly minute: number;
  },
  timeZone: string,
): ResolvedLocalTime | null {
  if (!isValidTimeZone(timeZone)) bad(`"${timeZone}" is not a timezone this build knows.`);
  const asUtc = Date.UTC(wall.year, wall.month - 1, wall.day, wall.hour, wall.minute);
  const candidates = new Set<number>();
  for (const probe of [asUtc - 86_400_000, asUtc, asUtc + 86_400_000]) {
    const offset = offsetAt(probe, timeZone);
    for (const candidate of [
      asUtc - offset,
      asUtc - offset - 3_600_000,
      asUtc - offset + 3_600_000,
    ]) {
      const parts = localPartsOf(candidate, timeZone);
      if (
        parts.year === wall.year &&
        parts.month === wall.month &&
        parts.day === wall.day &&
        parts.hour === wall.hour &&
        parts.minute === wall.minute
      ) {
        candidates.add(candidate);
      }
    }
  }
  if (candidates.size === 0) return null;
  const sorted = [...candidates].sort((left, right) => left - right);
  return {
    instant: new Date(sorted[0] as number).toISOString(),
    kind: sorted.length > 1 ? 'ambiguous' : 'unique',
  };
}

export function parseInstant(value: string, label: string): string {
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) bad(`${label} must be a date and time this build can read.`);
  return new Date(ms).toISOString();
}

function dayMatches(expression: CronExpression, day: LocalParts): boolean {
  if (!expression.months.includes(day.month)) return false;
  const dayOfWeek = new Date(Date.UTC(day.year, day.month - 1, day.day)).getUTCDay();
  const domHit = expression.daysOfMonth.includes(day.day);
  const dowHit = expression.daysOfWeek.includes(dayOfWeek);
  // Standard cron: with both day fields restricted, either matching is enough.
  if (expression.dayOfMonthWildcard && expression.dayOfWeekWildcard) return true;
  if (expression.dayOfMonthWildcard) return dowHit;
  if (expression.dayOfWeekWildcard) return domHit;
  return domHit || dowHit;
}

/**
 * The next instant this schedule should fire, strictly after `afterIso`, or null
 * when it never will again (a spent one-time schedule, or one past its end).
 */
export function nextOccurrence(
  schedule: Pick<WorkflowSchedule, 'rule' | 'timeZone' | 'startsAt' | 'endsAt'>,
  afterIso: string,
): string | null {
  const after = Date.parse(afterIso);
  if (Number.isNaN(after)) bad('The reference time is not a date this build can read.');
  const notBefore =
    schedule.startsAt === null ? after : Math.max(after, Date.parse(schedule.startsAt) - 1);
  const endsAt = schedule.endsAt === null ? null : Date.parse(schedule.endsAt);

  if (schedule.rule.kind === 'once') {
    const at = Date.parse(schedule.rule.at);
    if (Number.isNaN(at) || at <= notBefore) return null;
    if (endsAt !== null && at >= endsAt) return null;
    return new Date(at).toISOString();
  }

  const expression = parseCron(schedule.rule.expression);
  if (!isValidTimeZone(schedule.timeZone)) {
    bad(`"${schedule.timeZone}" is not a timezone this build knows.`);
  }
  const startLocal = localPartsOf(notBefore + 1, schedule.timeZone);
  const day = new Date(Date.UTC(startLocal.year, startLocal.month - 1, startLocal.day));
  for (let step = 0; step < SCHEDULE_LIMITS.maxSearchDays; step += 1) {
    const probe: LocalParts = {
      year: day.getUTCFullYear(),
      month: day.getUTCMonth() + 1,
      day: day.getUTCDate(),
      hour: 0,
      minute: 0,
      second: 0,
    };
    if (dayMatches(expression, probe)) {
      for (const hour of expression.hours) {
        for (const minute of expression.minutes) {
          const resolved = resolveLocalTime({ ...probe, hour, minute }, schedule.timeZone);
          // A local time that does not exist is skipped, never shifted: shifting
          // would run a job at a time the person did not choose.
          if (resolved === null) continue;
          const instant = Date.parse(resolved.instant);
          if (instant <= notBefore) continue;
          if (endsAt !== null && instant >= endsAt) return null;
          return resolved.instant;
        }
      }
    }
    day.setUTCDate(day.getUTCDate() + 1);
  }
  return null;
}

/** The idempotency key for one firing. Two workers claiming one occurrence produce one key. */
export function occurrenceKey(scheduleId: string, occurrenceAt: string): string {
  return `schedule:${scheduleId}:${new Date(Date.parse(occurrenceAt)).toISOString()}`;
}

export interface DueDecision {
  readonly due: boolean;
  readonly reason:
    'ok' | 'paused' | 'cancelled' | 'completed' | 'before-start' | 'after-end' | 'not-yet';
  readonly occurrenceAt: string | null;
}

/** Whether this schedule should fire now, and for which occurrence. */
export function dueAt(
  schedule: Pick<
    WorkflowSchedule,
    'rule' | 'timeZone' | 'startsAt' | 'endsAt' | 'status' | 'lastRunAt'
  >,
  nowIso: string,
): DueDecision {
  if (schedule.status === 'paused') return { due: false, reason: 'paused', occurrenceAt: null };
  if (schedule.status === 'cancelled')
    return { due: false, reason: 'cancelled', occurrenceAt: null };
  if (schedule.status === 'completed')
    return { due: false, reason: 'completed', occurrenceAt: null };
  const now = Date.parse(nowIso);
  if (schedule.startsAt !== null && now < Date.parse(schedule.startsAt)) {
    return { due: false, reason: 'before-start', occurrenceAt: null };
  }
  if (schedule.endsAt !== null && now >= Date.parse(schedule.endsAt)) {
    return { due: false, reason: 'after-end', occurrenceAt: null };
  }
  const after =
    schedule.lastRunAt === null
      ? new Date(now - SCHEDULE_LIMITS.missedGraceMs).toISOString()
      : schedule.lastRunAt;
  const next = nextOccurrence(schedule, after);
  if (next === null) return { due: false, reason: 'completed', occurrenceAt: null };
  if (Date.parse(next) > now) return { due: false, reason: 'not-yet', occurrenceAt: null };
  return { due: true, reason: 'ok', occurrenceAt: next };
}
