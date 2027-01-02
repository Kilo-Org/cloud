import { type OAuthErrorCode, type UtsNativeSignInError } from '@kilocode/uts-contracts';

/** Mobile-only error codes that are not part of the shared UTS contracts. */
type MobileUtsLocalErrorCode =
  | 'invalid_response'
  | 'revoke_failed'
  | 'stored_grant_invalid'
  | 'superseded'
  | 'widget_scope_not_consented'
  | 'attestation_unavailable'
  | 'device_attestation_refused'
  | 'authorization_refused'
  | 'request_failed'
  | 'route_not_available'
  | 'resource_not_available'
  | 'widget_signer_unavailable';

export type MobileUtsErrorCode = OAuthErrorCode | UtsNativeSignInError | MobileUtsLocalErrorCode;

export class MobileUtsError extends Error {
  readonly code: MobileUtsErrorCode;

  constructor(code: MobileUtsErrorCode) {
    super('Mobile authorization request was refused');
    this.code = code;
  }
}
