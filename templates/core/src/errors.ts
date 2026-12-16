/**
 * Template errors: one closed set of codes, each with the HTTP status the API
 * answers. A caller never has to guess whether a refusal was their input, their
 * permissions or a conflict - the code says which.
 */

export const TEMPLATE_ERROR_CODES = [
  'TEMPLATE_INVALID_REQUEST',
  'TEMPLATE_NOT_FOUND',
  'TEMPLATE_FORBIDDEN',
  'TEMPLATE_ARCHIVED',
  'TEMPLATE_NOT_PUBLISHED',
  'TEMPLATE_REVISION_CONFLICT',
  'TEMPLATE_SECRET_DETECTED',
  'TEMPLATE_TOO_LARGE',
  'TEMPLATE_MANIFEST_INVALID',
  'TEMPLATE_SOURCE_INELIGIBLE',
  'TEMPLATE_SOURCE_NOT_FOUND',
  'TEMPLATE_SOURCE_EMPTY',
  'TEMPLATE_NAME_TAKEN',
  'TEMPLATE_IDEMPOTENCY_REUSED',
  'TEMPLATE_COPY_FAILED',
  'TEMPLATE_PUBLISH_REFUSED',
] as const;

export type TemplateErrorCode = (typeof TEMPLATE_ERROR_CODES)[number];

const STATUS: Record<TemplateErrorCode, number> = {
  TEMPLATE_INVALID_REQUEST: 400,
  TEMPLATE_NOT_FOUND: 404,
  TEMPLATE_FORBIDDEN: 403,
  TEMPLATE_ARCHIVED: 409,
  TEMPLATE_NOT_PUBLISHED: 409,
  TEMPLATE_REVISION_CONFLICT: 409,
  TEMPLATE_SECRET_DETECTED: 422,
  TEMPLATE_TOO_LARGE: 413,
  TEMPLATE_MANIFEST_INVALID: 422,
  TEMPLATE_SOURCE_INELIGIBLE: 409,
  TEMPLATE_SOURCE_NOT_FOUND: 404,
  TEMPLATE_SOURCE_EMPTY: 409,
  TEMPLATE_NAME_TAKEN: 409,
  TEMPLATE_IDEMPOTENCY_REUSED: 409,
  TEMPLATE_COPY_FAILED: 500,
  TEMPLATE_PUBLISH_REFUSED: 409,
};

export class TemplateError extends Error {
  readonly code: TemplateErrorCode;
  readonly details: Record<string, unknown>;

  constructor(code: TemplateErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'TemplateError';
    this.code = code;
    this.details = details;
  }

  get status(): number {
    return STATUS[this.code];
  }

  toJSON(): Record<string, unknown> {
    return { code: this.code, message: this.message, ...this.details };
  }
}

export function isTemplateError(error: unknown): error is TemplateError {
  return error instanceof TemplateError;
}

export function templateHttpStatus(code: string): number {
  return (STATUS as Record<string, number>)[code] ?? 500;
}
