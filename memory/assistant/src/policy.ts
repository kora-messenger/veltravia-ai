/**
 * What may become a memory, and what may not (Step 78).
 *
 * Three questions, answered in this order, before anything is stored:
 *
 *  1. Is this allowed to be data at all? Credentials and secret-shaped values are
 *     refused, and `sensitive` content needs explicit consent that the category allows.
 *  2. Is it durable, or is it this afternoon's context? A statement that is obviously
 *     about "right now" becomes temporary or nothing, not a permanent preference.
 *  3. Is it new? A fingerprint of the normalised content catches repeats; a matching
 *     key with different content is a conflict, resolved in favour of the newer
 *     explicit statement with the older one superseded rather than overwritten.
 *
 * Nothing here decides that a memory is true. It decides whether it may be stored, how
 * confident it is, and whether a human has to accept it first.
 */
import { isSecretShaped, scrubMemorySecrets } from '@veltravia/memory-core';

import { invalid, MemoryError } from './errors.js';
import {
  MEMORY_CATEGORY_POLICY,
  MEMORY_LIMITS,
  type MemoryCandidateInput,
  type MemoryCategory,
  type MemoryConfidence,
  type MemoryRetention,
  type MemorySensitivity,
  type MemorySource,
} from './types.js';

/** Phrases that mark a statement as about the present moment rather than a preference. */
const TEMPORARY_MARKERS: readonly RegExp[] = [
  /\b(right now|at the moment|currently|today|tonight|this (morning|afternoon|evening))\b/i,
  /\b(for now|just this once|temporarily|until (I|we) (say|decide))\b/i,
  /\b(this (call|session|chat)|in this conversation)\b/i,
];

/** Phrases that mark a durable preference. They raise confidence, never lower it. */
const DURABLE_MARKERS: readonly RegExp[] = [
  /\b(always|never|from now on|prefer|I (like|want|use)|my (default|preferred|usual))\b/i,
  /\b(remember|keep in mind|note that)\b/i,
];

/** Content shapes that are sensitive by nature and need consent before storage. */
const SENSITIVE_MARKERS: readonly RegExp[] = [
  /\b(diagnos|medication|prescription|therapy|disabilit|pregnan)/i,
  /\b(salary|income|bank account|credit card|debit card|iban|routing number)\b/i,
  /\b(passport|national id|social security|ssn|driver'?s licen[cs]e)\b/i,
  /\b(home address|my address is|where I live)\b/i,
  /\b(religio|ethnic|sexual orientation|political affiliation)\b/i,
];

export interface Classification {
  readonly sensitivity: MemorySensitivity;
  readonly confidence: MemoryConfidence;
  /** The category this content actually belongs to, which may differ from the request. */
  readonly category: MemoryCategory;
  /** Why the classification came out this way, for the record and for the UI. */
  readonly reasons: readonly string[];
}

/**
 * Classify content.
 *
 * A caller may not lower a classification it disagrees with: the higher of the two
 * wins. That is deliberate, because the caller is often the model that just wrote the
 * content and would rather it were not treated as sensitive.
 */
export function classify(input: {
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly sensitivity?: MemorySensitivity;
  readonly confidence?: MemoryConfidence;
}): Classification {
  const text = `${input.title}\n${input.content}`;
  const reasons: string[] = [];
  const asked = input.sensitivity ?? 'internal';
  let sensitivity: MemorySensitivity = asked;

  if (SENSITIVE_MARKERS.some((pattern) => pattern.test(text))) {
    sensitivity = 'sensitive';
    reasons.push('content matches a sensitive-data pattern');
  } else if (sensitivity === 'sensitive') {
    reasons.push('caller classified the content as sensitive');
  }

  const temporary = TEMPORARY_MARKERS.some((pattern) => pattern.test(text));
  const durable = DURABLE_MARKERS.some((pattern) => pattern.test(text));
  let category = input.category;
  if (temporary && input.category === 'user') {
    // A statement about right now is not a stable preference, however it was labelled.
    category = 'temporary';
    reasons.push('wording is about the present moment, so it is not a stable preference');
  }
  if (temporary) reasons.push('wording marks this as short-lived');
  if (durable) reasons.push('wording marks this as a durable preference');

  const askedConfidence = input.confidence;
  let confidence: MemoryConfidence;
  if (askedConfidence !== undefined) {
    confidence = askedConfidence;
  } else if (durable) {
    confidence = 'high';
  } else if (temporary) {
    confidence = 'low';
  } else {
    confidence = 'medium';
  }

  return { sensitivity, confidence, category, reasons };
}

/** Refuse credential-shaped content, and scrub anything that looks like one. */
export function screenContent(text: string, field: string): string {
  if (isSecretShaped(text)) {
    throw new MemoryError(
      'MEMORY_SECRET_REJECTED',
      `The ${field} looks like a credential, so it was not stored.`,
    );
  }
  const scrubbed = scrubMemorySecrets(text);
  if (scrubbed !== text) {
    throw new MemoryError(
      'MEMORY_SECRET_REJECTED',
      `The ${field} contains something that looks like a credential, so it was not stored.`,
    );
  }
  return text;
}

export function requireCategory(value: unknown): MemoryCategory {
  if (typeof value !== 'string' || !(value in MEMORY_CATEGORY_POLICY)) {
    throw invalid(
      `Unknown memory category. Use one of: ${Object.keys(MEMORY_CATEGORY_POLICY).join(', ')}.`,
    );
  }
  return value as MemoryCategory;
}

export function requireText(value: unknown, field: string, maxChars: number): string {
  if (typeof value !== 'string') throw invalid(`A memory needs a ${field}.`);
  const trimmed = value.trim();
  if (trimmed === '') throw invalid(`A memory needs a ${field}.`);
  if (trimmed.length > maxChars) {
    throw invalid(`The ${field} may not exceed ${maxChars} characters.`);
  }
  return screenContent(trimmed, field);
}

export function optionalKey(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw invalid('A memory key must be text.');
  const trimmed = value.trim().toLowerCase();
  if (trimmed === '') return null;
  if (trimmed.length > MEMORY_LIMITS.maxKeyChars) {
    throw invalid(`A memory key may not exceed ${MEMORY_LIMITS.maxKeyChars} characters.`);
  }
  if (!/^[a-z][a-z0-9_.-]*$/.test(trimmed)) {
    throw invalid('A memory key may use letters, digits, dots, dashes and underscores.');
  }
  return trimmed;
}

export function requireSource(value: unknown): MemorySource {
  if (typeof value !== 'object' || value === null) throw invalid('A memory needs a source.');
  const raw = value as Record<string, unknown>;
  const origin = raw['origin'];
  if (typeof origin !== 'string') throw invalid('A memory source needs an origin.');
  const referenceId = raw['referenceId'];
  const label = raw['label'];
  const conversationId = raw['conversationId'];
  if (typeof referenceId === 'string' && referenceId.length > MEMORY_LIMITS.maxReferenceIdChars) {
    throw invalid('The source reference is too long.');
  }
  return {
    origin: origin as MemorySource['origin'],
    referenceId: typeof referenceId === 'string' && referenceId !== '' ? referenceId : null,
    label: typeof label === 'string' && label !== '' ? label.slice(0, 200) : null,
    conversationId:
      typeof conversationId === 'string' && conversationId !== '' ? conversationId : null,
  };
}

/**
 * Retention, computed once at write time so expiry is a query rather than a sweep.
 *
 * `temporary` may never outlive a week, whatever was asked for, and a retention the
 * category does not allow is refused rather than silently shortened.
 */
export function resolveRetention(input: {
  readonly category: MemoryCategory;
  readonly retentionDays?: number | null;
  readonly now: string;
  readonly pinned?: boolean;
}): MemoryRetention {
  if (input.pinned === true) return { kind: 'permanent', expiresAt: null };
  const asked = input.retentionDays;
  const ceiling =
    input.category === 'temporary'
      ? MEMORY_LIMITS.maxTemporaryDays
      : MEMORY_LIMITS.maxRetentionDays;
  if (asked !== undefined && asked !== null) {
    if (typeof asked !== 'number' || !Number.isFinite(asked) || asked <= 0) {
      throw new MemoryError(
        'MEMORY_RETENTION_INVALID',
        'Retention must be a positive number of days.',
      );
    }
    if (asked > ceiling) {
      throw new MemoryError(
        'MEMORY_RETENTION_INVALID',
        `A ${input.category} memory may be kept for at most ${ceiling} days.`,
      );
    }
    return {
      kind: 'until',
      expiresAt: new Date(Date.parse(input.now) + asked * 86_400_000).toISOString(),
    };
  }
  const fallback = MEMORY_CATEGORY_POLICY[input.category].defaultRetentionDays;
  if (fallback === null) return { kind: 'permanent', expiresAt: null };
  return {
    kind: 'ttl',
    expiresAt: new Date(Date.parse(input.now) + fallback * 86_400_000).toISOString(),
  };
}

/** Consent gate for `sensitive` content. Explicit, per category, never implied. */
export function assertSensitiveAllowed(input: {
  readonly category: MemoryCategory;
  readonly sensitivity: MemorySensitivity;
  readonly consent: boolean;
}): void {
  if (input.sensitivity !== 'sensitive') return;
  if (!MEMORY_CATEGORY_POLICY[input.category].allowsSensitive) {
    throw new MemoryError(
      'MEMORY_SENSITIVE_CONSENT_REQUIRED',
      `A ${input.category} memory may not hold sensitive information.`,
    );
  }
  if (!input.consent) {
    throw new MemoryError(
      'MEMORY_SENSITIVE_CONSENT_REQUIRED',
      'Storing sensitive information needs your explicit consent first.',
    );
  }
}

/**
 * The duplicate/conflict fingerprint.
 *
 * Normalisation is deliberately aggressive: case, punctuation, surrounding whitespace
 * and repeated spaces all collapse, so "Dark mode, please." and "dark mode please" are
 * the same statement. The fingerprint never leaves the server.
 */
export function fingerprintOf(title: string, content: string): string {
  const normalise = (value: string): string =>
    value
      .toLowerCase()
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^\p{L}\p{N}\s]/gu, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  const normalised = `${normalise(title)}|${normalise(content)}`;
  return `fp_${hash(normalised)}`;
}

/** FNV-1a over 32 bits, twice with different seeds, hex-joined. Not a security hash. */
function hash(value: string): string {
  const run = (seed: number): string => {
    let h = seed;
    for (let index = 0; index < value.length; index += 1) {
      h ^= value.charCodeAt(index);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h.toString(16).padStart(8, '0');
  };
  return `${run(0x811c9dc5)}${run(0x9e3779b9)}`;
}

/** How a candidate becomes a storable record, with every rule applied in one place. */
export interface PreparedMemory {
  readonly category: MemoryCategory;
  readonly key: string | null;
  readonly title: string;
  readonly content: string;
  readonly source: MemorySource;
  readonly confidence: MemoryConfidence;
  readonly sensitivity: MemorySensitivity;
  readonly fingerprint: string;
  readonly retention: MemoryRetention;
  readonly reasons: readonly string[];
}

export function prepareCandidate(
  input: MemoryCandidateInput,
  context: { readonly now: string; readonly sensitiveConsent: boolean },
): PreparedMemory {
  const category = requireCategory(input.category);
  const title = requireText(input.title, 'title', MEMORY_LIMITS.maxTitleChars);
  const content = requireText(input.content, 'content', MEMORY_LIMITS.maxContentChars);
  const source = requireSource(input.source);
  const key = optionalKey(input.key ?? null);
  const classified = classify({
    category,
    title,
    content,
    ...(input.sensitivity === undefined ? {} : { sensitivity: input.sensitivity }),
    ...(input.confidence === undefined ? {} : { confidence: input.confidence }),
  });
  assertSensitiveAllowed({
    category: classified.category,
    sensitivity: classified.sensitivity,
    consent: context.sensitiveConsent,
  });
  return {
    category: classified.category,
    key,
    title,
    content,
    source,
    confidence: classified.confidence,
    sensitivity: classified.sensitivity,
    fingerprint: fingerprintOf(title, content),
    retention: resolveRetention({
      category: classified.category,
      ...(input.retentionDays === undefined ? {} : { retentionDays: input.retentionDays }),
      now: context.now,
    }),
    reasons: classified.reasons,
  };
}

/** Whether an automatic extraction is allowed to run at all for this owner. */
export function automaticMemoryAllowed(
  settings: {
    readonly automaticMemoryEnabled: boolean;
    readonly disabledCategories: readonly MemoryCategory[];
  },
  category: MemoryCategory,
): boolean {
  return settings.automaticMemoryEnabled && !settings.disabledCategories.includes(category);
}

export function isExpired(memory: { readonly retention: MemoryRetention }, now: string): boolean {
  if (memory.retention.expiresAt === null) return false;
  return Date.parse(memory.retention.expiresAt) <= Date.parse(now);
}
