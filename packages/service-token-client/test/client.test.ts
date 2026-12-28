import {
  PendingIdentityDenialError,
  StsTransportError,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DENIED_RECHECK_MS,
  HELD_TOKEN_MARGIN_SECONDS,
  MINT_BATCH_WINDOW_MS,
  OPEN_ATTEMPT_STALE_MS,
  POLL_MAX_MS,
  POLL_START_MS,
  RENEW_COALESCE_WINDOW_MS,
  createServiceTokens,
  type MintTransport,
} from '../src/client';
import { ServiceTokenError } from '../src/errors';

const ATTEMPT_TIMEOUT_MS = 10_000;
const START = Date.UTC(2026, 10, 26, 12, 0, 0);
const WEB = { audience: 'web', scope: 'web:sts.canary' };
const INGEST = { audience: 'usage-ingest', scope: 'usage-ingest:sts.canary' };
const O11Y = { audience: 'o11y', scope: 'o11y:sts.canary' };
/** A 300 s token renews at 240 s; this is past its coalescing point, before its own renewal. */
const NEAR_RENEWAL_MS = 240_000 - RENEW_COALESCE_WINDOW_MS + 10_000;

type Answer = (request: MintRequest) => MintResult | Promise<MintResult>;

/** Issues every requested token for `lifetimeSeconds`, named after its audience, scope and call. */
function issueAll(lifetimeSeconds = 300): Answer {
  let call = 0;
  return request => {
    call += 1;
    const expiresAt = Math.floor(Date.now() / 1000) + lifetimeSeconds;
    return {
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued',
        audience,
        scope,
        token: `${scope}#${call}`,
        jti: `jti-${call}-${audience}`,
        expiresAt,
      })),
    };
  };
}

/** A transport whose answers the test scripts, one per call; the last one repeats. */
function scripted(...answers: Answer[]) {
  const requests: MintRequest[] = [];
  const transport = vi.fn<MintTransport>(async request => {
    requests.push(request);
    const answer = answers[Math.min(requests.length - 1, answers.length - 1)];
    return await answer(request);
  });
  return { transport, requests };
}

const unavailable: Answer = () => ({ status: 'unavailable', retryAfterSeconds: 10 });

/** Past the batch window and one 25 ms poll, so reads that joined another read's call return too. */
async function settle<T>(promise: Promise<T>, ms = MINT_BATCH_WINDOW_MS + 40): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return await promise;
}

async function settleError(promise: Promise<unknown>, ms?: number): Promise<ServiceTokenError> {
  const error = await settle(
    promise.then(
      () => null,
      (caught: unknown) => caught
    ),
    ms
  );
  if (!(error instanceof ServiceTokenError))
    throw new Error(`expected a ServiceTokenError: ${String(error)}`);
  return error;
}

function client(transport: MintTransport) {
  return createServiceTokens(transport, { attemptTimeoutMs: ATTEMPT_TIMEOUT_MS });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(START);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('first use', () => {
  it('starts empty, mints once for concurrent reads, then serves from memory', async () => {
    const { transport } = scripted(issueAll());
    const tokens = client(transport);

    const reads = Promise.all([tokens.get(WEB), tokens.get(WEB), tokens.get(WEB)]);
    expect(await settle(reads)).toEqual([
      'web:sts.canary#1',
      'web:sts.canary#1',
      'web:sts.canary#1',
    ]);
    expect(transport).toHaveBeenCalledTimes(1);

    expect(await tokens.get(WEB)).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('mints only the audiences requested, in one call for reads in the same window', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);

    const reads = Promise.all([tokens.get(WEB), tokens.get(INGEST)]);
    expect(await settle(reads)).toEqual(['web:sts.canary#1', 'usage-ingest:sts.canary#1']);
    expect(requests).toEqual([{ tokens: [WEB, INGEST] }]);
  });

  it('a caller mutating its request during the batch window cannot poison the cached entry', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    const target = { audience: 'web', scope: 'web:sts.canary' };
    const read = tokens.get(target);
    // The entry must snapshot the original pair: the batch sends after the window, and the
    // answer is cached under the key it was created with.
    target.audience = 'usage-ingest';
    target.scope = 'usage-ingest:sts.canary';
    expect(await settle(read)).toBe('web:sts.canary#1');
    expect(requests).toEqual([{ tokens: [WEB] }]);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a read after the window opens a new call', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);

    const first = tokens.get(WEB);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    const second = tokens.get(INGEST);
    await settle(Promise.all([first, second]));
    expect(requests).toEqual([{ tokens: [WEB] }, { tokens: [INGEST] }]);
  });

  it('hands a launched attempt to waitUntil at once and only once', async () => {
    const hanging = Promise.withResolvers<MintResult>();
    const { transport } = scripted(() => hanging.promise);
    const tokens = client(transport);
    const waitUntil = vi.fn();

    const read = tokens.get(WEB, { waitUntil }).then(
      () => null,
      (error: unknown) => error
    );
    expect(waitUntil).toHaveBeenCalledTimes(1);
    expect(transport).not.toHaveBeenCalled();

    hanging.resolve(unavailable({ tokens: [WEB] }));
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(await read).toMatchObject({ reason: 'unavailable' });
    expect(waitUntil).toHaveBeenCalledTimes(1);
  });

  it('aborting a wait rejects unavailable, removes the listener, and leaves the attempt running', async () => {
    const answered = Promise.withResolvers<MintResult>();
    const answer = issueAll();
    const { transport } = scripted(() => answered.promise);
    const tokens = client(transport);
    const controller = new AbortController();
    const added = vi.spyOn(controller.signal, 'addEventListener');
    const removed = vi.spyOn(controller.signal, 'removeEventListener');
    const waitUntil = vi.fn();

    const read = tokens.get(WEB, { waitUntil }, { signal: controller.signal }).then(
      () => null,
      (error: unknown) => error
    );
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    expect(transport).toHaveBeenCalledTimes(1);

    controller.abort();
    expect(await read).toMatchObject({ reason: 'unavailable' });
    await vi.advanceTimersByTimeAsync(0);
    // The read's own listener and the waiting timer's each left when it returned.
    expect(added.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(removed.mock.calls.length).toBe(added.mock.calls.length);
    // The pending attempt was handed over at launch; aborting must not hand it over again.
    expect(waitUntil).toHaveBeenCalledTimes(1);

    // The attempt the aborted read started still lands and warms the cache.
    answered.resolve(answer({ tokens: [WEB] }));
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('an already-aborted signal rejects without calling STS', async () => {
    const { transport } = scripted(issueAll());
    const controller = new AbortController();
    controller.abort();
    const error = await settleError(
      client(transport).get(WEB, { waitUntil: vi.fn() }, { signal: controller.signal })
    );
    expect(error.reason).toBe('unavailable');
    expect(transport).not.toHaveBeenCalled();
  });

  it('splits a batch over 8 audiences, and two scopes of one audience, into calls STS accepts', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    const targets = Array.from({ length: 10 }, (_, index) => ({
      audience: `svc-${index}`,
      scope: `svc-${index}:read`,
    }));
    targets.push({ audience: 'svc-0', scope: 'svc-0:write' });

    const values = await settle(Promise.all(targets.map(target => tokens.get(target))));
    values.forEach((value, index) =>
      expect(value).toMatch(new RegExp(`^${targets[index].scope}#[12]$`))
    );
    expect(requests.map(request => request.tokens.length)).toEqual([8, 3]);
    for (const request of requests) {
      const audiences = request.tokens.map(token => token.audience);
      expect(new Set(audiences).size).toBe(audiences.length);
    }
    expect(requests.flatMap(request => request.tokens)).toHaveLength(11);
  });

  it('refuses a scope of another audience without calling STS', async () => {
    const { transport } = scripted(issueAll());
    const error = await settleError(
      client(transport).get({ audience: 'web', scope: 'usage-ingest:x' })
    );
    expect(error).toMatchObject({ reason: 'denied', deniedReason: 'invalid_request' });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('renewal', () => {
  it.each([
    [90, 55_000],
    [300, 240_000],
    [36, 3_000],
  ])('renews a %is token in the background at %ims', async (lifetime, due) => {
    const { transport } = scripted(issueAll(lifetime));
    const tokens = createServiceTokens(transport, {
      attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
      batchWindowMs: 0,
      minRenewalLeadMs: 5_000,
    });
    const waitUntil = vi.fn();
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    vi.setSystemTime(START + due - 1);
    expect(await tokens.get(WEB, { waitUntil })).toBe('web:sts.canary#1');
    expect(waitUntil).not.toHaveBeenCalled();
    vi.setSystemTime(START + due);
    expect(await tokens.get(WEB, { waitUntil })).toBe('web:sts.canary#1');
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#2');
  });

  it.each([-1, Infinity, NaN])('rejects invalid renewal lead %s', minRenewalLeadMs => {
    expect(() =>
      createServiceTokens(scripted(issueAll()).transport, {
        attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
        minRenewalLeadMs,
      })
    ).toThrow(RangeError);
  });

  it('renews at 80 % of the lifetime in the background, serving the held token meanwhile', async () => {
    const { transport } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(239_000);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(2_000);
    const waitUntil = vi.fn();
    expect(await tokens.get(WEB, { waitUntil })).toBe('web:sts.canary#1');
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#2');
  });

  it('without a lifetime extension, a read waits for the renewal it started and answers with it', async () => {
    const { transport } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(241_000);
    let returned = false;
    const renewal = tokens.get(WEB).then(token => {
      returned = true;
      return token;
    });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS - 1);
    expect(returned).toBe(false);
    expect(transport).toHaveBeenCalledTimes(1);
    expect(await settle(renewal)).toBe('web:sts.canary#2');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#2');
  });

  it('aborting a blocking renewal wait rejects without waiting for the renewal', async () => {
    const hanging: Answer = () => Promise.withResolvers<MintResult>().promise;
    const { transport } = scripted(issueAll(), hanging);
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(241_000);
    const controller = new AbortController();
    const read = tokens.get(WEB, undefined, { signal: controller.signal }).then(
      () => null,
      (error: unknown) => error
    );
    // The read serves #1 and blocks on the renewal it started; it has no lifetime extension.
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    expect(transport).toHaveBeenCalledTimes(2);

    controller.abort();
    // Without the abort it would wait out the renewal's 10 s attempt timeout and keep-alive.
    expect(await read).toMatchObject({ reason: 'unavailable' });
    expect(await tokens.get(WEB)).toBe('web:sts.canary#1');
  });

  it('extends the backoff with a late Retry-After from the attempt that timed out', async () => {
    const late = Promise.withResolvers<MintResult>();
    const { transport } = scripted(
      () => late.promise,
      () => ({
        status: 'unavailable',
        retryAfterSeconds: 1,
      })
    );
    const tokens = client(transport);

    expect((await settleError(tokens.get(WEB), ATTEMPT_TIMEOUT_MS + 100)).reason).toBe(
      'unavailable'
    );
    // Past the timed-out attempt's own backoff (2 s, less up to 25 % jitter).
    await vi.advanceTimersByTimeAsync(3_000);
    late.resolve({ status: 'unavailable', retryAfterSeconds: 30 });
    await vi.advanceTimersByTimeAsync(0);

    // The late answer pushes the next attempt out instead of starting one now.
    const waiting = await settleError(tokens.get(WEB), 100);
    expect(waiting.reason).toBe('unavailable');
    expect(waiting.retryAfterSeconds).toBeGreaterThanOrEqual(29);
    expect(transport).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(30_000);
    const failed = await settleError(tokens.get(WEB));
    expect(failed.reason).toBe('unavailable');
    // Not a second failure: the next backoff is the second failure's 4 s, not the third's 8 s.
    expect(failed.retryAfterSeconds).toBeLessThanOrEqual(4);
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('fails instead of serving a token that a slow renewal let expire', async () => {
    const hanging: Answer = () => Promise.withResolvers<MintResult>().promise;
    const { transport } = scripted(issueAll(), hanging);
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // Past the renewal point but still inside `usableUntil`: the read serves #1 and blocks on the
    // renewal it starts. Its keep-alive bound runs past `usableUntil`, so #1 is no longer
    // serviceable and the read must fail rather than answer with it.
    await vi.advanceTimersByTimeAsync(300_000 - HELD_TOKEN_MARGIN_SECONDS * 1000 - 500);
    const error = await settleError(
      tokens.get(WEB),
      MINT_BATCH_WINDOW_MS + ATTEMPT_TIMEOUT_MS + 5_100
    );
    expect(error.reason).toBe('unavailable');
  });

  it('a renewal batch whose timer the runtime dropped does not hold later mints', async () => {
    const { transport } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // workerd cancels the timers of a request that ended: the renewal's batch window never ends.
    await vi.advanceTimersByTimeAsync(241_000);
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(
      (() => 0) as unknown as typeof setTimeout
    );
    const ended = { waitUntil: () => {} };
    expect(await tokens.get(WEB, ended)).toBe('web:sts.canary#1');
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(transport).toHaveBeenCalledTimes(1);

    // Past the dead attempt's timeout and its first backoff, the next read opens a new attempt
    // instead of joining the stale one.
    expect(ATTEMPT_TIMEOUT_MS + 3_000).toBeGreaterThan(OPEN_ATTEMPT_STALE_MS);
    await vi.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS + 3_000);
    expect(await settle(tokens.get(WEB, ended))).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(2);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#2');
  });

  it('serves the held token while renewal fails until exp minus the margin, never past it', async () => {
    const { transport } = scripted(issueAll(), unavailable);
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // 241 s: renewal starts and fails; the held token still serves.
    await vi.advanceTimersByTimeAsync(241_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(2);

    // Just before exp - 30 s, retries keep failing and the held token still serves.
    await vi.advanceTimersByTimeAsync((300 - HELD_TOKEN_MARGIN_SECONDS - 241) * 1000 - 1_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // From exp - 30 s on, the read fails with the retry time.
    await vi.advanceTimersByTimeAsync(2_000);
    const error = await settleError(tokens.get(WEB));
    expect(error.reason).toBe('unavailable');
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(error.message).not.toContain('web:sts.canary#');
  });

  it('a late answer of a timed-out attempt still lands', async () => {
    const { transport } = scripted(async request => {
      const late = Promise.withResolvers<void>();
      setTimeout(late.resolve, ATTEMPT_TIMEOUT_MS + 2_000);
      await late.promise;
      return issueAll()(request);
    });
    const tokens = client(transport);
    const error = await settleError(tokens.get(WEB), ATTEMPT_TIMEOUT_MS + 100);
    expect(error.reason).toBe('unavailable');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(1);
  });
});

describe('failures', () => {
  it('a cold read fails with the retry time STS sent, then waits out the backoff', async () => {
    const { transport } = scripted(unavailable, issueAll());
    const tokens = client(transport);
    const error = await settleError(tokens.get(WEB));
    expect(error).toMatchObject({ reason: 'unavailable' });
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(9);
    // A binding answer has no HTTP status, so the cause names none.
    expect(error.cause).toMatchObject({
      name: 'StsTransportError',
      status: undefined,
      retryAfterSeconds: 10,
    });

    const again = await settleError(tokens.get(WEB));
    expect(again.reason).toBe('unavailable');
    expect(transport).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
  });

  it('a transport error or a malformed answer is unavailable', async () => {
    const { transport } = scripted(() => {
      throw new Error('network');
    });
    expect((await settleError(client(transport).get(WEB))).reason).toBe('unavailable');
    const malformed = scripted(() => {
      throw new StsTransportError('malformed_response', 'broken contract');
    });
    expect((await settleError(client(malformed.transport).get(WEB))).reason).toBe('unavailable');
  });

  it('waits out a transport failure’s Retry-After before the next mint', async () => {
    const { transport } = scripted(() => {
      throw new StsTransportError('upstream_unavailable', 'STS answered 503 without a contract', {
        status: 503,
        retryAfterSeconds: 30,
      });
    }, issueAll());
    const tokens = client(transport);

    const error = await settleError(tokens.get(WEB));
    expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
    expect(error.retryAfterSeconds).toBeGreaterThanOrEqual(29);

    // Past the 2 s backoff but inside the 30 s Retry-After: no new mint.
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await settleError(tokens.get(WEB))).reason).toBe('unavailable');
    expect(transport).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(25_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('a whole-call identity refusal denies every token of the call', async () => {
    const { transport } = scripted(() => ({ status: 'identity_rejected' }));
    const tokens = client(transport);
    const [web, ingest] = await settle(
      Promise.all(
        [tokens.get(WEB), tokens.get(INGEST)].map(read => read.catch((error: unknown) => error))
      )
    );
    expect(web).toMatchObject({ reason: 'denied', deniedReason: 'identity_rejected' });
    expect(ingest).toMatchObject({ reason: 'denied', deniedReason: 'identity_rejected' });
  });

  it('a pending identity denial drops the held token, backs off, then mints fresh', async () => {
    const issue = issueAll();
    const { transport } = scripted(
      issue,
      () => {
        throw new PendingIdentityDenialError();
      },
      issue
    );
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // Past the renewal point (240 s of a 300 s token) but inside its usable window: an
    // ordinary transport failure would keep serving the held token, a pending denial must not.
    await vi.advanceTimersByTimeAsync(245_000);
    await settle(tokens.get(WEB).catch(() => undefined));
    const error = await settleError(tokens.get(WEB));
    expect(error).toMatchObject({ reason: 'unavailable' });

    await vi.advanceTimersByTimeAsync(3_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#2');
  });

  it('a pending identity denial for one scope drops every other held scope too', async () => {
    const issue = issueAll();
    const { transport } = scripted(
      issue,
      issue,
      () => {
        throw new PendingIdentityDenialError();
      },
      issue
    );
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // INGEST mints 100 s later, so its token is still fresh when WEB renews at 245 s.
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');
    await vi.advanceTimersByTimeAsync(145_000);
    await settle(tokens.get(WEB).catch(() => undefined));
    expect(transport).toHaveBeenCalledTimes(3);

    // The rejected identity also minted the INGEST token: it is not served again.
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#3');
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('a whole-call identity refusal drops other held scopes without denying them', async () => {
    const issue = issueAll();
    const { transport } = scripted(issue, issue, () => ({ status: 'identity_rejected' }), issue);
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');

    await vi.advanceTimersByTimeAsync(145_000);
    const error = await settleError(tokens.get(WEB));
    expect(error).toMatchObject({ reason: 'denied', deniedReason: 'identity_rejected' });

    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#3');
    expect(transport).toHaveBeenCalledTimes(4);
  });

  it('the identity-rejected hook drops other scopes at once, and the retry token still lands', async () => {
    const issue = issueAll();
    let calls = 0;
    const transport = vi.fn<MintTransport>(async (request, hooks) => {
      calls += 1;
      // The HTTP transport fires this on the first refused try, then its retry under the
      // fresh identity answers inside the same attempt.
      if (calls === 3) hooks?.onIdentityRejected?.();
      return issue(request);
    });
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');

    await vi.advanceTimersByTimeAsync(145_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#3');
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#4');
    expect(transport).toHaveBeenCalledTimes(4);
  });
});

describe('denials', () => {
  it('a denied audience does not poison the others, stays denied, and clears on the next successful mint', async () => {
    let allowWeb = false;
    const { transport } = scripted(request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) =>
        audience === 'web' && !allowWeb
          ? { status: 'denied', audience, scope, reason: 'scope_not_allowed' }
          : {
              status: 'issued',
              audience,
              scope,
              token: `${scope}-token`,
              jti: `jti-${audience}`,
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            }
      ),
    }));
    const tokens = client(transport);

    const [web, ingest] = await settle(
      Promise.all([tokens.get(WEB).catch((error: unknown) => error), tokens.get(INGEST)])
    );
    expect(web).toMatchObject({ reason: 'denied', deniedReason: 'scope_not_allowed' });
    expect(ingest).toBe('usage-ingest:sts.canary-token');
    expect(transport).toHaveBeenCalledTimes(1);

    // Sticky: no STS call while the denial is fresh.
    const sticky = await settleError(tokens.get(WEB));
    expect(sticky.deniedReason).toBe('scope_not_allowed');
    expect(transport).toHaveBeenCalledTimes(1);

    // After the recheck interval one read asks again; a grant now clears the denial.
    allowWeb = true;
    await vi.advanceTimersByTimeAsync(DENIED_RECHECK_MS);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary-token');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('treats an expiring attestation as transient, keeping the held token and no 60 s cooldown', async () => {
    const { transport } = scripted(issueAll(), request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'denied',
        audience,
        scope,
        reason: 'attestation_expiring',
      })),
    }));
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // 241 s: the renewal is refused because the attestation aged out just before the hop. The
    // held token keeps serving until its own margin.
    await vi.advanceTimersByTimeAsync(241_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(2);

    // Past the normal backoff, not the 60 s policy cooldown, a read asks STS again for a fresh
    // attestation: the refusal was transient, never a policy denial.
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(3);
  });

  it('a denial drops a held token', async () => {
    const { transport } = scripted(issueAll(), request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'denied',
        audience,
        scope,
        reason: 'audience_not_allowed',
      })),
    }));
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    await vi.advanceTimersByTimeAsync(241_000);
    // The blocking renewal read waits for its own answer: the denial drops the held token, so the
    // read denies instead of serving #1.
    const error = await settleError(tokens.get(WEB));
    expect(error).toMatchObject({ reason: 'denied', deniedReason: 'audience_not_allowed' });
  });
});

describe('getHeld', () => {
  it('answers a held token at once and renews it in the background when due', async () => {
    const { transport } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#1' });
    expect(transport).toHaveBeenCalledTimes(1);

    // Past the renewal point: the held token still answers, and the renewal runs on `waitUntil`.
    await vi.advanceTimersByTimeAsync(241_000);
    const waitUntil = vi.fn();
    expect(tokens.getHeld(WEB, { waitUntil })).toEqual({
      status: 'token',
      token: 'web:sts.canary#1',
    });
    expect(waitUntil).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#2' });
  });

  it('answers not_held while a mint runs, joins it, and answers the token once it lands', async () => {
    const answered = Promise.withResolvers<MintResult>();
    const answer = issueAll();
    const { transport } = scripted(() => answered.promise);
    const tokens = client(transport);
    const waitUntil = vi.fn();

    expect(tokens.getHeld(WEB, { waitUntil })).toEqual({ status: 'not_held' });
    expect(tokens.getHeld(WEB, { waitUntil })).toEqual({ status: 'not_held' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });
    // One mint, handed to `waitUntil` once: the later reads joined it.
    expect(transport).toHaveBeenCalledTimes(1);
    expect(waitUntil).toHaveBeenCalledTimes(1);

    answered.resolve(answer({ tokens: [WEB] }));
    await vi.advanceTimersByTimeAsync(0);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#1' });
  });

  it('answers a backoff as unavailable without calling STS, then mints once it ends', async () => {
    const { transport } = scripted(unavailable, issueAll());
    const tokens = client(transport);

    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(tokens.getHeld(WEB)).toMatchObject({
      status: 'unavailable',
      error: { reason: 'unavailable', code: 'upstream_unavailable' },
    });
    expect(transport).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#1' });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('answers a denial at once and rechecks it in the background once due', async () => {
    let allow = false;
    const issue = issueAll();
    const { transport } = scripted(request =>
      allow
        ? issue(request)
        : {
            status: 'ok',
            tokens: request.tokens.map(({ audience, scope }) => ({
              status: 'denied',
              audience,
              scope,
              reason: 'scope_not_allowed',
            })),
          }
    );
    const tokens = client(transport);

    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(tokens.getHeld(WEB)).toMatchObject({
      status: 'unavailable',
      error: { reason: 'denied', deniedReason: 'scope_not_allowed' },
    });
    expect(transport).toHaveBeenCalledTimes(1);

    allow = true;
    await vi.advanceTimersByTimeAsync(DENIED_RECHECK_MS);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });
    // A waiting caller routed right after a due getHeld probe awaits the running recheck
    // instead of throwing the stale denial immediately, and a concurrent getHeld probe sees
    // `not_held` while that due recheck is still in flight.
    const waited = tokens.get(WEB);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });
    expect(await settle(waited)).toBe('web:sts.canary#1');
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#1' });
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('refuses an invalid scope or mismatched audience without calling STS', () => {
    const { transport } = scripted(issueAll());
    expect(client(transport).getHeld({ audience: 'web', scope: 'Not a scope' })).toMatchObject({
      status: 'unavailable',
      error: { reason: 'denied', deniedReason: 'invalid_request', code: 'configuration' },
    });
    expect(
      client(transport).getHeld({ audience: 'wrong-audience', scope: WEB.scope })
    ).toMatchObject({
      status: 'unavailable',
      error: { reason: 'denied', deniedReason: 'invalid_request', code: 'configuration' },
    });
    expect(transport).not.toHaveBeenCalled();
  });
});

describe('batch window', () => {
  it('with a zero window, sends once the synchronous run ends, sharing the call with its reads', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = createServiceTokens(transport, {
      attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
      batchWindowMs: 0,
    });

    const reads = Promise.all([tokens.get(WEB), tokens.get(INGEST)]);
    expect(transport).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toEqual([{ tokens: [WEB, INGEST] }]);
    expect(await settle(reads, POLL_START_MS)).toEqual([
      'web:sts.canary#1',
      'usage-ingest:sts.canary#1',
    ]);

    // A read of a later run opens its own call at once.
    const later = tokens.get(O11Y);
    await vi.advanceTimersByTimeAsync(1);
    expect(requests).toEqual([{ tokens: [WEB, INGEST] }, { tokens: [O11Y] }]);
    expect(await later).toBe('o11y:sts.canary#2');
  });

  it('keeps the default window: a read has not reached STS before it ends', async () => {
    const { transport } = scripted(issueAll());
    const read = client(transport).get(WEB);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS - 1);
    expect(transport).not.toHaveBeenCalled();
    expect(await settle(read)).toBe('web:sts.canary#1');
  });
});

describe('coalesced renewals', () => {
  it('renews a read token due within the window in the free slot of another call', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(NEAR_RENEWAL_MS);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');
    expect(requests).toEqual([{ tokens: [WEB] }, { tokens: [INGEST, WEB] }]);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#2');

    // Past the old token's renewal point: the coalesced token is fresh, so no call of its own.
    await vi.advanceTimersByTimeAsync(240_000 - NEAR_RENEWAL_MS + 1_000);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#2');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('leaves a token before the window to its own renewal', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(240_000 - RENEW_COALESCE_WINDOW_MS - 10_000);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');
    expect(requests).toEqual([{ tokens: [WEB] }, { tokens: [INGEST] }]);
  });

  it('renews a token no read used since its last mint at most once more', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    // WEB rides along with INGEST's first mint; no read takes the new WEB token after that.
    await vi.advanceTimersByTimeAsync(NEAR_RENEWAL_MS);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary#2');

    // Both are near renewal again; only INGEST, read since its mint, rides along with O11Y.
    await vi.advanceTimersByTimeAsync(NEAR_RENEWAL_MS);
    expect(await settle(tokens.get(O11Y))).toBe('o11y:sts.canary#3');
    expect(requests).toEqual([
      { tokens: [WEB] },
      { tokens: [INGEST, WEB] },
      { tokens: [O11Y, INGEST] },
    ]);
  });

  it('never adds a call, a ninth token, or a second token of one audience', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    const held = Array.from({ length: 9 }, (_, index) => ({
      audience: `svc-${index}`,
      scope: `svc-${index}:read`,
    }));
    await settle(Promise.all(held.map(target => tokens.get(target))));
    expect(requests.map(request => request.tokens.length)).toEqual([8, 1]);

    await vi.advanceTimersByTimeAsync(NEAR_RENEWAL_MS);
    const write = { audience: 'svc-0', scope: 'svc-0:write' };
    expect(await settle(tokens.get(write))).toMatch(/^svc-0:write#/);
    expect(requests).toHaveLength(3);
    const coalesced = requests[2].tokens;
    expect(coalesced).toHaveLength(8);
    expect(coalesced[0]).toEqual(write);
    expect(new Set(coalesced.map(token => token.audience)).size).toBe(8);
    expect(coalesced).not.toContainEqual(held[0]);
  });

  it('keeps serving the held token when the call it rode along with fails', async () => {
    const { transport, requests } = scripted(issueAll(), unavailable);
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(NEAR_RENEWAL_MS);
    expect((await settleError(tokens.get(INGEST))).reason).toBe('unavailable');
    expect(requests).toEqual([{ tokens: [WEB] }, { tokens: [INGEST, WEB] }]);
    expect(await tokens.get(WEB)).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(2);
  });

  it('drops the held token when STS denies it in the call it rode along with', async () => {
    const issue = issueAll();
    const { transport } = scripted(issue, request => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) =>
        audience === 'web'
          ? { status: 'denied', audience, scope, reason: 'audience_not_allowed' }
          : {
              status: 'issued',
              audience,
              scope,
              token: `${scope}-token`,
              jti: `jti-${audience}`,
              expiresAt: Math.floor(Date.now() / 1000) + 300,
            }
      ),
    }));
    const tokens = client(transport);
    expect(await settle(tokens.get(WEB))).toBe('web:sts.canary#1');

    await vi.advanceTimersByTimeAsync(NEAR_RENEWAL_MS);
    expect(await settle(tokens.get(INGEST))).toBe('usage-ingest:sts.canary-token');
    expect(await settleError(tokens.get(WEB))).toMatchObject({
      reason: 'denied',
      deniedReason: 'audience_not_allowed',
    });
    expect(transport).toHaveBeenCalledTimes(2);
  });
});

describe('waiting reads', () => {
  /** Two concurrent cold reads of WEB; the second joins the attempt the first one owns. */
  function concurrentReads(notifyWaiters: boolean) {
    const answer = issueAll();
    // STS answers past the joined read's first poll (25 ms) and before its second (75 ms).
    const { transport } = scripted(async request => {
      const delay = Promise.withResolvers<void>();
      setTimeout(delay.resolve, POLL_START_MS);
      await delay.promise;
      return answer(request);
    });
    const tokens = createServiceTokens(transport, {
      attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
      notifyWaiters,
    });
    const settled: { owner: string | null; joined: string | null } = { owner: null, joined: null };
    void tokens.get(WEB).then(token => {
      settled.owner = token;
    });
    void tokens.get(WEB).then(token => {
      settled.joined = token;
    });
    return { transport, settled };
  }
  const ANSWERED_MS = MINT_BATCH_WINDOW_MS + POLL_START_MS + 1;

  it('with notifyWaiters, a read that joined another read’s attempt wakes when the answer lands', async () => {
    const { transport, settled } = concurrentReads(true);
    await vi.advanceTimersByTimeAsync(ANSWERED_MS);
    expect(settled).toEqual({ owner: 'web:sts.canary#1', joined: 'web:sts.canary#1' });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('without notifyWaiters, that read sees the answer only on its next poll', async () => {
    const { transport, settled } = concurrentReads(false);
    await vi.advanceTimersByTimeAsync(ANSWERED_MS);
    expect(settled).toEqual({ owner: 'web:sts.canary#1', joined: null });
    // Its second poll ends 25 + 50 ms after it began.
    await vi.advanceTimersByTimeAsync(POLL_START_MS * 3 - ANSWERED_MS + 1);
    expect(settled.joined).toBe('web:sts.canary#1');
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it('a read that waits on a slow attempt polls from 25 ms, doubling up to 250 ms', async () => {
    const answered = Promise.withResolvers<void>();
    const answer = issueAll();
    const { transport } = scripted(async request => {
      await answered.promise;
      return answer(request);
    });
    const tokens = client(transport);
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');

    const reads = Promise.all([tokens.get(WEB), tokens.get(WEB)]);
    await vi.advanceTimersByTimeAsync(ATTEMPT_TIMEOUT_MS / 2);
    answered.resolve();
    expect(await settle(reads, POLL_MAX_MS + 10)).toEqual(['web:sts.canary#1', 'web:sts.canary#1']);

    const polls = setTimeoutSpy.mock.calls
      .map(([, delay]) => delay ?? 0)
      .filter(delay => delay > MINT_BATCH_WINDOW_MS && delay <= POLL_MAX_MS);
    // Each of the two reads sleeps 25, 50, 100, 200, then 250 ms at most.
    expect([...new Set(polls)]).toEqual([
      POLL_START_MS,
      POLL_START_MS * 2,
      POLL_START_MS * 4,
      POLL_START_MS * 8,
      POLL_MAX_MS,
    ]);
    // Two reads over 5 s: about 2 x (4 + 5,000 / 250) wakes; a fixed 25 ms poll would be 400.
    expect(polls.length).toBeLessThan(60);
  });

  it('a waiting read resends a batch whose timer the runtime dropped after about a second, once', async () => {
    const answered = Promise.withResolvers<void>();
    const answer = issueAll();
    const { transport, requests } = scripted(async request => {
      await answered.promise;
      return answer(request);
    });
    const tokens = client(transport);
    const ended = { waitUntil: () => {} };

    // workerd cancels the timers of a request that ended: the batch window of the attempt this
    // request opened never ends, until the test fires its timer late below.
    const dropped: Array<() => void> = [];
    vi.spyOn(globalThis, 'setTimeout').mockImplementationOnce(((handler: () => void) => {
      dropped.push(handler);
      return 0;
    }) as unknown as typeof setTimeout);
    expect(tokens.getHeld(WEB, ended)).toEqual({ status: 'not_held' });
    expect(dropped).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(transport).not.toHaveBeenCalled();

    let token: string | null = null;
    void tokens.get(WEB, ended).then(value => {
      token = value;
    });
    // Within the stale limit plus one poll the read moves the key to a new attempt and sends it,
    // far inside the attempt timeout it waited out before.
    await vi.advanceTimersByTimeAsync(
      OPEN_ATTEMPT_STALE_MS + POLL_MAX_MS + MINT_BATCH_WINDOW_MS + 5
    );
    expect(OPEN_ATTEMPT_STALE_MS + POLL_MAX_MS + MINT_BATCH_WINDOW_MS).toBeLessThan(
      ATTEMPT_TIMEOUT_MS
    );
    expect(requests).toEqual([{ tokens: [WEB] }]);

    // A sent attempt is never abandoned, however slow STS answers.
    await vi.advanceTimersByTimeAsync(OPEN_ATTEMPT_STALE_MS + POLL_MAX_MS);
    expect(transport).toHaveBeenCalledTimes(1);

    // The original timer fires late: the key now runs on the new attempt, so it sends nothing.
    for (const fire of dropped) fire();
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(transport).toHaveBeenCalledTimes(1);

    answered.resolve();
    await vi.advanceTimersByTimeAsync(POLL_MAX_MS);
    expect(token).toBe('web:sts.canary#1');
    expect(requests).toEqual([{ tokens: [WEB] }]);
  });

  it('rejects an invalid batchWindowMs outside [0, attemptTimeoutMs)', () => {
    const { transport } = scripted(issueAll());
    expect(() =>
      createServiceTokens(transport, { attemptTimeoutMs: ATTEMPT_TIMEOUT_MS, batchWindowMs: -1 })
    ).toThrow(RangeError);
    expect(() =>
      createServiceTokens(transport, {
        attemptTimeoutMs: ATTEMPT_TIMEOUT_MS,
        batchWindowMs: ATTEMPT_TIMEOUT_MS,
      })
    ).toThrow(RangeError);
  });

  it('does not opportunistically coalesce an already-expired token ahead of live audiences', async () => {
    const { transport, requests } = scripted(issueAll());
    const tokens = client(transport);
    const first = tokens.get(WEB);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS);
    await expect(first).resolves.toBe('web:sts.canary#1');
    // Read while held so readSinceMint is true, then advance past usableUntil (270s).
    await expect(tokens.get(WEB)).resolves.toBe('web:sts.canary#1');
    await vi.advanceTimersByTimeAsync(280_000);
    requests.length = 0;

    // A fresh call for O11Y must NOT piggyback the already-expired WEB token.
    const next = tokens.get(O11Y);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS);
    await expect(next).resolves.toBe('o11y:sts.canary#2');
    expect(requests).toEqual([{ tokens: [O11Y] }]);
  });
});
