import 'server-only';
import {
  BOUNCER_APP_SCOPES,
  BOUNCER_STS_ORIGIN,
  BouncerStsConfigError,
  type BouncerCaller,
  type BouncerScope,
  type BouncerTransport,
  type BouncerTransportHooks,
} from '@kilocode/web-shared/lib/bouncer/sts-auth-contract';
import { waitUntil } from '@vercel/functions';

/**
 * The STS service tokens the shared Bouncer client sends (Bouncer STS integration design 3.1).
 *
 * `apps/web` and `apps/ai-gateway` install one `BouncerAuth` from `instrumentation.ts`, with the
 * Bouncer scopes their STS policy grants (`BOUNCER_APP_SCOPES`). Every call names its caller in
 * `x-kilo-caller`, and a call to `BOUNCER_STS_ORIGIN` carries `Authorization: Bearer <STS token>`
 * for the route's scope: the token is the call's only credential, and no call sends
 * `x-internal-api-key`. Scripts and tests install nothing, so they send neither the caller nor a
 * token.
 *
 * Tokens: the token client keeps each token in memory; a read after 80 % of a token's lifetime
 * starts its renewal in the background. A call whose transport is loaded first asks the client
 * synchronously for the token it holds (starting that renewal in the background when one is due)
 * and attaches it without a timer; only a call with nothing held waits, on the read below. A
 * call also warms the app's other scopes only once they are held — a held scope past renewal is
 * renewed by the traffic of the others, but a scope this instance never used is never cold-minted
 * by another scope's traffic.
 *
 * Budgets (`BouncerTokenWait`, per call): an admission call (decide, charge-decide, signup-decide)
 * waits for a token it does not hold out of the call's own deadline, at most
 * `BOUNCER_TOKEN_WAIT_MS`, except signup-decide (`BOUNCER_SIGNUP_WAIT_MS`), which fails closed
 * without a token and is not latency-critical. Release and the inline usage event also wait 250 ms
 * (after the response, never counted toward the breaker). Usage-event outbox deliveries never wait;
 * the credit-event cron drain is a deliberate exception (`BOUNCER_CREDIT_EVENT_OUTBOX_WAIT`) that
 * primes its scope and waits 250 ms per row (after the response, never counted toward the breaker),
 * bounded by its 45 s pass budget, 100-row limit, and payer lanes, so a declined charge reaches
 * Bouncer before the next verdict. A call waits on a cold instance too, and a wait that runs out
 * before the deployment's exchanged Vercel token is held counts as `exchange_pending`, not as a
 * timeout. A call without a token fails locally, without sending. While the breaker is closed,
 * admission waits that run out with the exchange held count at most once per budget, so
 * `BOUNCER_BREAKER_THRESHOLD` counts take about 2.5 s of continuous decide timeouts; a token that
 * arrives within a wait resets the count. An
 * open breaker sets the wait to 0 until any mint succeeds. Every refusal received from Bouncer is
 * counted under its reason; nothing is held back, because the client never sends a call without
 * the token.
 *
 * This module stays light: the token client, the Vercel OIDC exchange and the Runtime Cache load
 * in the background at install, and again on the next call if that load failed
 * (`sts-token-transport.ts`).
 */

/** The headers one Bouncer call adds besides `content-type`. */
export type BouncerAuthHeaders = Readonly<Record<string, string>>;

/**
 * How long a call may wait for a token it does not hold, in ms (0 never waits), and whether it is
 * an admission call: an admission call's timeouts move the breaker, and its mint skips the
 * first-mint jitter.
 */
export type BouncerTokenWait = { ms: number; admission: boolean };

/** One call: its scope, its token wait, the origin of the endpoint it goes to, and its deadline. */
export type BouncerAuthCall = {
  scope: BouncerScope;
  wait: BouncerTokenWait;
  origin: string;
  signal?: AbortSignal;
};

/**
 * Why Bouncer refused a call that carried a token: the RFC 6750 `error` its `WWW-Authenticate`
 * answer names (`invalid_token` with 401, `insufficient_scope` with 403), or `http_401` and
 * `http_403` for a 401 or 403 that names neither.
 */
export type BouncerTokenRefusalReason =
  | 'invalid_token'
  | 'insufficient_scope'
  | 'http_401'
  | 'http_403';

export type BouncerTokenRefusal = { status: 401 | 403; reason: BouncerTokenRefusalReason };

export type BouncerAuth = {
  headers(call: BouncerAuthCall): Promise<BouncerAuthHeaders>;
  /** Bouncer answered 401 or 403 to a call that carried this scope's token: counted only. */
  refused(scope: BouncerScope, refusal: BouncerTokenRefusal): void;
  /** Starts this scope's token read (and its first-mint jitter skip) now, so a later call waits less. */
  prime(scope: BouncerScope): void;
};

/** The only origin a token goes to: production Bouncer, the only Bouncer that accepts one. */
export { BOUNCER_STS_ORIGIN };
/** Design 3.1: a caller reads its token within 250 ms of its own. */
export const BOUNCER_TOKEN_WAIT_MS = 250;
/**
 * Signup-decide's token wait: signup fails closed without a token and is not latency-critical, so
 * it waits for a cold instance's whole first mint (an exchange and one STS call) inside its own
 * 3 s deadline.
 */
export const BOUNCER_SIGNUP_WAIT_MS = 1_500;
/** Decide and charge-decide: they fail open without a verdict, so they wait 250 ms. */
export const BOUNCER_ADMISSION_WAIT: BouncerTokenWait = {
  ms: BOUNCER_TOKEN_WAIT_MS,
  admission: true,
};
/** Signup-decide: 1.5 s. */
export const BOUNCER_SIGNUP_WAIT: BouncerTokenWait = {
  ms: BOUNCER_SIGNUP_WAIT_MS,
  admission: true,
};
/**
 * Release and the inline best-effort usage event, both sent after the response: a missing token
 * fails locally and nothing retries it durably, so they wait 250 ms.
 */
export const BOUNCER_AFTER_RESPONSE_WAIT: BouncerTokenWait = {
  ms: BOUNCER_TOKEN_WAIT_MS,
  admission: false,
};
/**
 * The credit-event cron drain's token wait: the deliberate exception to the outbox no-wait policy
 * (`BOUNCER_NO_WAIT`). The drain primes `bouncer:usage.write` and waits 250 ms per row after the
 * response, never counted toward the breaker, so a declined charge reaches Bouncer before the next
 * verdict instead of the next minute. Its 45 s pass budget, 100-row limit, default five payer
 * lanes, and bounded concurrency bound the wait.
 */
export const BOUNCER_CREDIT_EVENT_OUTBOX_WAIT: BouncerTokenWait = {
  ms: BOUNCER_TOKEN_WAIT_MS,
  admission: false,
};
/**
 * Usage-event outbox deliveries (the `BOUNCER_ROUTES` default for event routes): a refused row is
 * retried by the drainer, and a per-row wait would starve a drain of up to 200 rows. The
 * credit-event cron drain uses `BOUNCER_CREDIT_EVENT_OUTBOX_WAIT` on purpose.
 */
export const BOUNCER_NO_WAIT: BouncerTokenWait = { ms: 0, admission: false };
/**
 * Design 3.1: counted timeouts before the breaker opens. A count is taken at most once per route
 * budget (`BOUNCER_TOKEN_WAIT_MS` for decide), so the breaker opens after about 2.5 s of continuous
 * timeouts.
 */
export const BOUNCER_BREAKER_THRESHOLD = 10;
/**
 * One `bouncer_sts_tokens` line per instance per this interval, with every count since the
 * previous line. It is written by the first call after the interval ends, so an idle instance
 * writes nothing.
 */
export const BOUNCER_COUNT_LOG_INTERVAL_MS = 60_000;

/**
 * Why a call went without a token.
 * - `timeout`: a wait ran out while a mint was running with the exchange held (steady state).
 * - `breaker_open`: the breaker skipped the wait.
 * - `exchange_pending`: a wait ran out before the deployment's exchanged Vercel token was held.
 * - `not_held`: the route never waits and no fresh token was held.
 * - `aborted`: the call's own deadline or its caller ended the wait.
 * - `denied`, `unavailable`: the token client's answer.
 * - `load`: the transport did not load.
 * - `config`: the deployment's STS settings, a scope the app is not granted, or an endpoint other
 *   than `BOUNCER_STS_ORIGIN`.
 */
export type BouncerTokenMissReason =
  | 'timeout'
  | 'breaker_open'
  | 'exchange_pending'
  | 'not_held'
  | 'aborted'
  | 'denied'
  | 'unavailable'
  | 'load'
  | 'config';

type Raced<T> = { value: T } | { error: unknown } | 'waited' | 'aborted';

/**
 * `promise`, or `waited` once `ms` passes, or `aborted` once `signal` aborts, whichever is first. A
 * value already settled wins a 0 ms race.
 */
async function race<T>(promise: Promise<T>, ms: number, signal?: AbortSignal): Promise<Raced<T>> {
  const timer = Promise.withResolvers<'waited' | 'aborted'>();
  const abort = () => timer.resolve('aborted');
  const handle = setTimeout(() => timer.resolve('waited'), Math.max(0, ms));
  if (signal?.aborted) abort();
  signal?.addEventListener('abort', abort, { once: true });
  try {
    return await Promise.race([
      promise.then(
        value => ({ value }),
        (error: unknown) => ({ error })
      ),
      timer.promise,
    ]);
  } finally {
    clearTimeout(handle);
    signal?.removeEventListener('abort', abort);
  }
}

/** A transport module that did not load; nothing of the cause is logged. */
class BouncerTransportLoadError extends Error {
  constructor(cause: unknown) {
    super('The Bouncer STS token transport did not load', { cause });
    this.name = 'BouncerTransportLoadError';
  }
}

function missReasonOf(error: unknown): BouncerTokenMissReason {
  if (error instanceof BouncerTransportLoadError) return 'load';
  if (error instanceof BouncerStsConfigError) return 'config';
  // `ServiceTokenError` by value, so this module never imports the token client.
  const { name, reason } = (error ?? {}) as { name?: unknown; reason?: unknown };
  return name === 'ServiceTokenError' && reason === 'denied' ? 'denied' : 'unavailable';
}

export type BouncerAuthOptions = {
  caller: BouncerCaller;
  /** The Bouncer scopes the app's STS policy grants; no other scope is ever read. */
  scopes: readonly BouncerScope[];
  /**
   * Loads the transport once, with the hooks it reports mints through; a rejection marks a `load`
   * (or `config`) miss and is retried on the next call.
   */
  loadTransport: (hooks: BouncerTransportHooks) => Promise<BouncerTransport>;
  waitUntil: (promise: Promise<unknown>) => void;
  /** Starts loading the transport now (no network call), so the first call does not import it. */
  preload?: boolean;
  now?: () => number;
  log?: (line: string, level: 'info' | 'warn') => void;
};

export function createBouncerAuth(options: BouncerAuthOptions): BouncerAuth {
  const now = options.now ?? Date.now;
  const log =
    options.log ?? ((line, level) => (level === 'warn' ? console.warn(line) : console.info(line)));
  /** Tells this instance's lines apart, so counts per instance can be summed and compared. */
  const instance = crypto.randomUUID();
  const callerHeaders: BouncerAuthHeaders = { 'x-kilo-caller': options.caller };
  const ctx = { waitUntil: options.waitUntil };
  let loading: Promise<BouncerTransport> | null = null;
  /** The loaded transport, kept synchronously so a warm call can ask it for a held token at once. */
  let resolved: BouncerTransport | null = null;
  /** Scopes this instance attached a token for; they are warmed by another scope's traffic. */
  const heldScopes = new Set<BouncerScope>();
  /** The pending read of each scope; every call for that scope reuses it until it settles. */
  const inflight = new Map<BouncerScope, Promise<string>>();
  /** Pending reads for which `prime()` has already armed its one-shot jitter skip. */
  const primedReads = new WeakSet<Promise<string>>();
  /** Counted timeouts while the breaker is closed; at the threshold the breaker is open. */
  let timeouts = 0;
  let countedAt: number | null = null;
  let refused: Record<string, Record<string, number>> = {};
  let attached: Record<string, number> = {};
  let missed: Record<string, Record<string, number>> = {};
  let mints = { ok: 0, failed: 0 };
  let lastMintAt: number | null = null;
  let flushedAt: number | null = null;

  function line(event: string, fields: Record<string, unknown> = {}): string {
    return JSON.stringify({ event, instance, caller: options.caller, ...fields });
  }

  const breakerOpen = () => timeouts >= BOUNCER_BREAKER_THRESHOLD;

  const hooks: BouncerTransportHooks = {
    mint(ok) {
      if (!ok) {
        mints.failed += 1;
        return;
      }
      mints.ok += 1;
      lastMintAt = now();
      if (!breakerOpen()) return;
      log(line('bouncer_sts_breaker_closed'), 'warn');
      timeouts = 0;
    },
  };

  function load(): Promise<BouncerTransport> {
    loading ??= options
      .loadTransport(hooks)
      .then(transport => {
        resolved = transport;
        return transport;
      })
      .catch((error: unknown) => {
        loading = null;
        throw error instanceof BouncerStsConfigError ? error : new BouncerTransportLoadError(error);
      });
    return loading;
  }
  if (options.preload) void load().catch(() => undefined);

  /** Writes the counts when the interval has ended; the first count of the instance writes too. */
  function flushIfDue(): void {
    const at = now();
    if (flushedAt !== null && at - flushedAt < BOUNCER_COUNT_LOG_INTERVAL_MS) return;
    const lastMintAgeSeconds = lastMintAt === null ? null : Math.round((at - lastMintAt) / 1000);
    log(
      line('bouncer_sts_tokens', {
        attached,
        missed,
        refused,
        mint: mints,
        last_mint_age_s: lastMintAgeSeconds,
      }),
      'info'
    );
    attached = {};
    missed = {};
    refused = {};
    mints = { ok: 0, failed: 0 };
    flushedAt = at;
  }

  function attach(scope: BouncerScope, token: string): BouncerAuthHeaders {
    heldScopes.add(scope);
    attached[scope] = (attached[scope] ?? 0) + 1;
    flushIfDue();
    return { ...callerHeaders, authorization: `Bearer ${token}` };
  }

  function miss(reason: BouncerTokenMissReason, scope: BouncerScope): BouncerAuthHeaders {
    const byReason = (missed[scope] ??= {});
    byReason[reason] = (byReason[reason] ?? 0) + 1;
    flushIfDue();
    return callerHeaders;
  }

  /**
   * The scope's pending read, or a new one. A new read is handed to `waitUntil` once, so a mint it
   * starts outlives the response; every call during that mint reuses it.
   */
  function readScope(transport: Promise<BouncerTransport>, scope: BouncerScope): Promise<string> {
    const pending = inflight.get(scope);
    if (pending !== undefined) return pending;
    const reading = transport.then(t => t.read({ audience: 'bouncer', scope }, ctx));
    inflight.set(scope, reading);
    const settle = () => {
      if (inflight.get(scope) === reading) inflight.delete(scope);
    };
    options.waitUntil(reading.then(settle, settle));
    return reading;
  }

  /**
   * Warms the app's other granted scopes that this instance already holds, so a held scope past
   * its renewal point renews on another scope's traffic. One exception: `bouncer:decide` also
   * primes `bouncer:usage.write` on a cold instance, so the usage event sent on the 250 ms
   * best-effort path after inference already finds its token held; when `getHeld` answers
   * `not_held` there, the read below starts (or joins) that mint. Any other never-held scope is
   * not cold-minted: warming it would spend an STS call on every instance for a route the
   * instance may never serve (the signup scope on a non-signup instance).
   */
  function warmSiblings(scope: BouncerScope): void {
    for (const other of options.scopes) {
      if (other === scope || inflight.has(other)) continue;
      const primesUsage = scope === 'bouncer:decide' && other === 'bouncer:usage.write';
      if (!heldScopes.has(other) && !primesUsage) continue;
      if (resolved === null) continue;
      const held = resolved.getHeld({ audience: 'bouncer', scope: other }, ctx);
      // `readScope` handles the read's rejection itself and hands it to `waitUntil`.
      if (primesUsage && held.status === 'not_held' && loading !== null) {
        void readScope(loading, other);
      }
    }
  }

  /** Counts a wait that ran out toward the breaker, at most once per `windowMs` (its budget). */
  function countTimeout(windowMs: number): void {
    if (breakerOpen()) return;
    const at = now();
    if (countedAt !== null && at - countedAt < windowMs) return;
    countedAt = at;
    timeouts += 1;
    if (breakerOpen()) log(line('bouncer_sts_breaker_open'), 'warn');
  }

  return {
    prime(scope) {
      if (!options.scopes.includes(scope)) return;
      const existing = inflight.get(scope);
      if (existing !== undefined) {
        if (primedReads.has(existing)) return;
        primedReads.add(existing);
        const transport = load();
        void race(existing, 0, undefined).then(
          held => {
            if (held === 'waited') {
              void transport.then(
                t => t.skipJitter(),
                () => undefined
              );
            }
          },
          () => undefined
        );
        return;
      }
      if (resolved !== null) {
        const held = resolved.getHeld({ audience: 'bouncer', scope }, ctx);
        if (held.status !== 'not_held') return;
      }
      const transport = load();
      const reading = readScope(transport, scope);
      primedReads.add(reading);
      void reading.then(
        () => warmSiblings(scope),
        () => undefined
      );
      // Skip first-mint jitter only when `reading` actually started a cold mint (`waited`),
      // matching `headers()`, so a warm `prime()` never leaves the one-shot skip armed for
      // a later unrelated exchange.
      void race(reading, 0, undefined).then(
        held => {
          if (held === 'waited') {
            void transport.then(
              t => t.skipJitter(),
              () => undefined
            );
          }
        },
        () => undefined
      );
    },

    refused(scope, { reason }) {
      if (!options.scopes.includes(scope)) return;
      const byReason = (refused[scope] ??= {});
      byReason[reason] = (byReason[reason] ?? 0) + 1;
      flushIfDue();
    },

    async headers({ scope, wait, origin, signal }) {
      if (!options.scopes.includes(scope) || origin !== BOUNCER_STS_ORIGIN) {
        return miss('config', scope);
      }
      // The whole wait, the held check included, counts from here.
      const started = now();
      // Warm fast path: the loaded transport answers a held token synchronously, with the
      // renewal it is due for starting in the client, so the common call allocates no timer
      // race at all. A refusal it holds answers at once exactly as the read below would throw
      // it. On `not_held` the client has already started or joined the mint in the background,
      // and the wait below joins that same attempt.
      if (resolved !== null && signal?.aborted !== true) {
        const heldNow = resolved.getHeld({ audience: 'bouncer', scope }, ctx);
        if (heldNow.status === 'token') {
          warmSiblings(scope);
          return attach(scope, heldNow.token);
        }
        if (heldNow.status === 'unavailable') return miss(missReasonOf(heldNow.error), scope);
      }
      const transport = load();
      // Settled by the reads below; their rejection reaches the caller there.
      void transport.catch(() => undefined);
      const reading = readScope(transport, scope);
      // The siblings join only once the route's own read settles (in steady state, the same
      // tick): a read that joins another's attempt is not woken by its answer, so a later
      // waiting call that reused it would see its token late.
      void reading.then(
        () => warmSiblings(scope),
        () => undefined
      );

      const held = await race(reading, 0, signal);
      if (held === 'aborted') return miss('aborted', scope);
      if (held !== 'waited') {
        return 'value' in held ? attach(scope, held.value) : miss(missReasonOf(held.error), scope);
      }

      // No fresh token: a mint is running.
      if (wait.ms <= 0) return miss('not_held', scope);
      if (breakerOpen()) return miss('breaker_open', scope);

      // A call without the token is never sent, so a call waits for the mint even on a cold
      // instance, within its budget and deadline, and an admission call's mint skips the 0 to 2 s
      // first-mint jitter, which would outlast the wait. Readiness runs beside that wait only to
      // tell a cold start from a slow mint.
      if (wait.admission) {
        void transport.then(
          t => t.skipJitter(),
          () => undefined
        );
      }
      let exchangeHeld: boolean | null = null;
      void transport
        .then(t => t.exchangeReady())
        .then(
          found => (exchangeHeld = found),
          () => (exchangeHeld = false)
        );

      const minted = await race(reading, wait.ms - (now() - started), signal);
      if (minted === 'aborted') return miss('aborted', scope);
      if (minted === 'waited') {
        // A cold start (exchange not held yet, or its check unanswered) is not a slow mint path,
        // and a call after the response is not on the admission path: neither moves the breaker.
        if (exchangeHeld !== true) return miss('exchange_pending', scope);
        if (wait.admission) countTimeout(wait.ms);
        return miss('timeout', scope);
      }
      if (!('value' in minted)) return miss(missReasonOf(minted.error), scope);
      // A token arrived within the wait: the mint path answers in time again.
      if (!breakerOpen()) timeouts = 0;
      return attach(scope, minted.value);
    },
  };
}

declare global {
  // Next.js evaluates a module once per bundle layer, so the auth an app installs from
  // `instrumentation.ts` reaches its route handlers only through a process-wide slot.
  var __kilocodeBouncerAuth: BouncerAuth | undefined;
}

/**
 * Installs the auth for `caller` with the Bouncer scopes its STS policy grants
 * (`BOUNCER_APP_SCOPES`); called once from the `instrumentation.ts` of `apps/web` and
 * `apps/ai-gateway`. It starts importing the transport at once (no network call).
 */
export function installBouncerAuth(caller: BouncerCaller): void {
  globalThis.__kilocodeBouncerAuth = createBouncerAuth({
    caller,
    scopes: BOUNCER_APP_SCOPES[caller],
    loadTransport: async hooks => {
      // Imported, not static: a process that installs nothing (scripts, tests) never loads the
      // token client, the Vercel OIDC exchange or the Runtime Cache.
      const { createBouncerTransport } =
        await import('@kilocode/web-shared/lib/bouncer/sts-token-transport');
      return createBouncerTransport(hooks);
    },
    waitUntil,
    preload: true,
  });
}

/** The installed auth's headers for one call; none in a process that installed nothing. */
export async function bouncerAuthHeaders(call: BouncerAuthCall): Promise<BouncerAuthHeaders> {
  const auth = globalThis.__kilocodeBouncerAuth;
  return auth === undefined ? {} : auth.headers(call);
}

/** Reports Bouncer's refusal of a call's token; a no-op without an auth. */
export function bouncerTokenRefused(scope: BouncerScope, refusal: BouncerTokenRefusal): void {
  globalThis.__kilocodeBouncerAuth?.refused(scope, refusal);
}

/** Starts one scope's token mint now; a no-op without an auth that holds the scope. */
export function primeBouncerAuth(scope: BouncerScope): void {
  globalThis.__kilocodeBouncerAuth?.prime?.(scope);
}
