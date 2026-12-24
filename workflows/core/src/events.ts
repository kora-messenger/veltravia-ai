/**
 * Event-based automation (Step 75).
 *
 * A trigger subscribes one workflow to one registered event type. Everything an
 * event can do is decided by two closed lists: the event registry (what may be
 * emitted, and which fields it carries) and the operator table below (what a
 * condition may compare). A trigger cannot name a field that is not in its event's
 * schema, cannot compare with an operator that is not listed, and cannot carry a
 * value that is not a literal. That is what keeps a filter from becoming code.
 *
 * Delivery is idempotent by construction: each delivery has a unique event id, and
 * the run it starts carries `event:<eventId>:<triggerId>` as its Step 72
 * idempotency key. A replayed event therefore cannot start a second run or take a
 * second credit reservation.
 */
import type { ActionField, ActionFieldType } from './actions.js';
import { WorkflowError } from './errors.js';
import { looksLikeSecret } from './redaction.js';
import type { WorkflowDefinition } from './types.js';

export const EVENT_LIMITS = {
  maxEventTypes: 50,
  maxFieldsPerEvent: 20,
  maxConditions: 8,
  maxMappings: 20,
  maxValueLength: 200,
  maxDeliveries: 200,
  maxAttempts: 3,
} as const;

/** A field of an event payload. The same shape an action declares for its input. */
export type EventField = ActionField;

export interface WorkflowEventDescriptor {
  /** Dotted lowercase id, e.g. `workflow.run.completed`. */
  readonly type: string;
  readonly title: string;
  readonly description: string;
  /** The payload this event carries. Anything else in a payload is refused. */
  readonly fields: readonly EventField[];
  /**
   * True when the platform itself emits this event, so it is exercised rather
   * than announced. False means a source must be connected before it can fire.
   */
  readonly emitted: boolean;
}

export type ConditionOperator =
  | 'equals'
  | 'not_equals'
  | 'contains'
  | 'starts_with'
  | 'in'
  | 'exists'
  | 'not_exists'
  | 'greater_than'
  | 'less_than';

export const CONDITION_OPERATORS: readonly ConditionOperator[] = [
  'equals',
  'not_equals',
  'contains',
  'starts_with',
  'in',
  'exists',
  'not_exists',
  'greater_than',
  'less_than',
];

export interface TriggerCondition {
  readonly field: string;
  readonly operator: ConditionOperator;
  /** A literal. `in` uses a comma-separated list. Never an expression. */
  readonly value: string | null;
}

export interface TriggerMapping {
  /** `stepId.inputName` in this workflow's definition. */
  readonly target: string;
  /** A field name from the event's payload. */
  readonly source: string;
}

export type TriggerStatus = 'active' | 'paused';

export interface WorkflowTrigger {
  readonly id: string;
  readonly workflowId: string;
  readonly ownerRef: string;
  readonly projectId: string;
  readonly eventType: string;
  readonly conditions: readonly TriggerCondition[];
  readonly mapping: readonly TriggerMapping[];
  readonly status: TriggerStatus;
  readonly revision: number;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly createdBy: string;
}

export type DeliveryStatus = 'started' | 'skipped' | 'rejected' | 'failed';

/** Why a delivery did not start a run. Stable codes, never free text alone. */
export type DeliveryReason =
  | 'started'
  | 'no_condition_met'
  | 'unknown_event_type'
  | 'payload_invalid'
  | 'trigger_paused'
  | 'workflow_not_active'
  | 'duplicate_delivery'
  | 'run_refused'
  | 'mapping_failed';

export interface EventDelivery {
  readonly id: string;
  readonly triggerId: string;
  readonly workflowId: string;
  readonly ownerRef: string;
  readonly projectId: string;
  /** The event's own id. Unique per trigger, which is what stops a replay. */
  readonly eventId: string;
  readonly eventType: string;
  readonly status: DeliveryStatus;
  readonly reason: DeliveryReason;
  readonly detail: string;
  readonly runId: string | null;
  readonly attempts: number;
  readonly occurredAt: string;
  readonly recordedAt: string;
  /** Redacted copy of what arrived, for the history screen. Never secrets. */
  readonly payload: Readonly<Record<string, string>>;
}

export interface WorkflowTriggerStore {
  create(trigger: WorkflowTrigger): Promise<WorkflowTrigger>;
  get(triggerId: string): Promise<WorkflowTrigger | null>;
  listForWorkflow(workflowId: string): Promise<readonly WorkflowTrigger[]>;
  /** Compare-and-set on revision, like every other record in the engine. */
  update(trigger: WorkflowTrigger, expectedRevision: number): Promise<WorkflowTrigger>;
  remove(triggerId: string): Promise<boolean>;
  /** Active triggers for one event in one project. The matching query. */
  listActive(
    ownerRef: string,
    projectId: string,
    eventType: string,
  ): Promise<readonly WorkflowTrigger[]>;
  recordDelivery(delivery: EventDelivery): Promise<EventDelivery>;
  findDelivery(triggerId: string, eventId: string): Promise<EventDelivery | null>;
  updateDelivery(delivery: EventDelivery): Promise<EventDelivery>;
  listDeliveries(workflowId: string, limit: number): Promise<readonly EventDelivery[]>;
}

export interface WorkflowEventRegistry {
  register(descriptor: WorkflowEventDescriptor): void;
  get(type: string): WorkflowEventDescriptor | null;
  list(): readonly WorkflowEventDescriptor[];
}

const EVENT_TYPE = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9_-]*)+$/;

export function createEventRegistry(
  initial: readonly WorkflowEventDescriptor[] = [],
): WorkflowEventRegistry {
  const descriptors = new Map<string, WorkflowEventDescriptor>();

  function register(descriptor: WorkflowEventDescriptor): void {
    if (!EVENT_TYPE.test(descriptor.type) || descriptor.type.length > 48) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        `"${descriptor.type}" is not a usable event type: lowercase words joined by dots.`,
      );
    }
    if (descriptors.has(descriptor.type)) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        `The event ${descriptor.type} is already registered.`,
      );
    }
    if (descriptors.size >= EVENT_LIMITS.maxEventTypes) {
      throw new WorkflowError('WORKFLOW_LIMIT_REACHED', 'The event registry is full.');
    }
    if (descriptor.fields.length > EVENT_LIMITS.maxFieldsPerEvent) {
      throw new WorkflowError(
        'WORKFLOW_INVALID_REQUEST',
        `${descriptor.type} declares too many fields.`,
      );
    }
    descriptors.set(descriptor.type, descriptor);
  }

  for (const descriptor of initial) register(descriptor);

  return {
    register,
    get: (type) => descriptors.get(type) ?? null,
    list: () => [...descriptors.values()],
  };
}

/**
 * The two events this build actually emits.
 *
 * Both are produced by the Step 72 engine when a run reaches a terminal state, so
 * an event-triggered workflow is exercised end to end rather than announced. No
 * other source exists yet: a project, file or deployment event would need an
 * emitter at the place that change happens, and inventing one here would be a
 * catalogue entry that can never fire.
 */
export const BUILTIN_EVENT_TYPES: readonly WorkflowEventDescriptor[] = [
  {
    type: 'workflow.run.completed',
    title: 'A workflow run completed',
    description: 'Emitted when a run of any workflow in this application finishes successfully.',
    emitted: true,
    fields: [
      { name: 'workflowId', type: 'string', required: true, description: 'The workflow that ran.' },
      { name: 'runId', type: 'string', required: true, description: 'The run that finished.' },
      { name: 'workflowName', type: 'string', required: false, description: 'Its display name.' },
      { name: 'stepCount', type: 'number', required: false, description: 'Steps it ran.' },
    ],
  },
  {
    type: 'workflow.run.failed',
    title: 'A workflow run failed',
    description: 'Emitted when a run of any workflow in this application fails.',
    emitted: true,
    fields: [
      { name: 'workflowId', type: 'string', required: true, description: 'The workflow that ran.' },
      { name: 'runId', type: 'string', required: true, description: 'The run that failed.' },
      { name: 'workflowName', type: 'string', required: false, description: 'Its display name.' },
      { name: 'reason', type: 'string', required: false, description: 'Why it failed, redacted.' },
    ],
  },
];

function fail(message: string, detail: Readonly<Record<string, unknown>> = {}): never {
  throw new WorkflowError('WORKFLOW_INVALID_REQUEST', message, detail);
}

/**
 * Check an incoming payload against its event's declared fields.
 *
 * Unknown fields are refused rather than ignored: a payload carrying something the
 * registry never declared is either a bug at the emitter or an attempt to smuggle
 * data into a workflow, and both deserve an error rather than a silent drop.
 */
export function validateEventPayload(
  descriptor: WorkflowEventDescriptor,
  payload: unknown,
): Readonly<Record<string, string | number | boolean>> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    fail(`A ${descriptor.type} event needs a payload object.`);
  }
  const record = payload as Record<string, unknown>;
  const declared = new Map(descriptor.fields.map((field) => [field.name, field]));
  const clean: Record<string, string | number | boolean> = {};

  for (const [key, value] of Object.entries(record)) {
    const field = declared.get(key);
    if (field === undefined) {
      fail(`A ${descriptor.type} event has no field "${key}".`, { field: key });
    }
    if (value === undefined || value === null) continue;
    const type: ActionFieldType = field.type;
    if (type === 'number') {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        fail(`"${key}" must be a number.`, { field: key });
      }
      clean[key] = value;
      continue;
    }
    if (type === 'boolean') {
      if (typeof value !== 'boolean') fail(`"${key}" must be true or false.`, { field: key });
      clean[key] = value;
      continue;
    }
    if (typeof value !== 'string') fail(`"${key}" must be text.`, { field: key });
    if (value.length > 2000) fail(`"${key}" is too long.`, { field: key });
    if (looksLikeSecret(value)) {
      throw new WorkflowError(
        'WORKFLOW_SECRET_REJECTED',
        `"${key}" looks like a credential. Events never carry secrets.`,
        { field: key },
      );
    }
    clean[key] = value;
  }

  for (const field of descriptor.fields) {
    if (field.required && clean[field.name] === undefined) {
      fail(`A ${descriptor.type} event must carry "${field.name}".`, { field: field.name });
    }
  }
  return clean;
}

function compare(
  operator: ConditionOperator,
  actual: string | number | boolean | undefined,
  expected: string | null,
): boolean {
  switch (operator) {
    case 'exists':
      return actual !== undefined;
    case 'not_exists':
      return actual === undefined;
    case 'equals':
      return actual !== undefined && String(actual) === (expected ?? '');
    case 'not_equals':
      return String(actual ?? '') !== (expected ?? '');
    case 'contains':
      return actual !== undefined && String(actual).includes(expected ?? '');
    case 'starts_with':
      return actual !== undefined && String(actual).startsWith(expected ?? '');
    case 'in':
      return (
        actual !== undefined &&
        (expected ?? '')
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry !== '')
          .includes(String(actual))
      );
    case 'greater_than':
    case 'less_than': {
      const left = Number(actual);
      const right = Number(expected);
      if (!Number.isFinite(left) || !Number.isFinite(right)) return false;
      return operator === 'greater_than' ? left > right : left < right;
    }
    default:
      return false;
  }
}

/** Every condition must hold. An empty list matches, which is the common case. */
export function matchesConditions(
  conditions: readonly TriggerCondition[],
  payload: Readonly<Record<string, string | number | boolean>>,
): boolean {
  return conditions.every((condition) =>
    compare(condition.operator, payload[condition.field], condition.value),
  );
}

/**
 * Turn an event payload into run input.
 *
 * The result is keyed `stepId.field`, which is how Step 72 addresses one step's
 * input, so a mapping cannot invent a step or a field that the definition and its
 * action do not already declare.
 */
export function mapEventInput(
  mapping: readonly TriggerMapping[],
  payload: Readonly<Record<string, string | number | boolean>>,
): Readonly<Record<string, string | number | boolean>> {
  const mapped: Record<string, string | number | boolean> = {};
  for (const entry of mapping) {
    const value = payload[entry.source];
    if (value === undefined) continue;
    mapped[entry.target] = value;
  }
  return mapped;
}

export interface TriggerDraft {
  readonly eventType: string;
  readonly conditions: readonly TriggerCondition[];
  readonly mapping: readonly TriggerMapping[];
}

/**
 * Validate a trigger against its event and its workflow.
 *
 * Called on create and on every edit, and again before a delivery runs, because a
 * workflow can be edited after its trigger was written.
 */
export function validateTriggerDraft(
  draft: unknown,
  events: WorkflowEventRegistry,
  definition: WorkflowDefinition,
): TriggerDraft {
  if (typeof draft !== 'object' || draft === null || Array.isArray(draft)) {
    fail('A trigger needs an event type, conditions and a mapping.');
  }
  const record = draft as Record<string, unknown>;
  const eventType = record['eventType'];
  if (typeof eventType !== 'string') fail('A trigger must name an event type.');
  const descriptor = events.get(eventType);
  if (descriptor === null) {
    throw new WorkflowError('WORKFLOW_EVENT_UNKNOWN', `"${eventType}" is not a registered event.`, {
      eventType,
    });
  }

  const rawConditions = record['conditions'] ?? [];
  if (!Array.isArray(rawConditions)) fail('Conditions must be a list.');
  if (rawConditions.length > EVENT_LIMITS.maxConditions) {
    throw new WorkflowError('WORKFLOW_LIMIT_REACHED', 'A trigger has too many conditions.');
  }
  const fields = new Map(descriptor.fields.map((field) => [field.name, field]));
  const conditions: TriggerCondition[] = rawConditions.map((entry) => {
    if (typeof entry !== 'object' || entry === null) fail('A condition must be an object.');
    const condition = entry as Record<string, unknown>;
    const field = condition['field'];
    const operator = condition['operator'];
    if (typeof field !== 'string' || !fields.has(field)) {
      fail(`"${String(field)}" is not a field of ${descriptor.type}.`, { field: String(field) });
    }
    if (
      typeof operator !== 'string' ||
      !CONDITION_OPERATORS.includes(operator as ConditionOperator)
    ) {
      fail(`"${String(operator)}" is not a supported operator.`, { operator: String(operator) });
    }
    const needsValue = operator !== 'exists' && operator !== 'not_exists';
    const value = condition['value'];
    if (!needsValue) {
      return { field, operator: operator as ConditionOperator, value: null };
    }
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      fail(`The condition on "${field}" needs a value.`, { field });
    }
    const text = String(value);
    if (text.length > EVENT_LIMITS.maxValueLength) {
      fail(`The value for "${field}" is too long.`, { field });
    }
    if (looksLikeSecret(text)) {
      throw new WorkflowError(
        'WORKFLOW_SECRET_REJECTED',
        `The value for "${field}" looks like a credential.`,
        { field },
      );
    }
    return { field, operator: operator as ConditionOperator, value: text };
  });

  const rawMapping = record['mapping'] ?? [];
  if (!Array.isArray(rawMapping)) fail('A mapping must be a list.');
  if (rawMapping.length > EVENT_LIMITS.maxMappings) {
    throw new WorkflowError('WORKFLOW_LIMIT_REACHED', 'A trigger maps too many fields.');
  }
  const steps = new Map(definition.steps.map((step) => [step.id, step]));
  const mapping: TriggerMapping[] = rawMapping.map((entry) => {
    if (typeof entry !== 'object' || entry === null) fail('A mapping entry must be an object.');
    const item = entry as Record<string, unknown>;
    const target = item['target'];
    const source = item['source'];
    if (typeof target !== 'string' || !/^[a-z][a-z0-9_-]*\.[a-zA-Z][a-zA-Z0-9_]*$/.test(target)) {
      fail('A mapping target must look like stepId.field.', { target: String(target) });
    }
    const [stepId, fieldName] = target.split('.') as [string, string];
    if (!steps.has(stepId)) {
      fail(`"${stepId}" is not a step in this workflow.`, { target });
    }
    if (typeof source !== 'string' || !fields.has(source)) {
      fail(`"${String(source)}" is not a field of ${descriptor.type}.`, { source: String(source) });
    }
    if (looksLikeSecret(source)) {
      throw new WorkflowError(
        'WORKFLOW_SECRET_REJECTED',
        'A mapping names a credential-shaped field.',
      );
    }
    return { target: `${stepId}.${fieldName}`, source };
  });

  return { eventType, conditions, mapping };
}

/**
 * What the history screen may show of a payload.
 *
 * Values are copied as text and clipped; anything credential-shaped is replaced
 * rather than shown, so a delivery record can be read without leaking a secret that
 * somehow reached the emitter.
 */
export function redactedEventPayload(
  payload: Readonly<Record<string, string | number | boolean>>,
): Readonly<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(payload)) {
    const text = String(value);
    out[key] = looksLikeSecret(text)
      ? '[redacted]'
      : text.length > EVENT_LIMITS.maxValueLength
        ? `${text.slice(0, EVENT_LIMITS.maxValueLength)}…`
        : text;
  }
  return out;
}
