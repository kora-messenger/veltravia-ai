/**
 * The memory service contract (Step 78).
 *
 * A future Python engine should not reimplement these rules, and it should not need to
 * read TypeScript to call them. This module is the contract in one place: the version,
 * the operations, the fields each one accepts, and a validator that the HTTP layer runs
 * before the service sees a request. A Python client sends the same JSON the web client
 * sends, and gets the same answers.
 *
 * Two properties are deliberate:
 *
 *  - **No owner field anywhere.** The caller is resolved from identity on the server,
 *    so a contract that cannot express "act as someone else" cannot be misused into it.
 *  - **Unknown fields are refused**, not ignored. A caller that thinks it is setting
 *    something the server does not support learns that immediately.
 */
import { invalid } from './errors.js';
import { MEMORY_CATEGORIES, MEMORY_LIMITS, type MemoryCategory } from './types.js';

export const MEMORY_CONTRACT_VERSION = '1.0' as const;

export type MemoryOperation =
  | 'settings.get'
  | 'settings.update'
  | 'memory.remember'
  | 'memory.propose'
  | 'memory.update'
  | 'memory.correct'
  | 'memory.accept'
  | 'memory.reject'
  | 'memory.archive'
  | 'memory.forget'
  | 'memory.forgetScope'
  | 'memory.retrieve'
  | 'memory.search'
  | 'memory.get'
  | 'memory.sources'
  | 'memory.stats'
  | 'memory.history'
  | 'memory.export';

type FieldKind =
  'string' | 'number' | 'boolean' | 'string[]' | 'category' | 'category[]' | 'object';

interface FieldSpec {
  readonly name: string;
  readonly kind: FieldKind;
  readonly required: boolean;
  readonly note: string;
}

export interface OperationSpec {
  readonly operation: MemoryOperation;
  /** HTTP path the TypeScript platform exposes for this operation. */
  readonly path: string;
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly summary: string;
  readonly fields: readonly FieldSpec[];
}

const field = (name: string, kind: FieldKind, required: boolean, note: string): FieldSpec => ({
  name,
  kind,
  required,
  note,
});

export const MEMORY_CONTRACT_OPERATIONS: readonly OperationSpec[] = [
  {
    operation: 'settings.get',
    path: '/api/memory/settings',
    method: 'GET',
    summary: 'The owner’s memory settings, created with safe defaults on first read.',
    fields: [],
  },
  {
    operation: 'settings.update',
    path: '/api/memory/settings',
    method: 'PATCH',
    summary: 'Change automatic memory, retention, consent or disabled categories.',
    fields: [
      field('automaticMemoryEnabled', 'boolean', false, 'Allow the assistant to propose memories.'),
      field('autoAcceptCandidates', 'boolean', false, 'Accept proposals without review.'),
      field('conversationRetentionDays', 'number', false, 'Days to keep conversation memory.'),
      field('disabledCategories', 'category[]', false, 'Categories switched off entirely.'),
      field('sensitiveConsent', 'boolean', false, 'Consent to storing sensitive records.'),
    ],
  },
  {
    operation: 'memory.remember',
    path: '/api/memory',
    method: 'POST',
    summary: 'Store something the owner explicitly asked to remember. Stored active.',
    fields: [
      field('category', 'category', true, 'One of the six categories.'),
      field('title', 'string', true, `Up to ${MEMORY_LIMITS.maxTitleChars} characters.`),
      field('content', 'string', true, `Up to ${MEMORY_LIMITS.maxContentChars} characters.`),
      field('key', 'string', false, 'Stable key for repeat detection and conflicts.'),
      field('projectId', 'string', false, 'Project scope.'),
      field('workspaceId', 'string', false, 'Workspace scope.'),
      field('conversationId', 'string', false, 'Conversation this came from.'),
      field('sensitivity', 'string', false, 'public, internal, private or sensitive.'),
      field('consentToSensitive', 'boolean', false, 'Required for sensitive content.'),
      field('retentionDays', 'number', false, 'Days to keep it.'),
    ],
  },
  {
    operation: 'memory.propose',
    path: '/api/memory/proposals',
    method: 'POST',
    summary: 'Propose a memory from extraction. Stored as a candidate unless auto-accept is on.',
    fields: [
      field('category', 'category', true, 'One of the six categories.'),
      field('title', 'string', true, 'Short label.'),
      field('content', 'string', true, 'The remembered statement.'),
      field('source', 'object', true, 'origin, referenceId, label, conversationId.'),
      field('key', 'string', false, 'Stable key.'),
      field('confidence', 'string', false, 'high, medium or low.'),
      field('projectId', 'string', false, 'Project scope.'),
      field('workspaceId', 'string', false, 'Workspace scope.'),
      field('conversationId', 'string', false, 'Conversation scope.'),
    ],
  },
  {
    operation: 'memory.update',
    path: '/api/memory/:memoryId',
    method: 'PATCH',
    summary: 'Edit a memory in place, with revision protection.',
    fields: [
      field('expectedRevision', 'number', true, 'The revision the caller last saw.'),
      field('title', 'string', false, 'New title.'),
      field('content', 'string', false, 'New content.'),
      field('key', 'string', false, 'New key, or null to clear it.'),
      field('confidence', 'string', false, 'New confidence.'),
      field('verification', 'string', false, 'verified, unverified or stale.'),
      field('pinned', 'boolean', false, 'Pinned records are never expired.'),
      field('retentionDays', 'number', false, 'New retention.'),
    ],
  },
  {
    operation: 'memory.correct',
    path: '/api/memory/:memoryId/correct',
    method: 'POST',
    summary:
      'Correct a memory: the old record is superseded and the correction carries provenance.',
    fields: [
      field('expectedRevision', 'number', true, 'The revision the caller last saw.'),
      field('title', 'string', false, 'Corrected title.'),
      field('content', 'string', false, 'Corrected content.'),
    ],
  },
  {
    operation: 'memory.accept',
    path: '/api/memory/:memoryId/accept',
    method: 'POST',
    summary: 'Accept a proposed memory so it can be retrieved.',
    fields: [field('expectedRevision', 'number', true, 'The revision the caller last saw.')],
  },
  {
    operation: 'memory.reject',
    path: '/api/memory/:memoryId/reject',
    method: 'POST',
    summary: 'Reject a proposed memory. It is archived and never retrieved.',
    fields: [field('expectedRevision', 'number', true, 'The revision the caller last saw.')],
  },
  {
    operation: 'memory.archive',
    path: '/api/memory/:memoryId/archive',
    method: 'POST',
    summary: 'Archive a memory without deleting it.',
    fields: [field('expectedRevision', 'number', true, 'The revision the caller last saw.')],
  },
  {
    operation: 'memory.forget',
    path: '/api/memory/:memoryId',
    method: 'DELETE',
    summary: 'Delete a memory. Content is cleared and a tombstone is kept.',
    fields: [],
  },
  {
    operation: 'memory.forgetScope',
    path: '/api/memory/forget-scope',
    method: 'POST',
    summary: 'Delete every memory in a project, or every conversation-derived memory.',
    fields: [
      field('projectId', 'string', false, 'Project to clear.'),
      field('category', 'category', false, 'Category to clear, such as conversation.'),
    ],
  },
  {
    operation: 'memory.retrieve',
    path: '/api/memory/retrieve',
    method: 'POST',
    summary: 'Retrieve relevant memory for a request, with a delimited context block.',
    fields: [
      field('text', 'string', false, 'The current request, used for relevance.'),
      field('projectId', 'string', false, 'Project scope.'),
      field('workspaceId', 'string', false, 'Workspace scope.'),
      field('categories', 'category[]', false, 'Categories to consider.'),
      field('limit', 'number', false, `At most ${MEMORY_LIMITS.maxContextMemories} records.`),
    ],
  },
  {
    operation: 'memory.search',
    path: '/api/memory/search',
    method: 'GET',
    summary: 'Search stored memory for the management screen.',
    fields: [
      field('text', 'string', false, 'Search text.'),
      field('categories', 'category[]', false, 'Category filter.'),
      field('status', 'string[]', false, 'Status filter.'),
      field('projectId', 'string', false, 'Project filter.'),
      field('limit', 'number', false, `At most ${MEMORY_LIMITS.maxSearchResults}.`),
    ],
  },
  {
    operation: 'memory.get',
    path: '/api/memory/:memoryId',
    method: 'GET',
    summary: 'One memory, including its source.',
    fields: [],
  },
  {
    operation: 'memory.sources',
    path: '/api/memory/:memoryId/sources',
    method: 'GET',
    summary: 'Provenance and version history for one memory.',
    fields: [],
  },
  {
    operation: 'memory.stats',
    path: '/api/memory/stats',
    method: 'GET',
    summary: 'Counts by category, plus how many expire within a week.',
    fields: [],
  },
  {
    operation: 'memory.history',
    path: '/api/memory/history',
    method: 'GET',
    summary: 'The append-only audit, for one memory or for the owner.',
    fields: [field('memoryId', 'string', false, 'Restrict to one memory.')],
  },
  {
    operation: 'memory.export',
    path: '/api/memory/export',
    method: 'GET',
    summary: 'Everything stored, as a versioned JSON document.',
    fields: [],
  },
];

/** The contract as a document a client can be generated from. */
export function describeMemoryContract(): {
  readonly version: typeof MEMORY_CONTRACT_VERSION;
  readonly operations: readonly OperationSpec[];
  readonly categories: typeof MEMORY_CATEGORIES;
  readonly identity: string;
  readonly limits: typeof MEMORY_LIMITS;
} {
  return {
    version: MEMORY_CONTRACT_VERSION,
    operations: MEMORY_CONTRACT_OPERATIONS,
    categories: MEMORY_CATEGORIES,
    identity:
      'No operation accepts an owner. The caller is resolved from trusted identity on the server; without it every operation fails closed with MEMORY_IDENTITY_UNAVAILABLE.',
    limits: MEMORY_LIMITS,
  };
}

/**
 * Validate one operation's body against the contract.
 *
 * Unknown fields are refused, wrong kinds are refused, and `ownerRef`, `owner` or
 * `userEmail` are refused by name so an attempt to set identity is visible rather than
 * silently dropped.
 */
export function parseContractBody(
  operation: MemoryOperation,
  raw: unknown,
): Record<string, unknown> {
  const spec = MEMORY_CONTRACT_OPERATIONS.find((entry) => entry.operation === operation);
  if (spec === undefined) throw invalid(`Unknown memory operation: ${operation}.`);
  const body = typeof raw === 'object' && raw !== null ? (raw as Record<string, unknown>) : {};
  for (const forbidden of ['ownerRef', 'owner', 'userEmail', 'accountId']) {
    if (forbidden in body) {
      throw invalid(
        'The caller is resolved from trusted identity, so a request may not name an owner.',
      );
    }
  }
  const allowed = new Map(spec.fields.map((entry) => [entry.name, entry]));
  for (const key of Object.keys(body)) {
    if (!allowed.has(key)) {
      throw invalid(
        `Unknown field "${key}" for ${operation}. Accepted fields: ${spec.fields.map((entry) => entry.name).join(', ') || 'none'}.`,
      );
    }
  }
  for (const entry of spec.fields) {
    const value = body[entry.name];
    if (value === undefined || value === null) {
      if (entry.required) throw invalid(`${operation} needs "${entry.name}".`);
      continue;
    }
    switch (entry.kind) {
      case 'string':
        if (typeof value !== 'string') throw invalid(`"${entry.name}" must be text.`);
        break;
      case 'number':
        if (typeof value !== 'number' || !Number.isFinite(value)) {
          throw invalid(`"${entry.name}" must be a number.`);
        }
        break;
      case 'boolean':
        if (typeof value !== 'boolean') throw invalid(`"${entry.name}" must be true or false.`);
        break;
      case 'string[]':
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
          throw invalid(`"${entry.name}" must be a list of strings.`);
        }
        break;
      case 'category':
        if (
          typeof value !== 'string' ||
          !(MEMORY_CATEGORIES as readonly string[]).includes(value)
        ) {
          throw invalid(`"${entry.name}" must be one of: ${MEMORY_CATEGORIES.join(', ')}.`);
        }
        break;
      case 'category[]':
        if (
          !Array.isArray(value) ||
          value.some(
            (item) =>
              typeof item !== 'string' || !(MEMORY_CATEGORIES as readonly string[]).includes(item),
          )
        ) {
          throw invalid(`"${entry.name}" must be a list of categories.`);
        }
        break;
      case 'object':
        if (typeof value !== 'object' || value === null || Array.isArray(value)) {
          throw invalid(`"${entry.name}" must be an object.`);
        }
        break;
    }
  }
  return body;
}

/** Typed accessors, so a caller does not sprinkle casts through its own code. */
export const contractValue = {
  category(body: Record<string, unknown>, name: string): MemoryCategory | undefined {
    const value = body[name];
    return typeof value === 'string' ? (value as MemoryCategory) : undefined;
  },
  string(body: Record<string, unknown>, name: string): string | undefined {
    const value = body[name];
    return typeof value === 'string' ? value : undefined;
  },
  number(body: Record<string, unknown>, name: string): number | undefined {
    const value = body[name];
    return typeof value === 'number' ? value : undefined;
  },
  boolean(body: Record<string, unknown>, name: string): boolean | undefined {
    const value = body[name];
    return typeof value === 'boolean' ? value : undefined;
  },
};
