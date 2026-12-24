import {
  BundleResultSchema,
  STS_BUNDLE_HTTP_PATH,
  STS_FETCHED_AT_HEADER,
  STS_STALE_HEADER,
  StsTransportError,
  bundleResultHttpStatus,
  classifyHttpFailure,
  identityWithin,
  isDeadlineAbort,
  postStsWithIdentityRetry,
  readBoundedJson,
  type BundleRequest,
  type IdentityTokenSource,
} from '@kilocode/sts-contracts';
import {
  FIRST_LOAD_DEADLINE_MS,
  createSecrets,
  type BundleAnswer,
  type BundleHooks,
  type BundleTransport,
} from './client';

import type { Secrets } from './types';

/** A bundle answer is small JSON; past this it is a broken contract, never buffered whole. */
export const BUNDLE_RESPONSE_MAX_BYTES = 4 * 1024 * 1024;

/**
 * One HTTP request may outlive the attempt that sent it: a fill of an empty bundle object can
 * take most of the first-load window, and its answer still lands after the client has started
 * a newer attempt. Both tries of one attempt share this deadline.
 */
const REQUEST_TIMEOUT_MS = FIRST_LOAD_DEADLINE_MS;
const IDENTITY_PURPOSE = 'a bundle read';
const MAX_REJECTED_TOKENS = 16;

/**
 * A deadline signal the caller can clear: the timer is released once the fetch and its body
 * settle instead of living to the deadline as `AbortSignal.timeout` would.
 */
function clearableTimeout(ms: number): { signal: AbortSignal; clear: () => void } {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(0, ms));
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

export type HttpSecretsOptions = {
  /** Base URL of the STS Worker, for example `https://sts.kilo-sts.dev`. */
  stsUrl: string;
  /** Returns the caller's identity token for one attempt, for example a GitHub OIDC token. */
  getIdentityToken: IdentityTokenSource;
  fetch?: typeof fetch;
};

/**
 * Reads the bundle over `POST /v1/bundle` for runtimes outside the Cloudflare account. A token
 * provider that fails or returns an empty token is a retryable failure, so the client keeps
 * serving the bundle it holds. When STS answers `identity_rejected`, the identity source hears
 * of it through `invalidate`; when it drops a token it took from a shared cache, or a concurrent
 * request already replaced one, the same attempt asks once more with a different one. Both tries
 * share one request deadline, and a refusal of the second token reaches `invalidate` too. Once
 * the source confirmed the drop, the explicit denial outlives every later failure of that
 * attempt — a deadline, an identity fetch failure, an empty replacement token, or a transport
 * error on the retry all answer the retryable pending denial, so the client drops its held
 * bundle instead of serving secrets minted for a rejected identity. A source that never
 * answers, or confirms it dropped the second token as well, makes both refusals a pending
 * denial too: only a source that keeps the second token ends the denial. An `invalidate` that
 * does not settle before the deadline is a pending denial as well: the source may still finish
 * dropping the token, so its refusal is never cached as a terminal denial.
 */
export function createHttpSecrets(options: HttpSecretsOptions): Secrets {
  const url = `${options.stsUrl.replace(/\/+$/, '')}${STS_BUNDLE_HTTP_PATH}`;
  const fetchFn = options.fetch ?? fetch;
  const identity = options.getIdentityToken;
  /**
   * Rejected identity tokens mapped to the generation at which STS refused them. While an async
   * `invalidate()` is in flight (or after it confirmed a drop), any concurrent try that receives
   * the same rejected token clamps its generation to the rejected generation so it cannot restore
   * the cache. Removed if the source explicitly refuses to drop the token.
   */
  const rejectedTokens = new Map<string, { generation: number; confirmedDrop: boolean }>();
  /**
   * Active `invalidate(token)` promises per token so concurrent calls wait for all active
   * evictions instead of reusing a rejected token. Each entry expires at its call's deadline so a
   * hanging `invalidate()` cannot leak or stall later attempts forever.
   */
  const inFlightInvalidations = new Map<string, Set<Promise<void>>>();
  const sourceInvalidate = identity.invalidate;

  function removeInFlight(token: string, entry: Promise<void>): void {
    const active = inFlightInvalidations.get(token);
    if (active === undefined) return;
    active.delete(entry);
    if (active.size === 0) inFlightInvalidations.delete(token);
  }

  function trackedIdentityFor(deadline: number): IdentityTokenSource {
    if (sourceInvalidate === undefined) return identity;
    return Object.assign(() => identity(), {
      invalidate: async (token: string) => {
        const myRecord = rejectedTokens.get(token);
        const pending = Promise.withResolvers<void>();
        let active = inFlightInvalidations.get(token);
        if (active === undefined) {
          active = new Set();
          inFlightInvalidations.set(token, active);
        }
        active.add(pending.promise);
        // Evict this tracking entry if `sourceInvalidate` hangs past the attempt deadline, and
        // clear an unconfirmed rejection once no invalidation for the token remains active so a
        // later attempt that receives the same token can still reach STS.
        const release = () => {
          removeInFlight(token, pending.promise);
          const current = rejectedTokens.get(token);
          if (
            myRecord !== undefined &&
            current === myRecord &&
            !myRecord.confirmedDrop &&
            !inFlightInvalidations.has(token)
          ) {
            rejectedTokens.delete(token);
          }
          pending.resolve();
        };
        const expiry = clearableTimeout(deadline - Date.now());
        expiry.signal.addEventListener('abort', release, { once: true });
        try {
          const dropped = await sourceInvalidate.call(identity, token);
          const current = rejectedTokens.get(token);
          if (dropped) {
            if (current !== undefined) current.confirmedDrop = true;
          } else if (myRecord !== undefined && current === myRecord && !myRecord.confirmedDrop) {
            removeInFlight(token, pending.promise);
            if (!inFlightInvalidations.has(token)) rejectedTokens.delete(token);
          }
          return dropped;
        } catch (cause) {
          const current = rejectedTokens.get(token);
          if (myRecord !== undefined && current === myRecord && !myRecord.confirmedDrop) {
            removeInFlight(token, pending.promise);
            if (!inFlightInvalidations.has(token)) rejectedTokens.delete(token);
          }
          throw cause;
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
      const active = inFlightInvalidations.get(token);
      if (active === undefined || active.size === 0) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new StsTransportError('timeout', 'STS identity invalidation timed out');
      }
      const snapshot = [...active];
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
    hooks?: BundleHooks
  ): Promise<{ token: string; generation: number | undefined }> {
    let generation = hooks?.getIdentityGeneration?.();
    let token = await identityWithin(identity, deadline, IDENTITY_PURPOSE);
    if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
    if (inFlightInvalidations.has(token)) {
      await waitForInvalidation(token, deadline);
      generation = hooks?.getIdentityGeneration?.();
      token = await identityWithin(identity, deadline, IDENTITY_PURPOSE);
      if (!token) throw new StsTransportError('configuration', 'STS identity token is empty');
    }
    if (rejectedTokens.has(token)) {
      throw new StsTransportError(
        'upstream_unavailable',
        'STS identity source returned a previously rejected token'
      );
    }
    return { token, generation };
  }

  function recordRejectedToken(token: string, generation: number | undefined): void {
    if (sourceInvalidate === undefined || generation === undefined) return;
    const existing = rejectedTokens.get(token);
    if (existing !== undefined) {
      if (generation < existing.generation) existing.generation = generation;
      return;
    }
    if (rejectedTokens.size >= MAX_REJECTED_TOKENS) {
      const oldest = rejectedTokens.keys().next().value;
      if (oldest !== undefined) rejectedTokens.delete(oldest);
    }
    rejectedTokens.set(token, { generation, confirmedDrop: false });
  }

  function effectiveGeneration(token: string, captured: number | undefined): number | undefined {
    if (captured === undefined) return undefined;
    const rejected = rejectedTokens.get(token);
    return rejected === undefined ? captured : Math.min(captured, rejected.generation);
  }

  const transport: BundleTransport = async (request, hooks?: BundleHooks) => {
    const deadline = Date.now() + REQUEST_TIMEOUT_MS;
    const acquired = await acquireToken(deadline, hooks);
    let tryGeneration = acquired.generation;
    const token = acquired.token;
    let currentToken = token;

    // A valid 503 on the retry is still downstream of an explicit identity_rejected: returning
    // it as an ordinary outage would keep serving the held bundle, so the shared retry carries
    // STS's retry delay into the pending denial instead. A source that confirms dropping the
    // second token too has nothing left STS would accept (`secondRefusalPendingOnDrop`); only a
    // source that keeps it ends the denial.
    return postStsWithIdentityRetry({
      identity: trackedIdentityFor(deadline),
      deadline,
      firstToken: token,
      attempt: async fresh => {
        currentToken = fresh;
        const answer = await postBundle(fetchFn, url, request, fresh, deadline, () =>
          hooks?.onSuspendBundle?.(effectiveGeneration(fresh, tryGeneration))
        );
        const generation = effectiveGeneration(fresh, tryGeneration);
        return generation === undefined ? answer : { ...answer, identityGeneration: generation };
      },
      classify: answer =>
        answer.result.status === 'denied' && answer.result.reason === 'identity_rejected'
          ? { kind: 'identity_rejected' }
          : answer.result.status === 'unavailable'
            ? { kind: 'unavailable', retryAfterSeconds: answer.result.retryAfterSeconds }
            : { kind: 'other' },
      freshToken: async () => {
        const next = await acquireToken(deadline, hooks);
        tryGeneration = next.generation;
        currentToken = next.token;
        return next.token;
      },
      secondRefusalPendingOnDrop: true,
      onIdentityRejected: () => {
        const rejectedGen = effectiveGeneration(currentToken, tryGeneration);
        recordRejectedToken(currentToken, rejectedGen);
        hooks?.onIdentityRejected?.(rejectedGen);
      },
    });
  };
  // Node and Vercel keep a promise alive across requests, so a waiting read wakes on the answer.
  return createSecrets(transport, { notifyWaiters: true });
}

async function postBundle(
  fetchFn: typeof fetch,
  url: string,
  request: BundleRequest,
  token: string,
  deadline: number,
  onSuspendBundle?: () => void
): Promise<BundleAnswer> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };
  if (request.ifNoneMatch !== undefined) headers['If-None-Match'] = request.ifNoneMatch;

  const timeout = clearableTimeout(deadline - Date.now());
  try {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(request),
        // The request carries the identity token: a redirect is never followed, it fails the attempt.
        redirect: 'manual',
        signal: timeout.signal,
      });
    } catch (cause) {
      throw new StsTransportError(
        isDeadlineAbort(cause) ? 'timeout' : 'upstream_unavailable',
        'the STS bundle request failed',
        { cause }
      );
    }
    return await bundleResultFor(response, onSuspendBundle);
  } finally {
    timeout.clear();
  }
}

function identityRejection(httpStatus: number): BundleAnswer {
  return { result: { status: 'denied', reason: 'identity_rejected' }, httpStatus };
}

async function bundleResultFor(
  response: Response,
  onSuspendBundle?: () => void
): Promise<BundleAnswer> {
  if (response.status === 304) {
    // A 304 has no body: its headers are synthesized into a result here, so this transport
    // validates that result once (a missing or invalid header fails it), and the client then
    // consumes it without parsing it a second time.
    const stale = response.headers.get(STS_STALE_HEADER);
    const parsed = BundleResultSchema.safeParse({
      status: 'not_modified',
      etag: response.headers.get('ETag'),
      stale: stale === 'true' ? true : stale === 'false' ? false : stale,
      fetchedAt: response.headers.get(STS_FETCHED_AT_HEADER),
    });
    if (!parsed.success) {
      const headers = `ETag, ${STS_STALE_HEADER} or ${STS_FETCHED_AT_HEADER}`;
      throw new StsTransportError(
        'malformed_response',
        `STS answered 304 without a valid ${headers} header`,
        { status: response.status, cause: parsed.error }
      );
    }
    return { result: parsed.data, httpStatus: response.status };
  }

  if (response.status >= 300 && response.status < 400) {
    void response.body?.cancel().catch(() => undefined);
    throw new StsTransportError(
      'malformed_response',
      `STS answered a redirect (${response.status})`,
      { status: response.status }
    );
  }

  if (response.status === 401) {
    // Every 401 refuses the identity. Nothing in its body can change this classification.
    void response.body?.cancel().catch(() => undefined);
    return identityRejection(response.status);
  }
  const forbidden = response.status === 403;
  // A 403 always stops serving the held bundle. Its body only distinguishes a contract
  // authorization denial from an upstream refusal that must invalidate and retry the identity.
  if (forbidden) onSuspendBundle?.();
  let body: unknown;
  try {
    body = await readBoundedJson(response, BUNDLE_RESPONSE_MAX_BYTES, 'bundle');
  } catch (cause) {
    if (forbidden) return identityRejection(response.status);
    throw cause;
  }
  const parsed = BundleResultSchema.safeParse(body);
  if (!parsed.success) {
    if (forbidden) return identityRejection(response.status);
    throw classifyHttpFailure(response, 'STS answered a body that does not match the contract');
  }
  const result = parsed.data;
  const expected = bundleResultHttpStatus(result);
  if (expected !== response.status) {
    if (forbidden) return identityRejection(response.status);
    throw classifyHttpFailure(
      response,
      `STS answered ${response.status} for a ${result.status} result`
    );
  }
  return { result, httpStatus: response.status };
}
