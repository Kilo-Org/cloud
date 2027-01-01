import {
  AudienceSchema,
  MAX_AUDIENCES_PER_MINT,
  PendingIdentityDenialError,
  SERVICE_TOKEN_RENEW_FRACTION,
  ScopeSchema,
  StsTransportError,
  scopeAudience,
  type IssuedToken,
  type MintRequest,
  type MintResult,
  type StsFailureCode,
} from '@kilocode/sts-contracts';
import { ServiceTokenError } from './errors';
import type { ServiceTokenDeniedReason } from './errors';
import type {
  HeldServiceToken,
  HeldServiceTokens,
  ServiceTokenReadOptions,
  ServiceTokenRequest,
  ServiceTokensExecutionContext,
} from './types';

/**
 * A transport answer: the result, and the HTTP status the transport observed. A binding answer
 * carries no status, because no HTTP response produced it.
 */
export type MintAnswer = {
  result: MintResult;
  httpStatus?: number;
  /** Identity generation captured before the HTTP try that produced this answer. */
  identityGeneration?: number;
};

export type MintHooks = {
  /**
   * Called when a contract-validated `identity_rejected` for this attempt lands, before any
   * retry: the client drops every held token at once instead of serving other scopes' tokens
   * the rejected identity minted while invalidation/retry runs. A transport must fire it only
   * for a validated STS `identity_rejected` answer, never for a bare HTTP 401/403. Passing the
   * rejected try's captured generation makes repeated calls for the same try idempotent.
   */
  onIdentityRejected?: (rejectedGeneration?: number) => void;
  /**
   * Returns the client's current identity generation so the transport can capture it before
   * acquiring an identity token for each HTTP try and attach it to `MintAnswer`.
   */
  getIdentityGeneration?: () => number;
};

/**
 * Sends one mint request and returns the result; a transport error rejects. A
 * `PendingIdentityDenialError` drops every token the rejected identity minted and backs off,
 * then the client asks again with whatever identity the source answers.
 */
export type MintTransport = (
  request: MintRequest,
  hooks?: MintHooks
) => Promise<MintResult | MintAnswer>;

/**
 * How long a read that needs a mint waits for other reads to join its call: reads of one request
 * (`Promise.all` over its audiences) and of concurrent requests in the isolate share one STS call
 * of up to 8 tokens. Paid once per cold start and never on a renewal a read hands to `waitUntil`.
 */
export const MINT_BATCH_WINDOW_MS = 10;
/**
 * A call that goes to STS anyway also renews other held tokens due within this long, in its free
 * slots: the audiences of one isolate then renew together instead of in one call each. Only a
 * token read since its last mint rides along, so an audience the isolate stopped reading renews at
 * most once more.
 */
export const RENEW_COALESCE_WINDOW_MS = 60_000;
/**
 * An attempt still unsent this long after it opened lost its batch timer: workerd cancels the timers
 * of a request that ended, and nothing else sends the attempt. The next read that needs a mint opens
 * a new attempt instead of joining it, and a read of a key still on the lost attempt moves that key
 * to a new one instead of waiting out the attempt timeout. Far above the window, so a busy event
 * loop that fires the timer late costs no extra call: a late `send` mints only the keys still on it.
 */
export const OPEN_ATTEMPT_STALE_MS = 1_000;
/**
 * A held token is served while renewal fails until this many seconds before its `exp`, never
 * later: the request that presents it needs time to reach the callee. A 300 s token renews at
 * 240 s and keeps serving until 270 s.
 *
 * `getHeld` answers from the same held token synchronously, starting the renewal in the
 * background when it is due.
 */
export const HELD_TOKEN_MARGIN_SECONDS = 30;
/**
 * A denied token stays denied, with no STS call, for this long; the next read after it asks STS
 * again, so a policy fix reaches a running instance. Only a successful mint for that audience and
 * scope clears the denial.
 */
export const DENIED_RECHECK_MS = 60_000;
const BACKOFF_BASE_MS = 2_000;
const BACKOFF_CAP_MS = 60_000;
/**
 * How often a read that waits for another request's attempt checks the shared cache. It cannot
 * await that request's promise (see `Attempt`), so it looks again on its own timer: first after
 * 25 ms, then doubling up to 250 ms, so a 30 s wait wakes about 125 times, not 1,200.
 */
export const POLL_START_MS = 25;
export const POLL_MAX_MS = 250;

/**
 * Delay before the attempt that follows the nth consecutive failure: 2 s doubling to 60 s, minus
 * up to 25 % jitter so instances that failed together spread their retries.
 */
function backoffMs(failures: number): number {
  const step = Math.min(BACKOFF_CAP_MS, BACKOFF_BASE_MS * 2 ** (failures - 1));
  return step - Math.random() * step * 0.25;
}

export type ServiceTokensOptions = {
  /**
   * An attempt that has not settled this long after it started counts as failed, and the next one
   * waits out the backoff; a success it returns later still lands unless a newer one already did.
   * A cold read waits at most this long.
   */
  attemptTimeoutMs: number;
  /**
   * How long a read that needs a mint waits for other reads to join its call; defaults to
   * `MINT_BATCH_WINDOW_MS`. With 0 the attempt is sent once the current task's synchronous code
   * ends, so reads of one `Promise.all` still share it: for a client that mints one audience only,
   * whose calls carry one token each anyway.
   */
  batchWindowMs?: number;
  /** Start renewal at least this long before the serving cutoff, capped at half the usable lifetime. */
  minRenewalLeadMs?: number;
  /**
   * Wakes every waiting read as soon as any call's answer lands, instead of leaving a read that
   * waits on another read's attempt to its next poll. Only for runtimes whose promises outlive the
   * request that created them (Node, Vercel): workerd drops a continuation registered by another
   * request, so a Worker client must leave it off and poll. The poll timers stay as the fallback.
   */
  notifyWaiters?: boolean;
};

/**
 * Plain data, shared by every request in the isolate: one STS call (or one batch split into calls
 * of at most 8 tokens) for every key in `keys`. The promise of the call lives only in the request
 * that started it (`Owned`): workerd ties a promise to the request that created it, and once that
 * request ends its pending calls are cancelled and the continuations of its promises are dropped,
 * even ones another request registered.
 */
type Attempt = {
  id: number;
  startedAt: number;
  /** Entries this attempt mints; reads join it until it is sent. */
  entries: Entry[];
  /** Set once its batch window ended and `send` calls the transport. */
  dispatched: boolean;
};

/**
 * An attempt this read started. Only this read awaits `settled` or hands it to `waitUntil`. `wake`
 * is set while the read sleeps in `waitFor`, so an answer wakes it at once.
 */
type Owned = {
  attempt: Attempt;
  settled: Promise<void>;
  pending: boolean;
  wake: (() => void) | null;
};

type Held = { token: string; renewAt: number; usableUntil: number };

/** The failures since the last answer; `count` sets the backoff. */
type Failure = { count: number; retryAt: number; cause: unknown; code: StsFailureCode };

/**
 * `attempt` is the one whose failure set the delay. A late `unavailable` answer from it extends
 * `retryAt` with STS's `retryAfterSeconds`, without counting another failure.
 */
type BackingOff = { state: 'backing_off'; attempt: Attempt; failure: Failure };

type Fetch =
  | { state: 'idle' }
  | { state: 'running'; attempt: Attempt; failure: Failure | null }
  | BackingOff;

/**
 * One audience and scope. The four states: empty (`held` and `denied` null, idle), cold (no token,
 * an attempt running or backing off), ready (`held` set) and denied (`denied` set). A denial drops
 * the held token: STS no longer grants it.
 */
type Entry = {
  target: ServiceTokenRequest;
  held: Held | null;
  denied: { reason: ServiceTokenDeniedReason; recheckAt: number } | null;
  fetch: Fetch;
  /** Id of the attempt whose answer (token or denial) the entry holds; an older one never replaces it. */
  appliedId: number;
  /** Identity generation of the answer (token or denial) the entry holds. */
  appliedGeneration: number;
  /** Whether a read was served `held` since it landed; only such a token renews in another's call. */
  readSinceMint: boolean;
};

type CallOutcome =
  | { kind: 'issued'; token: IssuedToken }
  | { kind: 'denied'; reason: ServiceTokenDeniedReason }
  | { kind: 'pending_denial'; cause: unknown; retryAfterMs: number }
  | {
      kind: 'failed';
      retryAfterMs: number;
      cause: unknown;
      code: StsFailureCode;
    };

/**
 * Groups keys into calls STS accepts: at most 8 tokens each, one token per audience. Two scopes
 * of one audience go to two calls of the same batch.
 */
function splitIntoCalls(entries: readonly Entry[]): Entry[][] {
  const calls: Entry[][] = [];
  for (const entry of entries) {
    const call = calls.find(
      candidate =>
        candidate.length < MAX_AUDIENCES_PER_MINT &&
        !candidate.some(other => other.target.audience === entry.target.audience)
    );
    if (call === undefined) calls.push([entry]);
    else call.push(entry);
  }
  return calls;
}

/**
 * Whether `attempt` lost its batch timer: still unsent past `OPEN_ATTEMPT_STALE_MS`. A sent attempt
 * is never abandoned, so a slow STS answer never costs a second mint.
 */
function abandoned(attempt: Attempt, at: number, staleMs: number): boolean {
  return !attempt.dispatched && at >= attempt.startedAt + staleMs;
}

/** Whether STS could mint `target` at all: a valid audience and a valid scope of that audience. */
function validTarget(target: ServiceTokenRequest): boolean {
  return (
    AudienceSchema.safeParse(target.audience).success &&
    ScopeSchema.safeParse(target.scope).success &&
    scopeAudience(target.scope) === target.audience
  );
}

export function createServiceTokens(
  transport: MintTransport,
  options: ServiceTokensOptions
): HeldServiceTokens {
  const { attemptTimeoutMs, minRenewalLeadMs = 0 } = options;
  if (!Number.isFinite(minRenewalLeadMs) || minRenewalLeadMs < 0) {
    throw new RangeError('minRenewalLeadMs must be finite and non-negative');
  }
  const batchWindowMs = options.batchWindowMs ?? MINT_BATCH_WINDOW_MS;
  if (!Number.isFinite(batchWindowMs) || batchWindowMs < 0 || batchWindowMs >= attemptTimeoutMs) {
    throw new RangeError('batchWindowMs must be a finite number in [0, attemptTimeoutMs)');
  }
  const openAttemptStaleMs = Math.max(OPEN_ATTEMPT_STALE_MS, batchWindowMs + 1_000);
  const notifyWaiters = options.notifyWaiters === true;
  /** Long enough for a slow answer to still land, short enough to bound a hung call. */
  const keepAliveMs = batchWindowMs + attemptTimeoutMs + 5_000;
  const entries = new Map<string, Entry>();
  /** Wake callbacks of the reads now sleeping in `waitFor`; used only with `notifyWaiters`. */
  const waiters = new Set<() => void>();
  let nextAttemptId = 1;
  /** The attempt reads may still join; null once it is sent. */
  let open: Attempt | null = null;
  /**
   * Monotonic counter incremented on every verified identity rejection. Each HTTP try captures
   * this generation before acquiring its identity token; any `issued` outcome from an older
   * generation is dropped, including sibling calls in the same `splitIntoCalls` batch and
   * higher-id overlapping attempts started before the rejection. Only post-invalidation retries
   * or new calls started under the current generation may publish tokens.
   */
  let identityGeneration = 0;

  /**
   * Advances the identity generation and drops every held token minted under `rejectedGeneration`
   * or earlier: all of them were minted under the identity STS just rejected, whichever scope's
   * renewal heard the refusal. Denied state is kept: a scope STS denies on policy grounds stays
   * denied. Returns whether this rejection advanced the generation.
   */
  function clearHeldForRejectedIdentity(rejectedGeneration: number): boolean {
    if (rejectedGeneration < identityGeneration) return false;
    identityGeneration = rejectedGeneration + 1;
    for (const entry of entries.values()) {
      if (entry.held !== null && entry.appliedGeneration <= rejectedGeneration) {
        entry.held = null;
      }
    }
    for (const wake of waiters) wake();
    return true;
  }

  /**
   * The entry of `target`, or null when STS could never mint it. Only a validated target is ever
   * inserted, so a warm read answers from the map without a schema parse. A valid audience or scope
   * holds no space, so a key names one pair; a hit whose pair differs is a non-string target.
   */
  function entryFor(target: ServiceTokenRequest): Entry | null {
    const key = `${target.audience} ${target.scope}`;
    const cached = entries.get(key);
    if (cached !== undefined) {
      return cached.target.audience === target.audience && cached.target.scope === target.scope
        ? cached
        : null;
    }
    if (!validTarget(target)) return null;
    // Snapshot, never the caller's object: a caller mutating its request during the batch
    // window must not rewrite the entry already cached under the original audience and scope.
    const entry: Entry = {
      target: { audience: target.audience, scope: target.scope },
      held: null,
      denied: null,
      fetch: { state: 'idle' },
      appliedId: 0,
      appliedGeneration: 0,
      readSinceMint: false,
    };
    entries.set(key, entry);
    return entry;
  }

  function unavailable(
    entry: Entry,
    retryAt: number,
    cause: unknown,
    code: StsFailureCode
  ): ServiceTokenError {
    const retryAfterSeconds = Math.max(1, Math.ceil((retryAt - Date.now()) / 1000));
    return new ServiceTokenError({ reason: 'unavailable', retryAfterSeconds, code }, entry.target, {
      cause,
    });
  }

  function fail(
    entry: Entry,
    attempt: Attempt,
    at: number,
    retryAfterMs: number,
    cause: unknown,
    code: StsFailureCode
  ) {
    const fetch = entry.fetch;
    if (fetch.state === 'backing_off') {
      if (fetch.attempt !== attempt) return;
      // A late answer from the attempt whose failure set the delay: STS's Retry-After can push
      // the next attempt out, but it is not a new failure and a newer attempt stays untouched.
      const retryAt = Math.max(fetch.failure.retryAt, at + retryAfterMs);
      if (retryAt === fetch.failure.retryAt) return;
      entry.fetch = { ...fetch, failure: { ...fetch.failure, retryAt } };
      return;
    }
    if (fetch.state !== 'running' || fetch.attempt !== attempt) return;
    const count = (fetch.failure?.count ?? 0) + 1;
    const retryAt = at + Math.max(backoffMs(count), retryAfterMs);
    entry.fetch = { state: 'backing_off', attempt, failure: { count, retryAt, cause, code } };
  }

  function releaseRunningSlot(entry: Entry, attempt: Attempt): void {
    if (entry.fetch.state === 'running' && entry.fetch.attempt === attempt) {
      entry.fetch = { state: 'idle' };
    }
  }

  function apply(
    entry: Entry,
    attempt: Attempt,
    outcome: CallOutcome,
    generation: number,
    at: number
  ): void {
    if (outcome.kind === 'pending_denial') {
      // STS explicitly rejected the identity behind the held token: drop it now, then back
      // off like a transient failure so the next attempt mints under a fresh identity. An
      // older attempt's late pending denial never drops a newer answer's token.
      if (
        generation < entry.appliedGeneration ||
        (generation === entry.appliedGeneration && attempt.id <= entry.appliedId)
      ) {
        releaseRunningSlot(entry, attempt);
        return;
      }
      clearHeldForRejectedIdentity(generation);
      entry.appliedId = attempt.id;
      entry.appliedGeneration = generation;
      entry.held = null;
      entry.denied = null;
      fail(entry, attempt, at, outcome.retryAfterMs, outcome.cause, 'upstream_unavailable');
      return;
    }
    if (outcome.kind === 'failed') {
      fail(entry, attempt, at, outcome.retryAfterMs, outcome.cause, outcome.code);
      return;
    }
    if (outcome.kind === 'denied' && outcome.reason === 'attestation_expiring') {
      // The identity aged out between the cache and STS; a fresh one can serve the next attempt.
      // Transient: the held token keeps serving until its margin, and no policy denial cooldown
      // starts, so a new attestation mints as soon as the backoff ends.
      fail(
        entry,
        attempt,
        at,
        0,
        new StsTransportError('upstream_unavailable', 'STS answered attestation_expiring'),
        'upstream_unavailable'
      );
      return;
    }
    if (outcome.kind === 'issued' && generation < identityGeneration) {
      // This call was issued under an identity STS has since rejected: drop the token and clear
      // our running fetch slot so a waiting read starts a fresh mint instead of hanging.
      releaseRunningSlot(entry, attempt);
      return;
    }
    if (
      generation < entry.appliedGeneration ||
      (generation === entry.appliedGeneration && attempt.id <= entry.appliedId)
    ) {
      releaseRunningSlot(entry, attempt);
      return;
    }
    entry.appliedId = attempt.id;
    entry.appliedGeneration = generation;
    entry.fetch = { state: 'idle' };
    if (outcome.kind === 'denied') {
      // A whole-call identity refusal rejects the identity behind every held token, not
      // only this scope's: drop them all, but deny only the scopes of this call.
      if (outcome.reason === 'identity_rejected') {
        clearHeldForRejectedIdentity(generation);
      }
      entry.held = null;
      entry.denied = { reason: outcome.reason, recheckAt: at + DENIED_RECHECK_MS };
      return;
    }
    entry.denied = null;
    const expiresAtMs = outcome.token.expiresAt * 1000;
    const usableUntil = expiresAtMs - HELD_TOKEN_MARGIN_SECONDS * 1000;
    // Measured from local receipt time (`at`) against the server's `exp`, so it needs no `iat`;
    // it mixes local and server clocks and remains sensitive to clock skew.
    const lead = Math.min(minRenewalLeadMs, Math.max(0, usableUntil - at) / 2);
    const renewAt = Math.min(
      at + (expiresAtMs - at) * SERVICE_TOKEN_RENEW_FRACTION,
      usableUntil - lead
    );
    entry.held = { token: outcome.token.token, renewAt, usableUntil };
    entry.readSinceMint = false;
  }

  /** One STS call; never rejects. */
  async function call(attempt: Attempt, batch: Entry[], initialGeneration: number): Promise<void> {
    const request: MintRequest = {
      tokens: batch.map(entry => ({ audience: entry.target.audience, scope: entry.target.scope })),
    };
    let lastCapturedGeneration = initialGeneration;
    let rejectedGeneration: number | null = null;
    let retryGeneration: number | null = null;
    const hooks: MintHooks = {
      getIdentityGeneration: () => {
        lastCapturedGeneration = identityGeneration;
        return lastCapturedGeneration;
      },
      onIdentityRejected: explicitGeneration => {
        const gen = explicitGeneration ?? lastCapturedGeneration;
        if (clearHeldForRejectedIdentity(gen)) {
          rejectedGeneration = gen;
          retryGeneration = identityGeneration;
        }
      },
    };
    const fallbackGeneration = (kind: 'success' | 'rejection'): number =>
      kind === 'success'
        ? (retryGeneration ?? initialGeneration)
        : (rejectedGeneration ?? initialGeneration);
    const { outcomes, generation } = await mint(transport, request, hooks, fallbackGeneration);
    const at = Date.now();
    batch.forEach((entry, index) => apply(entry, attempt, outcomes[index], generation, at));
    // Every waiting read looks at its entry again, whichever read owns the attempt.
    for (const wake of waiters) wake();
  }

  /**
   * Adds held tokens due for renewal within `RENEW_COALESCE_WINDOW_MS` to the free slots of
   * `calls`, which this attempt sends anyway: never a new call, never more than 8 tokens, never a
   * second token of one audience in a call. Only an idle entry whose token a read used since it
   * landed rides along, so no scope is minted that the isolate does not hold and read. It then
   * runs on `attempt` like any joined entry, and its answer or failure applies the same way.
   */
  function coalesceRenewals(attempt: Attempt, calls: Entry[][], at: number): void {
    for (const entry of entries.values()) {
      const { held, fetch } = entry;
      if (
        held === null ||
        entry.denied !== null ||
        fetch.state !== 'idle' ||
        !entry.readSinceMint ||
        at < held.renewAt - RENEW_COALESCE_WINDOW_MS ||
        at >= held.usableUntil
      ) {
        continue;
      }
      const call = calls.find(
        candidate =>
          candidate.length < MAX_AUDIENCES_PER_MINT &&
          !candidate.some(other => other.target.audience === entry.target.audience)
      );
      if (call === undefined) continue;
      call.push(entry);
      attempt.entries.push(entry);
      entry.fetch = { state: 'running', attempt, failure: null };
    }
  }

  /** Waits out the batch window, then sends every key that joined, split into calls. */
  async function send(attempt: Attempt): Promise<void> {
    if (batchWindowMs > 0) {
      const window = Promise.withResolvers<void>();
      setTimeout(window.resolve, batchWindowMs);
      await window.promise;
    } else {
      // One microtask: `start` adds the opening read's entry after this call returns, and the
      // other reads of the same synchronous run join before the send.
      await Promise.resolve();
    }
    // Reads that arrive from now on open the next attempt.
    if (open === attempt) open = null;
    // A read that reclaimed an entry from this attempt moved it to a newer one, so a late timer
    // mints only the entries still running here.
    const batch = attempt.entries.filter(
      entry => entry.fetch.state === 'running' && entry.fetch.attempt === attempt
    );
    attempt.dispatched = true;
    const calls = splitIntoCalls(batch);
    coalesceRenewals(attempt, calls, Date.now());
    const batchGeneration = identityGeneration;
    await Promise.all(calls.map(tokens => call(attempt, tokens, batchGeneration)));
  }

  /**
   * Puts `entry` in the open attempt, or opens one that the calling read owns. An open attempt past
   * `OPEN_ATTEMPT_STALE_MS` is never joined; its own `send`, if it ever runs, mints only the entries
   * still running on it. An entry moved off an abandoned attempt keeps that attempt's failures, so
   * its backoff count is unchanged: the abandoned attempt never reached STS.
   */
  function start(
    entry: Entry,
    at: number,
    owned: Owned[],
    ctx: ServiceTokensExecutionContext | undefined
  ): Attempt {
    const failure = entry.fetch.state === 'idle' ? null : entry.fetch.failure;
    if (open !== null && at >= open.startedAt + openAttemptStaleMs) open = null;
    let attempt = open;
    if (attempt === null) {
      attempt = { id: nextAttemptId++, startedAt: at, entries: [], dispatched: false };
      open = attempt;
      const own: Owned = {
        attempt,
        settled: send(attempt).finally(() => {
          own.pending = false;
          own.wake?.();
        }),
        pending: true,
        wake: null,
      };
      // Extended at launch, not when the read returns: an aborted or blocked read leaves the
      // attempt running, and the runtime keeps it alive for `withinKeepAlive` alone.
      if (ctx !== undefined) ctx.waitUntil(withinKeepAlive(own.settled));
      owned.push(own);
    }
    attempt.entries.push(entry);
    entry.fetch = { state: 'running', attempt, failure };
    return attempt;
  }

  /** Starts or joins a mint no read awaits; its rejection, if any, is never unhandled. */
  function startInBackground(
    entry: Entry,
    at: number,
    ctx: ServiceTokensExecutionContext | undefined
  ): void {
    const owned: Owned[] = [];
    start(entry, at, owned, ctx);
    for (const own of owned) own.settled.catch(() => {});
  }

  function timeOut(entry: Entry, attempt: Attempt): void {
    fail(
      entry,
      attempt,
      attempt.startedAt + attemptTimeoutMs,
      0,
      new StsTransportError('timeout', `STS did not answer within ${attemptTimeoutMs} ms`),
      'timeout'
    );
  }

  /**
   * Sleeps `pollMs`, or less when `deadline` comes first; an answer to one of this read's own
   * attempts (with `notifyWaiters`, to any attempt), or the read's abort, wakes it sooner. Its
   * timer, abort listener and waiter registration are cleared or have fired before it returns.
   */
  async function waitFor(
    owned: Owned[],
    deadline: number,
    pollMs: number,
    signal: AbortSignal | undefined
  ): Promise<void> {
    const timer = Promise.withResolvers<void>();
    const wake = () => timer.resolve();
    const handle = setTimeout(wake, Math.max(0, Math.min(pollMs, deadline - Date.now())));
    if (signal?.aborted) wake();
    else signal?.addEventListener('abort', wake, { once: true });
    for (const own of owned) own.wake = wake;
    if (notifyWaiters) waiters.add(wake);
    try {
      await timer.promise;
    } finally {
      clearTimeout(handle);
      signal?.removeEventListener('abort', wake);
      for (const own of owned) own.wake = null;
      waiters.delete(wake);
    }
  }

  function withinKeepAlive(settled: Promise<void>): Promise<void> {
    const bound = Promise.withResolvers<void>();
    const handle = setTimeout(bound.resolve, keepAliveMs);
    return Promise.race([settled, bound.promise]).finally(() => clearTimeout(handle));
  }

  function recoverRunning(entry: Entry, at: number): 'abandoned' | 'timed_out' | null {
    if (entry.fetch.state !== 'running') return null;
    if (abandoned(entry.fetch.attempt, at, openAttemptStaleMs)) return 'abandoned';
    if (at >= entry.fetch.attempt.startedAt + attemptTimeoutMs) {
      timeOut(entry, entry.fetch.attempt);
      return 'timed_out';
    }
    return null;
  }

  async function read(
    entry: Entry,
    owned: Owned[],
    ctx: ServiceTokensExecutionContext | undefined,
    signal: AbortSignal | undefined
  ): Promise<string> {
    const arrivedAt = Date.now();
    /** The attempt this read started or joined; it waits for that one only. */
    let mine: Attempt | null = null;
    let pollMs = POLL_START_MS;
    for (;;) {
      if (signal?.aborted) {
        // Nothing this read starts now serves it: the caller stopped waiting.
        throw unavailable(entry, Date.now() + BACKOFF_BASE_MS, signal.reason, 'timeout');
      }
      const at = Date.now();
      const { fetch, held } = entry;
      const recovery = recoverRunning(entry, at);
      if (recovery === 'abandoned') {
        // Its batch timer died with the request that opened it: send this key now instead of
        // waiting out the attempt timeout and a backoff for a call STS never received.
        mine = start(entry, at, owned, ctx);
        continue;
      }
      if (recovery === 'timed_out') continue;
      if (entry.denied !== null) {
        // Sticky until a mint succeeds: while the cooldown is active throw immediately, but once
        // the recheck window is due, wait for our own attempt or an already-running recheck
        // (including one started by a preceding `getHeld` probe on the same caller path).
        const waiting =
          fetch.state === 'running' && (fetch.attempt === mine || at >= entry.denied.recheckAt);
        const retryDue =
          fetch.state === 'idle' || (fetch.state === 'backing_off' && at >= fetch.failure.retryAt);
        if (!waiting && (at < entry.denied.recheckAt || !retryDue)) {
          throw new ServiceTokenError(
            { reason: 'denied', deniedReason: entry.denied.reason },
            entry.target
          );
        }
        if (!waiting) {
          mine = start(entry, at, owned, ctx);
          continue;
        }
      } else {
        if (held !== null && at < held.renewAt) return held.token;
        const usable = held !== null && at < held.usableUntil;
        if (
          fetch.state === 'idle' ||
          (fetch.state === 'backing_off' && at >= fetch.failure.retryAt)
        ) {
          mine = start(entry, at, owned, ctx);
          continue;
        }
        if (usable) return held.token;
        if (fetch.state === 'backing_off') {
          throw unavailable(entry, fetch.failure.retryAt, fetch.failure.cause, fetch.failure.code);
        }
      }
      // A running attempt and no token to serve: wait for its answer or its timeout.
      if (fetch.state !== 'running') continue;
      const timesOutAt = fetch.attempt.startedAt + attemptTimeoutMs;
      const giveUpAt = arrivedAt + attemptTimeoutMs;
      if (at >= giveUpAt) {
        throw unavailable(
          entry,
          at + BACKOFF_BASE_MS,
          new StsTransportError('timeout', 'no STS answer before this read gave up'),
          'timeout'
        );
      }
      await waitFor(owned, Math.min(timesOutAt, giveUpAt), pollMs, signal);
      pollMs = Math.min(pollMs * 2, POLL_MAX_MS);
    }
  }

  /**
   * The token to answer with once this read's blocking renewal settled. The read may have served a
   * held token that its own renewal started before it crossed `usableUntil`; only a held token the
   * entry still carries is usable, because a denial cleared it while a transient failure left it
   * in place. A failed renewal must never serve a token past that window.
   */
  function afterRenewal(entry: Entry): string {
    const now = Date.now();
    const held = entry.held;
    if (held !== null && now < held.usableUntil) return held.token;
    if (entry.denied !== null) {
      throw new ServiceTokenError(
        { reason: 'denied', deniedReason: entry.denied.reason },
        entry.target
      );
    }
    const failure = entry.fetch.state === 'backing_off' ? entry.fetch.failure : null;
    throw unavailable(
      entry,
      failure?.retryAt ?? now + BACKOFF_BASE_MS,
      failure?.cause ??
        new StsTransportError('upstream_unavailable', 'renewal left no usable token'),
      failure?.code ?? 'upstream_unavailable'
    );
  }

  return {
    async get(
      target: ServiceTokenRequest,
      ctx?: ServiceTokensExecutionContext,
      options?: ServiceTokenReadOptions
    ) {
      const entry = entryFor(target);
      if (entry === null) {
        throw new ServiceTokenError({ reason: 'denied', deniedReason: 'invalid_request' }, target);
      }
      const signal = options?.signal;
      // A fresh held token answers before any listener, race or ownership list is allocated. A
      // held token implies no denial, and serving it stays valid while a coalesced renewal for
      // it already runs early.
      const fresh = entry.held;
      if (fresh !== null && Date.now() < fresh.renewAt && signal?.aborted !== true) {
        entry.readSinceMint = true;
        return fresh.token;
      }
      if (signal?.aborted) {
        throw unavailable(entry, Date.now() + BACKOFF_BASE_MS, signal.reason, 'timeout');
      }
      const abort = signal === undefined ? null : Promise.withResolvers<never>();
      const onAbort =
        signal === undefined || abort === null
          ? null
          : () =>
              abort.reject(
                unavailable(entry, Date.now() + BACKOFF_BASE_MS, signal.reason, 'timeout')
              );
      if (signal !== undefined && onAbort !== null) {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      const owned: Owned[] = [];
      try {
        const reading = read(entry, owned, ctx, signal);
        const token = abort === null ? await reading : await Promise.race([reading, abort.promise]);
        // A read that returns a held token can still own the renewal it started. Without a
        // lifetime extension the renewal runs before the read returns: a runtime that ends the
        // request, as workerd does, would cancel it, and only `waitUntil` lets it run on after.
        if (ctx === undefined) {
          const renewals = Promise.all(
            owned.filter(own => own.pending).map(own => withinKeepAlive(own.settled))
          );
          if (abort === null) await renewals;
          else await Promise.race([renewals, abort.promise]);
          if (owned.length > 0) {
            const renewed = afterRenewal(entry);
            entry.readSinceMint = true;
            return renewed;
          }
        }
        entry.readSinceMint = true;
        return token;
      } finally {
        if (signal !== undefined && onAbort !== null) {
          signal.removeEventListener('abort', onAbort);
        }
        // `start` already handed every attempt this read owns to `ctx.waitUntil`, at launch.
      }
    },

    getHeld(request: ServiceTokenRequest, ctx?: ServiceTokensExecutionContext): HeldServiceToken {
      const entry = entryFor(request);
      if (entry === null) {
        const error = new ServiceTokenError(
          { reason: 'denied', deniedReason: 'invalid_request' },
          { audience: request.audience, scope: request.scope }
        );
        return { status: 'unavailable', error };
      }
      const at = Date.now();
      // A held token implies no denial, and serving it stays valid while a coalesced renewal
      // for it already runs early.
      const fresh = entry.held;
      if (fresh !== null && at < fresh.renewAt) {
        entry.readSinceMint = true;
        return { status: 'token', token: fresh.token };
      }
      // A batch whose timer died with its request: send this key again now, as `get` does.
      if (recoverRunning(entry, at) === 'abandoned') startInBackground(entry, at, ctx);
      const { fetch, held, denied } = entry;
      const due =
        fetch.state === 'idle' || (fetch.state === 'backing_off' && at >= fetch.failure.retryAt);
      if (denied !== null) {
        // Sticky until a mint succeeds, as for `get`; once the recheck window is due, start a
        // background recheck if idle and report `not_held` (also while a due recheck is already
        // running) so a waiting caller routes into `get` and awaits that recheck within budget.
        if (at < denied.recheckAt || (!due && fetch.state !== 'running')) {
          const error = new ServiceTokenError(
            { reason: 'denied', deniedReason: denied.reason },
            entry.target
          );
          return { status: 'unavailable', error };
        }
        if (due) startInBackground(entry, at, ctx);
        return { status: 'not_held' };
      }
      if (due) startInBackground(entry, at, ctx);
      if (held !== null && at < held.usableUntil) {
        entry.readSinceMint = true;
        return { status: 'token', token: held.token };
      }
      if (fetch.state === 'backing_off' && !due) {
        const { retryAt, cause, code } = fetch.failure;
        return { status: 'unavailable', error: unavailable(entry, retryAt, cause, code) };
      }
      return { status: 'not_held' };
    },
  };
}

/** Sends one call and maps its answer to one outcome per requested token, in request order. */
async function mint(
  transport: MintTransport,
  request: MintRequest,
  hooks: MintHooks,
  fallbackGeneration: (kind: 'success' | 'rejection') => number
): Promise<{ outcomes: CallOutcome[]; generation: number }> {
  const all = (outcome: CallOutcome) => request.tokens.map(() => outcome);
  let raw: MintResult | MintAnswer;
  try {
    raw = await transport(request, hooks);
  } catch (cause) {
    const generation = fallbackGeneration('rejection');
    if (cause instanceof PendingIdentityDenialError) {
      return {
        outcomes: all({
          kind: 'pending_denial',
          cause,
          retryAfterMs: (cause.retryAfterSeconds ?? 0) * 1000,
        }),
        generation,
      };
    }
    // A transport's validated `Retry-After` delays the next attempt like STS's own answer.
    const transportError = cause instanceof StsTransportError ? cause : null;
    return {
      outcomes: all({
        kind: 'failed',
        retryAfterMs: (transportError?.retryAfterSeconds ?? 0) * 1000,
        cause,
        code: transportError?.code ?? 'upstream_unavailable',
      }),
      generation,
    };
  }
  const answer = 'result' in raw ? raw : { result: raw };
  const generation =
    answer.identityGeneration ??
    fallbackGeneration(answer.result.status === 'ok' ? 'success' : 'rejection');
  // Transports validate their answer at their own boundary (the HTTP body and status, or the
  // RPC reply), so the client consumes the validated result without parsing it a second time.
  const result = answer.result;
  switch (result.status) {
    case 'unavailable':
      return {
        outcomes: all({
          kind: 'failed',
          retryAfterMs: result.retryAfterSeconds * 1000,
          cause: new StsTransportError('upstream_unavailable', 'STS answered unavailable', {
            status: answer.httpStatus,
            retryAfterSeconds: result.retryAfterSeconds,
          }),
          code: 'upstream_unavailable',
        }),
        generation,
      };
    case 'identity_rejected':
    case 'invalid_request':
      return { outcomes: all({ kind: 'denied', reason: result.status }), generation };
    case 'ok':
      return {
        outcomes: request.tokens.map((wanted, index): CallOutcome => {
          const item = result.tokens[index];
          if (item?.audience !== wanted.audience || item.scope !== wanted.scope) {
            return {
              kind: 'failed',
              retryAfterMs: 0,
              cause: new StsTransportError(
                'malformed_response',
                'STS answered a token the client did not request at this position'
              ),
              code: 'malformed_response',
            };
          }
          return item.status === 'issued'
            ? { kind: 'issued', token: item }
            : { kind: 'denied', reason: item.reason };
        }),
        generation,
      };
  }
}
