import {
  KILO_API_MCP_CALL_SCOPE,
  OIDC_BACKCHANNEL_LOGOUT_EVENT,
  isPersonalRuntimeControlScope,
  UTS_SERVICE_NAME_PATTERN,
  UtsAccessTokenClaimsSchema,
  UtsAcrSchema,
  UtsProcedureTargetSchema,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { base64url } from '../token/credentials';

/** Design 5.7 header: `alg: EdDSA`, `typ: at+jwt`, and the signing key's `kid`. */
export const UTS_TOKEN_ALG = 'EdDSA';
export const UTS_TOKEN_TYPE = 'at+jwt';

/** OIDC Core 2: an ID token is a plain JWT, signed with the same `EdDSA` keys as access tokens. */
export const UTS_ID_TOKEN_TYPE = 'JWT';

/** The longest lifetime of a UTS ID token. */
export const UTS_MAX_ID_TOKEN_LIFETIME_SECONDS = 10 * 60;

/** The longest lifetime of a UTS Logout Token: its receiver acts on it as it arrives. */
export const UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS = 2 * 60;

/**
 * The longest lifetime any UTS-signed token has: the bench CI bot token, the bot token and the
 * sandbox fallback token live 1 hour (design 5.3). A retired key stays published until this plus 10
 * minutes after it stopped signing, so the signer refuses any claim set that would outlive it.
 */
export const UTS_MAX_TOKEN_LIFETIME_SECONDS = 60 * 60;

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
        claims.exp - claims.iat <= 300) ||
      (claims.workflow_grant === true &&
        claims.sid !== undefined &&
        claims.act !== undefined &&
        claims.act.act === undefined &&
        claims.act.sub === claims.req &&
        claims.exp - claims.iat <= 300),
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
      claims.aud === 'kilo-gateway' &&
      claims.scope === 'kilo-gateway:inference' &&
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
          claims.sub === `bot-webhook-${claims.org}`))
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

/** The ID-token claim fields shared by the base and full claim schemas. */
const IdTokenBaseClaims = {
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
  email: z.string().min(1).optional(),
  email_verified: z.boolean().optional(),
} as const;

/**
 * The ID-token claim set before `at_hash`: everything the signer validates before signing the
 * access tokens, so a single signer RPC can compute `at_hash` from the first signed access token.
 */
export const SignableIdTokenBaseClaimsSchema = z
  .strictObject(IdTokenBaseClaims)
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
 * The claims of a UTS ID token, exactly (OIDC Core 2 and token endpoint requirements): `iss sub
 * aud iat exp auth_time amr acr nonce at_hash email email_verified`. `acr` is the sign-in's
 * level, optional so a token minted before UTS emitted it still verifies. `aud` is the client's
 * URL `client_id`, never a UTS service name, so no access-token verifier accepts an ID token and
 * no ID-token claim set passes `SignableClaimsSchema`. `at_hash` is the base64url left half of
 * the access token's SHA-512 digest (the Ed25519 hash, OpenID Connect Token Hash Algorithm
 * Implementer's Guide, table 1): 32 bytes.
 * `email` and `email_verified` come only with the `email` scope, and always together. `amr` holds
 * only IANA-registered RFC 8176 values and is absent when no registered value applies.
 */
export const SignableIdTokenClaimsSchema = z
  .strictObject({
    ...IdTokenBaseClaims,
    at_hash: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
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
 * The `at_hash` of a signed access token (OpenID Connect Token Hash Algorithms, table 1): for
 * EdDSA over Ed25519, the base64url left half of the SHA-512 digest of its ASCII octets.
 */
export async function accessTokenAtHash(accessToken: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-512', new TextEncoder().encode(accessToken))
  );
  return base64url(digest.subarray(0, 32));
}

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
