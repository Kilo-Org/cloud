import {
  PendingIdentityDenialError,
  STS_FETCHED_AT_HEADER,
  STS_STALE_HEADER,
  StsTransportError,
  type IdentityTokenSource,
} from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FIRST_LOAD_DEADLINE_MS, PENDING_DENIAL_RETRY_MS } from '../src/client';
import { SecretUnavailableError } from '../src/errors';
import { createHttpSecrets } from '../src/http';

const ETAG_1 = '"0123456789abcdef"';
const ETAG_2 = '"fedcba9876543210"';
const STS_URL = 'https://sts.kilo-sts.dev';
const SECRET = 'O11Y_CF_AE_API_TOKEN';
const NOW = Date.parse('2026-11-25T01:00:00.000Z');

function ok(value = 'ae-token', etag = ETAG_1): unknown {
  return {
    status: 'ok',
    workload: 'o11y',
    environment: 'production',
    etag,
    stale: false,
    fetchedAt: '2026-11-25T00:00:00.000Z',
    secrets: { [SECRET]: { value, version: 3 } },
    missing: [],
  };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function notModified(etag: string, extra: Record<string, string> = {}): Response {
  return new Response(null, {
    status: 304,
    headers: {
      ETag: etag,
      [STS_STALE_HEADER]: 'false',
      [STS_FETCHED_AT_HEADER]: '2026-11-25T00:00:00.000Z',
      ...extra,
    },
  });
}

/** A 304 that omits every header this client requires unless the test sets it. */
function bareNotModified(headers: Record<string, string>): Response {
  return new Response(null, { status: 304, headers });
}

function setup(responses: Response[], getIdentityToken: IdentityTokenSource) {
  const fetchFn = vi.fn<typeof fetch>();
  for (const response of responses) fetchFn.mockResolvedValueOnce(response);
  return {
    fetchFn,
    secrets: createHttpSecrets({ stsUrl: `${STS_URL}/`, getIdentityToken, fetch: fetchFn }),
  };
}

function withToken(responses: Response[]) {
  return setup(responses, () => 'identity-token');
}

/** A transport that answers every request with a new response from `response`. */
function always(
  response: () => Response,
  getIdentityToken: IdentityTokenSource = () => 'identity-token'
) {
  const fetchFn = vi.fn<typeof fetch>(async () => response());
  return {
    fetchFn,
    secrets: createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn }),
  };
}

/** A 200 answer whose body never arrives; aborting `signal` ends it with the abort reason. */
function stalledResponse(signal: AbortSignal): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        if (signal.aborted) controller.error(signal.reason);
        else {
          signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
        }
      },
    }),
    { status: 200 }
  );
}

/** A 200 answer whose body the connection drops in transit. */
function droppedBody(): Response {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.error(new TypeError('terminated'));
      },
    }),
    { status: 200 }
  );
}

function headersOf(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

async function advance(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
}

/** Lets a cold read run through its first-load window and returns what it rejected with. */
async function failureOf(read: Promise<unknown>): Promise<unknown> {
  const settled = read.catch((err: unknown) => err);
  await advance(25);
  return settled;
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
});

describe('createHttpSecrets', () => {
  it('posts the request with the bearer token and returns the bundle value', async () => {
    const { fetchFn, secrets } = withToken([json(ok())]);

    expect(await secrets.get(SECRET)).toBe('ae-token');

    const [url, init] = fetchFn.mock.calls[0];
    expect(url).toBe(`${STS_URL}/v1/bundle`);
    expect(init?.method).toBe('POST');
    expect(headersOf(init).get('Authorization')).toBe('Bearer identity-token');
    expect(init?.body).toBe('{}');
  });

  it('clears the bundle request timeout once the fetch and its body settle', async () => {
    const { fetchFn, secrets } = withToken([json(ok())]);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    const init = fetchFn.mock.calls[0]?.[1];
    expect(init?.signal).toBeInstanceOf(AbortSignal);
    // Past the whole first-load deadline: a cleared timer never aborts the settled signal. The
    // body read completed before `get` resolved, so this also proves it cleared after the body.
    await advance(26);
    expect(init?.signal?.aborted).toBe(false);
  });

  it('sends If-None-Match and reads the stale flag and fetch time of a 304', async () => {
    const { fetchFn, secrets } = withToken([
      json(ok()),
      notModified(ETAG_1, {
        [STS_STALE_HEADER]: 'true',
        [STS_FETCHED_AT_HEADER]: '2026-11-25T00:04:00.000Z',
      }),
    ]);

    await secrets.get(SECRET);
    await advance(301);
    expect(await secrets.get(SECRET)).toBe('ae-token');

    const init = fetchFn.mock.calls[1][1];
    expect(headersOf(init).get('If-None-Match')).toBe(ETAG_1);
    expect(init?.body).toBe(JSON.stringify({ ifNoneMatch: ETAG_1 }));
    expect(await secrets.getMany([])).toMatchObject({
      stale: true,
      fetchedAt: '2026-11-25T00:04:00.000Z',
      etag: ETAG_1,
    });
  });

  it('rejects a 304 that omits ETag, x-sts-stale or x-sts-fetched-at as retryable', async () => {
    const cases: Record<string, string>[] = [
      {},
      { ETag: ETAG_1 },
      { ETag: ETAG_1, [STS_STALE_HEADER]: 'false' },
    ];
    for (const headers of cases) {
      const { secrets } = always(() => bareNotModified(headers));

      const error = await failureOf(secrets.get(SECRET));
      expect(error).toBeInstanceOf(SecretUnavailableError);
      expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    }
  });

  it('keeps the held bundle when a 304 carries an invalid stale header', async () => {
    const { secrets } = withToken([json(ok()), notModified(ETAG_1, { [STS_STALE_HEADER]: 'yes' })]);

    await secrets.get(SECRET);
    await advance(301);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(await secrets.getMany([])).toMatchObject({
      stale: true,
      fetchedAt: '2026-11-25T00:00:00.000Z',
    });
  });

  it('maps 401 identity_rejected to a non-retryable failure', async () => {
    const { secrets } = withToken([json({ status: 'denied', reason: 'identity_rejected' }, 401)]);

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'denied', retryable: false });
  });

  it('never follows a redirect: the bundle request is manual and a 3xx fails the attempt', async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      redirects.push(init?.redirect);
      // A followed redirect would carry the identity token to the target and answer its body.
      return new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } });
    });
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
    });

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    expect(redirects.length).toBeGreaterThan(0);
    expect(redirects.every(redirect => redirect === 'manual')).toBe(true);
  });

  it('asks once more with a fresh token when STS rejects an identity the source dropped', async () => {
    let identities = 0;
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(() => `identity-${++identities}`, { invalidate });
    const fetchFn = vi.fn<typeof fetch>();
    fetchFn
      .mockResolvedValueOnce(json({ status: 'denied', reason: 'identity_rejected' }, 401))
      .mockResolvedValueOnce(json(ok('fresh-token')));
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken,
      fetch: fetchFn,
    });

    expect(await secrets.get(SECRET)).toBe('fresh-token');
    expect(invalidate).toHaveBeenCalledOnce();
    expect(invalidate).toHaveBeenCalledWith('identity-1');
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(headersOf(fetchFn.mock.calls[1][1]).get('Authorization')).toBe('Bearer identity-2');
  });

  it('keeps the denial when the identity source does not drop the rejected token', async () => {
    const invalidate = vi.fn(async () => false);
    const getIdentityToken = Object.assign(() => 'identity-token', { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async () =>
      json({ status: 'denied', reason: 'identity_rejected' }, 401)
    );
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken,
      fetch: fetchFn,
    });

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'denied', retryable: false });
    expect(invalidate).toHaveBeenCalledWith('identity-token');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps the denial pending when invalidation completes at the deadline', async () => {
    const invalidate = vi.fn(async () => {
      // The source dropped the token, but only as the attempt's deadline passed.
      vi.setSystemTime(NOW + FIRST_LOAD_DEADLINE_MS);
      return true;
    });
    const getIdentityToken = Object.assign(() => 'identity-token', { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async () =>
      json({ status: 'denied', reason: 'identity_rejected' }, 401)
    );
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    // The failure wakes the cold read by itself; no timer needs to fire past the deadline.
    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      cause: expect.any(PendingIdentityDenialError),
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('does not retry the POST when the replacement token arrives after the request deadline', async () => {
    const replacementRequested = Promise.withResolvers<void>();
    const replacement = Promise.withResolvers<string>();
    const getIdentityToken = Object.assign(
      vi
        .fn<IdentityTokenSource>()
        .mockReturnValueOnce('identity-token')
        .mockImplementationOnce(() => {
          replacementRequested.resolve();
          return replacement.promise;
        }),
      { invalidate: vi.fn(async () => true) }
    );
    const { fetchFn, secrets } = setup(
      [
        json({ status: 'denied', reason: 'identity_rejected' }, 401),
        json(ok('issued after the deadline')),
      ],
      getIdentityToken
    );

    const read = secrets.get(SECRET).catch((err: unknown) => err);
    await replacementRequested.promise;
    vi.setSystemTime(NOW + FIRST_LOAD_DEADLINE_MS + 1);
    replacement.resolve('replacement-token');

    expect(await read).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
      cause: expect.any(PendingIdentityDenialError),
    });
    expect(fetchFn).toHaveBeenCalledOnce();
  });

  it('treats an invalidation that times out on its own timer as retryable, not a cached denial', async () => {
    const invalidate = vi.fn(async () => await new Promise<boolean>(() => {}));
    const getIdentityToken = Object.assign(() => 'identity-token', { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async () =>
      json({ status: 'denied', reason: 'identity_rejected' }, 401)
    );
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    const read = secrets.get(SECRET).catch((err: unknown) => err);
    await advance(FIRST_LOAD_DEADLINE_MS / 1000);
    const error = await read;
    expect(error).toBeInstanceOf(SecretUnavailableError);
    // The source may still drop the token: transient, never the 60 s identity denial.
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });

    // Nothing is cached as denied: the read fails on the exhausted window, not on a denial.
    await advance(1);
    const again = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(again).toBeInstanceOf(SecretUnavailableError);
    expect(again).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });
  });

  it('recovers a cold read after an invalidation timeout, unlike a confirmed denial', async () => {
    let identities = 0;
    let calls = 0;
    let serve = false;
    const invalidate = vi.fn(async () => await new Promise<boolean>(() => {}));
    const getIdentityToken = Object.assign(() => `identity-${++identities}`, { invalidate });
    // The first attempt is refused while its invalidation hangs. Later retries inside the window
    // fail at the transport, so none can succeed or register a denial that outlives the window.
    const fetchFn = vi.fn<typeof fetch>(async () => {
      calls += 1;
      if (serve) return json(ok('fresh', ETAG_2));
      if (calls === 1) return json({ status: 'denied', reason: 'identity_rejected' }, 401);
      throw new Error('STS unreachable');
    });
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    // The identity is refused while its source hangs: the read waits the first-load window out and
    // then fails retryably. The bundle is dropped, never permanently denied.
    const read = secrets.get(SECRET).catch((err: unknown) => err);
    await advance(FIRST_LOAD_DEADLINE_MS / 1000);
    const error = await read;
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });

    // Inside the provisional-denial backoff the bundle stays unservable.
    const during = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(during).toBeInstanceOf(SecretUnavailableError);
    expect(during).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });

    // After the backoff a read asks again with a fresh identity and gets the bundle.
    serve = true;
    await advance(PENDING_DENIAL_RETRY_MS / 1000);
    expect(await secrets.get(SECRET)).toBe('fresh');
    expect(invalidate.mock.calls).toEqual([['identity-1']]);
  });

  it('recovers with the same identity token after an invalidation timeout and backoff', async () => {
    let serve = false;
    let refusedOnce = false;
    const invalidate = vi.fn(async () => await new Promise<boolean>(() => {}));
    const getIdentityToken = Object.assign(() => 'identity-token', { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async () => {
      if (serve) return json(ok('recovered'));
      if (!refusedOnce) {
        refusedOnce = true;
        return json({ status: 'denied', reason: 'identity_rejected' }, 401);
      }
      // Retries inside the first-load window fail at the transport, so only the first attempt
      // registers a rejected token whose invalidation hangs.
      throw new Error('STS unreachable');
    });
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    const read = secrets.get(SECRET).catch((err: unknown) => err);
    await advance(FIRST_LOAD_DEADLINE_MS / 1000);
    const error = await read;
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });

    // Once the backoff elapses, the same token must reach STS again rather than stay blocked.
    serve = true;
    await advance(PENDING_DENIAL_RETRY_MS / 1000);
    const callsBeforeRecovery = fetchFn.mock.calls.length;
    expect(await secrets.get(SECRET)).toBe('recovered');
    expect(fetchFn).toHaveBeenCalledTimes(callsBeforeRecovery + 1);
    expect(headersOf(fetchFn.mock.calls.at(-1)?.[1]).get('Authorization')).toBe(
      'Bearer identity-token'
    );
    expect(invalidate).toHaveBeenCalledWith('identity-token');
  });

  it('passes the second refused identity to the source before keeping the denial', async () => {
    let identities = 0;
    let invalidations = 0;
    const invalidate = vi.fn(async () => {
      invalidations += 1;
      // The first token was dropped; the source keeps the second one STS refused.
      return invalidations === 1;
    });
    const getIdentityToken = Object.assign(() => `identity-${++identities}`, { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async () =>
      json({ status: 'denied', reason: 'identity_rejected' }, 401)
    );
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'denied', retryable: false });
    expect(invalidate.mock.calls).toEqual([['identity-1'], ['identity-2']]);
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('keeps a second refusal provisional when the source dropped that token too', async () => {
    let identities = 0;
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(() => `identity-${++identities}`, { invalidate });
    const fetchFn = vi.fn<typeof fetch>();
    fetchFn
      .mockResolvedValueOnce(json({ status: 'denied', reason: 'identity_rejected' }, 401))
      .mockResolvedValueOnce(json({ status: 'denied', reason: 'identity_rejected' }, 401))
      .mockResolvedValueOnce(json(ok('fresh', ETAG_2)));
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    // Both tokens are confirmed dropped: STS refused every identity the source had, so caching a
    // denial would outlive the identities it names. The read fails retryably instead.
    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });
    expect(invalidate.mock.calls).toEqual([['identity-1'], ['identity-2']]);

    // Inside the backoff the bundle stays dropped; after it a third identity gets the bundle.
    await advance(PENDING_DENIAL_RETRY_MS / 1000);
    expect(await secrets.get(SECRET)).toBe('fresh');
    expect(fetchFn).toHaveBeenCalledTimes(3);
  });

  it('drops the held bundle when the retry after a dropped identity fails in transport', async () => {
    let identities = 0;
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(() => `identity-${++identities}`, { invalidate });
    const fetchFn = vi.fn<typeof fetch>();
    fetchFn
      .mockResolvedValueOnce(json(ok()))
      .mockResolvedValueOnce(json({ status: 'denied', reason: 'identity_rejected' }, 401))
      .mockRejectedValueOnce(new Error('STS unreachable'))
      .mockResolvedValueOnce(json(ok('fresh', ETAG_2)));
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(301);
    // This read starts the revalidation and may still answer from the held bundle; once the
    // attempt settles — identity refused, source confirmed the drop, retry unreachable — the
    // explicit denial wins and the held bundle is no longer servable.
    await secrets.get(SECRET).catch(() => undefined);
    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });
    expect(invalidate.mock.calls).toEqual([['identity-2']]);

    await advance(PENDING_DENIAL_RETRY_MS / 1000);
    expect(await secrets.get(SECRET)).toBe('fresh');
  });

  it('drops the held bundle when the retry after a dropped identity answers a valid 503', async () => {
    let identities = 0;
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(() => `identity-${++identities}`, { invalidate });
    const fetchFn = vi.fn<typeof fetch>();
    fetchFn
      .mockResolvedValueOnce(json(ok()))
      .mockResolvedValueOnce(json({ status: 'denied', reason: 'identity_rejected' }, 401))
      .mockResolvedValueOnce(
        json({ status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 }, 503)
      )
      .mockResolvedValueOnce(json(ok('fresh', ETAG_2)));
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(301);
    await secrets.get(SECRET).catch(() => undefined);
    // The retry's valid 503 does not resurrect the held bundle: the denial stands, with
    // STS's own 30 s delay carried into the pending-denial backoff.
    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
      retryAfterSeconds: 30,
    });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    await advance(29);
    await secrets.get(SECRET).catch(() => undefined);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    await advance(2);
    expect(await secrets.get(SECRET)).toBe('fresh');
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });

  it('refuses to resend a rejected identity token after its source confirmed the drop, then recovers with a fresh one', async () => {
    let currentIdentity = 'rejected-identity';
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(() => currentIdentity, { invalidate });
    const authHeaders: (string | null)[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const authorization = headersOf(init).get('Authorization');
      authHeaders.push(authorization);
      if (authHeaders.length === 1) return json(ok());
      if (authHeaders.length === 2) {
        return json({ status: 'denied', reason: 'identity_rejected' }, 401);
      }
      expect(authorization).toBe('Bearer fresh-identity');
      return json(ok('fresh', ETAG_2));
    });
    const secrets = createHttpSecrets({ stsUrl: STS_URL, getIdentityToken, fetch: fetchFn });

    expect(await secrets.get(SECRET)).toBe('ae-token');

    await advance(301);
    // The held bundle is revalidated. STS rejects the identity and the source confirms dropping
    // it, but returns the same rejected token on the immediate retry.
    await secrets.get(SECRET).catch(() => undefined);
    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
      cause: expect.any(PendingIdentityDenialError),
    });
    expect(authHeaders).toEqual(['Bearer rejected-identity', 'Bearer rejected-identity']);
    expect(invalidate.mock.calls).toEqual([['rejected-identity']]);

    // After the pending-denial backoff, attempts that still receive the rejected token fail
    // retryably before any HTTP request, keeping the dropped bundle unservable.
    await advance(PENDING_DENIAL_RETRY_MS / 1000);
    const retrying = secrets.get(SECRET).catch((err: unknown) => err);
    await advance(25);
    const stillRejected = await retrying;
    expect(stillRejected).toBeInstanceOf(SecretUnavailableError);
    expect(stillRejected).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });
    expect(authHeaders).toEqual(['Bearer rejected-identity', 'Bearer rejected-identity']);

    // Once the source yields a fresh identity, the bundle request carries it and recovers.
    currentIdentity = 'fresh-identity';
    await advance(120);
    expect(await secrets.get(SECRET)).toBe('fresh');
    expect(authHeaders).toEqual([
      'Bearer rejected-identity',
      'Bearer rejected-identity',
      'Bearer fresh-identity',
    ]);
  });

  it('keeps the held bundle when a retry that never saw identity_rejected fails in transport', async () => {
    const fetchFn = vi.fn<typeof fetch>();
    fetchFn.mockResolvedValueOnce(json(ok())).mockRejectedValueOnce(new Error('STS unreachable'));
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
    });

    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(301);
    expect(await secrets.get(SECRET)).toBe('ae-token');
  });

  it('maps 403 to a non-retryable failure', async () => {
    const { secrets } = withToken([json({ status: 'denied', reason: 'unknown_workload' }, 403)]);

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'denied', retryable: false });
  });

  it('maps 503 to a retryable failure that honours retryAfterSeconds', async () => {
    const { fetchFn, secrets } = withToken([
      json({ status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 }, 503),
      json(ok('recovered-token')),
    ]);

    const error = await secrets.get(SECRET).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await advance(20);
    expect(await secrets.get(SECRET).catch((err: unknown) => err)).toBeInstanceOf(
      SecretUnavailableError
    );
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await advance(11);
    expect(await secrets.get(SECRET)).toBe('recovered-token');
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('keeps the held bundle when STS reports its identity provider unavailable', async () => {
    const { secrets } = withToken([
      json(ok()),
      json({ status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 }, 503),
    ]);

    await secrets.get(SECRET);
    await advance(301);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect((await secrets.getMany([])).stale).toBe(true);
  });

  it('keeps the held bundle when the token provider fails', async () => {
    const getIdentityToken = vi.fn<() => Promise<string>>();
    getIdentityToken
      .mockResolvedValueOnce('identity-token')
      .mockRejectedValueOnce(new Error('token endpoint down'));
    const { fetchFn, secrets } = setup([json(ok())], getIdentityToken);

    await secrets.get(SECRET);
    await advance(301);

    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('rejects an empty identity token as retryable', async () => {
    const { fetchFn, secrets } = setup([], () => '');

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ retryable: true });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it('rejects a body that does not match the contract', async () => {
    const { secrets } = withToken([json({ status: 'ok', workload: 'o11y' })]);

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ retryable: true });
  });

  it('rejects a status that does not match its body', async () => {
    const { secrets } = withToken([json(ok(), 500)]);

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ retryable: true });
  });

  it('rejects a 304 to a request that sent no ETag', async () => {
    const { secrets } = always(() =>
      bareNotModified({
        [STS_STALE_HEADER]: 'false',
        [STS_FETCHED_AT_HEADER]: '2026-11-25T00:00:00.000Z',
      })
    );

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ retryable: true });
  });

  it('revalidates with the ETag of the latest bundle', async () => {
    const { fetchFn, secrets } = withToken([
      json(ok()),
      json(ok('rotated-token', ETAG_2)),
      notModified(ETAG_2),
    ]);

    await secrets.get(SECRET);
    await advance(301);
    expect(await secrets.get(SECRET)).toBe('rotated-token');
    await advance(301);
    expect(await secrets.get(SECRET)).toBe('rotated-token');

    expect(headersOf(fetchFn.mock.calls[2][1]).get('If-None-Match')).toBe(ETAG_2);
  });
});

describe('failure codes', () => {
  it('times out without posting when the initial identity arrives after the request deadline', async () => {
    const requested = Promise.withResolvers<void>();
    const token = Promise.withResolvers<string>();
    const { fetchFn, secrets } = setup([json(ok())], () => {
      requested.resolve();
      return token.promise;
    });

    const reading = secrets.get(SECRET).catch((caught: unknown) => caught);
    await requested.promise;
    // Move the clock without firing the timer racing the identity promise.
    vi.setSystemTime(NOW + FIRST_LOAD_DEADLINE_MS + 1);
    token.resolve('late-token');

    expect(await reading).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'timeout',
      cause: {
        name: 'StsTransportError',
        code: 'timeout',
        message: 'the STS identity token was not ready in time for a bundle read',
      },
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(['stalls', 'rejects'])(
    'reports the redirect when cancelling its body %s',
    async outcome => {
      const cleanup = Promise.withResolvers<void>();
      const cancel = vi.fn(() =>
        outcome === 'stalls' ? cleanup.promise : Promise.reject(new Error('cancel failed'))
      );
      const { secrets } = always(
        () => new Response(new ReadableStream({ cancel }), { status: 302 })
      );

      try {
        expect(await failureOf(secrets.get(SECRET))).toMatchObject({
          reason: 'unavailable',
          code: 'malformed_response',
          cause: {
            name: 'StsTransportError',
            status: 302,
            message: 'STS answered a redirect (302)',
          },
        });
        expect(cancel).toHaveBeenCalled();
      } finally {
        cleanup.resolve();
      }
    }
  );

  it('classifies an attempt that never answers as a timeout', async () => {
    const fetchFn = vi.fn<typeof fetch>(() => new Promise<Response>(() => {}));
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
    });

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true, code: 'timeout' });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'timeout',
    });
  });

  it('classifies an unavailable answer as the upstream and keeps its retry delay', async () => {
    const { secrets } = withToken([
      json({ status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 }, 503),
    ]);

    const error = await secrets.get(SECRET).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
      retryAfterSeconds: 30,
    });
    expect((error as SecretUnavailableError).cause).toBeInstanceOf(StsTransportError);
    expect((error as SecretUnavailableError).cause).toMatchObject({
      code: 'upstream_unavailable',
      status: 503,
      retryAfterSeconds: 30,
    });
  });

  it('aborts a stalled response body when the request deadline expires', async () => {
    const signals: AbortSignal[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const signal = init?.signal ?? undefined;
      if (signal === undefined) throw new Error('the request carried no signal');
      signals.push(signal);
      return stalledResponse(signal);
    });
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
    });

    const reading = secrets.get(SECRET).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(0);
    expect(signals[0]).toBeInstanceOf(AbortSignal);
    expect(signals[0]?.aborted).toBe(false);
    // The timer stays armed across the response body until the 25 s request deadline.
    await vi.advanceTimersByTimeAsync(24_999);
    expect(signals[0]?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signals[0]?.aborted).toBe(true);

    const error = await reading;
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true, code: 'timeout' });
  });

  it('classifies an answer whose body aborts with a deadline error as a timeout', async () => {
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      expect(init?.signal).toBeInstanceOf(AbortSignal);
      return new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new DOMException('The operation timed out.', 'TimeoutError'));
          },
        }),
        { status: 200 }
      );
    });
    const secrets = createHttpSecrets({
      stsUrl: STS_URL,
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
    });

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true, code: 'timeout' });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'timeout',
      status: 200,
    });
  });

  it('classifies an answer whose body fails in transit as the upstream, not as malformed', async () => {
    const { secrets } = always(droppedBody);

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'upstream_unavailable',
    });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'upstream_unavailable',
      status: 200,
    });
  });

  it('classifies a 200 body that is not JSON as malformed', async () => {
    const { secrets } = always(() => new Response('upstream proxy error', { status: 200 }));

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ code: 'malformed_response' });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'malformed_response',
      status: 200,
    });
  });

  it('classifies a 5xx whose body breaks the contract as the upstream, not as malformed', async () => {
    const { secrets } = always(
      () =>
        new Response('upstream proxy error', {
          status: 503,
          headers: { 'Retry-After': '30' },
        })
    );

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toMatchObject({
      code: 'upstream_unavailable',
      retryAfterSeconds: 30,
    });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      status: 503,
      retryAfterSeconds: 30,
    });
  });

  it('classifies a 408 answer whose body breaks the contract as a timeout', async () => {
    const { secrets } = always(() => new Response('upstream proxy error', { status: 408 }));

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toBeInstanceOf(SecretUnavailableError);
    expect(error).toMatchObject({ code: 'timeout' });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'timeout',
      status: 408,
    });
  });

  it('classifies a contract-less answer as malformed', async () => {
    const { secrets } = always(() => json({ status: 'ok', workload: 'o11y' }));

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toMatchObject({ code: 'malformed_response' });
    expect((error as SecretUnavailableError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'malformed_response',
      status: 200,
    });
  });

  it('classifies a denial as denied', async () => {
    const { secrets } = withToken([json({ status: 'denied', reason: 'unknown_workload' }, 403)]);

    const error = await secrets.get(SECRET).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: 'denied', retryable: false, code: 'denied' });
  });

  it('classifies an empty identity token as a configuration failure', async () => {
    const { secrets } = setup([], () => '');

    const error = await failureOf(secrets.get(SECRET));
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryable: true,
      code: 'configuration',
    });
  });

  it('wakes a read that joined another read\u2019s request as soon as STS answers', async () => {
    const { fetchFn, secrets } = always(() => json(ok()));
    fetchFn.mockImplementationOnce(async () => {
      // Past the 25 ms first poll of the joined read, well before its 75 ms second one.
      const delay = Promise.withResolvers<void>();
      setTimeout(delay.resolve, 30);
      await delay.promise;
      return json(ok());
    });
    let joined: string | null = null;
    const owner = secrets.get(SECRET);
    void secrets.get(SECRET).then(value => {
      joined = value;
    });
    await vi.advanceTimersByTimeAsync(31);
    expect(await owner).toBe('ae-token');
    // Still far before the joined read's second poll at 75 ms.
    await vi.advanceTimersByTimeAsync(5);
    expect(joined).toBe('ae-token');
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });
});
