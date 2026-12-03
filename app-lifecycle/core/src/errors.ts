/**
 * Typed lifecycle failures.
 *
 * Every failure carries a stable code the API maps to one HTTP status, so a
 * caller can tell "that transition is not allowed" (409) from "that is not your
 * application" (404, indistinguishable from missing on purpose) from "that field
 * is wrong" (400). No message ever contains a secret value.
 */

export const APP_LIFECYCLE_ERROR_CODES = [
  'LIFECYCLE_INVALID_REQUEST',
  'LIFECYCLE_NOT_FOUND',
  'LIFECYCLE_INVALID_TRANSITION',
  'LIFECYCLE_FORBIDDEN_ROLE',
  'LIFECYCLE_REVISION_CONFLICT',
  'LIFECYCLE_SETTINGS_INVALID',
  'LIFECYCLE_SECRET_REJECTED',
  'LIFECYCLE_LIMIT_REACHED',
  'LIFECYCLE_DEPLOYMENT_UNAVAILABLE',
  'LIFECYCLE_DEPLOYMENT_STATE_INVALID',
] as const;

export type AppLifecycleErrorCode = (typeof APP_LIFECYCLE_ERROR_CODES)[number];

export class AppLifecycleError extends Error {
  readonly code: AppLifecycleErrorCode;
  /** Field-level findings, keyed by field name. Never contains a secret value. */
  readonly fields: Readonly<Record<string, string>>;

  constructor(
    code: AppLifecycleErrorCode,
    message: string,
    fields: Readonly<Record<string, string>> = {},
  ) {
    super(message);
    this.name = 'AppLifecycleError';
    this.code = code;
    this.fields = Object.freeze({ ...fields });
  }

  toJSON(): Record<string, unknown> {
    return {
      code: this.code,
      message: this.message,
      ...(Object.keys(this.fields).length > 0 ? { fields: this.fields } : {}),
    };
  }
}

export function isAppLifecycleError(value: unknown): value is AppLifecycleError {
  return value instanceof AppLifecycleError;
}
