import {
  KILO_API_MCP_CALL_SCOPE,
  KILO_GATEWAY_AUDIENCE,
  KILO_GATEWAY_INFERENCE_SCOPE,
  OIDC_BACKCHANNEL_LOGOUT_EVENT,
  isPersonalRuntimeControlScope,
  UTS_ACCESS_TOKEN_TYPE,
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_CI_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_ID_TOKEN_JWT_TYPE,
  UTS_SERVICE_NAME_PATTERN,
  UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS,
  UtsAccessTokenClaimsSchema,
  UtsAcrSchema,
  UtsProcedureTargetSchema,
  webhookBotUserId,
} from '@kilocode/uts-contracts';
import { ACCESS_TOKEN_ALGORITHM } from '@kilocode/sts-contracts';
import { z } from 'zod';

/** Design 5.7 header: `alg: EdDSA`, `typ: at+jwt`, and the signing key's `kid`. */
/** Legacy default token JWS algorithm; active signers read `publicJwk.alg` directly. */
export const UTS_TOKEN_ALG = ACCESS_TOKEN_ALGORITHM;
export const UTS_TOKEN_TYPE = UTS_ACCESS_TOKEN_TYPE;

/** OIDC Core 2: an ID token is a plain JWT, signed with the same `ML-DSA-87`/`EdDSA` keys as access tokens. */
export const UTS_ID_TOKEN_TYPE = UTS_ID_TOKEN_JWT_TYPE;

/** The longest lifetime of a UTS ID token. */
export const UTS_MAX_ID_TOKEN_LIFETIME_SECONDS = 10 * 60;

/** The longest lifetime of a UTS Logout Token: its receiver acts on it as it arrives. */
export const UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS = 2 * 60;

/**
 * The longest lifetime any UTS-signed token has: the bench CI bot token, the bot token and the
 * sandbox fallback token live 1 hour (design 5.3). A retired key stays published until this plus 10
 * minutes after it stopped signing, so the signer refuses any claim set that would outlive it.
 */
export const UTS_MAX_TOKEN_LIFETIME_SECONDS = Math.max(
  UTS_BOT_TOKEN_MAX_LIFETIME_SECONDS,
  UTS_CI_TOKEN_MAX_LIFETIME_SECONDS
);

export const SignableClaimsSchema = UtsAccessTokenClaimsSchema.refine(
  claims => isPersonalRuntimeControlScope(claims.scope) === (claims.cloud_session !== undefined),
  'personal runtime controls must name a Cloud Agent session'
)

  .refine(
    claims =>
      claims.target === undefined ||
      (claims.scope === KILO_API_MCP_CALL_SCOPE &&
        claims.workflow_grant === undefined &&
        UtsProcedureTargetSchema.safeParse(claims.target).success &&
        claims.act !== undefined &&
        claims.act.act === undefined &&
        claims.act.sub === claims.req &&
        claims.exp - claims.iat <= UTS_EXCHANGED_TOKEN_MAX_LIFETIME_SECONDS) ||
      (claims.workflow_grant === true &&
        claims.sid !== undefined &&
        claims.act !== undefined &&
        claims.act.act === undefined &&
        claims.act.sub === claims.req &&
        claims.exp - claims.iat <= UTS_WORKFLOW_TOKEN_MAX_LIFETIME_SECONDS),
    'a bound target requires a short-lived work grant or MCP call and a single requesting actor'
  )
  .refine(
    claims =>
      claims.workflow_root === undefined ||
      (claims.target !== undefined && claims.sid !== claims.workflow_root),
    'a workflow root must accompany a distinct bound child'
  )
  .refine(claims => {
    if (claims.automation_runtime !== true) return claims.workflow_source === undefined;
    return (
      claims.client_id === 'kilo-web' &&
      claims.aud === KILO_GATEWAY_AUDIENCE &&
      claims.scope === KILO_GATEWAY_INFERENCE_SCOPE &&
      claims.act?.sub === 'cloud-agent-next' &&
      claims.req === 'cloud-agent-next' &&
      claims.workflow_grant === true &&
      claims.workflow_root !== undefined &&
      claims.sid !== undefined &&
      claims.target === `workspace_${claims.sid}` &&
      claims.workflow_source !== claims.workflow_root &&
      claims.workflow_source !== claims.sid &&
      claims.bot_purpose === undefined &&
      claims.bot_provider === undefined &&
      (claims.bot_user === undefined ||
        (claims.workflow_source === undefined &&
          claims.org !== undefined &&
          claims.sub === webhookBotUserId(claims.org)))
    );
  }, 'an automation lease requires one bound workspace and requesting worker')

  .refine(
    claims => claims.exp - claims.iat <= UTS_MAX_TOKEN_LIFETIME_SECONDS,
    'lifetime over the UTS maximum'
  );
export type SignableClaims = z.infer<typeof SignableClaimsSchema>;

const IdTokenNumericDateSchema = z.number().int().positive();

/**
 * The `aud` of a token for a relying party: the client's URL `client_id`, never a UTS service
 * name, so no access-token verifier accepts it.
 */
const ClientAudienceSchema = z
  .url()
  .refine(
    aud => !UTS_SERVICE_NAME_PATTERN.test(aud),
    'aud must be a client URL, not a service name'
  );

/**
 * The base claims of a UTS ID token, before the signer adds `at_hash`: `iss sub aud iat exp
 * auth_time amr acr nonce email email_verified`. `aud` is the client's URL `client_id`, never a
 * UTS service name, so no access-token verifier accepts an ID token and no ID-token claim set
 * passes `SignableClaimsSchema`. `email` and `email_verified` come only with the `email` scope,
 * and always together. `amr` holds only IANA-registered RFC 8176 values and is absent when no
 * registered value applies.
 */
const idTokenBaseShape = {
  iss: z.url(),
  sub: z.string().min(1).max(255),
  aud: ClientAudienceSchema,
  iat: IdTokenNumericDateSchema,
  exp: IdTokenNumericDateSchema,
  auth_time: IdTokenNumericDateSchema,
  // Keep DO RPC admission tolerant of legacy UTS method names during deploy/rollback skew;
  // `idTokenClaims` in `src/token/mint.ts` enforces IANA RFC 8176 values via `rfc8176AmrOf`.
  amr: z.array(z.string().min(1)).min(1).max(8).optional(),
  acr: UtsAcrSchema.optional(),
  // Matches the `authorization_codes_nonce_check` the nonce was stored under.
  nonce: z
    .string()
    .min(1)
    .max(512)
    .refine(nonce => !/\p{Cc}/u.test(nonce), 'nonce must not contain control characters')
    .optional(),
  /** OIDC Back-Channel Logout 1.0 §3: session identifier matching Logout Token `sid`. */
  sid: z.string().min(1).max(255).optional(),
  email: z.string().min(1).optional(),
  email_verified: z.boolean().optional(),
};

export const SignableIdTokenBaseClaimsSchema = z
  .strictObject(idTokenBaseShape)
  .refine(
    claims =>
      claims.exp > claims.iat && claims.exp - claims.iat <= UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
    'id_token lifetime must be 1..600s'
  )
  .refine(
    claims => (claims.email === undefined) === (claims.email_verified === undefined),
    'email and email_verified come together'
  );
export type SignableIdTokenBaseClaims = z.infer<typeof SignableIdTokenBaseClaimsSchema>;

/**
 * The claims of a UTS ID token, exactly (OIDC Core 2 and 3.1.3.6): `iss sub aud iat exp auth_time
 * amr acr nonce at_hash email email_verified`. `acr` is the sign-in's level, optional so a token
 * minted before UTS emitted it still verifies. `at_hash` is the base64url left half of the signing
 * algorithm's hash: 32 octets of SHAKE256 (64-byte output) for `ML-DSA-87` or of SHA-512 for
 * `EdDSA` (OpenID Connect Token Hash Algorithms, table 1), 24 octets of SHA-384 for `ES384` (OIDC
 * Core 3.1.3.6).
 */
export const SignableIdTokenClaimsSchema = z
  .strictObject({
    ...idTokenBaseShape,
    at_hash: z.string().regex(/^(?:[A-Za-z0-9_-]{43}|[A-Za-z0-9_-]{32})$/),
  })
  .refine(
    claims =>
      claims.exp > claims.iat && claims.exp - claims.iat <= UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
    'id_token lifetime must be 1..600s'
  )
  .refine(
    claims => (claims.email === undefined) === (claims.email_verified === undefined),
    'email and email_verified come together'
  );
export type SignableIdTokenClaims = z.infer<typeof SignableIdTokenClaimsSchema>;

/**
 * The claims of a UTS Logout Token, exactly (OIDC Back-Channel Logout 1.0 section 2.4): `iss sub
 * aud iat exp jti sid events`, with `events` holding only the back-channel logout member as an
 * empty object. The schema is strict, so a `nonce` claim, which section 2.4 forbids so a Logout
 * Token can never pass as an ID Token, is refused, as is any other claim. `aud` is the client's
 * URL `client_id`, as for an ID token.
 */
export const SignableLogoutTokenClaimsSchema = z
  .strictObject({
    iss: z.url(),
    sub: z.string().min(1).max(255),
    aud: ClientAudienceSchema,
    iat: IdTokenNumericDateSchema,
    exp: IdTokenNumericDateSchema,
    jti: z.uuid(),
    sid: z.string().min(1).max(255),
    events: z.strictObject({ [OIDC_BACKCHANNEL_LOGOUT_EVENT]: z.strictObject({}) }),
  })
  .refine(
    claims =>
      claims.exp > claims.iat && claims.exp - claims.iat <= UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS,
    'logout_token lifetime must be 1..120s'
  );
export type SignableLogoutTokenClaims = z.infer<typeof SignableLogoutTokenClaimsSchema>;
