/**
 * The refusal contract of the device-auth surfaces: the stable codes and the
 * copy that goes with each one.
 *
 * This module carries no server-only dependency, because the approval page is a
 * client component and must read the same codes the server refuses with. A code
 * never changes meaning; copy is carried separately.
 */
import { AUTH_REFUSAL_CODES } from '@/lib/auth/refusal-codes';
import {
  SIGN_IN_METHOD_CHANGE_REFUSAL_CODES,
  SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES,
} from '@/lib/auth/sign-in-method-change-codes';

export const DEVICE_AUTH_REFUSAL_CODES = {
  /** The body named a `requesting_client` that fails its schema. */
  invalidRequestingClient: 'INVALID_REQUESTING_CLIENT',
  /** The request carried a pending-link secret that matches no live link. */
  pendingLinkExpired: 'PENDING_LINK_EXPIRED',
  /** Too many live pending requests from one address. */
  rateLimited: AUTH_REFUSAL_CODES.rateLimited,
  /** The firewall rate limiter could not answer, so the request was not attempted. */
  rateLimitUnavailable: AUTH_REFUSAL_CODES.rateLimitUnavailable,
  /** The body had content, but it is not the JSON pairing request it claims. */
  invalidRequestBody: 'INVALID_REQUEST_BODY',
  /** The body carried a `pendingLinkToken` that fails its schema. */
  pendingLinkInvalid: 'PENDING_LINK_INVALID',
  /** No request is stored under the code the caller presented. */
  requestNotFound: 'REQUEST_NOT_FOUND',
  /** The request is no longer pending, so it cannot change state again. */
  requestNotPending: 'REQUEST_NOT_PENDING',
  /** The request reached its deadline before the caller acted. */
  requestExpired: 'REQUEST_EXPIRED',
  /** The approving account no longer exists or is blocked. */
  approverUnavailable: 'APPROVER_UNAVAILABLE',
  /** The approval did not confirm the client the request names. */
  clientConfirmationMismatch: 'CLIENT_CONFIRMATION_MISMATCH',
  /** The approval for a request carrying a live pending link chose nothing. */
  pendingLinkChoiceRequired: 'PENDING_LINK_CHOICE_REQUIRED',
  // Adding the pending link is a sign-in method link, so it needs the code
  // emailed for it. These share the sign-in method change codes, so the code
  // dialog reads them the same way as a refusal from Connected accounts.
  /** The approval adds the pending link without a correct emailed code. */
  pendingLinkCodeInvalid: SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeInvalid,
  /** Too many wrong codes for the account. */
  pendingLinkCodeLocked: SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.codeLocked,
  /** The approving browser session has no session id to bind the code to. */
  pendingLinkReauthRequired: SIGN_IN_METHOD_CHANGE_REFUSAL_CODES.sessionReauthRequired,
  /** The requesting client still relies on retired legacy credential issuance. */
  legacyCredentialIssuanceRetired: AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired,
} as const;

export type DeviceAuthRefusalCode =
  (typeof DEVICE_AUTH_REFUSAL_CODES)[keyof typeof DEVICE_AUTH_REFUSAL_CODES];

/** The rate-limit copy, which is also the `RATE_LIMITED` refusal's copy. */
export const DEVICE_AUTH_PENDING_LIMIT_MESSAGE =
  'Too many sign-in attempts from this network. Try again later.';

/**
 * The one copy for each refusal, so a route body and the approval page cannot
 * drift apart. Every string says what happened and what to do next.
 */
const REFUSAL_COPY: Readonly<Record<DeviceAuthRefusalCode, string>> = {
  [DEVICE_AUTH_REFUSAL_CODES.invalidRequestingClient]: 'Invalid requesting client',
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkExpired]:
    'This sign-in link has expired. Start the sign-in again.',
  [DEVICE_AUTH_REFUSAL_CODES.rateLimited]: DEVICE_AUTH_PENDING_LIMIT_MESSAGE,
  [DEVICE_AUTH_REFUSAL_CODES.rateLimitUnavailable]:
    "We couldn't check sign-in requests right now. Try again in a moment.",
  [DEVICE_AUTH_REFUSAL_CODES.invalidRequestBody]:
    'This sign-in request could not be read. Start the sign-in again.',
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkInvalid]:
    'This sign-in link could not be read. Start the sign-in again.',
  [DEVICE_AUTH_REFUSAL_CODES.requestNotFound]:
    'This sign-in request was not found. Start the sign-in again.',
  [DEVICE_AUTH_REFUSAL_CODES.requestNotPending]:
    'This sign-in request can no longer be used. Start the sign-in again.',
  [DEVICE_AUTH_REFUSAL_CODES.requestExpired]:
    'This sign-in request has expired. Start the sign-in again.',
  [DEVICE_AUTH_REFUSAL_CODES.approverUnavailable]: 'This account cannot approve a sign-in.',
  [DEVICE_AUTH_REFUSAL_CODES.clientConfirmationMismatch]:
    'Confirm the app named in this request before approving it.',
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkChoiceRequired]:
    'Choose whether to add the sign-in method before approving.',
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeInvalid]:
    SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES.codeInvalid,
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkCodeLocked]:
    SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES.codeLocked,
  [DEVICE_AUTH_REFUSAL_CODES.pendingLinkReauthRequired]:
    SIGN_IN_METHOD_CHANGE_REFUSAL_MESSAGES.sessionReauthRequired,
  [DEVICE_AUTH_REFUSAL_CODES.legacyCredentialIssuanceRetired]:
    'This version of the Kilo app is no longer supported. Update the app and sign in again.',
};

const copyByCode = new Map<string, string>(Object.entries(REFUSAL_COPY));

/** The copy for a refusal code, or undefined for a code this version does not know. */
export function deviceAuthRefusalCopy(code: string): string | undefined {
  return copyByCode.get(code);
}

/** The copy that travels with a refusal this build produces. */
export function refusalCopyFor(code: DeviceAuthRefusalCode): string {
  return REFUSAL_COPY[code];
}

/**
 * A refusal the approval surfaces report. The `code` is the transport value the
 * routes answer with and the clients match on; the message is the diagnostic a
 * log line or a test reads. The two are carried separately, so rewording the
 * copy a person sees can never change an HTTP status or a client branch.
 */
export class DeviceAuthRefusalError extends Error {
  readonly code: DeviceAuthRefusalCode;
  /** The refused request's row id, when one matched; for the audit row only. */
  readonly requestId: string | undefined;

  constructor(code: DeviceAuthRefusalCode, requestId?: string) {
    // The message names the code rather than repeating presentation text, so a
    // stack trace stays readable without duplicating the copy table.
    super(`Device authorization refused: ${code}`);
    this.name = 'DeviceAuthRefusalError';
    this.code = code;
    this.requestId = requestId;
  }
}
