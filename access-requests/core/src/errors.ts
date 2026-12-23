/** The refusal vocabulary. Each code maps to one HTTP status in the routes. */
export type AccessRequestErrorCode =
  | 'ACCESS_INVALID_REQUEST'
  | 'ACCESS_ACTOR_UNVERIFIED'
  | 'ACCESS_IDENTITY_UNAVAILABLE'
  | 'ACCESS_ACCOUNT_UNKNOWN'
  | 'ACCESS_ACCOUNT_NOT_VERIFIED'
  | 'ACCESS_ROLE_INVALID'
  | 'ACCESS_SELF_REQUEST'
  | 'ACCESS_ALREADY_MEMBER'
  | 'ACCESS_ALREADY_PENDING'
  | 'ACCESS_NOT_FOUND'
  | 'ACCESS_FORBIDDEN'
  | 'ACCESS_NOT_PENDING'
  | 'ACCESS_EXPIRED'
  | 'ACCESS_REVISION_CONFLICT'
  | 'ACCESS_LINK_NOT_FOUND'
  | 'ACCESS_LINK_EXPIRED'
  | 'ACCESS_LINK_EXISTS'
  | 'ACCESS_APPLICATION_NOT_ELIGIBLE'
  | 'ACCESS_DECISION_ROLE_INVALID'
  | 'ACCESS_OWNER_PROTECTED'
  | 'ACCESS_NOT_APPLICANT'
  | 'ACCESS_DECISION_FAILED';

export class AccessRequestError extends Error {
  readonly code: AccessRequestErrorCode;

  constructor(code: AccessRequestErrorCode, message: string) {
    super(message);
    this.name = 'AccessRequestError';
    this.code = code;
  }

  toJSON(): { code: AccessRequestErrorCode; message: string } {
    return { code: this.code, message: this.message };
  }
}
