import * as z from 'zod';

import {
  ADMISSION_REQUIRED,
  PASSKEY_MANAGEMENT_ERROR_CODES,
  type PasskeyManagementOperation,
} from '@kilocode/app-shared/auth';

import { buildAuthHeaders } from '@/lib/auth/auth-header';
import { postAuth } from '@/lib/auth/auth-fetch';
import { ADMISSION_RECOVERY_FAILED } from '@/lib/auth/auth-error-messages';
import { parseEmailCodeResponse } from '@/lib/auth/native-auth-contract';
import { resolveAdmission } from '@/lib/auth/resolve-admission';
import { kiloApiAccessToken } from '@/lib/auth/uts-api';
import { ACCOUNT_SECURITY_WRITE_SCOPE } from '@/lib/auth/uts-config';
import { PASSKEY_APPROVAL_PATH, PASSKEY_ROUTES } from '@/lib/auth/passkey-routes';
import { WEB_BASE_URL } from '@/lib/config';
import { isSameOriginPathUrl } from '@/lib/url-authority';

/**
 * What a management authorization is minted for. The server binds each
 * authorization to one operation, so an enrollment proof can never rename or
 * remove a credential, and the reverse.
 */
export type { PasskeyManagementOperation };

const authorizationSchema = z.object({
  authorization: z.string().min(1),
  expiresIn: z.number().positive(),
});

/**
 * Why fresh primary proof was not accepted.
 *
 * - `device-unsupported`: this bearer cannot manage passkeys at all (an API
 *   key, a CLI or device-auth credential). No in-app step fixes it.
 * - `invalid-code`: the emailed code was wrong, expired, or belongs to another
 *   account. The panel keeps the challenge and asks for a new code.
 * - `invalid-ticket`: the passkey assertion expired, was already used, or
 *   belongs to another account. A new assertion is the retry.
 * - `in-progress`: another request holds the code's reservation; the same code
 *   can be submitted again shortly.
 * - `too-many-attempts`: the code's attempt budget is spent; a new code is
 *   required.
 * - `sso-required`: the account's domain requires single sign-on, so the
 *   browser approval is the proof it accepts.
 * - `session-ended`: the bearer itself was refused.
 * - `admission-required`: the device proof was missing; the app retries the
 *   admission challenge.
 * - `retryable`: the request never reached the server, or the server said it
 *   could not answer now.
 * - `failed`: a refusal this client does not recognize as retryable.
 */
export type ManagementProofFailure =
  | 'device-unsupported'
  | 'invalid-code'
  | 'invalid-ticket'
  | 'in-progress'
  | 'too-many-attempts'
  | 'rate-limited'
  | 'sso-required'
  | 'session-ended'
  | 'admission-required'
  | 'retryable'
  | 'failed';

/** A fresh proof that the server accepted, and the moment it stops being usable. */
type ManagementAuthorization = {
  authorization: string;
  expiresAtMs: number;
};

export type ManagementAuthorizationResult =
  | ({ status: 'authorized' } & ManagementAuthorization)
  | {
      status: 'error';
      failure: ManagementProofFailure;
      /** The failure already showed its own message; the panel must not repeat it. */
      reported?: boolean;
    };

export type ManagementCodeRequestResult =
  | { status: 'sent'; challengeId: string }
  | {
      status: 'error';
      failure: ManagementProofFailure;
      /** The failure already showed its own message; the panel must not repeat it. */
      reported?: boolean;
    };

function proofFailure(
  errorCode: string | undefined,
  httpStatus?: number,
  ssoOrganizationId?: string
): ManagementProofFailure {
  switch (errorCode) {
    case undefined: {
      // The request never reached the server, or its answer was not one this
      // client parses: both are retried by asking again.
      return 'retryable';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.deviceUnsupported: {
      return 'device-unsupported';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.invalidCode: {
      return 'invalid-code';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.invalidTicket: {
      return 'invalid-ticket';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.codeInProgress: {
      return 'in-progress';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.tooManyAttempts: {
      return 'too-many-attempts';
    }
    case ADMISSION_REQUIRED: {
      return 'admission-required';
    }
    case ADMISSION_RECOVERY_FAILED: {
      // A fresh proof could not be rebuilt after an unknown-key refusal. The
      // refusal itself was retryable, so asking again is the retry.
      return 'retryable';
    }
    case 'SSO_ERROR': {
      // The account's domain refused this proof. Only a 403 that names the
      // organization requiring SSO is the browser handoff: a 503 is that
      // domain's SSO policy or provider being unreachable right now, and the
      // approval page would fail the same way, so asking again is the retry.
      return httpStatus === 403 && ssoOrganizationId !== undefined ? 'sso-required' : 'retryable';
    }
    case 'UNAUTHORIZED':
    case 'Unauthorized':
    case 'invalid_token': {
      return 'session-ended';
    }
    default: {
      // A named refusal the client does not know is left to the generic failure.
      return 'failed';
    }
  }
}

type TokenOutcome = { ok: true; token: string } | { ok: false; error: unknown };

async function acquireAccessToken(): Promise<TokenOutcome> {
  try {
    return { ok: true, token: await kiloApiAccessToken(ACCOUNT_SECURITY_WRITE_SCOPE) };
  } catch (error) {
    return { ok: false, error };
  }
}

type AdmissionAndHeaders =
  | { ok: true; admissionBody: Record<string, unknown>; headers: Record<string, string> }
  | { ok: false; failure: 'reported' | 'admission-required' };

async function resolveAdmissionAndHeaders(requireAdmission = false): Promise<AdmissionAndHeaders> {
  const tokenOutcome = acquireAccessToken();
  let admissionBody: Record<string, unknown> = {};
  try {
    admissionBody = await resolveAdmission();
  } catch {
    return { ok: false, failure: 'reported' };
  }
  if (requireAdmission && !admissionBody.admission) {
    return { ok: false, failure: 'admission-required' };
  }
  const token = await tokenOutcome;
  if (!token.ok) {
    throw token.error;
  }
  return { ok: true, admissionBody, headers: buildAuthHeaders(token.token) };
}

/**
 * Mint the authorization the management routes require, from one proof body.
 * The bearer identifies the device session the authorization is bound to; the
 * proof identifies the person. Both must resolve to the same account.
 */
async function mintAuthorization(
  body: Record<string, unknown>
): Promise<ManagementAuthorizationResult> {
  const prepared = await resolveAdmissionAndHeaders();
  if (!prepared.ok) {
    // resolveAdmission has already shown the retryable admission message.
    return { status: 'error', failure: 'retryable', reported: true };
  }

  const result = await postAuth(
    PASSKEY_ROUTES.managementAuthorize,
    { ...body, ...prepared.admissionBody },
    prepared.headers
  );
  if (!result.ok) {
    return {
      status: 'error',
      failure: proofFailure(result.errorCode, result.httpStatus, result.ssoOrganizationId),
    };
  }
  const parsed = authorizationSchema.safeParse(result.data);
  if (!parsed.success) {
    return { status: 'error', failure: 'retryable' };
  }
  return {
    status: 'authorized',
    authorization: parsed.data.authorization,
    expiresAtMs: Date.now() + parsed.data.expiresIn * 1000,
  };
}

/**
 * Send a purpose-bound passkey-management code to the account's own address.
 * Calling the authenticated management route prevents unauthenticated callers
 * from requesting or overwriting passkey-management codes and binds the issued
 * OTP to `passkey_management` so it cannot be redeemed for sign-in or other flows.
 */
export async function requestManagementCode(_email: string): Promise<ManagementCodeRequestResult> {
  const prepared = await resolveAdmissionAndHeaders(true);
  if (!prepared.ok) {
    if (prepared.failure === 'reported') {
      // resolveAdmission has already shown the retryable admission message.
      return { status: 'error', failure: 'retryable', reported: true };
    }
    return { status: 'error', failure: 'admission-required' };
  }
  const result = await postAuth(
    PASSKEY_ROUTES.managementEmailCode,
    {
      admission: prepared.admissionBody.admission,
    },
    prepared.headers
  );
  if (!result.ok) {
    if (result.errorCode === 'RATE_LIMITED' || result.errorCode === 'SIGNUP-RATE-LIMITED') {
      return { status: 'error', failure: 'rate-limited' };
    }
    if (result.errorCode === PASSKEY_MANAGEMENT_ERROR_CODES.tooManyAttempts) {
      return { status: 'error', failure: 'too-many-attempts' };
    }
    // A send failure has three answers the panel acts on: the domain needs the
    // browser approval, the device proof was refused (retrying the same proof
    // cannot succeed, so the admission copy must stop and explain), or nothing
    // changed and the same choice can be repeated.
    const failure = proofFailure(result.errorCode, result.httpStatus, result.ssoOrganizationId);
    return {
      status: 'error',
      failure:
        failure === 'sso-required' ||
        failure === 'failed' ||
        failure === 'admission-required' ||
        failure === 'session-ended' ||
        failure === 'device-unsupported'
          ? failure
          : 'retryable',
    };
  }
  const parsed = parseEmailCodeResponse(result.data);
  if (!parsed?.challengeId) {
    return { status: 'error', failure: 'retryable' };
  }
  return { status: 'sent', challengeId: parsed.challengeId };
}

/** Mint an authorization from an emailed sign-in code the person typed in. */
export function authorizePasskeyManagementWithCode(params: {
  operation: PasskeyManagementOperation;
  email: string;
  code: string;
  challengeId: string;
}): Promise<ManagementAuthorizationResult> {
  return mintAuthorization({
    proof: 'email',
    operation: params.operation,
    email: params.email,
    code: params.code,
    challengeId: params.challengeId,
  });
}

/** Mint an authorization from a passkey assertion. The ticket comes from the
 * authentication ceremony's verify step, which proves a live primary sign-in
 * without redeeming the session the person is already using.
 */
export function authorizePasskeyManagementWithTicket(params: {
  operation: PasskeyManagementOperation;
  ticket: string;
}): Promise<ManagementAuthorizationResult> {
  return mintAuthorization({
    proof: 'passkey',
    operation: params.operation,
    ticket: params.ticket,
  });
}

const ssoStartSchema = z.object({
  requestId: z.string().min(1),
  approvalUrl: z.string().url(),
  expiresIn: z.number().positive(),
});

const ssoGrantSchema = z.object({
  authorization: z.string().min(1),
  expiresIn: z.number().positive(),
});

/** Why the SSO approval could not be started or collected. */
export type SsoApprovalFailure =
  /** Expired, cancelled, already collected, or bound to another session/account. */
  | 'expired'
  | 'sso-not-required'
  | 'device-unsupported'
  | 'session-ended'
  | 'admission-required'
  | 'blocked'
  | 'sso-unavailable'
  | 'retryable';

export type SsoApprovalStart =
  | {
      status: 'approval-required';
      requestId: string;
      approvalUrl: string;
      expiresAtMs: number;
    }
  | { status: 'error'; failure: SsoApprovalFailure | 'reported' };

export type SsoApprovalCollect =
  | { status: 'authorized'; authorization: string; expiresAtMs: number }
  | { status: 'pending' }
  | { status: 'error'; failure: SsoApprovalFailure };

function ssoFailure(errorCode: string | undefined): SsoApprovalFailure {
  switch (errorCode) {
    case undefined: {
      // The request never reached the server, or its answer was not one this
      // client parses.
      return 'retryable';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.ssoApprovalInvalid: {
      return 'expired';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.ssoNotRequired: {
      return 'sso-not-required';
    }
    case PASSKEY_MANAGEMENT_ERROR_CODES.deviceUnsupported: {
      return 'device-unsupported';
    }
    case 'UNAUTHORIZED':
    case 'Unauthorized':
    case 'invalid_token': {
      return 'session-ended';
    }
    case ADMISSION_REQUIRED: {
      return 'admission-required';
    }
    case 'BLOCKED': {
      return 'blocked';
    }
    case 'SSO_ERROR': {
      return 'sso-unavailable';
    }
    default: {
      // An unknown refusal and a request that never reached the server are both
      // retried by asking again.
      return 'retryable';
    }
  }
}

/**
 * Start the SSO primary-verification handoff: bind a request to this native
 * session, the operation, and the device admission, and get the page the person
 * approves in the OS browser. Approval happens on the web with the account's own
 * SSO session; the app never receives a management grant in a URL.
 */
export async function startPasskeyManagementSso(params: {
  operation: PasskeyManagementOperation;
}): Promise<SsoApprovalStart> {
  const prepared = await resolveAdmissionAndHeaders();
  if (!prepared.ok) {
    // resolveAdmission has already shown the retryable admission message.
    return { status: 'error', failure: 'reported' };
  }
  const result = await postAuth(
    PASSKEY_ROUTES.managementSsoStart,
    { operation: params.operation, ...prepared.admissionBody },
    prepared.headers
  );
  if (!result.ok) {
    return { status: 'error', failure: ssoFailure(result.errorCode) };
  }
  const parsed = ssoStartSchema.safeParse(result.data);
  if (
    !parsed.success ||
    !isSameOriginPathUrl(parsed.data.approvalUrl, WEB_BASE_URL, PASSKEY_APPROVAL_PATH)
  ) {
    return { status: 'error', failure: 'retryable' };
  }
  return {
    status: 'approval-required',
    requestId: parsed.data.requestId,
    approvalUrl: parsed.data.approvalUrl,
    expiresAtMs: Date.now() + parsed.data.expiresIn * 1000,
  };
}

/**
 * Ask once whether the browser leg has approved the pending request. A pending
 * answer is not a refusal: the caller keeps polling until the window ends. The
 * device proof was verified when the request started, so the poll carries the
 * request id and the bearer only.
 */
export async function collectPasskeyManagementSso(params: {
  requestId: string;
}): Promise<SsoApprovalCollect> {
  const headers = buildAuthHeaders(await kiloApiAccessToken(ACCOUNT_SECURITY_WRITE_SCOPE));
  const result = await postAuth(
    PASSKEY_ROUTES.managementSsoCollect,
    { requestId: params.requestId },
    headers
  );
  if (!result.ok) {
    if (
      result.errorCode === PASSKEY_MANAGEMENT_ERROR_CODES.ssoApprovalPending ||
      result.httpStatus === 425
    ) {
      return { status: 'pending' };
    }
    return { status: 'error', failure: ssoFailure(result.errorCode) };
  }
  const parsed = ssoGrantSchema.safeParse(result.data);
  if (!parsed.success) {
    return { status: 'error', failure: 'retryable' };
  }
  return {
    status: 'authorized',
    authorization: parsed.data.authorization,
    expiresAtMs: Date.now() + parsed.data.expiresIn * 1000,
  };
}
