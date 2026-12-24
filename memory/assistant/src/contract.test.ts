/**
 * The service contract (Step 78).
 *
 * A Python engine will call this contract, so what matters is that it is stable,
 * complete, and cannot be used to act as somebody else: no operation takes an owner,
 * unknown fields are refused, and a body naming an owner is refused by name.
 */
import { describe, expect, it } from 'vitest';

import {
  MEMORY_CONTRACT_OPERATIONS,
  MEMORY_CONTRACT_VERSION,
  describeMemoryContract,
  parseContractBody,
} from './contract.js';
import { MEMORY_CATEGORIES, MEMORY_LIMITS } from './types.js';

describe('the contract document', () => {
  it('is versioned and describes every operation once', () => {
    const document = describeMemoryContract();
    expect(document.version).toBe(MEMORY_CONTRACT_VERSION);
    const names = document.operations.map((entry) => entry.operation);
    expect(new Set(names).size).toBe(names.length);
    expect(names).toEqual(
      expect.arrayContaining([
        'memory.remember',
        'memory.retrieve',
        'memory.update',
        'memory.forget',
        'memory.sources',
        'memory.export',
      ]),
    );
  });

  it('names the six categories and the limits a client must respect', () => {
    const document = describeMemoryContract();
    expect(document.categories).toEqual(MEMORY_CATEGORIES);
    expect(document.limits.maxContextMemories).toBe(MEMORY_LIMITS.maxContextMemories);
    expect(document.identity).toMatch(/MEMORY_IDENTITY_UNAVAILABLE/);
  });

  it('never lets an operation accept an owner', () => {
    for (const operation of MEMORY_CONTRACT_OPERATIONS) {
      for (const entry of operation.fields) {
        expect(['ownerRef', 'owner', 'userEmail', 'accountId']).not.toContain(entry.name);
      }
    }
  });
});

describe('validating a request body', () => {
  it('accepts a well-formed remember request', () => {
    const body = parseContractBody('memory.remember', {
      category: 'user',
      title: 'Editor theme',
      content: 'I always want dark mode.',
      key: 'editor_theme',
    });
    expect(body['category']).toBe('user');
  });

  it('refuses a missing required field', () => {
    expect(() => parseContractBody('memory.remember', { category: 'user', title: 't' })).toThrow(
      /needs "content"/,
    );
  });

  it('refuses an unknown field instead of ignoring it', () => {
    expect(() =>
      parseContractBody('memory.remember', {
        category: 'user',
        title: 't',
        content: 'c',
        surprise: true,
      }),
    ).toThrow(/Unknown field "surprise"/);
  });

  it('refuses a body that names an owner', () => {
    expect(() =>
      parseContractBody('memory.remember', {
        ownerRef: 'acct_somebody_else',
        category: 'user',
        title: 't',
        content: 'c',
      }),
    ).toThrow(/resolved from trusted identity/);
  });

  it('refuses a category outside the vocabulary', () => {
    expect(() =>
      parseContractBody('memory.remember', { category: 'secrets', title: 't', content: 'c' }),
    ).toThrow(/must be one of/);
  });

  it('refuses a wrong kind, such as a string where a number belongs', () => {
    expect(() => parseContractBody('memory.update', { expectedRevision: '3', title: 't' })).toThrow(
      /must be a number/,
    );
  });

  it('accepts an empty body for a read operation', () => {
    expect(parseContractBody('memory.stats', undefined)).toEqual({});
    expect(parseContractBody('settings.get', {})).toEqual({});
  });

  it('refuses an unknown operation', () => {
    expect(() => parseContractBody('memory.steal' as never, {})).toThrow(
      /Unknown memory operation/,
    );
  });
});
