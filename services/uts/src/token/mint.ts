import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  type IssuedToken,
  type TokenResponse,
  type UtsAccessTokenClaims,
  KILO_API_HOME_WIDGET_SCOPE,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UtsAccessTokenClaimsSchema,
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
import type { SignManyResult } from '../dos/UtsSignerDO';
import type { Env, UtsConfig } from '../env';
import type { Minted } from '../grants/store';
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
      auth_time: Math.floor(minted.authTime.getTime() / 1000),
      amr: minted.amr,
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
 * The token response for the signed tokens (`TokenResponseSchema`). `refresh` is the new refresh
 * credential when the call created a grant or rotated a third-party token.
 */
export function tokenResponseBody(
  claims: readonly UtsAccessTokenClaims[],
  tokens: readonly string[],
  refresh: { token: string; expiresAt: Date } | null,
  nowMs: number,
  accessLifetimeFromSeconds?: number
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
