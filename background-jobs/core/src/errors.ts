/**
 * Every refusal this package can produce, as a code.
 *
 * The identity code is deliberately the same string the rest of the product uses:
 * one deployment that cannot prove who is calling should say so once, not once per
 * feature. Nothing here carries a credential or another owner's identifier.
 */
export const BACKGROUND_JOB_ERROR_CODES = [
  'BACKGROUND_JOB_INVALID_REQUEST',
  'BACKGROUND_JOB_ACTOR_UNVERIFIED',
  'WORKFLOW_IDENTITY_UNAVAILABLE',
  'BACKGROUND_JOB_NOT_FOUND',
  'BACKGROUND_JOB_REVISION_CONFLICT',
  'BACKGROUND_JOB_TRANSITION_REFUSED',
  'BACKGROUND_JOB_LIMIT_REACHED',
  'BACKGROUND_JOB_CLAIM_REFUSED',
  'BACKGROUND_JOB_LEASE_LOST',
  'BACKGROUND_JOB_NOT_CANCELLABLE',
  'BACKGROUND_JOB_CANCELLED',
  'BACKGROUND_JOB_APPROVAL_REQUIRED',
  'BACKGROUND_JOB_APPROVAL_REFUSED',
  'BACKGROUND_JOB_APPROVAL_MISMATCH',
  'BACKGROUND_JOB_CREDITS_EXHAUSTED',
  'BACKGROUND_JOB_METERING_UNAVAILABLE',
  'BACKGROUND_JOB_TASK_DISPATCH_UNAVAILABLE',
  'BACKGROUND_JOB_ATTEMPTS_EXHAUSTED',
  'BACKGROUND_JOB_SECRET_REJECTED',
  'BACKGROUND_JOB_PROGRESS_INVALID',
] as const;

export type BackgroundJobErrorCode = (typeof BACKGROUND_JOB_ERROR_CODES)[number];

export class BackgroundJobError extends Error {
  readonly code: BackgroundJobErrorCode;
  readonly detail: Readonly<Record<string, unknown>>;

  constructor(
    code: BackgroundJobErrorCode,
    message: string,
    detail: Readonly<Record<string, unknown>> = {},
  ) {
    super(message);
    this.name = 'BackgroundJobError';
    this.code = code;
    this.detail = detail;
  }

  toJSON(): {
    code: BackgroundJobErrorCode;
    message: string;
    detail: Readonly<Record<string, unknown>>;
  } {
    return { code: this.code, message: this.message, detail: this.detail };
  }
}
