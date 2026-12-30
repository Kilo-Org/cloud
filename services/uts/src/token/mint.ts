import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import { createHash } from 'node:crypto';
import { decodeProtectedHeader } from 'jose';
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
  utsRpcAuthBucketEndMs,
  utsScopeEntry,
  wireScopeOf,
} from '@kilocode/uts-contracts';
import {
  classifyDurableObjectFailure,
  MIN_STUB_RETRY_TIMEOUT_MS,
  stubRetryForDeadline,
  withCallScope,
} from '@kilocode/worker-utils';
import {
  KEYS_READ_TIMEOUT_MS,
  UTS_SIGNER_DO_CLASS,
  doRpcAuthParam,
  doRpcSecretSource,
  mintDoRpcAuth,
  signerRpcIdentity,
} from '../dos/rpc-auth';
import { getSignerStub } from '../dos/stubs';
import type {
  RelyingPartySignOptions,
  SignManyResult,
  SignManyWithIdTokenResult,
  SignResult,
} from '../dos/UtsSignerDO';
import type { Env, UtsConfig } from '../env';
import type { Minted } from '../grants/store';
import { rfc8176AmrOf } from '../keys/amr';
import { type IdTokenSigningAlg, isIdTokenSigningAlg } from '../keys/ed25519';
import { shake256 } from '../keys/shake256';
import {
  type SignableIdTokenBaseClaims,
  type SignableIdTokenClaims,
  type SignableLogoutTokenClaims,
  SignableIdTokenBaseClaimsSchema,
  SignableLogoutTokenClaimsSchema,
  UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
  UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS,
} from '../keys/claims';
import { signerForGrant } from '../keys/signer-choice';
import { base64url } from './credentials';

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
  expiresAtSeconds = Infinity,
  dpopJkt?: Uint8Array
): UtsAccessTokenClaims[] {
  const cnf =
    config.bindDpopAccessTokens === true && dpopJkt !== undefined
      ? { jkt: base64url(dpopJkt) }
      : undefined;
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
      // Only an interactive sign-in carries the proven organization.
      ...(minted.ssoOrganizationId != null ? { sso_org: minted.ssoOrganizationId } : {}),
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
      ...(cnf === undefined ? {} : { cnf }),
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

/** Upper bound on the DO RPC bundle read a signing call may trigger before its own deadline. */
export const SIGNER_DO_RPC_MINT_TIMEOUT_MS = KEYS_READ_TIMEOUT_MS;

const AUTH_CACHE_MAX_ENTRIES = 64;

/** One initial attempt plus at most one retry after a signer Durable Object reset. */
const MAX_SIGNER_RESET_ATTEMPTS = 2;

type SignerRpcResult = SignResult | SignManyResult | SignManyWithIdTokenResult;

/**
 * Runs one stateless signer RPC, retrying once with a fresh stub when the Durable Object resets
 * mid-call while the signing deadline still has time left.
 */
async function callSignerRpc<R extends SignerRpcResult>(
  env: Env,
  config: UtsConfig,
  signer: number,
  deadlineAt: number,
  call: (stub: ReturnType<typeof getSignerStub>) => PromiseLike<R>
): Promise<R> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return (await withCallScope({ deadlineAt }, () =>
        plainRpcResult(
          call(getSignerStub(env, config, signer, { retry: stubRetryForDeadline(deadlineAt) }))
        )
      )) as R;
    } catch (error) {
      if (
        attempt < MAX_SIGNER_RESET_ATTEMPTS &&
        classifyDurableObjectFailure(error) === 'reset' &&
        Date.now() < deadlineAt
      ) {
        continue;
      }
      throw error;
    }
  }
}

/** A bounded LRU map whose entries carry an absolute expiry and are invalidated explicitly. */
class BucketCache<T> {
  readonly #entries = new Map<string, { value: T; expiresAt: number }>();
  #generation = 0;

  constructor(readonly maxEntries: number) {}

  /** The current invalidation generation; captures prevent in-flight writes after a clear. */
  get generation(): number {
    return this.#generation;
  }

  get(key: string, nowMs: number): T | undefined {
    const entry = this.#entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.expiresAt <= nowMs) {
      this.#entries.delete(key);
      return undefined;
    }
    this.#entries.delete(key);
    this.#entries.set(key, entry);
    return entry.value;
  }

  set(
    key: string,
    value: T,
    expiresAt: number,
    generation: number,
    nowMs: number = Date.now()
  ): void {
    if (generation !== this.#generation || expiresAt <= nowMs) return;
    this.#entries.delete(key);
    this.#entries.set(key, { value, expiresAt });
    while (this.#entries.size > this.maxEntries) {
      const oldest = this.#entries.keys().next().value;
      if (oldest === undefined) break;
      this.#entries.delete(oldest);
    }
  }

  invalidate(): void {
    this.#generation += 1;
    this.#entries.clear();
  }
}

const signerDoRpcTokens = new BucketCache<string>(AUTH_CACHE_MAX_ENTRIES);

const encoder = new TextEncoder();

/**
 * A collision-free cache fingerprint of the given parts. The map keys hold only this digest, never
 * a plaintext secret, and JSON encoding prevents delimiter collisions between parts.
 */
async function cacheFingerprint(parts: readonly string[]): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest('SHA-256', encoder.encode(JSON.stringify(parts)))
  );
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Explicit invalidation for the signer DO RPC token cache. */
export function invalidateSignerAuthCache(): void {
  signerDoRpcTokens.invalidate();
}

/** Mints one DO RPC token per target, secret source and bucket, caching only successes. */
async function mintSignerDoRpcAuth(
  env: Env,
  config: UtsConfig,
  ctx: SecretsExecutionContext | undefined,
  target: { class: string; method: string; object: string },
  startedAt: number,
  deadlineAt: number
): Promise<string> {
  const generation = signerDoRpcTokens.generation;
  const key = await cacheFingerprint([
    target.class,
    target.method,
    target.object,
    doRpcSecretSource(env),
  ]);
  const cached = signerDoRpcTokens.get(key, startedAt);
  if (cached !== undefined) return cached;
  const remainingMs = deadlineAt - Date.now();
  const mintBudgetMs = remainingMs - MIN_STUB_RETRY_TIMEOUT_MS;
  if (mintBudgetMs <= 0) return 'unavailable';
  const minted = await mintDoRpcAuth(env, config, ctx, target, {
    nowMs: startedAt,
    bundleTimeoutMs: Math.min(SIGNER_DO_RPC_MINT_TIMEOUT_MS, mintBudgetMs),
  });
  const auth = doRpcAuthParam(minted);
  if (auth !== 'unavailable') {
    signerDoRpcTokens.set(key, auth, utsRpcAuthBucketEndMs(startedAt), generation);
  }
  return auth;
}

export function signerAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): SignerAccess {
  return async (grantId, claims) => {
    const signer = signerForGrant(grantId);
    let result: SignManyResult;
    try {
      const startedAt = Date.now();
      const deadlineAt = startedAt + SIGNER_SIGN_DEADLINE_MS;
      const auth = await mintSignerDoRpcAuth(
        env,
        config,
        ctx,
        {
          class: UTS_SIGNER_DO_CLASS,
          method: 'signMany',
          object: signerRpcIdentity(config, signer),
        },
        startedAt,
        deadlineAt
      );
      if (auth === 'unavailable' || Date.now() >= deadlineAt) return { status: 'unavailable' };
      result = await callSignerRpc<SignManyResult>(env, config, signer, deadlineAt, stub =>
        stub.signMany(claims, auth, deadlineAt)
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

export type SignWithIdTokenOutcome =
  | { status: 'signed'; tokens: string[]; idToken: string }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason?: string };

export type SignWithIdTokenAccess = (
  grantId: string,
  claims: readonly UtsAccessTokenClaims[],
  idClaims: SignableIdTokenBaseClaims,
  options?: RelyingPartySignOptions
) => Promise<SignWithIdTokenOutcome>;

/** Reads the signing algorithm from a compact JWS header, falling back to `EdDSA` if unparsable. */
export function signingAlgOfJwt(jwt: string): IdTokenSigningAlg {
  try {
    const header = decodeProtectedHeader(jwt);
    if (isIdTokenSigningAlg(header.alg)) return header.alg;
  } catch {
    // Non-JWT synthetic inputs in unit tests fall back to EdDSA.
  }
  return 'EdDSA';
}

/**
 * Computes OIDC `at_hash` per *OpenID Connect Token Hash Algorithms 1.0* Table 1, and OIDC Core
 * 3.1.3.6 for `ES384`:
 * - `ML-DSA-87`: left 32 octets of `SHAKE256(ASCII(accessToken), 64)` base64url-encoded (43 chars).
 * - `EdDSA` (Ed25519): left 32 octets of `SHA-512(ASCII(accessToken))` base64url-encoded (43 chars).
 * - `ES384`: left 24 octets of `SHA-384(ASCII(accessToken))` base64url-encoded (32 chars).
 */
export async function computeAtHash(accessToken: string, alg: IdTokenSigningAlg): Promise<string> {
  const bytes = new TextEncoder().encode(accessToken);
  if (alg === 'ML-DSA-87') {
    return base64url(shake256(bytes, 64).subarray(0, 32));
  }
  const hash = alg === 'ES384' ? 'SHA-384' : 'SHA-512';
  const digest = new Uint8Array(await crypto.subtle.digest(hash, bytes));
  return base64url(digest.subarray(0, digest.length / 2));
}

/**
 * The ID Token claims of an authorization code exchange that chose an OIDC scope (OIDC Core 2 and
 * 3.1.3.6): `aud` is the client, and `at_hash` binds `accessToken`, the response's first token,
 * using the hash paired with the ID Token's signing algorithm (`computeAtHash`). `amr` carries the
 * sign-in's RFC 8176 values, never the UTS method names access tokens carry.
 */
export async function idTokenClaims(
  config: UtsConfig,
  clientId: string,
  minted: Minted,
  accessToken: string,
  nowSeconds: number,
  alg: IdTokenSigningAlg
): Promise<SignableIdTokenClaims> {
  const base = idTokenBaseClaims(config, clientId, minted, nowSeconds);
  return { ...base, at_hash: await computeAtHash(accessToken, alg) };
}

/**
 * The ID Token base claims of an authorization code exchange that chose an OIDC scope (per OpenID
 * Connect Core), before the signer binds `at_hash` to the access token. `amr` carries the sign-in's
 * RFC 8176 values, never the UTS method names access tokens carry.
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
    auth_time: Math.floor((oidc?.provenAuthTime ?? minted.authTime).getTime() / 1000),
    ...(amr.length === 0 ? {} : { amr }),
    acr: acrOfAmr(minted.amr),
    ...(oidc?.nonce == null ? {} : { nonce: oidc.nonce }),
    ...(oidc?.sid == null ? {} : { sid: oidc.sid }),
    ...(oidc?.email == null
      ? {}
      : { email: oidc.email.address, email_verified: oidc.email.verified }),
  });
}

/** Signs one access-token batch and its OIDC ID token in one signer RPC. */
export function signerWithIdTokenAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): SignWithIdTokenAccess {
  return async (grantId, claims, idClaims, options) => {
    const signer = signerForGrant(grantId);
    let result: SignManyWithIdTokenResult;
    try {
      const startedAt = Date.now();
      const deadlineAt = startedAt + SIGNER_SIGN_DEADLINE_MS;
      const auth = await mintSignerDoRpcAuth(
        env,
        config,
        ctx,
        {
          class: UTS_SIGNER_DO_CLASS,
          method: 'signManyWithIdToken',
          object: signerRpcIdentity(config, signer),
        },
        startedAt,
        deadlineAt
      );
      if (auth === 'unavailable' || Date.now() >= deadlineAt) return { status: 'unavailable' };
      const signOptions = { ...options, deadlineAt };
      result = await callSignerRpc<SignManyWithIdTokenResult>(
        env,
        config,
        signer,
        deadlineAt,
        stub => stub.signManyWithIdToken(claims, idClaims, auth, signOptions)
      );
    } catch (error) {
      console.error(
        JSON.stringify({
          event: 'uts.mint.sign_with_id_token_failed',
          signer,
          error: String(error),
        })
      );
      return { status: 'unavailable' };
    }
    if (result.status === 'signed') {
      if (options?.alg !== undefined && signingAlgOfJwt(result.idToken) !== options.alg) {
        console.error(
          JSON.stringify({ event: 'uts.mint.sign_with_id_token_alg_mismatch', signer })
        );
        return { status: 'unavailable' };
      }
      return { status: 'signed', tokens: result.tokens, idToken: result.idToken };
    }
    if (result.status === 'unavailable') return result;
    if (result.status === 'refused' && result.reason === 'alg_mismatch') {
      console.error(JSON.stringify({ event: 'uts.mint.sign_with_id_token_alg_mismatch', signer }));
      return { status: 'unavailable' };
    }
    console.error(
      JSON.stringify({
        event: 'uts.mint.sign_with_id_token_refused',
        signer,
        reason: result.reason,
      })
    );
    return { status: 'misconfigured', reason: result.reason };
  };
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
  claims: SignableIdTokenClaims,
  options?: RelyingPartySignOptions
) => Promise<IdTokenSignOutcome>;

/** Signs one Logout Token with the signer object its `sid` picks. */
export type LogoutTokenSignerAccess = (
  claims: SignableLogoutTokenClaims,
  options?: RelyingPartySignOptions
) => Promise<IdTokenSignOutcome>;

/** The RFC 1035 DNS hostname bound used when logging a third-party client host. */
const MAX_LOGGED_CLIENT_HOST_LENGTH = 253;

function loggedClientHost(clientId: string): string | null {
  try {
    const url = new URL(clientId);
    if (url.protocol !== 'https:') return null;
    return url.hostname.length > 0 && url.hostname.length <= MAX_LOGGED_CLIENT_HOST_LENGTH
      ? url.hostname
      : null;
  } catch {
    return null;
  }
}

/**
 * Records each token signed with the CNSA 1.0 `ES384` algorithm, which NSA PP-26-4956 allows only
 * until its clients move to `ML-DSA-87`, so the clients that still ask for it stay visible.
 */
export function logLegacyAlgUsed(tokenKind: 'id_token' | 'logout_token', clientId: string): void {
  const clientHost = loggedClientHost(clientId);
  console.log(
    JSON.stringify({
      event: 'uts.oidc.legacy_alg_used',
      tokenKind,
      alg: 'ES384',
      ...(clientHost === null ? {} : { clientHost }),
      clientRef: `sha256:${createHash('sha256').update(clientId).digest('base64url')}`,
    })
  );
}

/**
 * One relying-party token signed by `signer` through `method`; a failed call is `unavailable`, a
 * refused claim set `misconfigured`, as `signerAccess` answers. A signer whose current key does not
 * have the algorithm `options` names refuses, and one still on the release before `options` signs
 * with that key, which the client refuses, or refuses the shorter `ES384` `at_hash`; each of these
 * answers is `unavailable` too.
 */
async function signRelyingPartyToken(
  env: Env,
  config: UtsConfig,
  ctx: SecretsExecutionContext | undefined,
  method: 'signIdToken' | 'signLogoutToken',
  signer: number,
  claims: SignableIdTokenClaims | SignableLogoutTokenClaims,
  options: RelyingPartySignOptions | undefined
): Promise<IdTokenSignOutcome> {
  const event = method === 'signIdToken' ? 'uts.mint.id_token_sign' : 'uts.mint.logout_token_sign';
  let result: SignResult;
  try {
    const startedAt = Date.now();
    const deadlineAt = startedAt + SIGNER_SIGN_DEADLINE_MS;
    const auth = await mintSignerDoRpcAuth(
      env,
      config,
      ctx,
      {
        class: UTS_SIGNER_DO_CLASS,
        method,
        object: signerRpcIdentity(config, signer),
      },
      startedAt,
      deadlineAt
    );
    if (auth === 'unavailable' || Date.now() >= deadlineAt) return { status: 'unavailable' };
    const signOptions = { ...options, deadlineAt };
    result = await callSignerRpc<SignResult>(env, config, signer, deadlineAt, stub =>
      method === 'signIdToken'
        ? stub.signIdToken(claims, auth, signOptions)
        : stub.signLogoutToken(claims, auth, signOptions)
    );
  } catch (error) {
    console.error(JSON.stringify({ event: `${event}_failed`, signer, error: String(error) }));
    return { status: 'unavailable' };
  }
  if (result.status === 'signed') {
    if (options?.alg !== undefined && signingAlgOfJwt(result.token) !== options.alg) {
      console.error(JSON.stringify({ event: `${event}_alg_mismatch`, signer }));
      return { status: 'unavailable' };
    }
    return { status: 'signed', token: result.token };
  }
  if (result.status === 'unavailable') return result;
  if (result.status === 'refused' && result.reason === 'alg_mismatch') {
    console.error(JSON.stringify({ event: `${event}_alg_mismatch`, signer }));
    return { status: 'unavailable' };
  }
  console.error(JSON.stringify({ event: `${event}_refused`, signer, reason: result.reason }));
  if (method === 'signIdToken' && options?.alg === 'ES384' && result.reason === 'invalid_claims') {
    // These claims passed the same schema here, so the signer is on the release before `ES384`.
    return { status: 'unavailable' };
  }
  return { status: 'misconfigured', reason: result.reason };
}

/** Signs one ID Token with the signer object the grant id picks, as `signerAccess` does. */
export function idTokenSignerAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): IdTokenSignerAccess {
  return async (grantId, claims, options) =>
    await signRelyingPartyToken(
      env,
      config,
      ctx,
      'signIdToken',
      signerForGrant(grantId),
      claims,
      options
    );
}

/** Signs one Logout Token with the signer object its `sid` picks, as `signerAccess` does. */
export function logoutTokenSignerAccess(
  env: Env,
  config: UtsConfig,
  ctx?: SecretsExecutionContext
): LogoutTokenSignerAccess {
  return async (claims, options) =>
    await signRelyingPartyToken(
      env,
      config,
      ctx,
      'signLogoutToken',
      signerForGrant(claims.sid),
      claims,
      options
    );
}

/**
 * The token response for the signed tokens (`TokenResponseSchema`). `refresh` is the new refresh
 * credential when the call created a grant or rotated a third-party token. `idToken` is the OIDC
 * ID Token of an authorization code exchange that chose an OIDC scope. Every token of one mint
 * carries the grant's `authorization_details`, which the response returns once (RFC 9396 section 7).
 * `scope` names an OIDC scope by the wire words the client asked for, so the client can send the
 * value back; the token's own `scope` claim keeps the UTS scope.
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
    token_type: claimSet.cnf !== undefined ? 'DPoP' : 'Bearer',
    expires_in: claimSet.exp - (accessLifetimeFromSeconds ?? claimSet.iat),
    audience: claimSet.aud,
    scope: wireScopeOf(claimSet.scope),
  }));
  const [first] = issued;
  return {
    access_token: first.access_token,
    token_type: first.token_type,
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
