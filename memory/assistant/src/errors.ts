/** Memory errors. One class, a closed code set, so the API can map them exactly. */
export const MEMORY_ERROR_CODES = [
  'MEMORY_INVALID_REQUEST',
  'MEMORY_IDENTITY_UNAVAILABLE',
  'MEMORY_FORBIDDEN',
  'MEMORY_NOT_FOUND',
  'MEMORY_REVISION_CONFLICT',
  'MEMORY_TRANSITION_REFUSED',
  'MEMORY_LIMIT_REACHED',
  'MEMORY_SENSITIVE_CONSENT_REQUIRED',
  'MEMORY_SECRET_REJECTED',
  'MEMORY_RETENTION_INVALID',
  'MEMORY_SCOPE_REQUIRED',
  'MEMORY_STORAGE_FAILED',
] as const;

export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[number];

export class MemoryError extends Error {
  constructor(
    readonly code: MemoryErrorCode,
    message: string,
    readonly detail?: Readonly<Record<string, unknown>>,
  ) {
    super(message);
    this.name = 'MemoryError';
  }

  toJSON(): { code: MemoryErrorCode; message: string; detail?: Readonly<Record<string, unknown>> } {
    return {
      code: this.code,
      message: this.message,
      ...(this.detail === undefined ? {} : { detail: this.detail }),
    };
  }
}

export function isMemoryError(error: unknown): error is MemoryError {
  return error instanceof MemoryError;
}

export function invalid(message: string): MemoryError {
  return new MemoryError('MEMORY_INVALID_REQUEST', message);
}

export function notFound(): MemoryError {
  return new MemoryError('MEMORY_NOT_FOUND', 'That memory does not exist.');
}

/**
 * The identity refusal, used by every owner-facing operation in this deployment.
 * It is the same refusal Steps 72 to 77 give, deliberately: one closed door, one code.
 */
export function identityUnavailable(reason: string): MemoryError {
  return new MemoryError('MEMORY_IDENTITY_UNAVAILABLE', reason);
}
