/**
 * Every refusal this package can produce, as a code.
 *
 * The codes are the contract: routes map them to statuses, tests assert them, and
 * a screen shows the sentence. None of them carries a credential or another
 * owner's identifier.
 */
export const WORKFLOW_ERROR_CODES = [
  'WORKFLOW_INVALID_REQUEST',
  'WORKFLOW_ACTOR_UNVERIFIED',
  'WORKFLOW_IDENTITY_UNAVAILABLE',
  'WORKFLOW_FORBIDDEN',
  'WORKFLOW_NOT_FOUND',
  'WORKFLOW_REVISION_CONFLICT',
  'WORKFLOW_TRANSITION_REFUSED',
  'WORKFLOW_PROJECT_INELIGIBLE',
  'WORKFLOW_LIMIT_REACHED',
  'WORKFLOW_DEFINITION_INVALID',
  'WORKFLOW_ACTION_UNKNOWN',
  'WORKFLOW_ACTION_UNAVAILABLE',
  'WORKFLOW_ACTION_INPUT_INVALID',
  'WORKFLOW_SECRET_REJECTED',
  'WORKFLOW_NOT_ACTIVE',
  'WORKFLOW_RUN_NOT_FOUND',
  'WORKFLOW_RUN_CONFLICT',
  'WORKFLOW_RUN_NOT_CANCELLABLE',
  'WORKFLOW_RUN_NOT_RETRYABLE',
  'WORKFLOW_RUN_INTERRUPTED',
  'WORKFLOW_IDEMPOTENCY_CONFLICT',
  'WORKFLOW_TASK_DISPATCH_UNAVAILABLE',
  'WORKFLOW_METERING_UNAVAILABLE',
  'WORKFLOW_CREDITS_EXHAUSTED',
  'WORKFLOW_STEP_TIMEOUT',
  'WORKFLOW_RATE_LIMITED',
  'WORKFLOW_VERSION_UNKNOWN',
  'WORKFLOW_VERSION_UNAVAILABLE',
  'WORKFLOW_VERSION_UNCHANGED',
  'WORKFLOW_EVENT_UNKNOWN',
  'WORKFLOW_EVENT_INVALID',
  'WORKFLOW_TRIGGER_NOT_FOUND',
  'WORKFLOW_TRIGGER_DUPLICATE',
  'WORKFLOW_EVENT_DUPLICATE',
  'WORKFLOW_SCHEDULE_INVALID',
  'WORKFLOW_SCHEDULE_NOT_FOUND',
  'WORKFLOW_SCHEDULE_UNAVAILABLE',
  'WORKFLOW_SCHEDULE_CLAIMED',
  'WORKFLOW_SCHEDULE_NOT_DUE',
] as const;

export type WorkflowErrorCode = (typeof WORKFLOW_ERROR_CODES)[number];

export class WorkflowError extends Error {
  readonly code: WorkflowErrorCode;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(
    code: WorkflowErrorCode,
    message: string,
    detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'WorkflowError';
    this.code = code;
    this.detail = detail;
  }

  toJSON(): {
    code: WorkflowErrorCode;
    message: string;
    detail: Readonly<Record<string, unknown>>;
  } {
    return { code: this.code, message: this.message, detail: this.detail };
  }
}
