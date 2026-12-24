/**
 * The memory policy (Step 78).
 *
 * The tests that matter here are the refusals: a credential is not stored, sensitive
 * content needs consent, a statement about right now does not become a permanent
 * preference, retention is bounded, and a caller cannot lower a classification.
 */
import { describe, expect, it } from 'vitest';

import {
  assertSensitiveAllowed,
  automaticMemoryAllowed,
  classify,
  fingerprintOf,
  isExpired,
  prepareCandidate,
  resolveRetention,
  screenContent,
} from './policy.js';
import { MemoryError } from './errors.js';
import { MEMORY_LIMITS, type MemorySource } from './types.js';

const NOW = '2026-12-24T12:00:00.000Z';
const source: MemorySource = {
  origin: 'user_explicit',
  referenceId: null,
  label: null,
  conversationId: null,
};

describe('classification', () => {
  it('treats durable wording as a high-confidence preference', () => {
    const result = classify({
      category: 'user',
      title: 'Editor theme',
      content: 'I always want dark mode in the editor.',
    });
    expect(result.category).toBe('user');
    expect(result.confidence).toBe('high');
    expect(result.reasons.join(' ')).toMatch(/durable preference/);
  });

  it('does not turn a statement about right now into a stable preference', () => {
    const result = classify({
      category: 'user',
      title: 'Tired',
      content: 'I am tired right now, so keep this short.',
    });
    expect(result.category).toBe('temporary');
    expect(result.confidence).toBe('low');
    expect(result.reasons.join(' ')).toMatch(/present moment/);
  });

  it('raises, never lowers, a classification the caller disagrees with', () => {
    const result = classify({
      category: 'user',
      title: 'Doctor',
      content: 'My medication changed this week.',
      sensitivity: 'internal',
    });
    expect(result.sensitivity).toBe('sensitive');
    expect(result.reasons.join(' ')).toMatch(/sensitive-data pattern/);
  });

  it('keeps an explicit sensitivity the content does not reveal', () => {
    const result = classify({
      category: 'knowledge',
      title: 'Note',
      content: 'Keep the contract copy with the lawyer.',
      sensitivity: 'sensitive',
    });
    expect(result.sensitivity).toBe('sensitive');
  });
});

describe('content screening', () => {
  it('refuses a credential-shaped value', () => {
    expect(() => screenContent('sk-live-9f8a7b6c5d4e3f2a1b0c9d8e', 'content')).toThrow(MemoryError);
  });

  it('refuses text that contains a credential inside a sentence', () => {
    try {
      screenContent('Use the key sk-ant-api03-abcdef1234567890abcdef for this.', 'content');
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as MemoryError).code).toBe('MEMORY_SECRET_REJECTED');
    }
  });

  it('keeps ordinary technical text', () => {
    const text = 'The API base URL is https://api.example.com and it needs a bearer token.';
    expect(screenContent(text, 'content')).toBe(text);
  });
});

describe('retention', () => {
  it('keeps user and project memory until deleted', () => {
    expect(resolveRetention({ category: 'user', now: NOW })).toEqual({
      kind: 'permanent',
      expiresAt: null,
    });
  });

  it('gives conversation memory a bounded life by default', () => {
    const retention = resolveRetention({ category: 'conversation', now: NOW });
    expect(retention.kind).toBe('ttl');
    expect(retention.expiresAt).toBe('2027-03-24T12:00:00.000Z');
  });

  it('never lets temporary context outlive a week', () => {
    expect(() => resolveRetention({ category: 'temporary', retentionDays: 30, now: NOW })).toThrow(
      MemoryError,
    );
    expect(
      resolveRetention({
        category: 'temporary',
        retentionDays: MEMORY_LIMITS.maxTemporaryDays,
        now: NOW,
      }).expiresAt,
    ).toBe('2026-12-31T12:00:00.000Z');
  });

  it('refuses a retention that is not a positive number', () => {
    expect(() => resolveRetention({ category: 'project', retentionDays: 0, now: NOW })).toThrow(
      MemoryError,
    );
  });

  it('treats a pinned record as permanent', () => {
    expect(resolveRetention({ category: 'temporary', now: NOW, pinned: true })).toEqual({
      kind: 'permanent',
      expiresAt: null,
    });
  });

  it('knows when a record has run out', () => {
    const retention = resolveRetention({ category: 'temporary', retentionDays: 1, now: NOW });
    expect(isExpired({ retention }, '2026-12-25T11:59:00.000Z')).toBe(false);
    expect(isExpired({ retention }, '2026-12-25T12:00:00.000Z')).toBe(true);
    expect(isExpired({ retention: { kind: 'permanent', expiresAt: null } }, NOW)).toBe(false);
  });
});

describe('sensitive consent', () => {
  it('refuses sensitive content without consent', () => {
    expect(() =>
      assertSensitiveAllowed({ category: 'user', sensitivity: 'sensitive', consent: false }),
    ).toThrow(MemoryError);
  });

  it('refuses sensitive content in a category that never holds it', () => {
    try {
      assertSensitiveAllowed({ category: 'user', sensitivity: 'sensitive', consent: true });
      throw new Error('expected a refusal');
    } catch (error) {
      expect((error as MemoryError).code).toBe('MEMORY_SENSITIVE_CONSENT_REQUIRED');
    }
  });
});

describe('duplicate fingerprints', () => {
  it('treats punctuation, case and spacing as the same statement', () => {
    expect(fingerprintOf('Dark mode', 'Use dark mode, please.')).toBe(
      fingerprintOf('dark mode', 'use   dark   mode please'),
    );
  });

  it('treats different statements as different', () => {
    expect(fingerprintOf('Theme', 'dark mode')).not.toBe(fingerprintOf('Theme', 'light mode'));
  });
});

describe('preparing a candidate', () => {
  it('applies classification, retention and a fingerprint together', () => {
    const prepared = prepareCandidate(
      {
        category: 'user',
        title: 'Editor theme',
        content: 'I always want dark mode.',
        source,
        key: 'editor_theme',
      },
      { now: NOW, sensitiveConsent: false },
    );
    expect(prepared.category).toBe('user');
    expect(prepared.confidence).toBe('high');
    expect(prepared.key).toBe('editor_theme');
    expect(prepared.fingerprint).toMatch(/^fp_[0-9a-f]{16}$/);
    expect(prepared.retention.kind).toBe('permanent');
  });

  it('refuses a missing title and an oversized content', () => {
    expect(() =>
      prepareCandidate(
        { category: 'user', title: '  ', content: 'x', source },
        { now: NOW, sensitiveConsent: false },
      ),
    ).toThrow(MemoryError);
    expect(() =>
      prepareCandidate(
        {
          category: 'user',
          title: 't',
          content: 'x'.repeat(MEMORY_LIMITS.maxContentChars + 1),
          source,
        },
        { now: NOW, sensitiveConsent: false },
      ),
    ).toThrow(MemoryError);
  });

  it('refuses a key with characters that would break scoping', () => {
    expect(() =>
      prepareCandidate(
        { category: 'user', title: 't', content: 'c', source, key: 'bad key!' },
        { now: NOW, sensitiveConsent: false },
      ),
    ).toThrow(MemoryError);
  });
});

describe('automatic memory policy', () => {
  it('is off unless the owner switched it on', () => {
    expect(
      automaticMemoryAllowed({ automaticMemoryEnabled: false, disabledCategories: [] }, 'user'),
    ).toBe(false);
    expect(
      automaticMemoryAllowed({ automaticMemoryEnabled: true, disabledCategories: [] }, 'user'),
    ).toBe(true);
  });

  it('respects a category the owner switched off', () => {
    expect(
      automaticMemoryAllowed(
        { automaticMemoryEnabled: true, disabledCategories: ['conversation'] },
        'conversation',
      ),
    ).toBe(false);
  });
});
