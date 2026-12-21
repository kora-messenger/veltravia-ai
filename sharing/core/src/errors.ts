/** The refusal vocabulary. Each code maps to one HTTP status in the routes. */
export type SharingErrorCode =
  | 'SHARING_INVALID_REQUEST'
  | 'SHARING_ACTOR_UNVERIFIED'
  | 'SHARING_IDENTITY_UNAVAILABLE'
  | 'SHARING_ACCOUNT_UNKNOWN'
  | 'SHARING_ACCOUNT_NOT_VERIFIED'
  | 'SHARING_SELF_TARGET'
  | 'SHARING_NOT_FOUND'
  | 'SHARING_FORBIDDEN'
  | 'SHARING_OWNER_PROTECTED'
  | 'SHARING_ROLE_INVALID'
  | 'SHARING_ALREADY_MEMBER'
  | 'SHARING_ALREADY_PENDING'
  | 'SHARING_INVITATION_NOT_PENDING'
  | 'SHARING_INVITATION_EXPIRED'
  | 'SHARING_INVITATION_NOT_INVITEE'
  | 'SHARING_INVITATION_NOT_SENDER'
  | 'SHARING_REVISION_CONFLICT'
  | 'SHARING_GROUP_NOT_ACTIVE'
  | 'SHARING_GROUP_LIMIT_REACHED'
  | 'SHARING_APPLICATION_NOT_SHAREABLE'
  | 'SHARING_GRANT_EXISTS';

export class SharingError extends Error {
  readonly code: SharingErrorCode;

  constructor(code: SharingErrorCode, message: string) {
    super(message);
    this.name = 'SharingError';
    this.code = code;
  }

  toJSON(): { code: SharingErrorCode; message: string } {
    return { code: this.code, message: this.message };
  }
}
