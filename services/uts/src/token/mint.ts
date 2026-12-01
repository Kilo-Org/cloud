import {
  type IssuedToken,
  type TokenResponse,
  type UtsAccessTokenClaims,
  UTS_ACCESS_TOKEN_LIFETIME_SECONDS,
  UtsAccessTokenClaimsSchema,
  audienceOfScope,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import {
  DEFAULT_DO_RETRY_CONFIG,
  isMissingDurableObjectMethod,
  withDORetry,
} from '@kilocode/worker-utils';
import { SIGNING_CONTINUATION_MS } from '../dos/signing-continuations';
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
  nowSeconds: number
): UtsAccessTokenClaims[] {
  return minted.scopes.map((scope, index) =>
    UtsAccessTokenClaimsSchema.parse({
      iss: config.endpoints.issuer,
      exp: nowSeconds + accessTokenLifetimeSeconds(scope),
      aud: audienceOfScope(scope),
      sub: minted.subjectId,
      client_id: clientId,
      iat: nowSeconds,
      jti: minted.tokenIds[index],
      scope,
      ...(minted.orgId === null ? {} : { org: minted.orgId }),
      sid: grantId,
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
  | { status: 'misconfigured' };

export type SignBatch = (claims: readonly UtsAccessTokenClaims[]) => Promise<SignOutcome>;

export type SignerAccess = (
  grantId: string,
  claims: readonly UtsAccessTokenClaims[]
) => Promise<SignOutcome>;

export type PrepareCommittedSigning = (
  grantId: string
) => Promise<
  { status: 'ready'; signBatch: SignBatch } | { status: 'unavailable' | 'misconfigured' }
>;

export function signerAccess(env: Env, config: UtsConfig): SignerAccess {
  return async (grantId, claims) =>
    signOnShard(env, config, await signerForGrant(grantId), claims, 'legacy');
}

/** Choose the protocol on the target signer before a one-shot grant consumes its input. */
export function prepareCommittedSigning(
  env: Env,
  config: UtsConfig,
  override: SignerAccess | null = null
): PrepareCommittedSigning {
  return async grantId => {
    if (override !== null) {
      return { status: 'ready', signBatch: claims => override(grantId, claims) };
    }
    const signer = await signerForGrant(grantId);
    let protocol: 'committed' | 'legacy';
    try {
      const status = await getSignerStub(env, config, signer).committedSigningStatus();
      if (status !== 'supported') return { status: 'misconfigured' };
      protocol = 'committed';
    } catch (error) {
      if (!isMissingDurableObjectMethod(error, 'committedSigningStatus')) {
        console.error(
          JSON.stringify({ event: 'uts.mint.sign_probe_failed', signer, error: String(error) })
        );
        return { status: 'unavailable' };
      }
      protocol = 'legacy';
    }
    return {
      status: 'ready',
      signBatch: claims => signOnShard(env, config, signer, claims, protocol),
    };
  };
}

async function signOnShard(
  env: Env,
  config: UtsConfig,
  signer: number,
  claims: readonly UtsAccessTokenClaims[],
  protocol: 'legacy' | 'committed'
): Promise<SignOutcome> {
  let result: SignManyResult;
  try {
    if (protocol === 'committed') {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const expiresAt = Date.now() + SIGNING_CONTINUATION_MS;
      // A lost reply may have committed a receipt. Even after a rollback, retry only this RPC.
      result = await withDORetry(
        () => getSignerStub(env, config, signer),
        async stub => {
          const reply = await stub.signCommittedBatch(claims, { key, expiresAt });
          try {
            return { ...reply };
          } finally {
            reply[Symbol.dispose]?.();
          }
        },
        'uts.mint.continue_issuance',
        {
          ...DEFAULT_DO_RETRY_CONFIG,
          maxAttempts: 2,
          scope: { deadlineAt: expiresAt },
        }
      );
    } else {
      result = await getSignerStub(env, config, signer).signMany(claims);
    }
  } catch (error) {
    console.error(JSON.stringify({ event: 'uts.mint.sign_failed', signer, error: String(error) }));
    return { status: 'unavailable' };
  }
  if (result.status === 'signed') return { status: 'signed', tokens: result.tokens };
  if (result.status === 'unavailable') return result;
  console.error(JSON.stringify({ event: 'uts.mint.sign_refused', signer, reason: result.reason }));
  return { status: 'misconfigured' };
}

/**
 * The token response for the signed tokens (`TokenResponseSchema`). `refresh` is the new refresh
 * credential when the call created a grant or rotated a third-party token.
 */
export function tokenResponseBody(
  claims: readonly UtsAccessTokenClaims[],
  tokens: readonly string[],
  refresh: { token: string; expiresAt: Date } | null,
  nowMs: number
): TokenResponse {
  const issued: IssuedToken[] = claims.map((claimSet, index) => ({
    access_token: tokens[index],
    token_type: 'Bearer',
    expires_in: claimSet.exp - claimSet.iat,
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
