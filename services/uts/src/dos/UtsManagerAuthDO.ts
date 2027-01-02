import {
  MANAGER_LOGIN_ALGORITHM,
  MANAGER_LOGIN_JWT_LIFETIME_SECONDS,
  ManagerPrivateJwkSchema,
  ManagerPublicJwkSchema,
  toManagerJwk,
  type ManagerJwk,
  type ManagerJwks,
} from '@kilocode/sts-contracts';
import { retryable } from 'cloudflare:durable-objects';
import { DurableObject } from 'cloudflare:workers';
import { calculateJwkThumbprint, exportJWK, generateKeyPair, importJWK, SignJWT } from 'jose';
import { z } from 'zod';
import { readConfig, type Env, type UtsConfig } from '../env';
import { managerLoginClaims, type ManagerLoginClaims } from '../manager/config';
import { KeyLock, KeyLockTimeoutError } from './key-lock';
import {
  managerAuthRpcIdentity,
  UTS_MANAGER_AUTH_DO_CLASS,
  verifyDoRpcAuth,
  type DoRpcAuthResult,
} from './rpc-auth';
import { managerAuthObjectId } from './stubs';

export type { ManagerJwk, ManagerJwks } from '@kilocode/sts-contracts';

/**
 * The stored key. It lives in the object's KV storage, not in SQL rows: a Workers trace records
 * each SQL statement's bound values, while a storage get or put records the key name only.
 */
const StoredLoginKeySchema = z.strictObject({
  kid: z.string().min(1),
  privateJwk: ManagerPrivateJwkSchema,
  publicJwk: ManagerPublicJwkSchema,
});
type StoredLoginKey = z.infer<typeof StoredLoginKeySchema>;

const LOGIN_KEY_NAME = 'manager-login-key';

/**
 * How long one cold-start load attempt may run before it releases the object with its phase still
 * unloaded. Strictly below the 1.5 s JWKS and 5 s signing caller deadlines so a stalled storage read
 * answers those calls `unavailable` instead of outliving them.
 */
export const MANAGER_AUTH_LOAD_DEADLINE_MS = 1_000;

/** The most callers coalesced behind one load attempt before later callers fail fast. */
export const MANAGER_AUTH_MAX_LOAD_WAITERS = 128;

/**
 * How long a JWKS read may wait for an overlapping first-login key creation, covering its own auth
 * check too. Strictly below the 1.5 s JWKS caller deadline so a busy key creation answers
 * `unavailable` instead of letting the caller abort the RPC.
 */
export const MANAGER_AUTH_JWKS_LOCK_WAIT_MS = 1_000;

export type ManagerJwksResult =
  | { status: 'ok'; jwks: ManagerJwks }
  | { status: 'refused'; reason: 'unauthorized' }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason: string };

export type ManagerLoginJwtResult =
  | { status: 'signed'; jwt: string }
  | { status: 'refused'; reason: 'unauthorized' }
  | { status: 'unavailable' }
  | { status: 'misconfigured'; reason: string };

type Signing = { key: CryptoKey; jwk: ManagerJwk };

type Phase =
  | { status: 'unloaded' }
  | { status: 'no_key' }
  | { status: 'ready'; signing: Signing }
  | { status: 'refused'; reason: string };

type ReadyOrRefused = Extract<Phase, { status: 'ready' | 'refused' }>;

type LoadAttempt = { id: number; deadlineAt: number };

type LoadWaiter = { attemptId: number; wake: (() => void) | null };

/**
 * The one object, `<environment>:manager-auth` in the `eu` jurisdiction, that holds the ECDSA P-256
 * key UTS logs in to the secrets manager with as `uts-rotation-<environment>` (design 4.2, 5.2).
 * It is a key of its own, never a token signer key. The private half never leaves this object;
 * only the public half is served, at `/manager-auth/.well-known/jwks.json`. A key-set read never
 * creates the key: the set stays empty until the first login JWT is signed. Workers RPC exposes
 * every public method, so the only public members are `jwks` and `signLoginJwt`.
 */
export class UtsManagerAuthDO extends DurableObject<Env> {
  /* oxlint-disable typescript/unbound-method -- Cloudflare needs the original prototype functions; a bound copy loses the mark. */
  static {
    // A pure read: it never creates the key, so a replay answers the same set.
    retryable(this.prototype.jwks);
  }
  /* oxlint-enable typescript/unbound-method */

  readonly #config: UtsConfig;
  readonly #login: ManagerLoginClaims;
  readonly #keyCreation = new KeyLock();
  #phase: Phase = { status: 'unloaded' };
  /** The in-flight load attempt lease, or null when no attempt is in flight. */
  #loadAttempt: LoadAttempt | null = null;
  #nextLoadAttemptId = 1;
  #loadWaiters = new Set<LoadWaiter>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#config = readConfig(env);
    this.#login = managerLoginClaims(this.#config);
    if (!ctx.id.equals(managerAuthObjectId(env, this.#config))) {
      const reason = 'manager auth object was not created by its name in this environment';
      console.error(JSON.stringify({ event: 'uts.manager_auth.refused', reason }));
      this.#phase = { status: 'refused', reason };
      return;
    }
    // The catch inside #tryLoad stays inside this block because workerd resets an object whose
    // block callback rejects, and a reset object would only load into the same failure. A
    // transient storage failure leaves the object unloaded and answering `unavailable`, so the
    // next call retries; a permanent refusal (corrupt stored key or unimportable JWK) latches
    // `misconfigured`.
    void ctx.blockConcurrencyWhile(async () => {
      await this.#ensureLoaded();
    });
  }

  /**
   * The caller-auth gate of every RPC method, before any key creation (src/dos/rpc-auth.ts): a
   * permanently refused object answers `misconfigured`, an unloaded one retries its load and
   * answers `unavailable` while a transient storage error persists, and a loaded one verifies the
   * token against this object's one pinned identity.
   */
  async #checkAuth(
    method: string,
    auth?: string
  ): Promise<DoRpcAuthResult | { mode: 'misconfigured'; reason: string }> {
    const phase = await this.#ensureLoaded();
    if (phase.status === 'unloaded') return { mode: 'unavailable' };
    if (phase.status === 'refused') return { mode: 'misconfigured', reason: phase.reason };
    return await verifyDoRpcAuth(
      this.env,
      this.#config,
      this.ctx,
      {
        class: UTS_MANAGER_AUTH_DO_CLASS,
        method,
        object: managerAuthRpcIdentity(this.#config),
      },
      auth
    );
  }

  async jwks(auth?: string): Promise<ManagerJwksResult> {
    const deadlineAt = Date.now() + MANAGER_AUTH_JWKS_LOCK_WAIT_MS;
    const gate = await this.#checkAuth('jwks', auth);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured', reason: gate.reason };
    if (gate.mode === 'refused') return { status: 'refused', reason: 'unauthorized' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    // An overlapping first login must finish persisting its key before this read answers, but its
    // wait stays below the caller's JWKS deadline.
    if (!this.#keyCreation.busy) return this.#jwks();
    const waitTimeoutMs = deadlineAt - Date.now();
    if (waitTimeoutMs <= 0) return { status: 'unavailable' };
    try {
      return await this.#keyCreation.run(async () => this.#jwks(), { waitTimeoutMs });
    } catch (error) {
      if (error instanceof KeyLockTimeoutError) return { status: 'unavailable' };
      throw error;
    }
  }

  #jwks(): ManagerJwksResult {
    const phase = this.#phase;
    if (phase.status === 'unloaded') throw new Error('manager auth key is not loaded');
    if (phase.status === 'refused') return { status: 'misconfigured', reason: phase.reason };
    return { status: 'ok', jwks: { keys: phase.status === 'ready' ? [phase.signing.jwk] : [] } };
  }

  /** A login JWT with the exact issuer, subject and audience this environment's identity trusts. */
  async signLoginJwt(auth?: string): Promise<ManagerLoginJwtResult> {
    const gate = await this.#checkAuth('signLoginJwt', auth);
    if (gate.mode === 'misconfigured') return { status: 'misconfigured', reason: gate.reason };
    if (gate.mode === 'refused') return { status: 'refused', reason: 'unauthorized' };
    if (gate.mode === 'unavailable') return { status: 'unavailable' };
    const signing = await this.#signing();
    if (signing.status === 'unavailable') return { status: 'unavailable' };
    if (signing.status === 'refused') return { status: 'misconfigured', reason: signing.reason };
    const jwt = await new SignJWT({})
      .setProtectedHeader({
        alg: MANAGER_LOGIN_ALGORITHM,
        kid: signing.signing.jwk.kid,
        typ: 'JWT',
      })
      .setIssuer(this.#login.issuer)
      .setSubject(this.#login.subject)
      .setAudience(this.#login.audience)
      .setJti(crypto.randomUUID())
      .setIssuedAt()
      .setExpirationTime(`${MANAGER_LOGIN_JWT_LIFETIME_SECONDS}s`)
      .sign(signing.signing.key);
    return { status: 'signed', jwt };
  }

  async #signing(): Promise<ReadyOrRefused | { status: 'unavailable' }> {
    const phase = this.#phase;
    if (phase.status === 'ready' || phase.status === 'refused') return phase;
    try {
      return await this.#keyCreation.run(
        async (signal): Promise<ReadyOrRefused | { status: 'unavailable' }> => {
          const bail = (): ReadyOrRefused | { status: 'unavailable' } | null => {
            if (signal.aborted) return { status: 'unavailable' };
            const latest = this.#phase;
            if (latest.status === 'ready' || latest.status === 'refused') return latest;
            if (latest.status === 'unloaded') return { status: 'unavailable' };
            return null;
          };
          const current = this.#phase;
          if (current.status === 'ready' || current.status === 'refused') return current;
          if (current.status === 'unloaded') throw new Error('manager auth key is not loaded');
          const stored: unknown = await this.ctx.storage.get(LOGIN_KEY_NAME);
          const afterGet = bail();
          if (afterGet !== null) return afterGet;
          const key = stored === undefined ? await createKey() : StoredLoginKeySchema.parse(stored);
          const afterKey = bail();
          if (afterKey !== null) return afterKey;
          const ready: ReadyOrRefused = { status: 'ready', signing: await adopt(key) };
          const afterAdopt = bail();
          if (afterAdopt !== null) return afterAdopt;
          if (stored === undefined) {
            await this.ctx.storage.put(LOGIN_KEY_NAME, key);
            const afterPut = bail();
            if (afterPut !== null) return afterPut;
            console.log(JSON.stringify({ event: 'uts.manager_auth.key_created', kid: key.kid }));
          }
          const afterLog = bail();
          if (afterLog !== null) return afterLog;
          this.#phase = ready;
          return ready;
        }
      );
    } catch (error) {
      if (error instanceof KeyLockTimeoutError) return { status: 'unavailable' };
      throw error;
    }
  }

  /**
   * Coalesces concurrent callers into one bounded load attempt and gives each waiter its own
   * resolver and deadline timer, so no request awaits an I/O promise created in another request and
   * a stalled or canceled owner cannot wedge the object. A transient failure or timeout resolves
   * waiters with the phase still unloaded; the next wave retries instead of amplifying retries now.
   */
  async #ensureLoaded(): Promise<Phase> {
    if (this.#phase.status !== 'unloaded') return this.#phase;
    const current = this.#loadAttempt;
    if (current !== null) {
      if (Date.now() < current.deadlineAt) {
        if (this.#loadWaiters.size >= MANAGER_AUTH_MAX_LOAD_WAITERS) return this.#phase;
        await this.#awaitAttempt(current);
        return this.#phase;
      }
      // An expired lease left behind by a canceled owner with no waiters is reaped here.
      this.#releaseAttempt(current.id, true);
    }
    const attempt: LoadAttempt = {
      id: this.#nextLoadAttemptId++,
      deadlineAt: Date.now() + MANAGER_AUTH_LOAD_DEADLINE_MS,
    };
    this.#loadAttempt = attempt;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeout = new Promise<'timeout'>(resolve => {
        timer = setTimeout(() => resolve('timeout'), MANAGER_AUTH_LOAD_DEADLINE_MS);
      });
      const outcome = await Promise.race([
        this.#tryLoad(attempt.id).then(() => 'done' as const),
        timeout,
      ]);
      timedOut = outcome === 'timeout';
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      this.#releaseAttempt(attempt.id, timedOut);
    }
    return this.#phase;
  }

  /** Waits for an in-flight attempt with an independent deadline timer re-armed on early wakeup. */
  async #awaitAttempt(attempt: LoadAttempt): Promise<void> {
    let remaining = attempt.deadlineAt - Date.now();
    while (true) {
      if (remaining <= 0) {
        if (this.#loadAttempt?.id === attempt.id) this.#releaseAttempt(attempt.id, true);
        return;
      }
      const waiter: LoadWaiter = { attemptId: attempt.id, wake: null };
      this.#loadWaiters.add(waiter);
      let outcome: 'wake' | 'timeout';
      try {
        outcome = await waitForWake(waiter, remaining);
      } finally {
        this.#loadWaiters.delete(waiter);
      }
      if (outcome === 'timeout') {
        if (this.#loadAttempt?.id === attempt.id) this.#releaseAttempt(attempt.id, true);
        return;
      }
      if (this.#loadAttempt?.id !== attempt.id) return;
      // Woken before the attempt was released: re-arm for the remaining deadline.
      remaining = attempt.deadlineAt - Date.now();
    }
  }

  /** Clears the matching lease, logs one timeout, and wakes every waiter on that attempt. */
  #releaseAttempt(attemptId: number, timedOut: boolean): void {
    const attempt = this.#loadAttempt;
    if (attempt === null || attempt.id !== attemptId) return;
    this.#loadAttempt = null;
    if (timedOut) {
      console.error(JSON.stringify({ event: 'uts.manager_auth.load_timed_out' }));
    }
    for (const waiter of [...this.#loadWaiters]) {
      if (waiter.attemptId !== attemptId) continue;
      this.#loadWaiters.delete(waiter);
      waiter.wake?.();
    }
  }

  /**
   * One load attempt. A transient storage error leaves the object unloaded for the next call;
   * permanent corrupt state and ownership refusals latch inside #load. An abandoned or superseded
   * attempt returns early after every await and in catch blocks without mutating the phase.
   */
  async #tryLoad(attemptId: number): Promise<void> {
    try {
      await this.#load(attemptId);
    } catch (error) {
      if (this.#loadAttempt?.id !== attemptId) return;
      if (this.#phase.status !== 'unloaded') return;
      console.error(
        JSON.stringify({
          event: 'uts.manager_auth.load_failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
    }
  }

  async #load(attemptId: number): Promise<void> {
    const stored: unknown = await this.ctx.storage.get(LOGIN_KEY_NAME);
    if (this.#loadAttempt?.id !== attemptId) return;
    if (this.#phase.status !== 'unloaded') return;
    if (stored === undefined) {
      this.#phase = { status: 'no_key' };
      return;
    }
    let parsed: StoredLoginKey;
    try {
      parsed = StoredLoginKeySchema.parse(stored);
    } catch (error) {
      if (this.#loadAttempt?.id !== attemptId) return;
      if (this.#phase.status !== 'unloaded') return;
      console.error(
        JSON.stringify({
          event: 'uts.manager_auth.load_failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
      this.#phase = { status: 'refused', reason: 'load failed' };
      return;
    }
    let signing: Signing;
    try {
      signing = await adopt(parsed);
    } catch (error) {
      if (this.#loadAttempt?.id !== attemptId) return;
      if (this.#phase.status !== 'unloaded') return;
      console.error(
        JSON.stringify({
          event: 'uts.manager_auth.load_failed',
          error: error instanceof Error ? error.name : 'unknown',
        })
      );
      this.#phase = { status: 'refused', reason: 'load failed' };
      return;
    }
    if (this.#loadAttempt?.id !== attemptId) return;
    if (this.#phase.status !== 'unloaded') return;
    this.#phase = { status: 'ready', signing };
  }
}

function waitForWake(waiter: LoadWaiter, ms: number): Promise<'wake' | 'timeout'> {
  return new Promise(resolve => {
    let settled = false;
    const timer = setTimeout(
      () => {
        if (settled) return;
        settled = true;
        waiter.wake = null;
        resolve('timeout');
      },
      Math.max(0, ms)
    );
    waiter.wake = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      waiter.wake = null;
      resolve('wake');
    };
  });
}

async function createKey(): Promise<StoredLoginKey> {
  // Generated extractable only so the private JWK can be stored in this object's own storage; the
  // key used for signing is imported again as non-extractable.
  const pair = await generateKeyPair(MANAGER_LOGIN_ALGORITHM, { extractable: true });
  const publicJwk = ManagerPublicJwkSchema.parse(await exportJWK(pair.publicKey));
  return {
    kid: await calculateJwkThumbprint(publicJwk),
    privateJwk: ManagerPrivateJwkSchema.parse(await exportJWK(pair.privateKey)),
    publicJwk,
  };
}

async function adopt(stored: StoredLoginKey): Promise<Signing> {
  const key = await importJWK(stored.privateJwk, MANAGER_LOGIN_ALGORITHM, { extractable: false });
  if (!(key instanceof CryptoKey)) throw new Error('login key did not import as a CryptoKey');
  return { key, jwk: toManagerJwk(stored.publicJwk, stored.kid) };
}
