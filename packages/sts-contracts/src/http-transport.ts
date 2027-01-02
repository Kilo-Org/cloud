import { RetryAfterSchema } from './bundle';

/**
 * A deadline signal the caller can clear: the timer is released in `clear()` once the fetch
 * and its body settle, instead of living to the deadline as `AbortSignal.timeout` would, and an
 * outer signal aborts it (its listener is removed by `clear()`).
 */
export function clearableTimeout(
  ms: number,
  forward?: AbortSignal
): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, ms));
  const onAbort = () => controller.abort(forward?.reason);
  if (forward?.aborted === true) controller.abort(forward.reason);
  else forward?.addEventListener('abort', onAbort, { once: true });
  return {
    signal: controller.signal,
    clear: () => {
      clearTimeout(timer);
      forward?.removeEventListener('abort', onAbort);
    },
  };
}

/**
 * The HTTP machinery the STS clients outside the Cloudflare account share:
 * `@kilocode/secrets-client` reads its bundle and `@kilocode/service-token-client` mints its
 * tokens through it.
 */

/**
 * Why an STS read failed. `timeout` and `upstream_unavailable` may clear on a retry: a deadline,
 * an upstream 5xx or `Retry-After`, an expired attestation, a provisional identity refusal, or a
 * transport failure. `malformed_response` is an answer that breaks the contract, `denied` is a
 * policy refusal a retry cannot change, and `configuration` is a local setup or request fact a
 * retry cannot change.
 */
export type StsFailureCode =
  | 'timeout'
  | 'upstream_unavailable'
  | 'malformed_response'
  | 'denied'
  | 'configuration';

/**
 * A failure below an STS read, classified. It is the `cause` of the error the client raises, so a
 * caller can read the HTTP status and retry delay without parsing an error message. Neither the
 * message nor the fields carry a token or a secret value.
 */
export class StsTransportError extends Error {
  readonly code: StsFailureCode;
  readonly status: number | undefined;
  /** The answer's `Retry-After`, in seconds, when it named a valid one. */
  readonly retryAfterSeconds: number | undefined;

  constructor(
    code: StsFailureCode,
    message: string,
    detail: {
      status?: number | undefined;
      retryAfterSeconds?: number | undefined;
      cause?: unknown;
    } = {}
  ) {
    super(message, detail.cause === undefined ? undefined : { cause: detail.cause });
    this.name = 'StsTransportError';
    this.code = code;
    this.status = detail.status;
    this.retryAfterSeconds = detail.retryAfterSeconds;
  }
}

/**
 * Raised by a transport when STS refused the identity and the refusal is not settled: the source
 * that issues identities did not confirm in time whether it dropped the refused token, or it did
 * and the retry with a fresh identity then failed (deadline, identity fetch, or transport). The
 * explicit refusal must not degrade into an ordinary outage: the client stops serving what the
 * rejected identity fetched, answers a retryable failure, and asks again after one backoff with
 * whatever identity the source answers.
 */
export class PendingIdentityDenialError extends Error {
  /** STS's retry delay from the retry's `unavailable` answer, when it named one. */
  readonly retryAfterSeconds: number | undefined;

  constructor(retryAfterSeconds?: number) {
    super('STS refused the identity and its source has not settled a replacement');
    this.name = 'PendingIdentityDenialError';
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

/**
 * Returns the caller's identity token for one attempt. `invalidate`, when the source caches tokens
 * it did not obtain itself (the shared Vercel cache), hears of every token STS refused: it drops
 * one it took from that cache, or notes that another request already replaced it, and says
 * whether the attempt may ask once more for a different one.
 */
export type IdentityTokenSource = {
  (): string | Promise<string>;
  invalidate?: (token: string) => Promise<boolean>;
};

/**
 * What the identity source said about a refused token before the attempt's deadline: it dropped
 * it (`dropped`), it keeps it or failed to answer (`refused`), or it had not answered when the
 * deadline came (`timed_out`), so it may still drop it.
 */
export type IdentityInvalidation = 'dropped' | 'refused' | 'timed_out';

/** The default cap on per-token rejection records held by one tracker instance. */
const MAX_REJECTED_TOKENS = 16;

type RejectedTokenRecord = {
  generation: number | undefined;
  confirmedDrop: boolean;
  inFlight: Set<Promise<void>>;
};

/** Per-token identity rejection state shared by the STS HTTP clients. */
export type IdentityRejectionTracker = {
  /** Fetches an identity token, waiting out any active invalidation and refusing rejected ones. */
  acquireToken(
    deadline: number,
    purpose: string,
    getGeneration?: () => number | undefined
  ): Promise<{ token: string; generation: number | undefined }>;
  /** Wraps the identity source so each refused token's invalidation is tracked per token. */
  trackedIdentityFor(deadline: number): IdentityTokenSource;
  /** Records a token STS refused at the given generation, unless tracking is unsupported. */
  recordRejectedToken(token: string, generation: number | undefined): void;
  /** Clamps a captured generation down to the lowest generation that token was rejected at. */
  effectiveGeneration(token: string, captured: number | undefined): number | undefined;
};

/**
 * Tracks identity-token rejections and their in-flight invalidations in one bounded map, so the
 * two states a token carries cannot desynchronize when an invalidation hangs or confirms late.
 */
export function createIdentityRejectionTracker(
  identity: IdentityTokenSource
): IdentityRejectionTracker {
  const records = new Map<string, RejectedTokenRecord>();
  const sourceInvalidate = identity.invalidate;

  function evictOldest(): void {
    for (const [token, record] of records) {
      if (record.inFlight.size === 0) {
        records.delete(token);
        return;
      }
    }
    const oldest = records.keys().next().value;
    if (oldest !== undefined) records.delete(oldest);
  }

  function ensureCapacity(): void {
    if (records.size >= MAX_REJECTED_TOKENS) evictOldest();
  }

  function storeRejected(token: string, generation: number, confirmedDrop: boolean): void {
    const existing = records.get(token);
    if (existing !== undefined) {
      if (existing.generation === undefined || generation < existing.generation) {
        existing.generation = generation;
      }
      if (confirmedDrop) existing.confirmedDrop = true;
      return;
    }
    ensureCapacity();
    records.set(token, { generation, confirmedDrop, inFlight: new Set() });
  }

  function hasInFlight(token: string): boolean {
    const record = records.get(token);
    return record !== undefined && record.inFlight.size > 0;
  }

  function trackedIdentityFor(deadline: number): IdentityTokenSource {
    if (sourceInvalidate === undefined) return identity;
    return Object.assign(() => identity(), {
      invalidate: async (token: string) => {
        const existing = records.get(token);
        const myGeneration = existing?.generation;
        let record = existing;
        if (record === undefined) {
          ensureCapacity();
          record = { generation: undefined, confirmedDrop: false, inFlight: new Set() };
          records.set(token, record);
        }
        const pending = Promise.withResolvers<void>();
        record.inFlight.add(pending.promise);
        // Evict this tracking entry if `sourceInvalidate` hangs past the attempt deadline, and
        // clear an unconfirmed rejection once no invalidation for the token remains active so a
        // later attempt that receives the same token can still reach STS.
        const release = () => {
          record.inFlight.delete(pending.promise);
          const current = records.get(token);
          if (current === record && !record.confirmedDrop && record.inFlight.size === 0) {
            records.delete(token);
          }
          pending.resolve();
        };
        const expiry = clearableTimeout(deadline - Date.now());
        expiry.signal.addEventListener('abort', release, { once: true });
        try {
          const dropped = await sourceInvalidate.call(identity, token);
          if (dropped) {
            const current = records.get(token);
            const generation = myGeneration ?? current?.generation;
            if (generation !== undefined) {
              if (current === undefined) {
                storeRejected(token, generation, true);
              } else {
                current.generation =
                  current.generation === undefined
                    ? generation
                    : Math.min(current.generation, generation);
                current.confirmedDrop = true;
              }
            }
          }
          return dropped;
        } finally {
          expiry.signal.removeEventListener('abort', release);
          expiry.clear();
          release();
        }
      },
    });
  }

  async function waitForInvalidation(token: string, deadline: number): Promise<void> {
    for (;;) {
      const record = records.get(token);
      if (record === undefined || record.inFlight.size === 0) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new StsTransportError('timeout', 'STS identity invalidation timed out');
      }
      const snapshot = [...record.inFlight];
      const timeout = clearableTimeout(remaining);
      const aborted = Promise.withResolvers<never>();
      const onAbort = () =>
        aborted.reject(new StsTransportError('timeout', 'STS identity invalidation timed out'));
      timeout.signal.addEventListener('abort', onAbort, { once: true });
      try {
        await Promise.race([Promise.all(snapshot), aborted.promise]);
      } finally {
        timeout.signal.removeEventListener('abort', onAbort);
        timeout.clear();
      }
    }
  }

  async function acquireToken(
    deadline: number,
    purpose: string,
    getGeneration?: () => number | undefined
  ): Promise<{ token: string; generation: number | undefined }> {
    let generation = getGeneration?.();
    let token = await identityWithin(identity, deadline, purpose);
    if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
    if (hasInFlight(token)) {
      await waitForInvalidation(token, deadline);
      generation = getGeneration?.();
      token = await identityWithin(identity, deadline, purpose);
      if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
    }
    const record = records.get(token);
    if (record !== undefined && record.generation !== undefined) {
      throw new StsTransportError(
        'upstream_unavailable',
        'STS identity source returned a previously rejected token'
      );
    }
    return { token, generation };
  }

  function recordRejectedToken(token: string, generation: number | undefined): void {
    if (sourceInvalidate === undefined || generation === undefined) return;
    storeRejected(token, generation, false);
  }

  function effectiveGeneration(token: string, captured: number | undefined): number | undefined {
    if (captured === undefined) return undefined;
    const record = records.get(token);
    if (record === undefined || record.generation === undefined) return captured;
    return Math.min(captured, record.generation);
  }

  return {
    acquireToken,
    trackedIdentityFor,
    recordRejectedToken,
    effectiveGeneration,
  };
}

/**
 * The identity token, or a `timeout` rejection once `deadline` passes first. `purpose` names the
 * read in that rejection, for example `a mint`.
 */
export async function identityWithin(
  identity: IdentityTokenSource,
  deadline: number,
  purpose: string
): Promise<string> {
  const identityTimeout = () =>
    new StsTransportError('timeout', `the STS identity token was not ready in time for ${purpose}`);
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw identityTimeout();
  const late = Promise.withResolvers<never>();
  const handle = setTimeout(() => late.reject(identityTimeout()), remaining);
  try {
    const token = await Promise.race([Promise.resolve().then(() => identity()), late.promise]);
    if (Date.now() >= deadline) throw identityTimeout();
    return token;
  } finally {
    clearTimeout(handle);
  }
}

/**
 * Lets the identity source drop a refused token, but never past the attempt's deadline: STS has
 * already refused, so a source that hangs must not delay the refusal or a second try. A source
 * without `invalidate`, one that answers `false`, and one that throws all keep the token. The
 * abandoned promise keeps its rejection sink, so it cannot surface as unhandled.
 */
export async function invalidateWithin(
  identity: IdentityTokenSource,
  token: string,
  deadline: number
): Promise<IdentityInvalidation> {
  const invalidate = identity.invalidate;
  if (invalidate === undefined) return 'refused';
  const late = Promise.withResolvers<IdentityInvalidation>();
  const handle = setTimeout(() => late.resolve('timed_out'), Math.max(0, deadline - Date.now()));
  try {
    const answered = Promise.resolve()
      .then(() => invalidate.call(identity, token))
      .then(
        (dropped): IdentityInvalidation => (dropped ? 'dropped' : 'refused'),
        (): IdentityInvalidation => 'refused'
      );
    return await Promise.race([answered, late.promise]);
  } finally {
    clearTimeout(handle);
  }
}

/**
 * The request's own deadline ends the fetch rather than the upstream answering. Anything else a
 * fetch rejects with, such as a refused connection, is an upstream failure a retry may clear.
 */
export function isDeadlineAbort(cause: unknown): boolean {
  if (typeof cause !== 'object' || cause === null || !('name' in cause)) return false;
  return cause.name === 'TimeoutError' || cause.name === 'AbortError';
}

/**
 * `Retry-After` in seconds, when it is a positive integer of at most an hour (the bound STS's own
 * `retryAfterSeconds` has); an HTTP date or an out-of-range value is left to the backoff.
 */
function retryAfterSecondsHeader(header: string | null): number | undefined {
  if (header === null) return undefined;
  const parsed = RetryAfterSchema.safeParse(Number(header));
  return parsed.success ? parsed.data : undefined;
}

/**
 * A 5xx or 429 answer is an upstream failure, a 408 is the request timing out, and every other
 * unusable answer breaks the contract.
 */
export function classifyHttpFailure(response: Response, message: string): StsTransportError {
  if (response.status >= 500 || response.status === 429) {
    return new StsTransportError('upstream_unavailable', message, {
      status: response.status,
      retryAfterSeconds: retryAfterSecondsHeader(response.headers.get('Retry-After')),
    });
  }
  if (response.status === 408) {
    return new StsTransportError('timeout', message, { status: response.status });
  }
  return new StsTransportError('malformed_response', message, { status: response.status });
}

/**
 * A body that the request deadline aborts is a timeout; a body interrupted in transit is an
 * upstream failure a retry may clear; a body that arrived but is not JSON breaks the contract,
 * classified by its status. The request signal stays attached to the response, so the body read
 * ends with the attempt. `answer` names the body in the error, for example `bundle`.
 */
export function bodyReadError(
  response: Response,
  cause: unknown,
  answer: string
): StsTransportError {
  if (isDeadlineAbort(cause)) {
    return new StsTransportError(
      'timeout',
      `the STS ${answer} answer did not arrive before the deadline`,
      { status: response.status, cause }
    );
  }
  if (!(cause instanceof SyntaxError)) {
    return new StsTransportError(
      'upstream_unavailable',
      `the STS ${answer} answer failed in transit`,
      {
        status: response.status,
        retryAfterSeconds: retryAfterSecondsHeader(response.headers.get('Retry-After')),
        cause,
      }
    );
  }
  return classifyHttpFailure(response, `STS answered a ${answer} without a JSON body`);
}

/**
 * Reads a response body as JSON through a bounded streaming reader, so a compromised or
 * malfunctioning peer cannot make the client buffer an unbounded body before schema validation.
 * An oversize body fails as `malformed_response` classified like any other broken contract
 * answer; a body read failure is classified by `bodyReadError`.
 */
export async function readBoundedJson(
  response: Response,
  limit: number,
  answer: string
): Promise<unknown> {
  if (response.body === null) {
    throw bodyReadError(response, new SyntaxError('empty body'), answer);
  }
  const reader = response.body.getReader();
  const slabs: { bytes: Uint8Array<ArrayBuffer>; used: number }[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > limit) {
        throw classifyHttpFailure(
          response,
          `STS answered a ${answer} body over the ${limit} byte bound`
        );
      }
      let offset = 0;
      while (offset < value.byteLength) {
        let slab = slabs[slabs.length - 1];
        if (slab === undefined || slab.used === slab.bytes.byteLength) {
          slab = { bytes: new Uint8Array(Math.min(64 * 1024, limit)), used: 0 };
          slabs.push(slab);
        }
        const count = Math.min(slab.bytes.byteLength - slab.used, value.byteLength - offset);
        slab.bytes.set(value.subarray(offset, offset + count), slab.used);
        slab.used += count;
        offset += count;
      }
    }
  } catch (cause) {
    await reader.cancel().catch(() => {});
    if (cause instanceof StsTransportError) throw cause;
    throw bodyReadError(response, cause, answer);
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const slab of slabs) {
    bytes.set(slab.bytes.subarray(0, slab.used), offset);
    offset += slab.used;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(bytes);
  } catch {
    throw classifyHttpFailure(response, `STS answered a ${answer} body with invalid UTF-8`);
  }
  try {
    return JSON.parse(text) as unknown;
  } catch (cause) {
    throw bodyReadError(response, cause, answer);
  }
}

/**
 * How one STS answer sits against the identity-retry state machine: the identity was refused, the
 * answer is an outage a retry may clear (with STS's retry delay, when it named one), or neither.
 */
export type StsAnswerKind =
  | { kind: 'identity_rejected' }
  | { kind: 'unavailable'; retryAfterSeconds?: number }
  | { kind: 'other' };

/**
 * One POST attempt with a fresh identity token after STS refuses the first one: the state machine
 * both STS HTTP clients share. `attempt` posts once with a token; `classify` reads its answer;
 * `freshToken` fetches the replacement identity (each client bounds it by its own reserve). When
 * the source confirms (`dropped`) it dropped the refused token, any failure from there — the
 * deadline, a fresh identity that never arrives or is empty, or the retry itself — answers
 * `PendingIdentityDenialError`, so the explicit refusal drops what the rejected identity fetched
 * instead of degrading into an ordinary outage. A source that keeps the token (`refused`) ends
 * the attempt with the first answer; one that does not settle by `deadline` (`timed_out`) is a
 * pending denial. A valid retry `unavailable` answer is likewise a pending denial carrying STS's
 * retry delay. A second refusal reaches `invalidate` too: `secondRefusalPendingOnDrop` makes a
 * confirmed drop of the second token pending as well (the bundle client: nothing is left STS
 * would accept); without it only a `timed_out` second invalidation is pending and a confirmed
 * drop answers the second refusal itself (the mint client).
 */
export async function postStsWithIdentityRetry<Answer>(options: {
  identity: IdentityTokenSource;
  deadline: number;
  firstToken: string;
  attempt: (token: string) => Promise<Answer>;
  classify: (answer: Answer) => StsAnswerKind;
  freshToken: () => Promise<string>;
  secondRefusalPendingOnDrop?: boolean;
  /**
   * Fires synchronously when each verified `identity_rejected` lands, before invalidation
   * or the retry: a holder of cached answers (the secrets client) suspends them at once instead
   * of serving them while the retry runs. The second refusal fires it again, so an answer a
   * concurrent attempt landed under the first identity during the retry drops too. A throw
   * from it never changes the retry outcome.
   */
  onIdentityRejected?: () => void;
}): Promise<Answer> {
  const { identity, deadline, firstToken, attempt, classify, freshToken } = options;
  if (Date.now() >= deadline) throw new StsTransportError('timeout', 'STS request timed out');
  const first = await attempt(firstToken);
  if (classify(first).kind !== 'identity_rejected') return first;
  try {
    options.onIdentityRejected?.();
  } catch {
    // A suspension hook must never turn a verified refusal into a different outcome.
  }

  const invalidation = await invalidateWithin(identity, firstToken, deadline);
  if (invalidation === 'timed_out') throw new PendingIdentityDenialError();
  if (invalidation === 'refused') return first;

  try {
    if (Date.now() >= deadline) throw new PendingIdentityDenialError();
    const fresh = await freshToken();
    if (Date.now() >= deadline) throw new PendingIdentityDenialError();
    const second = await attempt(fresh);
    const secondKind = classify(second);
    if (secondKind.kind === 'unavailable') {
      throw new PendingIdentityDenialError(secondKind.retryAfterSeconds);
    }
    if (secondKind.kind === 'identity_rejected') {
      try {
        options.onIdentityRejected?.();
      } catch {
        // A suspension hook must never turn a verified refusal into a different outcome.
      }
      const secondInvalidation = await invalidateWithin(identity, fresh, deadline);
      if (
        secondInvalidation !== 'refused' &&
        (options.secondRefusalPendingOnDrop === true || secondInvalidation === 'timed_out')
      ) {
        throw new PendingIdentityDenialError();
      }
    }
    return second;
  } catch (cause) {
    if (cause instanceof PendingIdentityDenialError) throw cause;
    throw new PendingIdentityDenialError(
      cause instanceof StsTransportError ? cause.retryAfterSeconds : undefined
    );
  }
}
