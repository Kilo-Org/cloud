import { isAccessTokenType, TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import {
  KILO_WEB_CLIENT_ID,
  THIRD_PARTY_CLIENTS,
  UTS_ACCOUNT_AUDIENCE,
  UTS_KEY_SET_COPY_MS,
  UTS_KEY_SET_SHARD_DEADLINE_MS,
  UTS_SIGNER_KEYS_HOLD_MS,
  UtsAccessTokenClaimsSchema,
  UtsTokenKidSchema,
  signerOfSignerKid,
  type SignerKeysRead,
  type UtsAccessTokenClaims,
  type UtsDecisionBinding,
  type UtsPublicJwk,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { decodeProtectedHeader, importJWK, jwtVerify } from 'jose';
import {
  verifyResourceDpopProof,
  type DpopFailureReason,
  type DpopReplayCheck,
  type DpopRequestInput,
} from '@kilocode/verify';
import { PAT_PREFIX } from '@kilocode/verify/pat-format';
import type { UtsConfig } from '../env';
import { isUtsSigningAlg } from '../keys/ed25519';
import { identifyClient } from '../oauth/clients';
import { type MintClient, clientAllowsScope } from '../scopes/policy';

/**
 * The account API's check of a UTS access token (design 7, the rows that apply to a UTS token
 * verified by UTS itself): EdDSA or ML-DSA-87 with a `uts-token-` key of the signer objects, `typ` `at+jwt`,
 * the environment's issuer, the `uts` audience, time with 60 seconds of skew, the claim profile of
 * `UtsAccessTokenClaimsSchema`, the route's one scope, and a client that the scope registry allows
 * for that scope. `/authorize` and `/token` enforce `clientScopeRefusal` too, and this check
 * repeats the registry client allowlist so a token of another client stays off the account API.
 * Every account route acts on a session, so its scope is registered with `requiresSession`, and
 * the token must name its session (`sid`): a CLI grant, or the browser session of a `kilo-web`
 * token; a PAT names none and is refused.
 * Revocation needs no feed here: every account statement reads that session for the token's
 * subject, so an ended session, or one of another account, fails there.
 */

/** RFC 6750 section 2.1: `Bearer` (any case, RFC 9110 section 11.1), 1*SP, and a b64token. */
export const BEARER = /^Bearer +([A-Za-z0-9\-._~+/]+=*)$/i;
/** RFC 6750 / RFC 9449 §7.1: `Bearer` or `DPoP` (any case), 1*SP, and a b64token. */
const ACCOUNT_AUTH = /^(Bearer|DPoP) +([A-Za-z0-9\-._~+/]+=*)$/i;

export type KeyLookup =
  | { status: 'found'; key: UtsPublicJwk }
  | { status: 'unknown' }
  | { status: 'unavailable' };

/** The public key with `kid`, from the signer keys a key-set shard holds. */
export type AccessTokenKeys = (kid: string) => Promise<KeyLookup>;

export type AccountCaller = {
  /** The token's `sub`: the only account the call can act for. */
  accountId: string;
  /** The token's `sid`: a CLI grant id, or a browser session id for `kilo-web`. */
  grantId: string;
  /** The organization the token is bound to, when it is. */
  orgId: string | null;
  /**
   * The token's signing `kid`. Every account statement refuses this token while the key is
   * revoked, so a token minted under a key removed in an emergency stops working on this API too.
   */
  kid: string;
  /** The token's signed approval-decision binding, when it carries one. */
  decisionBinding?: UtsDecisionBinding;
};

export type BearerCheck =
  | { status: 'ok'; caller: AccountCaller }
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'invalid_dpop'; reason: DpopFailureReason }
  | { status: 'insufficient_scope' }
  | { status: 'invalid_scope' }
  /** The scope registry does not allow the token's client for the route's scope. */
  | { status: 'client_not_allowed' }
  | { status: 'unavailable' };

/**
 * A signer key list the isolate read is reused for this long for a `kid` it holds. A signer
 * publishes its next key long before it signs with it (design 5.7); a `kid` the copy lacks reads
 * again once the copy is 5 seconds old (`ACCESS_TOKEN_KEYS_RECHECK_MS`).
 */
export const ACCESS_TOKEN_KEYS_FRESH_MS = 10 * 1000;

/**
 * A `kid` missing from the copy reads the key set again only once the copy is this old, as old as
 * the key-set shard's own copy, so tokens under made-up kids cost at most one Durable Object call
 * per isolate per 5 seconds.
 */
export const ACCESS_TOKEN_KEYS_RECHECK_MS = UTS_KEY_SET_COPY_MS;
/** Matches `KEY_SET_SHARD_DEADLINE_MS` so an abandoned Workers request cannot leak a read slot. */
export const ACCESS_TOKEN_KEYS_LEASE_MS = UTS_KEY_SET_SHARD_DEADLINE_MS;
/**
 * Hard ceiling for serving a warm copy while a healthy default-policy refresh is in flight: well
 * inside the 24-hour key-set hold and emergency `kid` revocation floor.
 */
export const ACCESS_TOKEN_KEYS_MAX_GRACE_MS = 60 * 60 * 1000;
const MAX_IN_FLIGHT_READS = 2;
const STALE_CONTENDER_POLL_MS = 10;
const STALE_CONTENDER_MAX_POLLS = 20;

/**
 * The isolate's copy of the signer keys of one environment, as plain data: no promise is shared
 * between requests (design 7). Expiring leases bound concurrent reads without leaking slots if
 * workerd abandons a cancelled request without running `finally`. A late read cannot replace a
 * newer copy.
 */
export type AccessTokenKeyCopy = {
  copy: {
    keys: UtsPublicJwk[];
    /**
     * The signers the read could not answer for, whose keys it does not hold. A `kid` of one of
     * them is `unavailable` (503), never `unknown` (401): an outage must not sign a user out.
     */
    unavailableSigners: number[];
    readAt: number;
    /**
     * Each signer's own last-good read time, aligned by signer index. The copy's `readAt` is
     * when the isolate last read the shard; a held signer's keys keep their original age here
     * so an outage can never refresh them past the 24-hour hold.
     */
    readAts?: readonly (number | null)[];
  } | null;
  attemptedAt?: number;
  leases?: Map<number, number>;
  failedAt?: number;
  readOrder?: number;
};

let nextReadOrder = 0;

export type KeyCopyOptions = {
  freshMs?: number;
  recheckMs?: number;
  failureHoldMs?: number;
  leaseMs?: number;
};

/** One read of the signer keys a key-set shard holds. */
export type KeySetRead = () => Promise<SignerKeysRead>;

/** The non-secret parameters that tell one public key from another. */
function publicMaterialOf(jwk: UtsPublicJwk): string {
  switch (jwk.kty) {
    case 'OKP':
      return jwk.x;
    case 'AKP':
      return jwk.pub;
    case 'EC':
      return `${jwk.x}.${jwk.y}`;
  }
}

/**
 * The key with `kid` from the key-set shard this isolate reads (the shard the `SignerKeys`
 * entrypoint uses), through the isolate's copy: an account request makes a Durable Object call
 * only when the copy is over 10 seconds old, or over 5 seconds old and lacks `kid`. The check runs
 * before the token's signature is verified, so without the copy every request with any token
 * under a well-formed kid would cost a call. A failed shard call or a refused shard is
 * `unavailable` and leaves the copy as it was. A `kid` a signer did not answer for is
 * `unavailable` too, so a token of an outage-affected signer gets a retry, not a sign-out.
 */
export function cachedAccessTokenKeys(
  held: AccessTokenKeyCopy,
  read: KeySetRead,
  {
    freshMs = ACCESS_TOKEN_KEYS_FRESH_MS,
    recheckMs = ACCESS_TOKEN_KEYS_RECHECK_MS,
    failureHoldMs = 0,
    leaseMs = ACCESS_TOKEN_KEYS_LEASE_MS,
  }: KeyCopyOptions = {}
): AccessTokenKeys {
  const find = (
    keys: readonly UtsPublicJwk[],
    unavailableSigners: readonly number[],
    kid: string,
    readAts?: readonly (number | null)[]
  ): KeyLookup => {
    const key = keys.find(candidate => candidate.kid === kid);
    // An ID Token hint under an `ES384` OIDC kid resolves here too, through the same signer.
    const signer = signerOfSignerKid(kid);
    if (key !== undefined) {
      const signerReadAt = signer === null ? null : (readAts?.[signer] ?? null);
      if (signerReadAt !== null && Date.now() - signerReadAt >= UTS_SIGNER_KEYS_HOLD_MS) {
        return { status: 'unavailable' };
      }
      return { status: 'found', key };
    }
    return signer !== null && unavailableSigners.includes(signer)
      ? { status: 'unavailable' }
      : { status: 'unknown' };
  };
  return async kid => {
    const startedAt = Date.now();
    const copy = held.copy;
    const age = copy === null ? Infinity : startedAt - copy.readAt;
    const found =
      copy === null ? undefined : find(copy.keys, copy.unavailableSigners, kid, copy.readAts);
    if (found !== undefined && (age < recheckMs || (age < freshMs && found.status === 'found'))) {
      return found;
    }
    // The failure hold is counted from the copy's read, at the moment the failure settles: a
    // read that started inside the hold but settles after it must not serve the expired copy.
    const unavailable = (): KeyLookup => {
      const current = held.copy;
      if (current === null || Date.now() - current.readAt >= failureHoldMs) {
        return { status: 'unavailable' };
      }
      const currentFound = find(current.keys, current.unavailableSigners, kid, current.readAts);
      return currentFound.status === 'found' ? currentFound : { status: 'unavailable' };
    };
    if (failureHoldMs > 0 && held.failedAt !== undefined && startedAt - held.failedAt < recheckMs) {
      return unavailable();
    }
    const leases = (held.leases ??= new Map());
    for (const [id, expiresAt] of leases) {
      if (expiresAt <= startedAt) leases.delete(id);
    }
    if (copy === null) {
      if (leases.size >= MAX_IN_FLIGHT_READS) return { status: 'unavailable' };
    } else if (failureHoldMs > 0) {
      if (held.attemptedAt !== undefined && startedAt - held.attemptedAt < recheckMs) {
        return unavailable();
      }
      held.attemptedAt = startedAt;
    } else {
      // Default policy (`failureHoldMs = 0`): while a healthy refresh is in flight (and no prior
      // refresh has failed since the last good copy), serve a known key from the held copy only
      // inside the hard grace ceiling. Past that ceiling, never serve the stale copy; let up to
      // MAX_IN_FLIGHT_READS read directly, and let extra contenders wait briefly for a fresh copy
      // without sharing the refreshing request's RPC promise.
      if (
        leases.size > 0 &&
        held.failedAt === undefined &&
        found?.status === 'found' &&
        age < ACCESS_TOKEN_KEYS_MAX_GRACE_MS
      ) {
        return found;
      }
      if (leases.size >= MAX_IN_FLIGHT_READS) {
        if (held.failedAt === undefined && found?.status === 'found') {
          for (let step = 0; step < STALE_CONTENDER_MAX_POLLS; step++) {
            const delay = Promise.withResolvers<void>();
            setTimeout(delay.resolve, STALE_CONTENDER_POLL_MS);
            await delay.promise;
            const current = held.copy;
            if (current !== null && current !== copy && Date.now() - current.readAt < freshMs) {
              return find(current.keys, current.unavailableSigners, kid, current.readAts);
            }
            if (leases.size === 0) break;
          }
        }
        return { status: 'unavailable' };
      }
    }
    const readOrder = ++nextReadOrder;
    leases.set(readOrder, startedAt + leaseMs);
    let result: SignerKeysRead | undefined;
    try {
      result = await read();
    } catch (error) {
      console.error(JSON.stringify({ event: 'uts.account.keys_failed', error: String(error) }));
    } finally {
      leases.delete(readOrder);
    }
    if (result?.status !== 'answered') {
      if ((held.readOrder ?? 0) < readOrder) {
        held.failedAt = Math.max(startedAt, held.failedAt ?? -Infinity);
      }
      return unavailable();
    }
    const latestReadAt = Math.max(
      0,
      ...result.answer.signers.flatMap(entry => (entry.status === 'ok' ? [entry.readAt] : []))
    );
    const heldSigners = new Set(result.answer.heldSigners ?? []);
    // A signer answers `ok` with held keys when its object failed: those keys are not this
    // read's answer, so a `kid` it lacks is a retry (503), never an unknown key (401). The age
    // bound covers an answer of an earlier release, which did not name its held signers.
    const unavailableSigners = result.answer.signers.flatMap(entry =>
      entry.status !== 'ok' ||
      heldSigners.has(entry.signer) ||
      entry.readAt < latestReadAt ||
      startedAt - entry.readAt > ACCESS_TOKEN_KEYS_FRESH_MS
        ? [entry.signer]
        : []
    );
    const evictedOidcKids = new Set(result.answer.evictedOidcKids ?? []);
    const keys = result.answer.signers.flatMap(entry =>
      entry.status === 'ok'
        ? evictedOidcKids.size === 0
          ? entry.keys
          : entry.keys.filter(candidate => !evictedOidcKids.has(candidate.kid))
        : []
    );
    // `readAts` is consumed by signer index, but the answer guarantees each signer's identity,
    // not the entries' order: index by `entry.signer`, never by position.
    const readAts: (number | null)[] = [];
    for (const entry of result.answer.signers) {
      readAts[entry.signer] = entry.status === 'ok' ? entry.readAt : null;
    }
    if ((held.readOrder ?? 0) < readOrder) {
      held.readOrder = readOrder;
      held.copy = { keys, unavailableSigners, readAt: startedAt, readAts };
      if ((held.failedAt ?? -Infinity) <= startedAt) delete held.failedAt;
    }
    return find(keys, unavailableSigners, kid, readAts);
  };
}

type AccessTokenCheck =
  | { status: 'ok'; claims: UtsAccessTokenClaims; kid: string }
  | { status: 'invalid' }
  | { status: 'unavailable' };

/**
 * Imported signer keys by kid and public material, so a verification does not re-import the same JWK on
 * every request. Only resolved keys are stored (never a promise), bounded to the newest 128
 * entries; a signing key is public material, so caching it per isolate leaks nothing.
 */
const importedKeyCache = new Map<string, CryptoKey>();
const IMPORTED_KEY_CACHE_MAX = 128;

export async function importKeyCached(kid: string, jwk: UtsPublicJwk) {
  const cacheKey = `${kid}:${publicMaterialOf(jwk)}`;
  const cached = importedKeyCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const imported = await importJWK(jwk, jwk.alg);
  if (imported instanceof CryptoKey) {
    if (importedKeyCache.size >= IMPORTED_KEY_CACHE_MAX) {
      const oldest = importedKeyCache.keys().next();
      if (!oldest.done) importedKeyCache.delete(oldest.value);
    }
    importedKeyCache.set(cacheKey, imported);
    return imported;
  }
  return imported;
}

/**
 * A runtime that cannot import ML-DSA-87 keys rejects with a `NotSupportedError` DOMException.
 * Only that failure means this verifier cannot check an AKP token; any other import error, and
 * any OKP import error, makes the token invalid.
 */
export function isUnsupportedAkpImportError(kty: UtsPublicJwk['kty'], error: unknown): boolean {
  return kty === 'AKP' && error instanceof DOMException && error.name === 'NotSupportedError';
}

export async function verifyUtsAccessToken(
  token: string,
  config: UtsConfig,
  keys: AccessTokenKeys,
  audience: string,
  nowSeconds: number
): Promise<AccessTokenCheck> {
  let header;
  try {
    header = decodeProtectedHeader(token);
  } catch {
    return { status: 'invalid' };
  }
  const kid = UtsTokenKidSchema.safeParse(header.kid);
  if (!isUtsSigningAlg(header.alg) || !isAccessTokenType(header.typ) || !kid.success) {
    return { status: 'invalid' };
  }
  const found = await keys(kid.data);
  if (found.status === 'unavailable') return { status: 'unavailable' };
  if (found.status === 'unknown' || found.key.alg !== header.alg) return { status: 'invalid' };

  let importedKey;
  try {
    importedKey = await importKeyCached(kid.data, found.key);
  } catch (error) {
    if (isUnsupportedAkpImportError(found.key.kty, error)) {
      return { status: 'unavailable' };
    }
    return { status: 'invalid' };
  }

  let payload;
  try {
    const verified = await jwtVerify(token, importedKey, {
      algorithms: [found.key.alg],
      issuer: config.endpoints.issuer,
      audience,
      clockTolerance: TOKEN_CLOCK_SKEW_SECONDS,
      currentDate: new Date(nowSeconds * 1000),
    });
    payload = verified.payload;
  } catch {
    return { status: 'invalid' };
  }
  const claims = UtsAccessTokenClaimsSchema.safeParse(payload);
  if (
    !claims.success ||
    claims.data.aud !== audience ||
    claims.data.env !== config.environment ||
    claims.data.iat > nowSeconds + TOKEN_CLOCK_SKEW_SECONDS
  ) {
    return { status: 'invalid' };
  }
  return { status: 'ok', claims: claims.data, kid: kid.data };
}

/** Resolves a token's `client_id` to the registry's typed mint client, or null when unknown. */
function mintClientOf(clientId: string): MintClient | null {
  if (clientId === KILO_WEB_CLIENT_ID) return { kind: 'confidential_web', clientId };
  if (clientId === THIRD_PARTY_CLIENTS) return null;
  const identity = identifyClient(clientId);
  if (identity.kind === 'first_party') return { kind: 'first_party', clientId };
  if (identity.kind === 'third_party') return { kind: 'third_party', clientId };
  return null;
}

export async function checkAccountBearer(
  authorization: string | null,
  requiredScope: string,
  config: UtsConfig,
  keys: AccessTokenKeys,
  nowSeconds: number,
  dpop?: DpopRequestInput | null,
  consumeDpopJti?: DpopReplayCheck
): Promise<BearerCheck> {
  const entry = utsScopeEntry(requiredScope);
  if (entry === null || !entry.requiresSession) {
    // A route definition error, not a request error: every account statement needs the grant.
    throw new Error(`account route scope ${requiredScope} is not registered as session-bound`);
  }
  if (authorization === null) return { status: 'missing' };
  const match = ACCOUNT_AUTH.exec(authorization);
  if (match === null) return { status: 'invalid' };
  const scheme = match[1].toLowerCase() === 'dpop' ? 'dpop' : 'bearer';
  const token = match[2];
  if (token.startsWith(PAT_PREFIX)) return { status: 'invalid' };

  const verified = await verifyUtsAccessToken(
    token,
    config,
    keys,
    UTS_ACCOUNT_AUDIENCE,
    nowSeconds
  );
  if (verified.status !== 'ok') return verified;
  const { claims, kid } = verified;
  // RFC 9449 §7.1: a DPoP-bound token (`cnf.jkt`) must be presented with `Authorization: DPoP`
  // and a valid `DPoP` proof matching `cnf.jkt`, `htm`, `htu`, `iat`, and `ath`; an unbound token
  // must not be presented with the `DPoP` scheme.
  const expectedJkt = claims.cnf?.jkt;
  let verifiedDpop: { jkt: string; jti: string; iat: number } | null = null;
  if (expectedJkt !== undefined) {
    if (scheme !== 'dpop') return { status: 'invalid_dpop', reason: 'dpop_required' };
    if (dpop == null || dpop.proof === null) {
      return { status: 'invalid_dpop', reason: 'dpop_missing' };
    }
    const checked = await verifyResourceDpopProof({
      proof: dpop.proof,
      method: dpop.method,
      url: dpop.url,
      accessToken: token,
      expectedJkt,
      nowSeconds,
    });
    if (!checked.ok) return { status: 'invalid_dpop', reason: checked.reason };
    // Record the proof's `jti` only after the token's session, scope, organization, and client
    // checks pass, so an unauthorized request cannot consume a legitimate proof.
    verifiedDpop = checked;
  } else if (scheme === 'dpop') {
    return { status: 'invalid_dpop', reason: 'dpop_unbound_token' };
  }
  // The scope requires a session (checked above), and a token names its session by `sid`.
  const grantId = claims.sid;
  if (grantId === undefined) return { status: 'invalid' };
  if (claims.scope !== requiredScope) return { status: 'insufficient_scope' };
  // An organization scope acts for the organization its token names; a token without one cannot
  // reach the route at all, so the request fails before any store statement runs.
  if (entry.requiresOrgClaim && claims.org === undefined) return { status: 'invalid_scope' };
  const client = mintClientOf(claims.client_id);
  if (client === null || !clientAllowsScope(entry, requiredScope, client)) {
    // An organization scope is mintable only by the web BFF, so a token of another client cannot
    // validly carry it: its scope is what the route refuses, not the client alone.
    return entry.requiresOrgClaim
      ? { status: 'insufficient_scope' }
      : { status: 'client_not_allowed' };
  }
  if (verifiedDpop !== null) {
    if (consumeDpopJti === undefined) return { status: 'unavailable' };
    let fresh: boolean;
    try {
      fresh = await consumeDpopJti(verifiedDpop.jti, verifiedDpop.iat, verifiedDpop.jkt);
    } catch {
      return { status: 'unavailable' };
    }
    if (!fresh) return { status: 'invalid_dpop', reason: 'dpop_replayed' };
  }
  return {
    status: 'ok',
    caller: {
      accountId: claims.sub,
      grantId,
      orgId: claims.org ?? null,
      kid,
      ...(claims.decision_binding === undefined
        ? {}
        : { decisionBinding: claims.decision_binding }),
    },
  };
}
