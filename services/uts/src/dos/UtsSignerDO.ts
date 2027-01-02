import { TOKEN_CLOCK_SKEW_SECONDS } from '@kilocode/sts-contracts';
import {
  signerOfOidcKid,
  type SignerPublicKeys,
  UTS_ACCESS_TOKEN_TYPE,
  UTS_ID_TOKEN_JWT_TYPE,
  UTS_LOGOUT_TOKEN_JWT_TYPE,
  UTS_MAX_TOKENS_PER_CALL,
} from '@kilocode/uts-contracts';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { type JWTPayload, SignJWT } from 'jose';
import { z } from 'zod';
import { readConfig, type Env, type UtsConfig } from '../env';
import {
  SignableClaimsSchema,
  SignableIdTokenBaseClaimsSchema,
  SignableIdTokenClaimsSchema,
  SignableLogoutTokenClaimsSchema,
  UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
  UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS,
  UTS_MAX_TOKEN_LIFETIME_SECONDS,
  type SignableClaims,
} from '../keys/claims';
import {
  generateEs384OidcKey,
  generateSigningKey,
  importSigningKey,
  type ClientIdTokenAlg,
} from '../keys/ed25519';
import {
  advance,
  bootstrapState,
  FORGOTTEN_KIDS_KEY,
  ForgottenKidsSchema,
  nextChangeAt,
  OIDC_ES384_STATE_KEY,
  OidcEs384StateSchema,
  publishedKeys,
  removeKey,
  SignerStateSchema,
  storedSignerState,
  type Advanced,
  type KidRemoval,
  type SignerKeyEvent,
  type SignerState,
} from '../keys/lifecycle';
import { computeAtHash } from '../token/mint';
import { dataCenter } from './data-center';
import { KeyLock, KeyLockTimeoutError } from './key-lock';
import { UTS_SIGNER_DO_CLASS, signerRpcIdentity, verifyDoRpcAuth } from './rpc-auth';
import {
  SIGNING_CONTINUATION_MS,
  openSigningReceipt,
  pruneSigningReceipts,
  readSigningReceipt,
  sealSigningReceipt,
  writeSigningReceipt,
  type SigningContinuation,
  type SigningReceipt,
} from './signing-continuations';
import { signerOfObjectId, storedSignerCheck } from './stubs';

/**
 * KV storage key of the whole signer state. Key material lives in KV storage, not in SQL rows: a
 * Workers trace records each SQL statement's bound values, while a KV get or put records the key
 * name only (`services/sts/src/crypto/key-store.ts`).
 */
const STATE_KEY = 'signer-state';

/** How long a transiently unloaded signer waits before its alarm retries the cold-start load. */
export const SIGNER_ALARM_RETRY_MS = 30_000;

/** How long one cold-start load attempt owns the coalescing slot before a replacement may start. */
export const SIGNER_LOAD_LEASE_MS = 5_000;

export type SignRefusal =
  | 'unauthorized'
  | 'invalid_claims'
  | 'issuer_mismatch'
  | 'environment_mismatch'
  | 'issued_at_out_of_range'
  | 'already_expired'
  | 'expires_too_late'
  | 'alg_mismatch';

/**
 * A refused object (wrong name or jurisdiction) answers every call with `misconfigured`: a deploy
 * error that no retry fixes, so callers report it as a server error, not as a transient one.
 */
type Misconfigured = { status: 'misconfigured'; reason: string };

type SigningUnavailable = { status: 'unavailable' };

export type SignResult =
  | { status: 'signed'; kid: string; token: string }
  | { status: 'refused'; reason: SignRefusal }
  | SigningUnavailable
  | Misconfigured;

/** `invalid_batch`: not a list of 1 to 8 claim sets. */
export type SignManyResult =
  | { status: 'signed'; kid: string; tokens: string[] }
  | { status: 'refused'; reason: SignRefusal | 'invalid_batch' | 'invalid_continuation' }
  | SigningUnavailable
  | Misconfigured;

/** One access-token batch and its OIDC ID token, signed with one key in one RPC. */
export type SignManyWithIdTokenResult =
  | { status: 'signed'; kid: string; tokens: string[]; idToken: string }
  | { status: 'refused'; reason: SignRefusal | 'invalid_batch' }
  | SigningUnavailable
  | Misconfigured;

/** One mint signs at most 8 tokens (design 5.3). */
const ClaimBatchSchema = z.array(z.unknown()).min(1).max(UTS_MAX_TOKENS_PER_CALL);

type GateFailure =
  | Misconfigured
  | SigningUnavailable
  | { status: 'refused'; reason: 'unauthorized' };

type TokenAdmission<Claims> =
  | { status: 'admitted'; claims: Claims }
  | { status: 'refused'; reason: SignRefusal };

/** A token for a relying party (an ID Token or a Logout Token): its issuer and time claims. */
type RelyingPartyClaims = JWTPayload & { iss: string; iat: number; exp: number };

/** Claims every token admission checks: issuer and time bounds, plus an optional environment. */
type AdmissibleClaims = RelyingPartyClaims & { env?: string };

/** What a token kind fixes: its claim profile, its `typ` and its longest life. */
type RelyingPartyTokenKind<Claims extends RelyingPartyClaims> = {
  method: 'signIdToken' | 'signLogoutToken';
  schema: z.ZodType<Claims>;
  typ: string;
  maxLifetimeSeconds: number;
};

/** The admission options a token kind contributes: its schema, its longest life, and any env check. */
type AdmissionOptions<Claims extends AdmissibleClaims> = {
  schema: z.ZodType<Claims>;
  maxLifetimeSeconds: number;
  environment?: string;
};

const ID_TOKEN = {
  method: 'signIdToken',
  schema: SignableIdTokenClaimsSchema,
  typ: UTS_ID_TOKEN_JWT_TYPE,
  maxLifetimeSeconds: UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
} as const;

const LOGOUT_TOKEN = {
  method: 'signLogoutToken',
  schema: SignableLogoutTokenClaimsSchema,
  typ: UTS_LOGOUT_TOKEN_JWT_TYPE,
  maxLifetimeSeconds: UTS_MAX_LOGOUT_TOKEN_LIFETIME_SECONDS,
} as const;

export type PublicKeysResult =
  | ({ status: 'ok' } & SignerPublicKeys)
  | { status: 'refused'; reason: 'unauthorized' }
  | SigningUnavailable
  | Misconfigured;

export type RemoveKidResult =
  | { status: 'removed'; removal: KidRemoval }
  | { status: 'unknown_kid' }
  | { status: 'refused'; reason: 'unauthorized' }
  | SigningUnavailable
  | Misconfigured;

/**
 * Relying-party signing options. Without `alg` the token is signed under the signer's current token
 * key, `ML-DSA-87` or the last `EdDSA` one; `ML-DSA-87` refuses (`alg_mismatch`) while that key is
 * `EdDSA`, and `ES384` signs under the separate OIDC key.
 */
export type RelyingPartySignOptions = { alg?: ClientIdTokenAlg; deadlineAt?: number };

type Loaded = { state: SignerState; signingKey: CryptoKey };

/** Both key states of a signer: its token keys, and its `ES384` keys for OIDC opt-in clients. */
type KeyRings = Loaded & { oidc: Loaded };

/**
 * Loading runs once per start, before any call; a refused object never creates keys. A transient
 * storage error leaves the object unloaded so a later call or alarm retries the load, while a
 * permanent refusal (a wrong object, a foreign stored state or corrupt persisted keys) latches.
 */
type Phase =
  | { status: 'unloaded' }
  | { status: 'refused'; reason: string }
  | ({ status: 'ready' } & KeyRings);

type Settled = Exclude<Phase, { status: 'unloaded' }>;

/** A persisted signing key that cannot import is a permanent load failure, not a storage outage. */
class LoadKeyError extends Error {
  readonly reason: unknown;

  constructor(reason: unknown) {
    super(String(reason));
    this.name = 'LoadKeyError';
    this.reason = reason;
  }
}

/** Aborts a storage transaction whose load attempt was superseded by a newer attempt. */
class SupersededLoadError extends Error {
  constructor() {
    super('signer load attempt was superseded');
    this.name = 'SupersededLoadError';
  }
}

/** The stored states of both key rings; a step returns the same object for a ring it left alone. */
type KeyStates = { token: SignerState; oidc: SignerState };

type Step<R> = (
  states: KeyStates,
  now: number
) => Promise<{ states: KeyStates; events: SignerKeyEvent[]; result: R }>;

/** When either key state next changes on its own: the object's one alarm wakes for the earlier. */
function wakeAt(state: SignerState, oidc: SignerState): number {
  return Math.min(nextChangeAt(state), nextChangeAt(oidc));
}

/** Applies the due changes of the token keys; a new next key is an `ML-DSA-87` token key. */
function advanceTokenKeys(state: SignerState, now: number): Promise<Advanced> {
  return advance(state, now, () => generateSigningKey(state.signer));
}

/** Applies the due changes of the OIDC keys; a new next key is an `ES384` OIDC key. */
function advanceOidcKeys(state: SignerState, now: number): Promise<Advanced> {
  return advance(state, now, () => generateEs384OidcKey(state.signer));
}

/** Applies the due changes of both rings. */
async function advanceKeys(
  { token, oidc }: KeyStates,
  now: number
): Promise<{ states: KeyStates; events: SignerKeyEvent[] }> {
  const [tokenKeys, oidcKeys] = await Promise.all([
    advanceTokenKeys(token, now),
    advanceOidcKeys(oidc, now),
  ]);
  return {
    states: { token: tokenKeys.state, oidc: oidcKeys.state },
    events: [...tokenKeys.events, ...oidcKeys.events],
  };
}

/** The signing key of `state`'s current key, imported only when `held` signs under another. */
async function loadedOf(state: SignerState, held: Loaded | null): Promise<Loaded> {
  const signingKey =
    held?.state.current.kid === state.current.kid
      ? held.signingKey
      : await importSigningKey(state.current.privateJwk);
  return { state, signingKey };
}

const KidSchema = z.string().min(1);

function logEvents(events: readonly SignerKeyEvent[]): void {
  for (const event of events) {
    console.log(JSON.stringify({ event: 'uts.signer.key_event', ...event }));
  }
}

/** A compact JWS over `claims` with header `alg: EdDSA`, `typ: at+jwt` and the current `kid`. */
async function signWith(loaded: Loaded, claims: SignableClaims): Promise<string> {
  return await new SignJWT(claims)
    .setProtectedHeader({
      alg: loaded.state.current.publicJwk.alg,
      typ: UTS_ACCESS_TOKEN_TYPE,
      kid: loaded.state.current.kid,
    })
    .sign(loaded.signingKey);
}

/**
 * One of the 16 UTS token signers (design 5.7). It generates its own keys and keeps them in its own
 * storage: token keys, and separate `ES384` keys that sign only ID and Logout Tokens of clients that
 * opted in to `ES384`. Workers RPC exposes every public method of the class, so the only public
 * members are `publicKeys`, `sign`, `signMany`, `signManyWithIdToken`, `signCommittedBatch`,
 * `signIdToken`, `signLogoutToken`, `removeKid` and the platform's `alarm`; the signing key is
 * never sent over RPC.
 * An alarm rotates the signing key every 30 days, creates the next key at each rotation, and drops
 * a retired key once its window ends.
 */
export class UtsSignerDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // Pure reads and stateless signing: a replay signs the same admitted claims with the same key
    // and writes no storage. Stateful mutations (`signCommittedBatch`, `removeKid`) stay unmarked.
    retryable(this.prototype.publicKeys);
    retryable(this.prototype.sign);
    retryable(this.prototype.signMany);
    retryable(this.prototype.signIdToken);
    retryable(this.prototype.signManyWithIdToken);
    retryable(this.prototype.signLogoutToken);
  }
  /* oxlint-enable typescript/unbound-method */

  readonly #config: UtsConfig;
  readonly #keys = new KeyLock();
  #phase: Phase = { status: 'unloaded' };
  /** The alarm time this instance has confirmed in storage; null until it has. */
  #alarmAt: number | null = null;
  /** When this instance last confirmed its alarm in storage, as plain data. */
  #alarmConfirmedAt = 0;
  /** Monotone identity of the latest cold-start load attempt. */
  #loadAttempt = 0;
  /** The attempt currently owning the coalescing slot, and when its lease expires. */
  #loadOwner: { attempt: number; leaseUntil: number } | null = null;
  /** Callers coalesced into the active load attempt, each bounded by a cleared timer. */
  #loadWaiters: Array<{
    resolve: () => void;
    timer: ReturnType<typeof setTimeout> | undefined;
  }> = [];

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    // The catch inside #tryLoad stays inside this block because workerd resets an object whose
    // block callback rejects, and a reset object would only load into the same failure. A
    // transient storage failure leaves the object unloaded and answering `unavailable`, so the
    // next call or alarm retries; a permanent refusal latches `misconfigured`.
    void ctx.blockConcurrencyWhile(async () => {
      await this.#ensureLoaded();
    });
  }

  /**
   * The caller-auth gate of every RPC method, before any state mutation (src/dos/rpc-auth.ts): a
   * refused object answers `misconfigured`; a rejected token answers `refused: unauthorized`; an
   * unavailable auth gate answers `unavailable`. A verified caller gets `null` and proceeds.
   */
  async #authorize(
    method: string,
    auth?: string,
    deadlineAt?: number
  ): Promise<GateFailure | null> {
    const boundedDeadlineAt =
      deadlineAt !== undefined && Number.isFinite(deadlineAt) ? deadlineAt : undefined;
    if (boundedDeadlineAt !== undefined && Date.now() >= boundedDeadlineAt) {
      return { status: 'unavailable' };
    }
    const phase =
      this.#phase.status === 'unloaded' ? await this.#ensureLoaded(boundedDeadlineAt) : this.#phase;
    if (phase.status === 'unloaded') return { status: 'unavailable' };
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    if (boundedDeadlineAt !== undefined && Date.now() >= boundedDeadlineAt) {
      return { status: 'unavailable' };
    }
    const gate = await verifyDoRpcAuth(
      this.env,
      this.#config,
      this.ctx,
      {
        class: UTS_SIGNER_DO_CLASS,
        method,
        object: signerRpcIdentity(this.#config, phase.state.signer),
      },
      auth,
      Date.now(),
      boundedDeadlineAt
    );
    if (gate.mode === 'verified') return null;
    if (gate.mode === 'refused') return { status: 'refused', reason: 'unauthorized' };
    return { status: 'unavailable' };
  }

  /**
   * The published token keys, and the `ES384` OIDC keys only when `oidcAlgs` asks for them: a
   * key-set shard of an earlier release asks without it during a deploy, and would store keys that
   * its schema refuses.
   */
  async publicKeys(
    auth?: string,
    options?: { oidcAlgs?: boolean; deadlineAt?: number }
  ): Promise<PublicKeysResult> {
    const denied = await this.#authorize('publicKeys', auth, options?.deadlineAt);
    if (denied !== null) return denied;
    // Key-set reads also repair a missing alarm, at most once per minute: a confirmed future
    // alarm answers from the cached time, and a due transition still applies inside `#current`.
    // The much hotter sign path trusts its cached time.
    const now = Date.now();
    const cached =
      this.#alarmAt !== null && this.#alarmAt > now && now - this.#alarmConfirmedAt < 60_000;
    const phase = await this.#current(cached ? 'cached' : 'confirm');
    if (phase.status === 'unavailable') return { status: 'unavailable' };
    if (!cached) this.#alarmConfirmedAt = Date.now();
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    return {
      status: 'ok',
      signer: phase.state.signer,
      keys: [
        ...publishedKeys(phase.state),
        ...(options?.oidcAlgs === true ? publishedKeys(phase.oidc.state) : []),
      ],
    };
  }

  /**
   * Signs one access-token claim set with the current key: compact JWS, header `alg: EdDSA`,
   * `typ: at+jwt`, `kid`. The claim set must name this environment's issuer, be issued now, and
   * expire within the UTS maximum lifetime, which bounds how long a retired key stays published.
   */
  async sign(claims: unknown, auth?: string): Promise<SignResult> {
    const denied = await this.#authorize('sign', auth);
    if (denied !== null) return denied;
    const admission = this.#admit(claims, Math.floor(Date.now() / 1000));
    if (admission.status === 'refused') return admission;
    const phase = await this.#current();
    if (phase.status === 'unavailable') return { status: 'unavailable' };
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    const token = await signWith(phase, admission.claims);
    const kid = phase.state.current.kid;
    return await this.#withPublishedKey(kid, () => ({ status: 'signed', kid, token }) as const);
  }

  /**
   * Signs the claim sets of one mint, 1 to 8, in one call (design 5.7), in order and with the same
   * key. Each set passes the check `sign` applies, and one refused set refuses the whole batch, so a
   * mint gets every token or none.
   */
  async signMany(claims: unknown, auth?: string, deadlineAt?: number): Promise<SignManyResult> {
    const denied = await this.#authorize('signMany', auth, deadlineAt);
    if (denied !== null) return denied;
    const admitted = this.#admitBatch(claims);
    if (!Array.isArray(admitted)) return admitted;
    const phase = await this.#current();
    if (phase.status === 'unavailable') return { status: 'unavailable' };
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    const tokens = await Promise.all(admitted.map(item => signWith(phase, item)));
    const kid = phase.state.current.kid;
    return await this.#withPublishedKey(kid, () => ({ status: 'signed', kid, tokens }) as const);
  }

  /**
   * Signs one OIDC ID token with the current key: compact JWS, header `alg` (`ML-DSA-87` or
   * `EdDSA`, or `ES384` under the OIDC key when `options` asks for it), `typ: JWT`, `kid`. The claim
   * set must name this environment's issuer, be issued now, and expire within 10 minutes.
   * Access-token claim sets never pass here, and ID-token claim sets never pass `sign`.
   */
  async signIdToken(
    claims: unknown,
    auth?: string,
    options?: RelyingPartySignOptions
  ): Promise<SignResult> {
    return await this.#signRelyingPartyToken(ID_TOKEN, claims, auth, options);
  }

  /**
   * Signs the access-token claim sets of one mint and its OIDC ID token in one RPC. Access tokens
   * always sign with the current token key; the ID token signs with the same key unless `options`
   * asks for `ES384`, which signs it with the separate OIDC key, and explicit `ML-DSA-87` refuses
   * while a draining `EdDSA` key is current. The ID token base claim set omits `at_hash`; the
   * signer computes it from `tokens[0]` with the ID token key's algorithm and adds it before
   * signing. Every claim set is admitted before anything is signed, and one invalid set refuses the
   * entire batch.
   */
  async signManyWithIdToken(
    claims: unknown,
    idTokenClaims: unknown,
    auth?: string,
    options?: RelyingPartySignOptions
  ): Promise<SignManyWithIdTokenResult> {
    const denied = await this.#authorize('signManyWithIdToken', auth, options?.deadlineAt);
    if (denied !== null) return denied;
    const admitted = this.#admitBatch(claims);
    if (!Array.isArray(admitted)) return admitted;
    const nowSeconds = Math.floor(Date.now() / 1000);
    const idAdmission = this.#admitToken(idTokenClaims, nowSeconds, {
      schema: SignableIdTokenBaseClaimsSchema,
      maxLifetimeSeconds: UTS_MAX_ID_TOKEN_LIFETIME_SECONDS,
    });
    if (idAdmission.status === 'refused') return idAdmission;
    const phase = await this.#current();
    if (phase.status === 'unavailable') return { status: 'unavailable' };
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    const idRing = options?.alg === 'ES384' ? phase.oidc : phase;
    const { kid: idKid, publicJwk: idPublicJwk } = idRing.state.current;
    if (options?.alg !== undefined && idPublicJwk.alg !== options.alg) {
      return { status: 'refused', reason: 'alg_mismatch' };
    }
    const tokens = await Promise.all(admitted.map(item => signWith(phase, item)));
    const at_hash = await computeAtHash(tokens[0] ?? '', idPublicJwk.alg);
    const idClaims = SignableIdTokenClaimsSchema.parse({ ...idAdmission.claims, at_hash });
    const kid = phase.state.current.kid;
    const idToken = await new SignJWT(idClaims)
      .setProtectedHeader({ alg: idPublicJwk.alg, typ: UTS_ID_TOKEN_JWT_TYPE, kid: idKid })
      .sign(idRing.signingKey);
    return await this.#withPublishedKey(
      idKid === kid ? kid : [kid, idKid],
      () => ({ status: 'signed', kid, tokens, idToken }) as const
    );
  }

  /**
   * Signs one OIDC Back-Channel Logout Token with the current key: compact JWS, header `alg`
   * (as `signIdToken`), `typ: logout+jwt`, `kid` (section 2.4). The claim set must name this
   * environment's issuer, be issued now, and expire within 2 minutes. No access-token or ID-token
   * claim set passes here (a Logout Token carries `events` and never `nonce`), and a Logout Token
   * claim set passes neither `sign` nor `signIdToken`.
   */
  async signLogoutToken(
    claims: unknown,
    auth?: string,
    options?: RelyingPartySignOptions
  ): Promise<SignResult> {
    return await this.#signRelyingPartyToken(LOGOUT_TOKEN, claims, auth, options);
  }

  async #signRelyingPartyToken<Claims extends RelyingPartyClaims>(
    kind: RelyingPartyTokenKind<Claims>,
    claims: unknown,
    auth: string | undefined,
    options: RelyingPartySignOptions | undefined
  ): Promise<SignResult> {
    const denied = await this.#authorize(kind.method, auth, options?.deadlineAt);
    if (denied !== null) return denied;
    const admission = this.#admitToken(claims, Math.floor(Date.now() / 1000), kind);
    if (admission.status === 'refused') return admission;
    const phase = await this.#current();
    if (phase.status === 'unavailable') return { status: 'unavailable' };
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    const { state, signingKey } = options?.alg === 'ES384' ? phase.oidc : phase;
    const { kid, publicJwk } = state.current;
    if (options?.alg !== undefined && publicJwk.alg !== options.alg) {
      return { status: 'refused', reason: 'alg_mismatch' };
    }
    const token = await new SignJWT(admission.claims)
      .setProtectedHeader({ alg: publicJwk.alg, typ: kind.typ, kid })
      .sign(signingKey);
    return await this.#withPublishedKey(kid, () => ({ status: 'signed', kid, token }) as const);
  }

  /** Signs a committed issuance with a short-lived encrypted receipt for exact retries. */
  async signCommittedBatch(
    claims: unknown,
    continuation: SigningContinuation,
    auth?: string
  ): Promise<SignManyResult> {
    const denied = await this.#authorize('signCommittedBatch', auth);
    if (denied !== null) return denied;
    const admitted = this.#admitBatch(claims);
    if (!Array.isArray(admitted)) return admitted;
    const issuance = z.uuid().safeParse(admitted[0]?.jti);
    if (
      !issuance.success ||
      !(continuation?.key instanceof Uint8Array) ||
      continuation.key.length !== 32 ||
      !Number.isSafeInteger(continuation.expiresAt) ||
      continuation.expiresAt > Date.now() + SIGNING_CONTINUATION_MS * 2
    ) {
      return { status: 'refused', reason: 'invalid_continuation' };
    }
    return await this.#continueIssuance(issuance.data, admitted, continuation);
  }

  #admitBatch(
    claims: unknown
  ): SignableClaims[] | { status: 'refused'; reason: SignRefusal | 'invalid_batch' } {
    const batch = ClaimBatchSchema.safeParse(claims);
    if (!batch.success) return { status: 'refused', reason: 'invalid_batch' };
    const nowSeconds = Math.floor(Date.now() / 1000);
    const admitted: SignableClaims[] = [];
    for (const item of batch.data) {
      const admission = this.#admit(item, nowSeconds);
      if (admission.status === 'refused') return admission;
      admitted.push(admission.claims);
    }
    return admitted;
  }

  /** Complete one committed issuance, even if a signed RPC reply was lost across a DO restart. */
  async #continueIssuance(
    issuance: string,
    claims: readonly SignableClaims[],
    continuation: SigningContinuation
  ): Promise<SignManyResult> {
    const storage = this.ctx.storage;
    const now = Date.now();
    const { key: rawKey, expiresAt } = continuation;
    if (expiresAt <= now) return { status: 'unavailable' };
    const phase = await this.#current();
    if (phase.status === 'unavailable') return { status: 'unavailable' };
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    pruneSigningReceipts(storage, now);
    const key = await crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, [
      'encrypt',
      'decrypt',
    ]);
    const previous = readSigningReceipt(storage, issuance, Date.now());
    if (previous !== undefined) return await this.#reopenIssuance(key, previous, claims, expiresAt);

    const kid = phase.state.current.kid;
    const tokens = await Promise.all(claims.map(item => signWith(phase, item)));
    const receipt = await sealSigningReceipt(key, kid, claims, tokens);
    const result = await this.#withPublishedKey(kid, () => {
      if (Date.now() >= expiresAt) return { status: 'unavailable' } as const;
      // A retry can overlap its first RPC. The SQLite-backed receipt makes the first completed
      // batch authoritative; a loser must open it rather than return independently signed JWTs.
      return writeSigningReceipt(storage, issuance, expiresAt, receipt)
        ? ({ status: 'signed', kid, tokens } as const)
        : null;
    });
    if (result !== null) return result;
    const winner = readSigningReceipt(storage, issuance, Date.now());
    return winner === undefined
      ? { status: 'unavailable' }
      : await this.#reopenIssuance(key, winner, claims, expiresAt);
  }

  async #reopenIssuance(
    key: CryptoKey,
    receipt: SigningReceipt,
    claims: readonly SignableClaims[],
    expiresAt: number
  ): Promise<SignManyResult> {
    let tokens: string[];
    try {
      tokens = await openSigningReceipt(key, receipt, claims);
    } catch {
      return { status: 'refused', reason: 'invalid_continuation' };
    }
    return await this.#withPublishedKey(receipt.kid, () =>
      Date.now() >= expiresAt
        ? ({ status: 'unavailable' } as const)
        : ({ status: 'signed', kid: receipt.kid, tokens } as const)
    );
  }

  /** Linearize acceptance after crypto, without running crypto under the key lock. */
  #withPublishedKey<T>(
    kid: string | readonly string[],
    finish: () => T
  ): T | SigningUnavailable | Promise<T | SigningUnavailable> {
    const kids = typeof kid === 'string' ? [kid] : kid;
    const check = (): T | SigningUnavailable => {
      const phase = this.#settled();
      if (phase.status === 'refused') return { status: 'unavailable' };
      const now = Date.now();
      const published = kids.every(target =>
        [phase.state, phase.oidc.state].some(
          state =>
            state.current.kid === target ||
            state.retired.some(key => key.kid === target && key.publishedUntil > now)
        )
      );
      return published ? finish() : { status: 'unavailable' };
    };
    if (!this.#keys.busy) return check();
    return this.#keys
      .run(async () => check())
      .catch((error): T | SigningUnavailable => {
        if (error instanceof KeyLockTimeoutError) return { status: 'unavailable' };
        throw error;
      });
  }

  /**
   * Emergency removal of one token or OIDC `kid` from this signer's published keys; its receipt is
   * stored in the state of the ring that held it. An internal operation: only
   * the mint Worker binds this namespace, and the mint Worker's stepped-up staff route
   * `POST /internal/keys/revoke-kid` is its one caller (src/keys/revoke-kid.ts). The result is the
   * entry the revocation feed carries. The entry is stored with the key change, so a caller whose
   * answer was lost gets the same entry when it calls again, for 24 hours and 5 seconds: long
   * after the feed entry's own `revokeUntil`, so a late retry still records and publishes it.
   */
  async removeKid(kid: string, auth?: string): Promise<RemoveKidResult> {
    const denied = await this.#authorize('removeKid', auth);
    if (denied !== null) return denied;
    const target = KidSchema.parse(kid);
    const phase = this.#settled();
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    try {
      return await this.#keys.run(async signal =>
        this.#transition<RemoveKidResult>(
          async (held, now) => {
            // A rotation that is due goes first: otherwise the removal of the overdue next key would
            // leave the expired current key signing for 7 more days.
            const { states, events } = await advanceKeys(held, now);
            signal.throwIfAborted();
            const { token, oidc } = states;
            const ofOidcKey = signerOfOidcKid(target) !== null;
            const removed = ofOidcKey
              ? await removeKey(oidc, target, now, () => generateEs384OidcKey(oidc.signer))
              : await removeKey(token, target, now, () => generateSigningKey(token.signer));
            switch (removed.status) {
              case 'unknown_kid':
                return { states, events, result: removed };
              case 'already_removed':
                return { states, events, result: { status: 'removed', removal: removed.removal } };
              case 'removed':
                return {
                  states: ofOidcKey
                    ? { token, oidc: removed.state }
                    : { token: removed.state, oidc },
                  events: [...events, removed.event],
                  result: { status: 'removed', removal: removed.removal },
                };
            }
          },
          'cached',
          signal
        )
      );
    } catch (error) {
      if (error instanceof KeyLockTimeoutError) return { status: 'unavailable' };
      throw error;
    }
  }

  override async alarm(): Promise<void> {
    const phase = this.#phase.status === 'unloaded' ? await this.#ensureLoaded() : this.#phase;
    if (phase.status === 'unloaded') {
      // A transient load failure must not drop the key-rotation alarm: arm a retry and let the
      // runtime wake us again. A setAlarm failure rejects, so the runtime retries this delivery.
      await this.ctx.storage.setAlarm(Date.now() + SIGNER_ALARM_RETRY_MS);
      return;
    }
    if (phase.status === 'refused') return;
    // The alarm being delivered is no longer stored; schedule the next one under the lock.
    this.#alarmAt = null;
    try {
      await this.#keys.run(async signal => {
        signal.throwIfAborted();
        pruneSigningReceipts(this.ctx.storage, Date.now());
        await this.#advance('cached', signal);
      });
    } catch (error) {
      if (error instanceof KeyLockTimeoutError) {
        // Keep the rotation alarm armed when the lock stayed busy past the alarm wait timeout.
        if (this.#alarmAt === null) {
          await this.ctx.storage.setAlarm(Date.now() + SIGNER_ALARM_RETRY_MS);
        }
        return;
      }
      throw error;
    }
  }

  /**
   * The signer's admission check: the claim set must name this environment's issuer, be issued
   * now, and expire within the UTS maximum lifetime.
   */
  #admit(claims: unknown, nowSeconds: number): TokenAdmission<SignableClaims> {
    return this.#admitToken(claims, nowSeconds, {
      schema: SignableClaimsSchema,
      maxLifetimeSeconds: UTS_MAX_TOKEN_LIFETIME_SECONDS,
      environment: this.#config.environment,
    });
  }

  /**
   * Shared token admission: parse the kind's claim profile, check issuer, an optional environment,
   * `iat` skew, expiry, and the kind's maximum lifetime (1 hour for access tokens, 10 minutes for
   * an ID Token, 2 for a Logout Token).
   */
  #admitToken<Claims extends AdmissibleClaims>(
    claims: unknown,
    nowSeconds: number,
    options: AdmissionOptions<Claims>
  ): TokenAdmission<Claims> {
    const parsed = options.schema.safeParse(claims);
    if (!parsed.success) return { status: 'refused', reason: 'invalid_claims' };
    const checked = parsed.data;
    if (checked.iss !== this.#config.endpoints.issuer) {
      return { status: 'refused', reason: 'issuer_mismatch' };
    }
    if (options.environment !== undefined && checked.env !== options.environment) {
      return { status: 'refused', reason: 'environment_mismatch' };
    }
    if (Math.abs(checked.iat - nowSeconds) > TOKEN_CLOCK_SKEW_SECONDS) {
      return { status: 'refused', reason: 'issued_at_out_of_range' };
    }
    // An `iat` inside the backward skew allows an `exp` after `iat` that is already past; a
    // verifier would refuse that token at once, so the signer does not sign it.
    if (checked.exp <= nowSeconds) return { status: 'refused', reason: 'already_expired' };
    if (checked.exp > nowSeconds + options.maxLifetimeSeconds) {
      return { status: 'refused', reason: 'expires_too_late' };
    }
    return { status: 'admitted', claims: checked };
  }

  /** The phase once loading is done; loading always finishes before a call runs. */
  #settled(): Settled {
    if (this.#phase.status === 'unloaded') throw new Error('signer state is not loaded');
    return this.#phase;
  }

  /**
   * Whether `attempt` has not been superseded by a newer attempt; an omitted attempt is not
   * load-fenced. Expiring the coalescing lease only lets a replacement start: an un-superseded
   * attempt may still finish its work, including latching a permanent failure.
   */
  #isActiveLoad(attempt: number | undefined): boolean {
    return attempt === undefined || this.#loadAttempt === attempt;
  }

  /** Wakes every coalesced waiter with the current phase; callers manage the owner lease. */
  #drainWaiters(): void {
    const waiters = this.#loadWaiters;
    this.#loadWaiters = [];
    for (const waiter of waiters) waiter.resolve();
  }

  /** Expires the matching owner lease, releasing the slot for a possible replacement. */
  #expireLoad(attempt: number): void {
    if (this.#loadOwner?.attempt !== attempt) return;
    this.#loadOwner = null;
    this.#drainWaiters();
  }

  /**
   * Coalesces concurrent callers into one load attempt and gives each waiter its own resolver and
   * deadline timer, so no request awaits an I/O promise created in another request and no caller
   * can wait past its deadline or the owner lease. A transient failure resolves the waiters with
   * the phase still unloaded; the next wave retries instead of amplifying retries now.
   */
  async #ensureLoaded(deadlineAt?: number): Promise<Phase> {
    if (this.#phase.status !== 'unloaded') return this.#phase;
    const now = Date.now();
    if (deadlineAt !== undefined && now >= deadlineAt) return this.#phase;
    const current = this.#loadOwner;
    if (current !== null && now >= current.leaseUntil) this.#expireLoad(current.attempt);
    if (this.#loadOwner !== null) return await this.#waitForLoad(this.#loadOwner, deadlineAt);
    const attempt = ++this.#loadAttempt;
    const leaseUntil = now + SIGNER_LOAD_LEASE_MS;
    this.#loadOwner = { attempt, leaseUntil };
    let leaseTimer: ReturnType<typeof setTimeout> | undefined;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    // The attempt releases its own lease when it settles; an initiating caller that leaves early
    // at a shorter deadline only stops waiting, so keep the attempt (and its cleanup) alive in
    // this event until it settles.
    const load = this.#tryLoad(attempt).finally(() => {
      if (leaseTimer !== undefined) clearTimeout(leaseTimer);
      if (this.#loadOwner?.attempt === attempt) {
        this.#loadOwner = null;
        this.#drainWaiters();
      }
    });
    this.ctx.waitUntil(load);
    const lease = new Promise<void>(resolve => {
      const arm = (): void => {
        const remaining = leaseUntil - Date.now();
        if (remaining > 0) {
          leaseTimer = setTimeout(arm, remaining);
          return;
        }
        this.#expireLoad(attempt);
        resolve();
      };
      arm();
    });
    const waits: Promise<void>[] = [load, lease];
    if (deadlineAt !== undefined && deadlineAt < leaseUntil) {
      waits.push(
        new Promise<void>(resolve => {
          const arm = (): void => {
            const remaining = deadlineAt - Date.now();
            if (remaining > 0) {
              deadlineTimer = setTimeout(arm, remaining);
              return;
            }
            resolve();
          };
          arm();
        })
      );
    }
    try {
      await Promise.race(waits);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    }
    return this.#phase;
  }

  /** Waits for the active load, bounded by both its owner lease and this caller's deadline. */
  #waitForLoad(
    owner: { attempt: number; leaseUntil: number },
    deadlineAt?: number
  ): Promise<Phase> {
    const now = Date.now();
    const expiresAt =
      deadlineAt === undefined ? owner.leaseUntil : Math.min(owner.leaseUntil, deadlineAt);
    if (expiresAt <= now) {
      if (now >= owner.leaseUntil) this.#expireLoad(owner.attempt);
      return Promise.resolve(this.#phase);
    }
    return new Promise<Phase>(resolve => {
      const waiter: { resolve: () => void; timer: ReturnType<typeof setTimeout> | undefined } = {
        resolve: () => {
          if (waiter.timer !== undefined) clearTimeout(waiter.timer);
          const index = this.#loadWaiters.indexOf(waiter);
          if (index !== -1) this.#loadWaiters.splice(index, 1);
          resolve(this.#phase);
        },
        timer: undefined,
      };
      const arm = (): void => {
        const remaining = expiresAt - Date.now();
        if (remaining > 0) {
          waiter.timer = setTimeout(arm, remaining);
          return;
        }
        if (this.#loadOwner?.attempt === owner.attempt && Date.now() >= owner.leaseUntil) {
          this.#expireLoad(owner.attempt);
          return;
        }
        waiter.resolve();
      };
      this.#loadWaiters.push(waiter);
      arm();
    });
  }

  /**
   * One load attempt. A transient storage error leaves the object unloaded for the next call or
   * alarm; permanent corrupt state and ownership refusals latch inside #load.
   */
  async #tryLoad(attempt: number): Promise<void> {
    try {
      await this.#load(attempt);
    } catch (error) {
      if (!this.#isActiveLoad(attempt)) return;
      if (error instanceof LoadKeyError) {
        this.#loadFailed(error.reason);
        return;
      }
      this.#logLoadFailure(error);
    }
  }

  #logLoadFailure(error: unknown): void {
    console.error(JSON.stringify({ event: 'uts.signer.load_failed', error: String(error) }));
  }

  /** Persisted state that cannot parse or whose token signing key cannot import is permanently refused. */
  #loadFailed(error: unknown): void {
    this.#logLoadFailure(error);
    this.#phase = { status: 'refused', reason: 'load failed' };
  }

  /**
   * The settled phase with every due change applied. A change that is due already (its alarm ran
   * out of retries) is applied before the call answers, and an alarm this instance has not
   * confirmed in storage is set again. In the steady state this costs no storage call.
   */
  async #current(mode: 'cached' | 'confirm' = 'cached'): Promise<Settled | SigningUnavailable> {
    const phase = this.#settled();
    if (phase.status === 'refused') return phase;
    const due = wakeAt(phase.state, phase.oidc.state);
    if (!this.#keys.busy && mode === 'cached' && this.#alarmAt === due && due > Date.now()) {
      return phase;
    }
    try {
      return await this.#keys.run(async signal => {
        signal.throwIfAborted();
        const current = this.#settled();
        if (current.status === 'refused') return current;
        const at = wakeAt(current.state, current.oidc.state);
        if (at <= Date.now()) {
          await this.#advance(mode, signal);
        } else {
          await this.#scheduleAlarm(at, mode, undefined, undefined, signal);
        }
        signal.throwIfAborted();
        return this.#settled();
      });
    } catch (error) {
      if (error instanceof KeyLockTimeoutError) return { status: 'unavailable' };
      throw error;
    }
  }

  async #advance(mode: 'cached' | 'confirm' = 'cached', signal?: AbortSignal): Promise<void> {
    await this.#transition(
      async (states, now) => ({ ...(await advanceKeys(states, now)), result: undefined }),
      mode,
      signal
    );
  }

  async #load(attempt: number): Promise<void> {
    const now = Date.now();
    const [values, alarm] = await Promise.all([
      this.ctx.storage.get([STATE_KEY, FORGOTTEN_KIDS_KEY, OIDC_ES384_STATE_KEY]),
      this.ctx.storage.getAlarm(),
    ]);
    if (!this.#isActiveLoad(attempt)) return;
    const stored = values.get(STATE_KEY);
    if (stored !== undefined) {
      const persisted = SignerStateSchema.safeParse(stored);
      if (!persisted.success) {
        this.#loadFailed(persisted.error);
        return;
      }
      const forgottenStored = ForgottenKidsSchema.safeParse(values.get(FORGOTTEN_KIDS_KEY) ?? []);
      if (!forgottenStored.success) {
        this.#loadFailed(forgottenStored.error);
        return;
      }
      const state: SignerState = { ...persisted.data, forgotten: forgottenStored.data };
      const owner = storedSignerCheck(this.env, this.#config, this.ctx.id, state.signer);
      if (owner.status === 'refused') {
        this.#refuse(owner.reason);
        return;
      }
      await this.#advanceStored(state, values.get(OIDC_ES384_STATE_KEY), now, alarm, attempt);
      return;
    }
    const id = signerOfObjectId(this.#config, this.ctx.id);
    if (id.status === 'refused') {
      this.#refuse(id.reason);
      return;
    }
    await this.#bootstrap(id.index, now, attempt);
  }

  #refuse(reason: string): void {
    console.error(JSON.stringify({ event: 'uts.signer.refused', reason }));
    this.#phase = { status: 'refused', reason };
  }

  async #advanceStored(
    stored: SignerState,
    storedOidc: unknown,
    now: number,
    alarm: number | null,
    attempt: number
  ): Promise<void> {
    if (!this.#isActiveLoad(attempt)) return;
    const heldOidc = await this.#usableOidcState(storedOidc, stored.signer, attempt);
    if (!this.#isActiveLoad(attempt)) return;
    const [token, oidc] = await Promise.all([
      advanceTokenKeys(stored, now),
      heldOidc === null ? this.#bootstrapOidc(stored.signer, now) : advanceOidcKeys(heldOidc, now),
    ]);
    if (!this.#isActiveLoad(attempt)) return;
    if (token.state !== stored || oidc.state !== heldOidc) {
      const committed = await this.#commit(token.state, oidc.state, attempt);
      if (!committed) return;
    } else {
      let loaded: Loaded;
      let loadedOidc: Loaded;
      try {
        [loaded, loadedOidc] = await Promise.all([
          loadedOf(token.state, null),
          loadedOf(oidc.state, null),
        ]);
      } catch (error) {
        if (!this.#isActiveLoad(attempt)) return;
        this.#loadFailed(error);
        return;
      }
      const scheduled = await this.#scheduleAlarm(
        wakeAt(token.state, oidc.state),
        'cached',
        alarm,
        attempt
      );
      if (!scheduled || !this.#isActiveLoad(attempt)) return;
      this.#phase = { status: 'ready', ...loaded, oidc: loadedOidc };
    }
    if (!this.#isActiveLoad(attempt)) return;
    logEvents([...token.events, ...oidc.events]);
  }

  /**
   * The stored `ES384` OIDC state, or null when there is none to use: a signer of an earlier
   * release has none. A record that does not parse, or whose current or next private key does not
   * import, is replaced rather than refused, so it never stops the token keys; ID Tokens it signed
   * live 10 minutes at most.
   */
  async #usableOidcState(
    stored: unknown,
    signer: number,
    attempt?: number
  ): Promise<SignerState | null> {
    if (stored === undefined) return null;
    const parsed = OidcEs384StateSchema.safeParse(stored);
    if (!parsed.success || parsed.data.signer !== signer) {
      console.error(JSON.stringify({ event: 'uts.signer.oidc_state_invalid', signer }));
      return null;
    }
    const { current, next } = parsed.data;
    try {
      await Promise.all([importSigningKey(current.privateJwk), importSigningKey(next.privateJwk)]);
    } catch (error) {
      if (this.#isActiveLoad(attempt)) {
        console.error(
          JSON.stringify({
            event: 'uts.signer.oidc_key_import_failed',
            signer,
            error: String(error),
          })
        );
      }
      return null;
    }
    return parsed.data;
  }

  async #bootstrapOidc(signer: number, now: number): Promise<Advanced> {
    return {
      state: await bootstrapState(signer, now, () => generateEs384OidcKey(signer)),
      events: [],
    };
  }

  /**
   * A new object takes its signer index from its name, once, and keeps it in its state. Its log
   * line records where it landed, which never changes (design 5.7 proof run).
   */
  async #bootstrap(signer: number, now: number, attempt: number): Promise<void> {
    if (!this.#isActiveLoad(attempt)) return;
    const [state, oidc] = await Promise.all([
      bootstrapState(signer, now, () => generateSigningKey(signer)),
      this.#bootstrapOidc(signer, now),
    ]);
    if (!this.#isActiveLoad(attempt)) return;
    const committed = await this.#commit(state, oidc.state, attempt);
    if (!committed) return;
    this.ctx.waitUntil(this.#logBootstrap(state, oidc.state));
  }

  async #logBootstrap(state: SignerState, oidc: SignerState): Promise<void> {
    console.log(
      JSON.stringify({
        event: 'uts.signer.bootstrapped',
        signer: state.signer,
        jurisdiction: this.#config.jurisdiction,
        colo: this.#config.jurisdiction === 'none' ? null : await dataCenter(),
        kids: [...publishedKeys(state), ...publishedKeys(oidc)].map(key => key.kid),
      })
    );
  }

  /** Persist first, cache second: memory never holds a state storage does not. */
  async #commit(
    state: SignerState,
    oidcState: SignerState,
    attempt?: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!this.#isActiveLoad(attempt)) return false;
    signal?.throwIfAborted();
    const held = this.#phase.status === 'ready' ? this.#phase : null;
    let loaded: Loaded;
    let oidc: Loaded;
    try {
      [loaded, oidc] = await Promise.all([
        loadedOf(state, held),
        loadedOf(oidcState, held?.oidc ?? null),
      ]);
    } catch (error) {
      if (!this.#isActiveLoad(attempt)) return false;
      if (held === null) throw new LoadKeyError(error);
      throw error;
    }
    if (!this.#isActiveLoad(attempt)) return false;
    signal?.throwIfAborted();
    const at = wakeAt(state, oidcState);
    let committed = false;
    try {
      await this.ctx.storage.transaction(async txn => {
        const assertActive = (): void => {
          if (!this.#isActiveLoad(attempt)) throw new SupersededLoadError();
          signal?.throwIfAborted();
        };
        assertActive();
        if (state !== held?.state) {
          await txn.put(STATE_KEY, storedSignerState(state));
          assertActive();
          if (state.forgotten.length > 0) {
            await txn.put(FORGOTTEN_KIDS_KEY, state.forgotten);
            assertActive();
          } else {
            await txn.delete(FORGOTTEN_KIDS_KEY);
            assertActive();
          }
        }
        if (oidcState !== held?.oidc.state) {
          await txn.put(OIDC_ES384_STATE_KEY, oidcState);
          assertActive();
        }
        const alarm = await txn.getAlarm();
        assertActive();
        if (alarm !== at) {
          await txn.setAlarm(at);
          assertActive();
        }
        committed = true;
      });
    } catch (error) {
      if (error instanceof SupersededLoadError) return false;
      throw error;
    }
    if (!committed || !this.#isActiveLoad(attempt)) return false;
    signal?.throwIfAborted();
    this.#alarmAt = at;
    this.#alarmConfirmedAt = Date.now();
    this.#phase = { status: 'ready', ...loaded, oidc };
    return true;
  }

  /**
   * Stores the alarm for the next change, due at `at`. `cached` trusts the alarm this instance has
   * already confirmed; `confirm` reads storage even then.
   */
  async #scheduleAlarm(
    at: number,
    mode: 'cached' | 'confirm' = 'cached',
    knownAlarm?: number | null,
    attempt?: number,
    signal?: AbortSignal
  ): Promise<boolean> {
    if (!this.#isActiveLoad(attempt)) return false;
    signal?.throwIfAborted();
    if (mode === 'cached' && this.#alarmAt === at) return true;
    const alarm = knownAlarm === undefined ? await this.ctx.storage.getAlarm() : knownAlarm;
    if (!this.#isActiveLoad(attempt)) return false;
    signal?.throwIfAborted();
    if (alarm !== at) {
      if (attempt === undefined) {
        await this.ctx.storage.setAlarm(at);
      } else {
        // Fence the write like a state commit so a superseded attempt cannot overwrite a
        // replacement attempt's newer alarm after its write resolves late.
        try {
          await this.ctx.storage.transaction(async txn => {
            const assertActive = (): void => {
              if (!this.#isActiveLoad(attempt)) throw new SupersededLoadError();
              signal?.throwIfAborted();
            };
            assertActive();
            await txn.setAlarm(at);
            assertActive();
          });
        } catch (error) {
          if (error instanceof SupersededLoadError) return false;
          throw error;
        }
      }
      if (!this.#isActiveLoad(attempt)) return false;
      signal?.throwIfAborted();
    }
    this.#alarmAt = at;
    if (mode === 'confirm') this.#alarmConfirmedAt = Date.now();
    return true;
  }

  /**
   * Runs `step` on both key rings and stores what it changed in one commit. Called with the key
   * lock held so neither state nor the alarm can be overwritten.
   */
  async #transition<R>(
    step: Step<R>,
    mode: 'cached' | 'confirm' = 'cached',
    signal?: AbortSignal
  ): Promise<R> {
    signal?.throwIfAborted();
    const phase = this.#settled();
    if (phase.status === 'refused') throw new Error(phase.reason);
    const held: KeyStates = { token: phase.state, oidc: phase.oidc.state };
    const { states, events, result } = await step(held, Date.now());
    signal?.throwIfAborted();
    if (states.token !== held.token || states.oidc !== held.oidc) {
      await this.#commit(states.token, states.oidc, undefined, signal);
    } else {
      await this.#scheduleAlarm(
        wakeAt(states.token, states.oidc),
        mode,
        undefined,
        undefined,
        signal
      );
    }
    signal?.throwIfAborted();
    logEvents(events);
    return result;
  }
}
