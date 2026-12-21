import type { AppMetadataErrorCode } from './types.js';

/**
 * One error type for the whole feature.
 *
 * The message is safe to show a person: it names the field and the rule, never
 * the value they typed. A rejected description that is echoed back is a way to
 * get arbitrary text into a response body and into a log.
 */
export class AppMetadataError extends Error {
  readonly code: AppMetadataErrorCode;
  readonly field?: string;

  constructor(code: AppMetadataErrorCode, message: string, field?: string) {
    super(message);
    this.name = 'AppMetadataError';
    this.code = code;
    if (field !== undefined) this.field = field;
  }

  toJSON(): { code: AppMetadataErrorCode; message: string; field?: string } {
    return {
      code: this.code,
      message: this.message,
      ...(this.field !== undefined ? { field: this.field } : {}),
    };
  }
}

export function invalidField(field: string, message: string): AppMetadataError {
  return new AppMetadataError('METADATA_FIELD_INVALID', message, field);
}

export function unsafeContent(field: string, message: string): AppMetadataError {
  return new AppMetadataError('METADATA_UNSAFE_CONTENT', message, field);
}

export function limitExceeded(field: string, message: string): AppMetadataError {
  return new AppMetadataError('METADATA_LIMIT_EXCEEDED', message, field);
}
