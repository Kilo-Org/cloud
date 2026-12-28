import { EMAIL_VERIFICATION_CODE_PATTERN } from '@kilocode/app-shared/auth';
import { z } from 'zod';
import {
  UTS_MAX_ATTESTATION_CHARS,
  UtsEmailStartAttestationTypeSchema,
  isKeylessAttestationType,
} from './attestation';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES } from './oauth';
import {
  UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS,
  UTS_SIGN_IN_FLOW_LIFETIME_SECONDS,
} from './signin';
import { UtsScopeSchema } from './token';

/**
 * Native sign-in of the mobile app `kilo-mobile` (design 5.1, 5.5, 5.14): the app proves the same
 * Apple, Google, email-code or passkey identity the sign-in pages do, without a system browser, and
 * receives a one-time authorization code it exchanges at `POST /token` with its PKCE verifier, its
 * DPoP key and its device attestation, exactly as after a browser sign-in. Verification and
 * settlement are the sign-in pages' own: the endpoints add no second account path and the grants,
 * revocations and audit rows are those of every other UTS grant.
 *
 * Two calls establish the challenge of a method that needs one (Apple, Google, passkey, and the
 * email start's device proof): `POST /signin/native/challenge` stores it and answers it;
 * `POST /signin/native/token` consumes it once for a platform identity, and
 * `POST /signin/native/email/start` consumes it once before it verifies the device proof and sends
 * the six-digit code. The code itself is the one-time secret of the email sign-in.
 */

/** The native sign-in surface on the issuer origin. */
export const UTS_NATIVE_SIGNIN_CHALLENGE_PATH = '/signin/native/challenge';
export const UTS_NATIVE_SIGNIN_TOKEN_PATH = '/signin/native/token';
export const UTS_NATIVE_EMAIL_START_PATH = '/signin/native/email/start';

/** An OpenID Connect challenge lives as long as the sign-in flow row the pages store. */
export const UTS_NATIVE_OIDC_CHALLENGE_LIFETIME_SECONDS = UTS_SIGN_IN_FLOW_LIFETIME_SECONDS;
/** The passkey challenge lives as long as the sign-in pages' own passkey challenge. */
export const UTS_NATIVE_PASSKEY_CHALLENGE_LIFETIME_SECONDS = UTS_PASSKEY_CHALLENGE_LIFETIME_SECONDS;
/**
 * The email start's attestation challenge: a single-use row the start consumes before it verifies
 * the app's proof or sends mail, so it never outlives the start it was issued for.
 */
export const UTS_NATIVE_EMAIL_CHALLENGE_LIFETIME_SECONDS = 300;
/** An authorization code lives 60 seconds (`authorization_codes.expires_at`). */
export const UTS_NATIVE_CODE_LIFETIME_SECONDS = 60;

/**
 * The methods a challenge is issued for: the two OpenID Connect providers whose ID token the app
 * obtains from the platform, the passkey's WebAuthn assertion, and the email start's device proof.
 * Only the email code itself needs no challenge at settlement.
 */
export const UTS_NATIVE_CHALLENGE_METHODS = ['apple', 'google', 'passkey', 'email'] as const;
export const UtsNativeChallengeMethodSchema = z.enum(UTS_NATIVE_CHALLENGE_METHODS);

/** A challenge id, a nonce or the challenge itself: 32 random bytes in base64url. */
const RandomCredentialSchema = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);

/** `POST /signin/native/challenge`. */
export const UtsNativeChallengeRequestSchema = z.strictObject({
  client_id: z.literal(KILO_MOBILE_CLIENT_ID),
  method: UtsNativeChallengeMethodSchema,
});

/**
 * An OpenID Connect challenge: the app sends `nonce` to the platform SDK, the platform puts it (or
 * the hex SHA-256 of it, as Apple does) in the ID token, and the app sends `challenge_id` and
 * `challenge` back with the token. The pair is consumed once.
 */
export const UtsNativeOidcChallengeSchema = z.strictObject({
  method: z.enum(['apple', 'google']),
  challenge_id: RandomCredentialSchema,
  challenge: RandomCredentialSchema,
  nonce: RandomCredentialSchema,
  expires_in: z.number().int().positive(),
});

/** A passkey challenge: the options the authenticator answers (their challenge names them). */
export const UtsNativePasskeyChallengeSchema = z.strictObject({
  method: z.literal('passkey'),
  options: z.looseObject({ challenge: z.string().min(1) }),
  expires_in: z.number().int().positive(),
});

/**
 * The email start's challenge: the app proves its device over it, then sends `challenge_id` and
 * `challenge` back with the start. The pair is consumed once, before the proof is verified.
 */
export const UtsNativeEmailChallengeSchema = z.strictObject({
  method: z.literal('email'),
  challenge_id: RandomCredentialSchema,
  challenge: RandomCredentialSchema,
  expires_in: z.number().int().positive(),
});

export const UtsNativeChallengeResponseSchema = z.discriminatedUnion('method', [
  UtsNativeOidcChallengeSchema,
  UtsNativePasskeyChallengeSchema,
  UtsNativeEmailChallengeSchema,
]);
export type UtsNativeChallengeResponse = z.infer<typeof UtsNativeChallengeResponseSchema>;

/**
 * The device proof an email start carries in an attested environment: the App Attest key or
 * assertion (with the key id Apple returned) or the Play Integrity token (with no key id), over
 * the challenge the start names.
 */
export const UtsNativeEmailStartAttestationSchema = z
  .strictObject({
    type: UtsEmailStartAttestationTypeSchema,
    proof: z.string().min(1).max(UTS_MAX_ATTESTATION_CHARS),
    key_id: z.string().min(1).max(256).optional(),
  })
  .refine(
    attestation =>
      isKeylessAttestationType(attestation.type) === (attestation.key_id === undefined),
    'a Play Integrity attestation names no key id, and an App Attest attestation names one'
  );
export type UtsNativeEmailStartAttestation = z.infer<typeof UtsNativeEmailStartAttestationSchema>;

/**
 * `POST /signin/native/email/start`: the sign-in email carries the six-digit code. The start names
 * the single-use `email` challenge it consumed and, where the environment verifies devices, the
 * proof bound to that challenge.
 */
export const UtsNativeEmailStartRequestSchema = z.strictObject({
  client_id: z.literal(KILO_MOBILE_CLIENT_ID),
  email: z.string().min(3).max(320),
  challenge_id: RandomCredentialSchema,
  challenge: RandomCredentialSchema,
  attestation: UtsNativeEmailStartAttestationSchema.optional(),
});

export const UtsNativeEmailStartResponseSchema = z.strictObject({
  sent: z.literal(true),
  /** False while sign-in codes are stopped for the address; only the link carries the sign-in. */
  with_code: z.boolean(),
  expires_in: z.number().int().positive(),
});

/**
 * The authorization the settled sign-in issues, exactly as `GET /authorize` names it: the code is
 * bound to this client, this redirect URI, this PKCE challenge and this DPoP key.
 */
const nativeAuthorization = {
  client_id: z.literal(KILO_MOBILE_CLIENT_ID),
  redirect_uri: z.string().min(1).max(2048),
  /** `BASE64URL(SHA-256(ASCII(code_verifier)))`, RFC 7636 section 4.2. */
  code_challenge: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  /** RFC 9449 section 10: the SHA-256 thumbprint of the DPoP key the code is bound to. */
  dpop_jkt: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  scope: z.array(UtsScopeSchema).min(1).max(UTS_MAX_PUBLIC_CLIENT_GRANT_SCOPES),
  /** The organization the sign-in is bound to; every scope still checks its own role. */
  org: z.uuid().optional(),
  /** RFC 8707 resource indicators, exactly as `/authorize` takes them. */
  resource: z.array(z.string().min(1).max(2048)).max(8).optional(),
  /** Echoed in the answer, so the app matches the answer to its request. */
  state: z.string().max(1024).optional(),
} as const;

const oidcToken = z.strictObject({
  ...nativeAuthorization,
  method: z.enum(['apple', 'google']),
  challenge_id: RandomCredentialSchema,
  challenge: RandomCredentialSchema,
  /** The platform's ID token: signature, issuer, audience, expiry and nonce are verified. */
  id_token: z.string().min(1).max(16_384),
});

const emailOtpToken = z.strictObject({
  ...nativeAuthorization,
  method: z.literal('email_otp'),
  email: z.string().min(3).max(320),
  code: z.string().regex(EMAIL_VERIFICATION_CODE_PATTERN),
});

const passkeyToken = z.strictObject({
  ...nativeAuthorization,
  method: z.literal('passkey'),
  /** The authenticator's `AuthenticationResponseJSON`; its client data names the challenge. */
  response: z.looseObject({ id: z.string().min(1) }),
});

/** `POST /signin/native/token`. */
export const UtsNativeTokenRequestSchema = z.discriminatedUnion('method', [
  oidcToken,
  emailOtpToken,
  passkeyToken,
]);
export type UtsNativeTokenRequest = z.infer<typeof UtsNativeTokenRequestSchema>;

/**
 * The code the app exchanges at `POST /token` (`grant_type=authorization_code`) with its verifier,
 * its DPoP proof and its attestation. `expires_in` is that code's whole life.
 */
export const UtsNativeTokenResponseSchema = z.strictObject({
  code: z.string().regex(/^[A-Za-z0-9_-]{43}$/u),
  iss: z.string().url(),
  expires_in: z.number().int().positive(),
  state: z.string().max(1024).optional(),
});

/**
 * The refusals the native endpoints answer, with the app's next step:
 * `link_required` (no UTS account holds this identity: sign up or link on the web),
 * `sso_required` (the address's organization requires SSO: sign in through the organisation),
 * `email_unverified` (the identity's address is not proved), `account_blocked`,
 * `method_in_use` (the sign-in method belongs to another account: use another method),
 * `attestation_required` (the device proof is missing or names a key UTS does not hold: attest a
 * new key over a fresh challenge and retry), `invalid_code` (retry the code, or request a new
 * email), `code_locked` (the code's entries are exhausted: request a new email), `codes_stopped`
 * (codes are stopped for the address: use the emailed link or the browser sign-in),
 * `recipient_not_allowed` (the address cannot receive a sign-in email), `delivery_failed` (the
 * sign-in email could not be sent), `rate_limited` (retry with `Retry-After`),
 * `invalid_scope`/`invalid_target`/`invalid_request`/`invalid_client`/`invalid_grant` (the request
 * cannot succeed as sent), `method_unavailable` (the method is off in this environment),
 * `grant_limit` (the account hit its active grant cap), and `temporarily_unavailable` (retry with
 * `Retry-After`).
 */
export const UTS_NATIVE_SIGNIN_ERRORS = [
  'invalid_request',
  'invalid_client',
  'invalid_scope',
  'invalid_target',
  'invalid_grant',
  'grant_limit',
  'link_required',
  'sso_required',
  'email_unverified',
  'account_blocked',
  'method_in_use',
  'invalid_code',
  'code_locked',
  'codes_stopped',
  'recipient_not_allowed',
  'delivery_failed',
  'rate_limited',
  'attestation_required',
  'method_unavailable',
  'temporarily_unavailable',
] as const;
export const UtsNativeSignInErrorSchema = z.enum(UTS_NATIVE_SIGNIN_ERRORS);
export type UtsNativeSignInError = z.infer<typeof UtsNativeSignInErrorSchema>;

/** The error body, shaped like the OAuth endpoints' refusals. */
export const UtsNativeSignInErrorBodySchema = z.strictObject({
  error: UtsNativeSignInErrorSchema,
  error_description: z.string().optional(),
  /** The number of tries a wrong email code has left, for `invalid_code`. */
  entries_left: z.number().int().nonnegative().optional(),
});

/**
 * The label whose SHA-256, in base64url, is the `nonce` of an OpenID Connect challenge: the
 * verifier derives the expected value from the challenge the app presents, and accepts the
 * provider's raw value or, as Apple's native SDK sends, its lowercase hex SHA-256.
 */
export const UTS_NATIVE_NONCE_LABEL = 'kilo-uts-native-nonce-v1:';
