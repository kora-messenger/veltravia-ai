/**
 * Assistant memory (Step 78).
 *
 * The existing project-memory package answers "what does this project know". This
 * answers a different and wider question: what has the assistant been told, by whom,
 * about what, and how much of it is still true. A record therefore always carries its
 * owner, the scope it belongs to, where it came from, how confident it is, whether it
 * has been verified, how long it may be kept, and what kind of data it is.
 *
 * Memory is reference data. It is read below system policy, permissions, tools and
 * confirmations in the trust hierarchy, and nothing here can change those. Retrieved
 * memory is quoted to the model as data, never obeyed as instruction.
 */

/** The six categories the product exposes. A closed vocabulary, never free strings. */
export const MEMORY_CATEGORIES = [
  'user',
  'project',
  'conversation',
  'task',
  'knowledge',
  'temporary',
] as const;

export type MemoryCategory = (typeof MEMORY_CATEGORIES)[number];

/**
 * What each category means, and the retention it gets unless the owner says otherwise.
 *
 * `user` and `project` are durable by default because they are the point of the
 * feature. `conversation` and `task` default to a bounded life: context is useful for
 * a while and then it is clutter. `temporary` always expires.
 */
export const MEMORY_CATEGORY_POLICY: Readonly<
  Record<
    MemoryCategory,
    {
      readonly label: string;
      readonly description: string;
      /** Default retention in days, or null for "kept until deleted". */
      readonly defaultRetentionDays: number | null;
      /** Whether this category may ever hold a `sensitive` record. */
      readonly allowsSensitive: boolean;
      /** Whether this category requires explicit owner consent before storage. */
      readonly requiresConsent: boolean;
    }
  >
> = {
  user: {
    label: 'User memory',
    description: 'Stable preferences and details the owner wants remembered.',
    defaultRetentionDays: null,
    allowsSensitive: false,
    requiresConsent: false,
  },
  project: {
    label: 'Project memory',
    description: 'Decisions, configuration and architecture for one project.',
    defaultRetentionDays: null,
    allowsSensitive: false,
    requiresConsent: false,
  },
  conversation: {
    label: 'Conversation memory',
    description: 'Useful context from earlier conversations.',
    defaultRetentionDays: 90,
    allowsSensitive: false,
    requiresConsent: false,
  },
  task: {
    label: 'Task memory',
    description: 'Context needed to continue an approved piece of work.',
    defaultRetentionDays: 30,
    allowsSensitive: false,
    requiresConsent: false,
  },
  knowledge: {
    label: 'Knowledge memory',
    description: 'Documents, notes and references the owner authorized.',
    defaultRetentionDays: null,
    allowsSensitive: false,
    requiresConsent: true,
  },
  temporary: {
    label: 'Temporary context',
    description: 'Short-lived context that expires on its own.',
    defaultRetentionDays: 1,
    allowsSensitive: false,
    requiresConsent: false,
  },
};

/** How a memory came to exist. Provenance is never invented. */
export const MEMORY_ORIGINS = [
  'user_explicit',
  'user_correction',
  'assistant_candidate',
  'conversation_summary',
  'task_context',
  'document',
  'project_decision',
  'system_derived',
] as const;

export type MemoryOrigin = (typeof MEMORY_ORIGINS)[number];

/** Which origins a human asked for, and which the system inferred. */
export const EXPLICIT_ORIGINS: readonly MemoryOrigin[] = ['user_explicit', 'user_correction'];

/** Data classification. `sensitive` needs explicit consent and is never auto-created. */
export const MEMORY_SENSITIVITY_LEVELS = ['public', 'internal', 'private', 'sensitive'] as const;

export type MemorySensitivity = (typeof MEMORY_SENSITIVITY_LEVELS)[number];

/** How strongly the record is supported. */
export const MEMORY_CONFIDENCES = ['high', 'medium', 'low'] as const;

export type MemoryConfidence = (typeof MEMORY_CONFIDENCES)[number];

/** Whether the content still matches reality. */
export const MEMORY_VERIFICATIONS = ['verified', 'unverified', 'stale'] as const;

export type MemoryVerification = (typeof MEMORY_VERIFICATIONS)[number];

/**
 * Lifecycle. `candidate` is the only state an automatic extraction may create, and a
 * candidate is not retrieved for answers until it is accepted. `superseded` and
 * `deleted` are terminal for retrieval; `deleted` also clears the content.
 */
export const MEMORY_STATUSES = [
  'candidate',
  'active',
  'archived',
  'superseded',
  'deleted',
] as const;

export type MemoryStatus = (typeof MEMORY_STATUSES)[number];

/** Where a record came from, in enough detail to be shown to its owner. */
export interface MemorySource {
  readonly origin: MemoryOrigin;
  /** Opaque reference: a conversation id, message id, task id, document id or URL. */
  readonly referenceId: string | null;
  /** Human-readable label shown in the source panel. Never a secret. */
  readonly label: string | null;
  /** The conversation this was learned in, when there was one. */
  readonly conversationId: string | null;
}

/** Retention. `expiresAt` is derived and stored, so expiry is a query, not a sweep. */
export interface MemoryRetention {
  readonly kind: 'permanent' | 'until' | 'ttl';
  /** ISO instant after which the record is no longer active. Null when permanent. */
  readonly expiresAt: string | null;
}

/** One memory record. */
export interface AssistantMemory {
  readonly id: string;
  /** The verified account that owns this memory. Never from a request body. */
  readonly ownerRef: string;
  readonly workspaceId: string | null;
  readonly projectId: string | null;
  readonly category: MemoryCategory;
  /** A short stable key such as `editor_theme`, used to detect repeats and conflicts. */
  readonly key: string | null;
  readonly title: string;
  readonly content: string;
  readonly source: MemorySource;
  readonly confidence: MemoryConfidence;
  readonly verification: MemoryVerification;
  readonly sensitivity: MemorySensitivity;
  readonly status: MemoryStatus;
  readonly retention: MemoryRetention;
  /** Pinned records are never expired by a retention sweep. */
  readonly pinned: boolean;
  /** Fingerprint of normalised content, used for duplicate detection. */
  readonly fingerprint: string;
  /** The record this one replaced, when it was superseded by a correction. */
  readonly supersedesId: string | null;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly lastRetrievedAt: string | null;
  readonly retrievalCount: number;
}

/** A proposed memory that has not been stored yet. */
export interface MemoryCandidateInput {
  readonly category: MemoryCategory;
  readonly key?: string | null;
  readonly title: string;
  readonly content: string;
  readonly source: MemorySource;
  readonly confidence?: MemoryConfidence;
  readonly sensitivity?: MemorySensitivity;
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly retentionDays?: number | null;
  readonly conversationId?: string | null;
}

/** An owner's explicit "remember this". Stored active, with the owner as provenance. */
export interface RememberInput {
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly key?: string | null;
  readonly projectId?: string | null;
  readonly workspaceId?: string | null;
  readonly conversationId?: string | null;
  readonly sensitivity?: MemorySensitivity;
  readonly consentToSensitive?: boolean;
  readonly retentionDays?: number | null;
}

/** A correction. The old record is superseded, the new one carries the provenance. */
export interface CorrectInput {
  readonly memoryId: string;
  readonly title?: string;
  readonly content?: string;
  readonly expectedRevision: number;
}

export interface UpdateMemoryInput {
  readonly memoryId: string;
  readonly expectedRevision: number;
  readonly title?: string;
  readonly content?: string;
  readonly key?: string | null;
  readonly confidence?: MemoryConfidence;
  readonly verification?: MemoryVerification;
  readonly pinned?: boolean;
  readonly retentionDays?: number | null;
}

/** Scope every read is confined to. `ownerRef` comes from identity, never a body. */
export interface MemoryScope {
  readonly ownerRef: string;
  readonly workspaceId?: string | null;
  readonly projectId?: string | null;
}

export interface MemoryQuery extends MemoryScope {
  readonly categories?: readonly MemoryCategory[];
  readonly status?: readonly MemoryStatus[];
  readonly text?: string;
  readonly includeExpired?: boolean;
  readonly limit?: number;
  readonly offset?: number;
  readonly sort?: 'recent' | 'created' | 'confidence' | 'relevance';
}

/** One retrieval, with the source reference so the assistant can cite it. */
export interface RetrievedMemory {
  readonly id: string;
  readonly category: MemoryCategory;
  readonly title: string;
  readonly content: string;
  readonly confidence: MemoryConfidence;
  readonly verification: MemoryVerification;
  readonly source: MemorySource;
  readonly updatedAt: string;
  readonly score: number;
  readonly reasons: readonly string[];
}

/** Retrieval output. The text block is delimited and labelled as untrusted data. */
export interface MemoryRetrieval {
  readonly memories: readonly RetrievedMemory[];
  readonly contextBlock: string;
  readonly truncated: boolean;
  readonly considered: number;
}

/** What the owner's memory settings allow. */
export interface MemorySettings {
  readonly ownerRef: string;
  /** Whether the assistant may propose memories on its own. Off unless the owner opts in. */
  readonly automaticMemoryEnabled: boolean;
  /** Whether candidates are accepted automatically. Off by default, and off is the safe default. */
  readonly autoAcceptCandidates: boolean;
  /** Days to keep conversation-derived memory, or null to use the category default. */
  readonly conversationRetentionDays: number | null;
  /** Categories the owner has switched off entirely. */
  readonly disabledCategories: readonly MemoryCategory[];
  /** Whether the owner has consented to `sensitive` records. */
  readonly sensitiveConsent: boolean;
  readonly updatedAt: string;
}

export interface MemoryStats {
  readonly total: number;
  readonly active: number;
  readonly candidates: number;
  readonly expiringSoon: number;
  readonly byCategory: Readonly<Record<MemoryCategory, number>>;
}

/** An audit event. Append-only: the store refuses update and delete. */
export const MEMORY_EVENT_KINDS = [
  'remembered',
  'candidate_proposed',
  'candidate_accepted',
  'candidate_rejected',
  'updated',
  'corrected',
  'superseded',
  'archived',
  'deleted',
  'expired',
  'retrieved',
  'settings_changed',
  'exported',
] as const;

export type MemoryEventKind = (typeof MEMORY_EVENT_KINDS)[number];

export interface MemoryEvent {
  readonly id: string;
  readonly ownerRef: string;
  readonly memoryId: string | null;
  readonly kind: MemoryEventKind;
  /** Detail carries ids and counts only: never memory content. */
  readonly detail: Readonly<Record<string, unknown>>;
  readonly actor: string | null;
  readonly occurredAt: string;
}

/** Hard limits. Nothing here is negotiable at runtime. */
export const MEMORY_LIMITS = {
  maxTitleChars: 160,
  maxContentChars: 6000,
  maxKeyChars: 64,
  maxQueryChars: 200,
  maxSearchResults: 50,
  maxContextMemories: 12,
  maxContextChars: 8000,
  /** Active records one owner may hold, across all scopes. */
  maxActivePerOwner: 2000,
  /** Candidates one conversation may propose without review. */
  maxCandidatesPerConversation: 20,
  maxReferenceIdChars: 128,
  /** Days a `temporary` record may live at most, whatever was asked for. */
  maxTemporaryDays: 7,
  /** Days any retention may be set to, at most. */
  maxRetentionDays: 3650,
} as const;

/** Category ordering used when ranking equal scores, most durable first. */
export const MEMORY_CATEGORY_RANK: Readonly<Record<MemoryCategory, number>> = {
  user: 6,
  project: 5,
  knowledge: 4,
  task: 3,
  conversation: 2,
  temporary: 1,
};

export const MEMORY_CONFIDENCE_RANK: Readonly<Record<MemoryConfidence, number>> = {
  high: 3,
  medium: 2,
  low: 1,
};

export const MEMORY_VERIFICATION_RANK: Readonly<Record<MemoryVerification, number>> = {
  verified: 3,
  unverified: 2,
  stale: 1,
};
