import {
  AudienceSchema,
  MAX_AUDIENCES_PER_MINT,
  MintResultSchema,
  SERVICE_TOKEN_RENEW_FRACTION,
  ScopeSchema,
  scopeAudience,
  type IssuedToken,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { ServiceTokenError, ServiceTokenTransportError } from './errors';
import type { ServiceTokenDeniedReason, ServiceTokenFailureCode } from './errors';
import type {
  ServiceTokenReadOptions,
  ServiceTokenRequest,
  ServiceTokens,
  ServiceTokensExecutionContext,
} from './types';

/**
 * A transport answer: the result, and the HTTP status the transport observed. A binding answer
 * carries no status, because no HTTP response produced it.
 */
export type MintAnswer = { result: MintResult; httpStatus?: number };

/** Sends one mint request and returns the result; a transport error rejects. */
export type MintTransport = (request: MintRequest) => Promise<MintResult | MintAnswer>;

/**
 * Raised by a transport when STS refused the identity, the source confirmed it dropped the
 * refused token, and the retry with a fresh identity then failed (deadline, identity fetch,
 * or transport). The explicit denial must not degrade into an ordinary outage: the client
 * drops every token the rejected identity minted, answers a retryable failure, and asks
 * again after one backoff with whatever identity the source answers.
 */
export class PendingIdentityDenialError extends Error {
  /** STS's retry delay from the retry's `unavailable` answer, when it named one. */
  readonly retryAfterSeconds: number | undefined;

  constructor(retryAfterSeconds?: number) {
    super('STS refused the identity and the retry with a fresh identity failed');
    this.name = 'PendingIdentityDenialError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * How long a read that needs a mint waits for other reads to join its call: reads of one request
 * (`Promise.all` over its audiences) and of concurrent requests in the isolate share one STS call
 * of up to 8 tokens. Paid once per cold start and never on a renewal a read hands to `waitUntil`.
 */
export const MINT_BATCH_WINDOW_MS = 10;
/**
 * An attempt still open this long after it opened lost its batch timer: workerd cancels the timers
 * of a request that ended, and nothing else sends the attempt. The next read that needs a mint opens
 * a new attempt instead of joining it. Far above the window, so a busy event loop that fires the
 * timer late costs no extra call.
 */
export const OPEN_ATTEMPT_STALE_MS = 1_000;
/**
 * A held token is served while renewal fails until this many seconds before its `exp`, never
 * later: the request that presents it needs time to reach the callee. A 300 s token renews at
 * 240 s and keeps serving until 270 s.
 *
 * A read that finds a usable held token answers within microtasks: no timer, no I/O, even when it
 * starts a renewal. `stsServiceTokenIfHeldFrom` in `packages/web-shared/src/lib/sts-service-tokens.ts`
 * relies on that to tell a held token from a mint with a zero-delay timer; keep that path free of
 * awaits on timers or I/O (its test runs this client).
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
type Failure = { count: number; retryAt: number; cause: unknown; code: ServiceTokenFailureCode };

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
};

type CallOutcome =
  | { kind: 'issued'; token: IssuedToken }
  | { kind: 'denied'; reason: ServiceTokenDeniedReason }
  | { kind: 'pending_denial'; cause: unknown; retryAfterMs: number }
  | {
      kind: 'failed';
      retryAfterMs: number;
      cause: unknown;
      code: ServiceTokenFailureCode;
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

export function createServiceTokens(
  transport: MintTransport,
  options: ServiceTokensOptions
): ServiceTokens {
  const { attemptTimeoutMs } = options;
  /** Long enough for a slow answer to still land, short enough to bound a hung call. */
  const keepAliveMs = MINT_BATCH_WINDOW_MS + attemptTimeoutMs + 5_000;
  const entries = new Map<string, Entry>();
  let nextAttemptId = 1;
  /** The attempt reads may still join; null once it is sent. */
  let open: Attempt | null = null;

  function entryFor(target: ServiceTokenRequest): Entry {
    const key = `${target.audience} ${target.scope}`;
    let entry = entries.get(key);
    if (entry === undefined) {
      // Snapshot, never the caller's object: a caller mutating its request during the batch
      // window must not rewrite the entry already cached under the original audience and scope.
      entry = {
        target: { audience: target.audience, scope: target.scope },
        held: null,
        denied: null,
        fetch: { state: 'idle' },
        appliedId: 0,
      };
      entries.set(key, entry);
    }
    return entry;
  }

  function unavailable(
    entry: Entry,
    retryAt: number,
    cause: unknown,
    code: ServiceTokenFailureCode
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
    code: ServiceTokenFailureCode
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

  function apply(entry: Entry, attempt: Attempt, outcome: CallOutcome, at: number): void {
    if (outcome.kind === 'pending_denial') {
      // STS explicitly rejected the identity behind the held token: drop it now, then back
      // off like a transient failure so the next attempt mints under a fresh identity. An
      // older attempt's late pending denial never drops a newer answer's token.
      if (attempt.id <= entry.appliedId) return;
      entry.appliedId = attempt.id;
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
        new ServiceTokenTransportError('upstream_unavailable', 'STS answered attestation_expiring'),
        'upstream_unavailable'
      );
      return;
    }
    if (attempt.id <= entry.appliedId) return;
    entry.appliedId = attempt.id;
    entry.fetch = { state: 'idle' };
    if (outcome.kind === 'denied') {
      entry.held = null;
      entry.denied = { reason: outcome.reason, recheckAt: at + DENIED_RECHECK_MS };
      return;
    }
    entry.denied = null;
    const expiresAtMs = outcome.token.expiresAt * 1000;
    const usableUntil = expiresAtMs - HELD_TOKEN_MARGIN_SECONDS * 1000;
    // Measured from receipt against `exp`, so it needs no `iat` and survives a skewed clock.
    const renewAt = Math.min(at + (expiresAtMs - at) * SERVICE_TOKEN_RENEW_FRACTION, usableUntil);
    entry.held = { token: outcome.token.token, renewAt, usableUntil };
  }

  /** One STS call; never rejects. */
  async function call(attempt: Attempt, batch: Entry[]): Promise<void> {
    const request: MintRequest = {
      tokens: batch.map(entry => ({ audience: entry.target.audience, scope: entry.target.scope })),
    };
    const outcomes = await mint(transport, request);
    const at = Date.now();
    batch.forEach((entry, index) => apply(entry, attempt, outcomes[index], at));
  }

  /** Waits out the batch window, then sends every key that joined, split into calls. */
  async function send(attempt: Attempt): Promise<void> {
    const window = Promise.withResolvers<void>();
    setTimeout(window.resolve, MINT_BATCH_WINDOW_MS);
    await window.promise;
    // Reads that arrive from now on open the next attempt.
    if (open === attempt) open = null;
    const batch = attempt.entries.filter(
      entry => entry.fetch.state === 'running' && entry.fetch.attempt === attempt
    );
    await Promise.all(splitIntoCalls(batch).map(calls => call(attempt, calls)));
  }

  /**
   * Puts `entry` in the open attempt, or opens one that the calling read owns. An open attempt past
   * `OPEN_ATTEMPT_STALE_MS` is never joined; its own `send`, if it ever runs, mints only the entries
   * still running on it.
   */
  function start(
    entry: Entry,
    at: number,
    owned: Owned[],
    ctx: ServiceTokensExecutionContext | undefined
  ): Attempt {
    const failure = entry.fetch.state === 'backing_off' ? entry.fetch.failure : null;
    if (open !== null && at >= open.startedAt + OPEN_ATTEMPT_STALE_MS) open = null;
    let attempt = open;
    if (attempt === null) {
      attempt = { id: nextAttemptId++, startedAt: at, entries: [] };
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

  function timeOut(entry: Entry, attempt: Attempt): void {
    fail(
      entry,
      attempt,
      attempt.startedAt + attemptTimeoutMs,
      0,
      new ServiceTokenTransportError('timeout', `STS did not answer within ${attemptTimeoutMs} ms`),
      'timeout'
    );
  }

  /**
   * Sleeps `pollMs`, or less when `deadline` comes first; an answer to one of this read's own
   * attempts, or the read's abort, wakes it sooner. Its timer and abort listener are cleared or
   * have fired before it returns.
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
    try {
      await timer.promise;
    } finally {
      clearTimeout(handle);
      signal?.removeEventListener('abort', wake);
      for (const own of owned) own.wake = null;
    }
  }

  function withinKeepAlive(settled: Promise<void>): Promise<void> {
    const bound = Promise.withResolvers<void>();
    const handle = setTimeout(bound.resolve, keepAliveMs);
    return Promise.race([settled, bound.promise]).finally(() => clearTimeout(handle));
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
      if (fetch.state === 'running' && at >= fetch.attempt.startedAt + attemptTimeoutMs) {
        timeOut(entry, fetch.attempt);
        continue;
      }
      if (entry.denied !== null) {
        // Sticky until a mint succeeds: only the read that asks STS again waits for the answer.
        const waiting = fetch.state === 'running' && fetch.attempt === mine;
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
          new ServiceTokenTransportError('timeout', 'no STS answer before this read gave up'),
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
        new ServiceTokenTransportError('upstream_unavailable', 'renewal left no usable token'),
      failure?.code ?? 'upstream_unavailable'
    );
  }

  return {
    async get(
      target: ServiceTokenRequest,
      ctx?: ServiceTokensExecutionContext,
      options?: ServiceTokenReadOptions
    ) {
      if (
        !AudienceSchema.safeParse(target.audience).success ||
        !ScopeSchema.safeParse(target.scope).success ||
        scopeAudience(target.scope) !== target.audience
      ) {
        throw new ServiceTokenError({ reason: 'denied', deniedReason: 'invalid_request' }, target);
      }
      const entry = entryFor(target);
      const signal = options?.signal;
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
          if (owned.length > 0) return afterRenewal(entry);
        }
        return token;
      } finally {
        if (signal !== undefined && onAbort !== null) {
          signal.removeEventListener('abort', onAbort);
        }
        // `start` already handed every attempt this read owns to `ctx.waitUntil`, at launch.
      }
    },
  };
}

/** Sends one call and maps its answer to one outcome per requested token, in request order. */
async function mint(transport: MintTransport, request: MintRequest): Promise<CallOutcome[]> {
  const all = (outcome: CallOutcome) => request.tokens.map(() => outcome);
  let raw: MintResult | MintAnswer;
  try {
    raw = await transport(request);
  } catch (cause) {
    if (cause instanceof PendingIdentityDenialError) {
      return all({
        kind: 'pending_denial',
        cause,
        retryAfterMs: (cause.retryAfterSeconds ?? 0) * 1000,
      });
    }
    return all({
      kind: 'failed',
      retryAfterMs: 0,
      cause,
      code: cause instanceof ServiceTokenTransportError ? cause.code : 'upstream_unavailable',
    });
  }
  const answer = 'result' in raw ? raw : { result: raw };
  // The HTTP transport validates its own body; a binding transport answers raw data, so the
  // client keeps the contract check here and classifies a mismatch as a broken answer.
  const parsed = MintResultSchema.safeParse(answer.result);
  if (!parsed.success) {
    return all({
      kind: 'failed',
      retryAfterMs: 0,
      cause: new ServiceTokenTransportError(
        'malformed_response',
        'STS answered a mint result that does not match the contract',
        { cause: parsed.error }
      ),
      code: 'malformed_response',
    });
  }
  const result = parsed.data;
  switch (result.status) {
    case 'unavailable':
      return all({
        kind: 'failed',
        retryAfterMs: result.retryAfterSeconds * 1000,
        cause: new ServiceTokenTransportError('upstream_unavailable', 'STS answered unavailable', {
          status: answer.httpStatus,
          retryAfterSeconds: result.retryAfterSeconds,
        }),
        code: 'upstream_unavailable',
      });
    case 'identity_rejected':
    case 'invalid_request':
      return all({ kind: 'denied', reason: result.status });
    case 'ok':
      return request.tokens.map((wanted, index): CallOutcome => {
        const answer = result.tokens[index];
        if (answer?.audience !== wanted.audience || answer.scope !== wanted.scope) {
          return {
            kind: 'failed',
            retryAfterMs: 0,
            cause: new ServiceTokenTransportError(
              'malformed_response',
              'STS answered a token the client did not request at this position'
            ),
            code: 'malformed_response',
          };
        }
        return answer.status === 'issued'
          ? { kind: 'issued', token: answer }
          : { kind: 'denied', reason: answer.reason };
      });
  }
}
