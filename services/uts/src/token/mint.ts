import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  type IssuedToken,
  type TokenResponse,
  type UtsAccessTokenClaims,
  KILO_API_HOME_WIDGET_SCOPE,
  OIDC_BACKCHANNEL_LOGOUT_EVENT,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UtsAccessTokenClaimsSchema,
  acrOfAmr,
  audienceOfScope,
  plainRpcResult,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { stubRetryForDeadline, withCallScope } from '@kilocode/worker-utils';
import {
  UTS_SIGNER_DO_CLASS,
  doRpcAuthParam,
  mintDoRpcAuth,
  signerRpcIdentity,
} from '../dos/rpc-auth';
import { getSignerStub } from '../dos/stubs';
import type { SignManyResult, SignManyWithIdTokenResult, SignResult } from '../dos/UtsSignerDO';
import type { Env, UtsConfig } from '../env';
import type { Minted } from '../grants/store';
import { rfc8176AmrOf } from '../keys/amr';
import {
  type SignableIdTokenBaseClaims,
  type SignableIdTokenClaims,
  type SignableLogoutTokenClaims,
  SignableIdTokenClaimsSchema,
  SignableIdTokenBaseClaimsSchema,
  SignableLogoutTokenClaimsSchema,
  UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
  UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS,
  accessTokenAtHash,
} from '../keys/claims';
import { signerForGrant } from '../keys/signer-choice';

/**
 * Access tokens for one mint statement: one token per scope, each with one audience and one
 * scope (design 5.3), all signed in one call to the signer object the grant id picks (design 5.7).
 */

/**
 * The lifetime of an access token for `scope`: 10 minutes (design 5.3), or the scope's shorter
 * maximum when the scope registry sets one (such as 5 minutes for a one-shot capability).
 */
export function accessTokenLifetimeSeconds(scope: string): number {
  return Math.min(
    UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
    utsScopeEntry(scope)?.maxLifetimeSeconds ?? UTS_ACCESS_TOKEN_LIFETIME_SECONDS
  );
}

/**
 * The claim sets of one mint, in the order of `minted.scopes`, each living its scope's lifetime.
 * `act` and `req` stay absent: a token minted from a grant is not delegated.
 */
export function accessTokenClaims(
  config: UtsConfig,
  clientId: string,
  grantId: string,
  minted: Minted,
  nowSeconds: number,
  expiresAtSeconds = Infinity
): UtsAccessTokenClaims[] {
  return minted.scopes.map((scope, index) =>
    UtsAccessTokenClaimsSchema.parse({
      iss: config.endpoints.issuer,
      exp: Math.min(nowSeconds + accessTokenLifetimeSeconds(scope), expiresAtSeconds),
      aud: audienceOfScope(scope),
      sub: minted.subjectId,
      client_id: clientId,
      iat: nowSeconds,
      jti: minted.tokenIds[index],
      scope,
      ...(minted.orgId === null ? {} : { org: minted.orgId }),
      // Only an interactive sign-in carries the proven organization, and only while the switch is
      // on: an older verifier refuses a claim it does not know.
      ...(config.emitSsoOrgClaim === true && minted.ssoOrganizationId != null
        ? { sso_org: minted.ssoOrganizationId }
        : {}),
      sid: grantId,
      ...(scope === KILO_API_HOME_WIDGET_SCOPE &&
      minted.grantRevision !== undefined &&
      minted.grantExpiresAt !== undefined
        ? {
            grant_exp: Math.floor(minted.grantExpiresAt.getTime() / 1000),
            grant_rev: minted.grantRevision,
          }
        : {}),
      ...(minted.decisionBinding === undefined ? {} : { decision_binding: minted.decisionBinding }),
      // RFC 9396 section 9.1: only a grant authorized with details carries the claim.
      ...(minted.authorizationDetails === undefined
        ? {}
        : { authorization_details: minted.authorizationDetails }),
      auth_time: Math.floor(minted.authTime.getTime() / 1000),
      amr: minted.amr,
      acr: acrOfAmr(minted.amr),
      env: config.environment,
    })
  );
}

/**
 * `unavailable`: the signer call failed, so a later mint can succeed.
 * `misconfigured`: the signer refused to load or refused the claims, which no retry fixes.
 */
export type SignOutcome =
  | { status: 'signed'; tokens: string[] }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason?: string };

export type SignerAccess = (
  grantId: string,
  claims: readonly UtsAccessTokenClaims[]
) => Promise<SignOutcome>;

/** Each signing call, retries included, ends by this deadline (the signer-read bound). */
export const SIGNER_SIGN_DEADLINE_MS = 5 * 1000;

export function signerAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): SignerAccess {
  return async (grantId, claims) => {
    const signer = signerForGrant(grantId);
    let result: SignManyResult;
    try {
      const deadlineAt = Date.now() + SIGNER_SIGN_DEADLINE_MS;
      const auth = doRpcAuthParam(
        await mintDoRpcAuth(env, config, ctx, {
          class: UTS_SIGNER_DO_CLASS,
          method: 'signMany',
          object: signerRpcIdentity(config, signer),
        })
      );
      if (auth === 'unavailable') return { status: 'unavailable' };
      result = await withCallScope({ deadlineAt }, () =>
        plainRpcResult(
          getSignerStub(env, config, signer, { retry: stubRetryForDeadline(deadlineAt) }).signMany(
            claims,
            auth
          )
        )
      );
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'uts.mint.sign_failed', signer, error: String(error) })
      );
      return { status: 'unavailable' };
    }
    if (result.status === 'signed') return { status: 'signed', tokens: result.tokens };
    if (result.status === 'unavailable') return result;
    console.error(
      JSON.stringify({ event: 'uts.mint.sign_refused', signer, reason: result.reason })
    );
    return { status: 'misconfigured', reason: result.reason };
  };
}

/**
 * The ID Token claims of an OIDC authorization code exchange: `aud` is the client, and `at_hash`
 * binds `accessToken`, the response's first token. For EdDSA over Ed25519 that hash is the
 * base64url left half of the SHA-512 digest of its ASCII octets (OpenID Connect Token Hash
 * Algorithms, table 1). `amr` carries the sign-in's RFC 8176 values, never the UTS method names
 * access tokens carry.
 */
export async function idTokenClaims(
  config: UtsConfig,
  clientId: string,
  minted: Minted,
  accessToken: string,
  nowSeconds: number
): Promise<SignableIdTokenClaims> {
  return SignableIdTokenClaimsSchema.parse({
    ...idTokenBaseClaims(config, clientId, minted, nowSeconds),
    at_hash: await accessTokenAtHash(accessToken),
  });
}

/**
 * The ID Token base claims of an OIDC authorization code exchange, before `at_hash`: `aud` is the
 * client, and `amr` carries the sign-in's RFC 8176 values, never the UTS method names access
 * tokens carry.
 */
export function idTokenBaseClaims(
  config: UtsConfig,
  clientId: string,
  minted: Minted,
  nowSeconds: number
): SignableIdTokenBaseClaims {
  const oidc = minted.oidc;
  const amr = rfc8176AmrOf(minted.amr);
  return SignableIdTokenBaseClaimsSchema.parse({
    iss: config.endpoints.issuer,
    sub: minted.subjectId,
    aud: clientId,
    iat: nowSeconds,
    exp: nowSeconds + UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
    auth_time: Math.floor(minted.authTime.getTime() / 1000),
    ...(amr.length === 0 ? {} : { amr }),
    acr: acrOfAmr(minted.amr),
    ...(oidc?.nonce == null ? {} : { nonce: oidc.nonce }),
    ...(oidc?.email == null
      ? {}
      : { email: oidc.email.address, email_verified: oidc.email.verified }),
  });
}

/**
 * The Logout Token claims of OIDC Back-Channel Logout 1.0 section 2.4 for the relying party
 * `clientId`: the subject `sub`, the session `sid` the relying party knows, a fresh `jti`, and
 * the one `events` member. A Logout Token never carries `nonce` (section 2.4), and the schema
 * refuses one. Null when the input cannot form a Logout Token (a `clientId` that is no URL, an
 * empty `subject` or `sid`).
 */
export function logoutTokenClaims(
  config: UtsConfig,
  input: { clientId: string; subject: string; sid: string },
  nowSeconds: number
): SignableLogoutTokenClaims | null {
  const parsed = SignableLogoutTokenClaimsSchema.safeParse({
    iss: config.endpoints.issuer,
    sub: input.subject,
    aud: input.clientId,
    iat: nowSeconds,
    exp: nowSeconds + UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS,
    jti: crypto.randomUUID(),
    sid: input.sid,
    events: { [OIDC_BACKCHANNEL_LOGOUT_EVENT]: {} },
  });
  return parsed.success ? parsed.data : null;
}

export type IdTokenSignOutcome =
  | { status: 'signed'; token: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason?: string };

export type IdTokenSignerAccess = (
  grantId: string,
  claims: SignableIdTokenClaims
) => Promise<IdTokenSignOutcome>;

export type SignWithIdTokenOutcome =
  | { status: 'signed'; tokens: string[]; idToken: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason?: string };

export type SignerWithIdTokenAccess = (
  grantId: string,
  claims: readonly UtsAccessTokenClaims[],
  idTokenBase: SignableIdTokenBaseClaims
) => Promise<SignWithIdTokenOutcome>;

/**
 * Signs the access tokens and the ID Token in one signer RPC, computing `at_hash` from the first
 * signed access token inside the signer object under the same key and `kid`.
 */
export function signerWithIdTokenAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): SignerWithIdTokenAccess {
  return async (grantId, claims, idTokenBase) => {
    const signer = signerForGrant(grantId);
    let result: SignManyWithIdTokenResult;
    try {
      const deadlineAt = Date.now() + SIGNER_SIGN_DEADLINE_MS;
      const auth = doRpcAuthParam(
        await mintDoRpcAuth(env, config, ctx, {
          class: UTS_SIGNER_DO_CLASS,
          method: 'signManyWithIdToken',
          object: signerRpcIdentity(config, signer),
        })
      );
      if (auth === 'unavailable') return { status: 'unavailable' };
      result = await withCallScope({ deadlineAt }, () =>
        plainRpcResult(
          getSignerStub(env, config, signer, {
            retry: stubRetryForDeadline(deadlineAt),
          }).signManyWithIdToken(claims, idTokenBase, auth)
        )
      );
    } catch (error) {
      console.error(
        JSON.stringify({ event: 'uts.mint.sign_failed', signer, error: String(error) })
      );
      return { status: 'unavailable' };
    }
    if (result.status === 'signed') {
      return { status: 'signed', tokens: result.tokens, idToken: result.idToken };
    }
    if (result.status === 'unavailable') return result;
    console.error(
      JSON.stringify({ event: 'uts.mint.sign_refused', signer, reason: result.reason })
    );
    return { status: 'misconfigured', reason: result.reason };
  };
}

/** Signs one Logout Token with the signer object its `sid` picks. */
export type LogoutTokenSignerAccess = (
  claims: SignableLogoutTokenClaims
) => Promise<IdTokenSignOutcome>;

/**
 * One relying-party token signed by `signer` through `method`; a failed call is `unavailable`, a
 * refused claim set `misconfigured`, as `signerAccess` answers.
 */
async function signRelyingPartyToken(
  env: Env,
  config: UtsConfig,
  ctx: SecretsExecutionContext | undefined,
  method: 'signIdToken' | 'signLogoutToken',
  signer: number,
  claims: SignableIdTokenClaims | SignableLogoutTokenClaims
): Promise<IdTokenSignOutcome> {
  const event = method === 'signIdToken' ? 'uts.mint.id_token_sign' : 'uts.mint.logout_token_sign';
  let result: SignResult;
  try {
    const deadlineAt = Date.now() + SIGNER_SIGN_DEADLINE_MS;
    const auth = doRpcAuthParam(
      await mintDoRpcAuth(env, config, ctx, {
        class: UTS_SIGNER_DO_CLASS,
        method,
        object: signerRpcIdentity(config, signer),
      })
    );
    if (auth === 'unavailable') return { status: 'unavailable' };
    result = await withCallScope({ deadlineAt }, () => {
      const stub = getSignerStub(env, config, signer, { retry: stubRetryForDeadline(deadlineAt) });
      return plainRpcResult(
        method === 'signIdToken'
          ? stub.signIdToken(claims, auth)
          : stub.signLogoutToken(claims, auth)
      );
    });
  } catch (error) {
    console.error(JSON.stringify({ event: `${event}_failed`, signer, error: String(error) }));
    return { status: 'unavailable' };
  }
  if (result.status === 'signed') return { status: 'signed', token: result.token };
  if (result.status === 'unavailable') return result;
  console.error(JSON.stringify({ event: `${event}_refused`, signer, reason: result.reason }));
  return { status: 'misconfigured', reason: result.reason };
}

/** Signs one ID Token with the signer object the grant id picks, as `signerAccess` does. */
export function idTokenSignerAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): IdTokenSignerAccess {
  return async (grantId, claims) =>
    await signRelyingPartyToken(env, config, ctx, 'signIdToken', signerForGrant(grantId), claims);
}

/** Signs one Logout Token with the signer object its `sid` picks, as `signerAccess` does. */
export function logoutTokenSignerAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): LogoutTokenSignerAccess {
  return async claims =>
    await signRelyingPartyToken(
      env,
      config,
      ctx,
      'signLogoutToken',
      signerForGrant(claims.sid),
      claims
    );
}

/**
 * The token response for the signed tokens (`TokenResponseSchema`). `refresh` is the new refresh
 * credential when the call created a grant or rotated a third-party token. `idToken` is the OIDC
 * ID Token of an authorization code exchange that chose an OIDC scope. Every token of one mint
 * carries the grant's `authorization_details`, which the response returns once (RFC 9396 section 7).
 */
export function tokenResponseBody(
  claims: readonly UtsAccessTokenClaims[],
  tokens: readonly string[],
  refresh: { token: string; expiresAt: Date } | null,
  nowMs: number,
  accessLifetimeFromSeconds?: number,
  idToken?: string
): TokenResponse {
  const issued: IssuedToken[] = claims.map((claimSet, index) => ({
    access_token: tokens[index],
    token_type: 'Bearer',
    expires_in: claimSet.exp - (accessLifetimeFromSeconds ?? claimSet.iat),
    audience: claimSet.aud,
    scope: claimSet.scope,
  }));
  const [first] = issued;
  return {
    access_token: first.access_token,
    token_type: 'Bearer',
    expires_in: first.expires_in,
    scope: first.scope,
    issued_tokens: issued,
    ...(idToken === undefined ? {} : { id_token: idToken }),
    ...(claims[0].authorization_details === undefined
      ? {}
      : { authorization_details: claims[0].authorization_details }),
    ...(refresh === null
      ? {}
      : {
          refresh_token: refresh.token,
          refresh_token_expires_in: Math.max(
            1,
            Math.floor((refresh.expiresAt.getTime() - nowMs) / 1000)
          ),
        }),
  };
}
