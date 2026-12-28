import {
  KILO_API_MCP_CALL_SCOPE,
  type KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE,
  KILO_API_MCP_READ_SCOPE,
  UTS_EXCHANGE_MIN_SUBJECT_SECONDS,
} from '@kilocode/uts-contracts';
import { JSON_RPC_ERROR_CODES, JsonRpcFailure } from '../types';

const INTERNAL_ERROR = JSON_RPC_ERROR_CODES.INTERNAL_ERROR;

/**
 * The single mapping from a delegated call target to the Kilo API scope it requests and the
 * exchanged token is verified against. An org-pending connection has one dedicated scope; otherwise
 * a target names one exact invoke procedure (`call`), and no target is an ordinary read.
 */
export function delegatedApiScope(
  target: string | undefined,
  dedicatedScope?: typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE
):
  | typeof KILO_API_MCP_READ_SCOPE
  | typeof KILO_API_MCP_CALL_SCOPE
  | typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE {
  if (dedicatedScope !== undefined) return dedicatedScope;
  return target === undefined ? KILO_API_MCP_READ_SCOPE : KILO_API_MCP_CALL_SCOPE;
}

export type KiloApiDelegationRequest = {
  /** The verified kilo-mcp access token. Never logged; sent only to UTS. */
  subjectToken: string;
  signal: AbortSignal;
  /**
   * The one catalog procedure an ordinary invoke exchange is for.
   */
  target?: string;
  scope?: typeof KILO_API_MCP_ORG_PENDING_INTERACTIONS_SCOPE;
};

export type KiloApiDelegationResult =
  /** A Kilo API access token and its lifetime in seconds (1 to 300, checked by the transport). */
  | { status: 'issued'; accessToken: string; expiresInSeconds: number }
  | { status: 'invalid_grant' | 'insufficient_scope' }
  /**
   * UTS or STS is unavailable (503, or no answer), or UTS's `429 slow_down` names
   * `limit: "caller"` (this isolate's budget): the whole isolate waits.
   */
  | { status: 'unavailable'; retryAfterSeconds: number }
  /** UTS's `429 slow_down` names `limit: "subject"`: only this caller's verified `sid` waits. */
  | { status: 'throttled'; retryAfterSeconds: number }
  /** kilo-mcp's own side failed: its STS credential, its request, or an answer off the contract. */
  | { status: 'failed' };

export type KiloApiDelegation = (
  request: KiloApiDelegationRequest
) => Promise<KiloApiDelegationResult>;

/** How long one exchange may take before the call reports a retryable failure. */
export const DELEGATION_TIMEOUT_MS = 5_000;
/** A delegated token is reused until 80 % of its life, as the sandbox broker does (design 5.10). */
const REUSE_FRACTION = 0.8;
/** Isolate cache bound: one entry per live MCP access token. */
export const DELEGATION_CACHE_ENTRIES = 1_024;
/** The longest local wait a 503 or 429 answer sets, whatever `Retry-After` says. */
export const MAX_UNAVAILABLE_WINDOW_SECONDS = 60;
/** The most exchanges one isolate runs at once; above it a miss is a retryable refusal. */
export const MAX_EXCHANGES_IN_FLIGHT = 32;
/** Isolate bound on throttled `sid`s held; past it the oldest pause is dropped. */
export const THROTTLED_SIDS_ENTRIES = 1_024;
/** The wait a miss gets while its own token's exchange or the isolate's limit is busy. */
const BUSY_RETRY_AFTER_SECONDS = 1;

/** What one UTS caller brings to the exchange. */
export type DelegationSubject = {
  subjectToken: string;
  /** The subject token's `jti`: the cache key. */
  tokenId: string;
  /** The subject token's `exp`, in seconds: no delegated token is reused past it. */
  expiresAt: number;
  /**
   * The subject token's verified `sid` (consent family or first-party grant). A grant renews its
   * access token, so a 429 pause is keyed by this, not by `jti`.
   */
  sid: string;
};

export type DelegationRefusal =
  | { reason: 'invalid_grant' | 'insufficient_scope' }
  | { reason: 'unavailable'; retryAfterSeconds: number };

export class DelegationRefused extends Error {
  constructor(readonly refusal: DelegationRefusal) {
    super(`MCP delegation refused: ${refusal.reason}`);
    this.name = 'DelegationRefused';
  }
}

type Held = { authorization: string; reuseUntil: number };

function retryable(retryAfterSeconds: number): DelegationRefused {
  return new DelegationRefused({ reason: 'unavailable', retryAfterSeconds });
}

/**
 * Turns a verified UTS caller into the `Authorization` value of one Kilo API call. One instance per
 * isolate, holding plain data only (design 7: no promise is shared between requests):
 *
 * - each delegated token until 80 % of its life or the subject token's own expiry, whichever is
 *   first, so a burst of calls costs one exchange and no reuse outlives the subject. An invoke
 *   token names one procedure, so its cache entry is keyed by the subject token and that target;
 * - an isolate-wide "unavailable until" time after a 503 or a transport failure, bounded at 60 s,
 *   during which a miss fails at once;
 * - a per-`sid` "throttled until" time after a `429 slow_down`, bounded at 60 s and at 1,024
 *   `sid`s, so one caller's limit never pauses another caller;
 * - cached tokens of every caller keep serving through both pauses;
 * - an admission record of the exchanges in flight: a second miss for the same token, or any miss
 *   past 32 at once, is a retryable refusal rather than a second exchange or a wait.
 *
 * Nothing is retried here: a retryable answer goes back to the agent.
 */
export function createKiloApiAuthorizer(): {
  authorization(
    subject: DelegationSubject,
    delegation: KiloApiDelegation,
    target?: string
  ): Promise<string>;
} {
  const held = new Map<string, Held>();
  const inFlight = new Map<string, { startedAt: number }>();
  let unavailableUntil = 0;
  /** `sid` → throttled until, in seconds. */
  const throttledUntil = new Map<string, number>();

  return {
    async authorization(subject, delegation, target) {
      const cacheKey = `${subject.tokenId}\u0000${target ?? ''}`;
      const nowMs = Date.now();
      const now = nowMs / 1000;
      const cached = held.get(cacheKey);
      if (cached !== undefined && cached.reuseUntil > now) return cached.authorization;
      held.delete(cacheKey);
      // UTS answers `invalid_grant` for a subject token with less than this left, so kilo-mcp
      // asks the client to refresh instead of spending the exchange.
      if (subject.expiresAt - now < UTS_EXCHANGE_MIN_SUBJECT_SECONDS) {
        throw new DelegationRefused({ reason: 'invalid_grant' });
      }
      if (now < unavailableUntil) throw retryable(Math.ceil(unavailableUntil - now));
      const throttled = throttledUntil.get(subject.sid);
      if (throttled !== undefined) {
        if (now < throttled) throw retryable(Math.ceil(throttled - now));
        throttledUntil.delete(subject.sid);
      }

      // An entry older than the exchange timeout belongs to a request that ended without its
      // `finally` (an isolate that dropped it); it no longer counts.
      for (const [tokenId, attempt] of inFlight) {
        if (nowMs - attempt.startedAt > DELEGATION_TIMEOUT_MS) inFlight.delete(tokenId);
      }
      if (inFlight.has(cacheKey) || inFlight.size >= MAX_EXCHANGES_IN_FLIGHT) {
        throw retryable(BUSY_RETRY_AFTER_SECONDS);
      }
      const attempt = { startedAt: nowMs };
      inFlight.set(cacheKey, attempt);

      const controller = new AbortController();
      const unavailable: KiloApiDelegationResult = { status: 'unavailable', retryAfterSeconds: 5 };
      const deadline = Promise.withResolvers<KiloApiDelegationResult>();
      const timer = setTimeout(() => {
        deadline.resolve(unavailable);
        controller.abort();
      }, DELEGATION_TIMEOUT_MS);
      let result: KiloApiDelegationResult;
      try {
        result = await Promise.race([
          deadline.promise,
          delegation({
            subjectToken: subject.subjectToken,
            signal: controller.signal,
            ...(target === undefined ? {} : { target }),
          }),
        ]);
      } catch {
        result = unavailable;
      } finally {
        clearTimeout(timer);
      }
      if (inFlight.get(cacheKey) !== attempt) {
        throw retryable(BUSY_RETRY_AFTER_SECONDS);
      }
      inFlight.delete(cacheKey);
      if (Date.now() - nowMs >= DELEGATION_TIMEOUT_MS) {
        controller.abort();
        result = unavailable;
      }

      switch (result.status) {
        case 'invalid_grant':
        case 'insufficient_scope':
          throw new DelegationRefused({ reason: result.status });
        case 'unavailable':
        case 'throttled': {
          const wait = Math.min(
            Math.max(result.retryAfterSeconds, 1),
            MAX_UNAVAILABLE_WINDOW_SECONDS
          );
          const until = Date.now() / 1000 + wait;
          if (result.status === 'unavailable') {
            unavailableUntil = Math.max(unavailableUntil, until);
          } else {
            const nowAfter = Date.now() / 1000;
            for (const [sid, expiry] of throttledUntil) {
              if (expiry <= nowAfter) throttledUntil.delete(sid);
            }
            if (throttledUntil.size >= THROTTLED_SIDS_ENTRIES) {
              const oldest = throttledUntil.keys().next();
              if (!oldest.done) throttledUntil.delete(oldest.value);
            }
            throttledUntil.set(subject.sid, Math.max(throttledUntil.get(subject.sid) ?? 0, until));
          }
          throw retryable(wait);
        }
        case 'failed':
          throw new JsonRpcFailure(
            INTERNAL_ERROR,
            'Could not get access to the Kilo API for this call.'
          );
        case 'issued':
          break;
      }

      const authorization = `Bearer ${result.accessToken}`;
      const reuseUntil = Math.min(
        now + result.expiresInSeconds * REUSE_FRACTION,
        subject.expiresAt
      );
      if (held.size >= DELEGATION_CACHE_ENTRIES) {
        const oldest = held.keys().next();
        if (!oldest.done) held.delete(oldest.value);
      }
      held.set(cacheKey, { authorization, reuseUntil });
      return authorization;
    },
  };
}
