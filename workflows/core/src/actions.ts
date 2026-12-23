/**
 * The controlled action registry.
 *
 * A workflow step names an action id. It can never name a shell command, a URL, a
 * script or a model prompt: if no handler is registered under that id in this
 * process, the step is refused. That single rule is what keeps a saved definition
 * from becoming an execution primitive for whoever can write one.
 *
 * Each action declares:
 *
 *  - its **fields**, so input is validated against a closed schema before it runs;
 *  - the **permissions** it needs, so a caller can see what a definition would do;
 *  - whether it is **chargeable**, so the credit seam knows what to reserve;
 *  - whether it is **available here**, so a screen never offers an action this
 *    deployment cannot actually perform.
 */
import { WorkflowError } from './errors.js';
import { looksLikeSecret } from './redaction.js';
import type { WorkflowInputValue } from './types.js';

export const ACTION_LIMITS = {
  maxFields: 10,
  maxStringLength: 500,
  maxIdLength: 48,
  maxActions: 100,
} as const;

export type ActionFieldType = 'string' | 'number' | 'boolean';

export interface ActionField {
  readonly name: string;
  readonly type: ActionFieldType;
  readonly required: boolean;
  readonly description: string;
  /** Strings only. */
  readonly maxLength?: number;
  /** Numbers only. */
  readonly min?: number;
  readonly max?: number;
}

export interface WorkflowActionDescriptor {
  readonly id: string;
  readonly title: string;
  readonly description: string;
  /** Named permissions, e.g. `project:read`. Shown, never guessed at run time. */
  readonly permissions: readonly string[];
  readonly fields: readonly ActionField[];
  /** True when running this action costs credits through the metering seam. */
  readonly chargeable: boolean;
  readonly available: boolean;
  readonly unavailableReason: string | null;
}

export interface WorkflowActionContext {
  readonly ownerRef: string;
  readonly projectId: string;
  readonly workspaceId: string | null;
  readonly workflowId: string;
  readonly runId: string;
  readonly stepId: string;
  readonly input: Readonly<Record<string, WorkflowInputValue>>;
  /** Aborted when the step exceeds its budget or the run is cancelled. */
  readonly signal: AbortSignal;
}

export interface WorkflowActionHandler {
  readonly descriptor: WorkflowActionDescriptor;
  run(context: WorkflowActionContext): Promise<unknown>;
}

const ACTION_ID = /^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/;
const FIELD_NAME = /^[a-zA-Z][a-zA-Z0-9_]{0,31}$/;

export interface WorkflowActionRegistry {
  register(handler: WorkflowActionHandler): void;
  get(actionId: string): WorkflowActionHandler | null;
  descriptors(): readonly WorkflowActionDescriptor[];
  /** Validated, normalised input. Throws rather than coercing silently. */
  validateInput(actionId: string, input: unknown): Readonly<Record<string, WorkflowInputValue>>;
}

function invalid(actionId: string, message: string): never {
  throw new WorkflowError('WORKFLOW_ACTION_INPUT_INVALID', message, { action: actionId });
}

/** Input is a flat, closed map of primitives. Nothing nested, nothing free-form. */
export function validateActionInput(
  descriptor: WorkflowActionDescriptor,
  input: unknown,
): Readonly<Record<string, WorkflowInputValue>> {
  const source = input ?? {};
  if (typeof source !== 'object' || source === null || Array.isArray(source)) {
    invalid(descriptor.id, `Input for ${descriptor.id} must be an object of named fields.`);
  }
  const record = source as Record<string, unknown>;
  const declared = new Map(descriptor.fields.map((field) => [field.name, field]));

  for (const key of Object.keys(record)) {
    if (!declared.has(key)) {
      invalid(descriptor.id, `${descriptor.id} does not accept a field named "${key}".`);
    }
  }

  const normalised: Record<string, WorkflowInputValue> = {};
  for (const field of descriptor.fields) {
    const value = record[field.name];
    if (value === undefined || value === null) {
      if (field.required) {
        invalid(descriptor.id, `${descriptor.id} needs "${field.name}".`);
      }
      continue;
    }
    if (field.type === 'string') {
      if (typeof value !== 'string') {
        invalid(descriptor.id, `"${field.name}" must be text.`);
      }
      const limit = Math.min(
        field.maxLength ?? ACTION_LIMITS.maxStringLength,
        ACTION_LIMITS.maxStringLength,
      );
      if (value.length > limit) {
        invalid(descriptor.id, `"${field.name}" must be at most ${limit} characters.`);
      }
      if (looksLikeSecret(value)) {
        throw new WorkflowError(
          'WORKFLOW_SECRET_REJECTED',
          `"${field.name}" looks like it contains a credential. Workflow inputs never store secrets.`,
          { action: descriptor.id, field: field.name },
        );
      }
      normalised[field.name] = value;
      continue;
    }
    if (field.type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        invalid(descriptor.id, `"${field.name}" must be a number.`);
      }
      if (field.min !== undefined && value < field.min) {
        invalid(descriptor.id, `"${field.name}" must be at least ${field.min}.`);
      }
      if (field.max !== undefined && value > field.max) {
        invalid(descriptor.id, `"${field.name}" must be at most ${field.max}.`);
      }
      normalised[field.name] = value;
      continue;
    }
    if (typeof value !== 'boolean') {
      invalid(descriptor.id, `"${field.name}" must be true or false.`);
    }
    normalised[field.name] = value;
  }
  return normalised;
}

export function createActionRegistry(
  initial: readonly WorkflowActionHandler[] = [],
): WorkflowActionRegistry {
  const handlers = new Map<string, WorkflowActionHandler>();

  function register(handler: WorkflowActionHandler): void {
    const id = handler.descriptor.id;
    if (id.length > ACTION_LIMITS.maxIdLength || !ACTION_ID.test(id)) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        `"${id}" is not a usable action id: lowercase words joined by dots, dashes or underscores.`,
      );
    }
    if (handlers.has(id)) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        `The action ${id} is already registered.`,
      );
    }
    if (handlers.size >= ACTION_LIMITS.maxActions) {
      throw new WorkflowError('WORKFLOW_LIMIT_REACHED', 'The action registry is full.');
    }
    const seen = new Set<string>();
    for (const field of handler.descriptor.fields) {
      if (!FIELD_NAME.test(field.name)) {
        throw new WorkflowError(
          'WORKFLOW_INVALID_REQUEST',
          `"${field.name}" is not a usable field name for ${id}.`,
        );
      }
      if (seen.has(field.name)) {
        throw new WorkflowError(
          'WORKFLOW_INVALID_REQUEST',
          `${id} declares "${field.name}" twice.`,
        );
      }
      seen.add(field.name);
    }
    handlers.set(id, handler);
  }

  for (const handler of initial) register(handler);

  return {
    register,
    get: (actionId) => handlers.get(actionId) ?? null,
    descriptors: () =>
      [...handlers.values()]
        .map((handler) => handler.descriptor)
        .sort((left, right) => left.id.localeCompare(right.id)),
    validateInput: (actionId, input) => {
      const handler = handlers.get(actionId);
      if (handler === undefined) {
        throw new WorkflowError(
          'WORKFLOW_ACTION_UNKNOWN',
          `No action named ${actionId} is registered.`,
          {
            action: actionId,
          },
        );
      }
      return validateActionInput(handler.descriptor, input);
    },
  };
}
