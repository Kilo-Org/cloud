import { createLocalJWKSet, errors, jwtVerify } from 'jose';
import { z } from 'zod';
import type { JwksDocument } from '../oidc-exchange/ssrf-jwks';
import { SUPPORTED_ALGS } from '../oidc-exchange/verify-jwt';

/**
 * Security Event Tokens (RFC 8417) as the OpenID Shared Signals Framework 1.0 profiles them: one
 * event per SET, the subject in the top-level `sub_id` claim (RFC 9493), signed by the
 * transmitter's key set.
 */

/** RFC 8417 section 2.3; `jose` compares it without the `application/` prefix. */
const SET_TYP = 'secevent+jwt';
const CLOCK_SKEW_SECONDS = 30;

/**
 * The oldest SET the receiver acts on. Inside this window a retransmitted SET replays the subject
 * operation its `jti` names, which the identity store keeps for 7 days; an older one is refused, so
 * a captured SET cannot end sessions started long after its event.
 */
export const SET_MAX_AGE_SECONDS = 24 * 60 * 60;

export const CAEP_SESSION_REVOKED =
  'https://schemas.openid.net/secevent/caep/event-type/session-revoked';
export const CAEP_CREDENTIAL_CHANGE =
  'https://schemas.openid.net/secevent/caep/event-type/credential-change';
export const CAEP_ASSURANCE_LEVEL_CHANGE =
  'https://schemas.openid.net/secevent/caep/event-type/assurance-level-change';
export const CAEP_DEVICE_COMPLIANCE_CHANGE =
  'https://schemas.openid.net/secevent/caep/event-type/device-compliance-change';
export const CAEP_TOKEN_CLAIMS_CHANGE =
  'https://schemas.openid.net/secevent/caep/event-type/token-claims-change';
export const RISC_ACCOUNT_DISABLED =
  'https://schemas.openid.net/secevent/risc/event-type/account-disabled';
export const RISC_ACCOUNT_PURGED =
  'https://schemas.openid.net/secevent/risc/event-type/account-purged';
export const RISC_ACCOUNT_CREDENTIAL_CHANGE_REQUIRED =
  'https://schemas.openid.net/secevent/risc/event-type/account-credential-change-required';
export const RISC_SESSIONS_REVOKED =
  'https://schemas.openid.net/secevent/risc/event-type/sessions-revoked';
export const RISC_IDENTIFIER_CHANGED =
  'https://schemas.openid.net/secevent/risc/event-type/identifier-changed';
export const SSF_VERIFICATION = 'https://schemas.openid.net/secevent/ssf/event-type/verification';

/** The RFC 8935 section 2.4 error codes this receiver answers with `400`. */
export type SetErrorCode =
  | 'invalid_request'
  | 'invalid_key'
  | 'invalid_issuer'
  | 'invalid_audience';

export type VerifiedSet = {
  jti: string;
  /** The raw `sub_id`; each event decides whether it needs one. */
  subId: unknown;
  eventType: string;
  event: Record<string, unknown>;
};

export type SetVerification =
  | { ok: true; set: VerifiedSet }
  | { ok: false; err: SetErrorCode; description: string; refreshable: boolean };

const SetClaimsSchema = z.object({
  jti: z.string().min(1).max(256),
  sub_id: z.unknown().optional(),
  events: z
    .record(z.string().min(1).max(512), z.record(z.string(), z.unknown()))
    .transform((events, context) => {
      const entries = Object.entries(events);
      const only = entries[0];
      if (entries.length !== 1 || only === undefined) {
        context.addIssue({ code: 'custom', message: 'a SET carries exactly one event' });
        return z.NEVER;
      }
      return { type: only[0], payload: only[1] };
    }),
});

function failure(err: SetErrorCode, description: string, refreshable = false): SetVerification {
  return { ok: false, err, description, refreshable };
}

/** A key miss or a bad signature may be a rotated key: the caller refetches the key set once. */
function joseFailure(error: unknown): SetVerification {
  if (error instanceof errors.JWTClaimValidationFailed || error instanceof errors.JWTExpired) {
    if (error.claim === 'aud') return failure('invalid_audience', 'the SET names another audience');
    if (error.claim === 'iss') return failure('invalid_issuer', 'the SET names another issuer');
    return failure('invalid_request', `the SET fails its ${error.claim} check`);
  }
  if (
    error instanceof errors.JWKSNoMatchingKey ||
    error instanceof errors.JWSSignatureVerificationFailed
  ) {
    return failure('invalid_key', 'no transmitter key verifies the SET', true);
  }
  if (
    error instanceof errors.JOSEAlgNotAllowed ||
    error instanceof errors.JWKSMultipleMatchingKeys
  ) {
    return failure('invalid_key', 'the SET signing key or algorithm is not acceptable');
  }
  return failure('invalid_request', 'the body is not a signed JWT');
}

/**
 * Verifies a SET against the transmitter's key set: an asymmetric signature, the `secevent+jwt`
 * type, the issuer, this receiver's audience, `iat` within `SET_MAX_AGE_SECONDS`, a `jti`, and
 * exactly one event. `maxTokenAge` also refuses an `iat` more than `CLOCK_SKEW_SECONDS` in the
 * future (`jose` raises `JWTClaimValidationFailed` for `iat`, which answers `invalid_request`), so
 * a future-dated SET cannot stretch its own replay window.
 */
export async function verifySet(
  token: string,
  jwks: JwksDocument,
  expected: { issuer: string; audience: string; nowSeconds?: number }
): Promise<SetVerification> {
  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, createLocalJWKSet(jwks), {
      algorithms: SUPPORTED_ALGS,
      issuer: [expected.issuer, `${expected.issuer}/`],
      audience: expected.audience,
      typ: SET_TYP,
      requiredClaims: ['iat', 'jti'],
      maxTokenAge: SET_MAX_AGE_SECONDS,
      clockTolerance: CLOCK_SKEW_SECONDS,
      ...(expected.nowSeconds === undefined
        ? {}
        : { currentDate: new Date(expected.nowSeconds * 1000) }),
    }));
  } catch (error) {
    return joseFailure(error);
  }
  const claims = SetClaimsSchema.safeParse(payload);
  if (!claims.success) return failure('invalid_request', 'the SET claims are malformed');
  const { jti, sub_id, events } = claims.data;
  return {
    ok: true,
    set: { jti, subId: sub_id, eventType: events.type, event: events.payload },
  };
}
