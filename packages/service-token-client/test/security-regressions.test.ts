import {
  PendingIdentityDenialError,
  StsTransportError,
  TOKEN_SIGNER_DEADLINE_MS,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MINT_BATCH_WINDOW_MS,
  createServiceTokens,
  type MintAnswer,
  type MintTransport,
} from '../src/client';
import { ServiceTokenError } from '../src/errors';
import { HTTP_ATTEMPT_TIMEOUT_MS, createHttpServiceTokens } from '../src/http';
import { vercelExchange, VERCEL_EXCHANGE_MAX_BYTES } from '../src/vercel/index';

const WEB = { audience: 'web', scope: 'web:sts.canary' };
const WEB_READ = { audience: 'web', scope: 'web:read' };
const WEB_WRITE = { audience: 'web', scope: 'web:write' };
const INGEST = { audience: 'usage-ingest', scope: 'usage-ingest:sts.canary' };
const O11Y = { audience: 'o11y', scope: 'o11y:sts.canary' };

function issued(request: MintRequest, suffix: string): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token: `${scope}#${suffix}`,
      jti: `jti-${suffix}-${audience}`,
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

function authorizationFor(identity: string): string {
  return ['Bearer', identity].join(' ');
}

afterEach(() => {
  vi.useRealTimers();
});

describe('vercelExchange response bound', () => {
  it('refuses an oversized 2xx body instead of buffering it whole', async () => {
    expect(VERCEL_EXCHANGE_MAX_BYTES).toBe(32 * 1024);
    const exchange = vercelExchange(
      async () =>
        new Response(JSON.stringify({ token: 'x'.repeat(32 * 1024 + 1) }), {
          status: 200,
        })
    );
    const answer = await exchange('base-token', 'audience', new AbortController().signal);
    expect(answer.kind).toBe('failed');
  });

  it('accepts a small token answer', async () => {
    const exchange = vercelExchange(
      async () => new Response(JSON.stringify({ token: 'tok' }), { status: 200 })
    );
    await expect(exchange('base-token', 'audience', new AbortController().signal)).resolves.toEqual(
      {
        kind: 'token',
        token: 'tok',
      }
    );
  });
});

describe('identity generation fencing', () => {
  it('blocks a sibling call in the same splitIntoCalls batch started under a rejected identity, while the fresh retry lands', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const dropped = Promise.withResolvers<boolean>();
    const invalidated = Promise.withResolvers<void>();
    const invalidate = vi.fn((_token: string) => {
      invalidated.resolve();
      return dropped.promise;
    });
    let identity = 'old-identity';
    const getIdentityToken = Object.assign(() => identity, { invalidate });

    const readCallStarted = Promise.withResolvers<void>();
    const writeCallStarted = Promise.withResolvers<void>();
    const readRefusal = Promise.withResolvers<void>();
    const writeStaleAnswer = Promise.withResolvers<void>();
    const writeStaleParsed = Promise.withResolvers<void>();
    const seenCalls: { scope: string; auth: string | null }[] = [];
    let readAttempts = 0;
    let writeAttempts = 0;

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const scope = request.tokens[0]?.scope ?? '';
      const auth = new Headers(init?.headers).get('Authorization');
      seenCalls.push({ scope, auth });

      if (scope === WEB_READ.scope) {
        readAttempts += 1;
        if (readAttempts === 1) {
          readCallStarted.resolve();
          await readRefusal.promise;
          return Response.json({ status: 'identity_rejected' }, { status: 401 });
        }
        return Response.json(issued(request, 'fresh-retry'));
      }

      writeAttempts += 1;
      if (writeAttempts === 1) {
        writeCallStarted.resolve();
        await writeStaleAnswer.promise;
        return Response.json(issued(request, 'stale-sibling'));
      }
      return Response.json(issued(request, 'fresh-write'));
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
      onMintResult: outcome => {
        if (outcome.request.tokens[0]?.scope === WEB_WRITE.scope && writeAttempts === 1) {
          writeStaleParsed.resolve();
        }
      },
    });

    try {
      // Two scopes of the same audience join one attempt and split into two concurrent HTTP
      // calls via splitIntoCalls, both capturing the same pre-rejection generation.
      expect(tokens.getHeld(WEB_READ)).toEqual({ status: 'not_held' });
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await Promise.all([readCallStarted.promise, writeCallStarted.promise]);

      // Sibling A (WEB_READ) hears identity_rejected -> advances generation and starts invalidate.
      readRefusal.resolve();
      await invalidated.promise;
      expect(invalidate).toHaveBeenCalledWith('old-identity');

      // Sibling B (WEB_WRITE) in the same batch answers 200 ok with the rejected identity:
      // must be fenced out instead of publishing a token minted under the rejected identity.
      writeStaleAnswer.resolve();
      await writeStaleParsed.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });

      // Invalidation completes -> Sibling A's retry and WEB_WRITE's new call run with fresh-identity.
      identity = 'fresh-identity';
      dropped.resolve(true);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);

      expect(tokens.getHeld(WEB_READ)).toEqual({
        status: 'token',
        token: 'web:read#fresh-retry',
      });
      expect(tokens.getHeld(WEB_WRITE)).toEqual({
        status: 'token',
        token: 'web:write#fresh-write',
      });
      expect(seenCalls).toEqual([
        { scope: WEB_READ.scope, auth: 'Bearer old-identity' },
        { scope: WEB_WRITE.scope, auth: 'Bearer old-identity' },
        { scope: WEB_READ.scope, auth: 'Bearer fresh-identity' },
        { scope: WEB_WRITE.scope, auth: 'Bearer fresh-identity' },
      ]);
    } finally {
      readRefusal.resolve();
      writeStaleAnswer.resolve();
      dropped.resolve(false);
    }
  });

  it('blocks a higher-id overlapping HTTP call started before identity rejection, while letting the retry recover', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const dropped = Promise.withResolvers<boolean>();
    const invalidated = Promise.withResolvers<void>();
    const invalidate = vi.fn((_token: string) => {
      invalidated.resolve();
      return dropped.promise;
    });
    let identity = 'old-identity';
    const getIdentityToken = Object.assign(() => identity, { invalidate });

    const webRenewalStarted = Promise.withResolvers<void>();
    const webRefusal = Promise.withResolvers<void>();
    const o11yStarted = Promise.withResolvers<void>();
    const o11yStaleAnswer = Promise.withResolvers<void>();
    const o11yStaleParsed = Promise.withResolvers<void>();
    let webCalls = 0;
    let o11yCalls = 0;

    const seenRecoveryAuth: (string | null)[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      const audience = request.tokens[0]?.audience;

      if (auth === 'Bearer fresh-identity') {
        seenRecoveryAuth.push(auth);
        return Response.json(issued(request, audience === 'web' ? 'fresh-retry' : 'fresh'));
      }
      if (audience === 'web') {
        webCalls += 1;
        if (webCalls === 1) return Response.json(issued(request, 'initial'));
        webRenewalStarted.resolve();
        await webRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      if (audience === 'usage-ingest') {
        return Response.json(issued(request, 'initial'));
      }
      o11yCalls += 1;
      o11yStarted.resolve();
      await o11yStaleAnswer.promise;
      return Response.json(issued(request, 'stale-higher-id'));
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
      onMintResult: outcome => {
        if (outcome.request.tokens[0]?.audience === 'o11y' && o11yCalls === 1) {
          o11yStaleParsed.resolve();
        }
      },
    });

    try {
      // Seed WEB (attempt 1) and INGEST (attempt 2).
      const webRead = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await webRead).toBe('web:sts.canary#initial');

      await vi.advanceTimersByTimeAsync(100_000);
      const ingestRead = tokens.get(INGEST);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await ingestRead).toBe('usage-ingest:sts.canary#initial');

      // At +145 s, WEB renews (attempt 3) under old-identity.
      await vi.advanceTimersByTimeAsync(145_000);
      expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#initial' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await webRenewalStarted.promise;

      // Before attempt 3 is rejected, start a higher-id overlapping call for O11Y (attempt 4)
      // under the same old-identity generation.
      expect(tokens.getHeld(O11Y)).toEqual({ status: 'not_held' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await o11yStarted.promise;

      // Attempt 3 gets 401 identity_rejected -> drops WEB and INGEST and advances generation.
      webRefusal.resolve();
      await invalidated.promise;
      expect(invalidate).toHaveBeenCalledWith('old-identity');
      expect(tokens.getHeld(INGEST).status).not.toBe('token');

      // Attempt 4 (higher id than attempt 3, but started under old-identity) answers 200 ok:
      // must NOT publish its stale token.
      o11yStaleAnswer.resolve();
      await o11yStaleParsed.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(tokens.getHeld(O11Y)).toEqual({ status: 'not_held' });

      // Invalidation finishes -> attempt 3's retry and O11Y's fresh call succeed under fresh-identity.
      identity = 'fresh-identity';
      dropped.resolve(true);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);

      expect(tokens.getHeld(WEB)).toEqual({
        status: 'token',
        token: 'web:sts.canary#fresh-retry',
      });
      expect(tokens.getHeld(INGEST)).toEqual({
        status: 'token',
        token: 'usage-ingest:sts.canary#fresh',
      });
      expect(tokens.getHeld(O11Y)).toEqual({
        status: 'token',
        token: 'o11y:sts.canary#fresh',
      });
      expect(seenRecoveryAuth).toEqual(['Bearer fresh-identity', 'Bearer fresh-identity']);
    } finally {
      webRefusal.resolve();
      o11yStaleAnswer.resolve();
      dropped.resolve(false);
    }
  });

  it('fences a higher-id overlapping attempt for the same scope after timeout on a custom MintTransport', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const attempt2Refusal = Promise.withResolvers<void>();
    const attempt2Rejected = Promise.withResolvers<void>();
    const attempt2Retry = Promise.withResolvers<MintResult>();
    const attempt3Started = Promise.withResolvers<void>();
    const attempt3Answer = Promise.withResolvers<MintResult>();
    let calls = 0;

    const transport = vi.fn<MintTransport>(async (request, hooks) => {
      calls += 1;
      if (calls === 1) return issued(request, 'one');
      if (calls === 2) {
        await attempt2Refusal.promise;
        hooks?.onIdentityRejected?.();
        attempt2Rejected.resolve();
        return await attempt2Retry.promise;
      }
      attempt3Started.resolve();
      return await attempt3Answer.promise;
    });

    const tokens = createServiceTokens(transport, { attemptTimeoutMs: 10_000 });

    const first = tokens.get(WEB);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(await first).toBe('web:sts.canary#one');

    // Start attempt 2 (id=2) on renewal.
    await vi.advanceTimersByTimeAsync(241_000);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#one' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    expect(calls).toBe(2);

    // Let attempt 2 time out (10 s) and back off (<= 2 s), then start attempt 3 (id=3) under
    // the same pre-rejection generation.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#one' });
    await vi.advanceTimersByTimeAsync(2_500);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#one' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    await attempt3Started.promise;
    expect(calls).toBe(3);

    // Attempt 2 triggers identity rejection -> drops held token and advances generation.
    attempt2Refusal.resolve();
    await attempt2Rejected.promise;

    // Attempt 3 (higher id, pre-rejection generation) resolves -> must be dropped.
    attempt3Answer.resolve(issued({ tokens: [WEB] }, 'stale-higher-id'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'not_held' });

    // Attempt 2's post-invalidation retry resolves before any new batch dispatches -> lands!
    attempt2Retry.resolve(issued({ tokens: [WEB] }, 'fresh-retry'));
    await vi.advanceTimersByTimeAsync(0);
    expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#fresh-retry' });
  });

  it('does not wipe healthy fresh-generation tokens when a post-invalidation retry fails with a transient 503', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    let identity = 'old-identity';
    const invalidate = vi.fn(async () => {
      identity = 'fresh-identity';
      return true;
    });
    const getIdentityToken = Object.assign(() => identity, { invalidate });

    const webRetryStarted = Promise.withResolvers<void>();
    const webRetry503 = Promise.withResolvers<void>();
    const o11yStarted = Promise.withResolvers<void>();
    const o11yResolve = Promise.withResolvers<void>();
    let webCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      const audience = request.tokens[0]?.audience;

      if (audience === 'web') {
        webCalls += 1;
        if (webCalls === 1) return Response.json(issued(request, 'initial'));
        if (auth === 'Bearer old-identity') {
          return Response.json({ status: 'identity_rejected' }, { status: 401 });
        }
        webRetryStarted.resolve();
        await webRetry503.promise;
        return Response.json({ status: 'unavailable', retryAfterSeconds: 30 }, { status: 503 });
      }
      if (audience === 'o11y') {
        o11yStarted.resolve();
        await o11yResolve.promise;
        return Response.json(issued(request, 'fresh-o11y'));
      }
      return Response.json(
        issued(request, auth === 'Bearer fresh-identity' ? 'fresh-ingest' : 'initial')
      );
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    try {
      const webInit = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await webInit).toBe('web:sts.canary#initial');

      await vi.advanceTimersByTimeAsync(100_000);
      const ingestInit = tokens.get(INGEST);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await ingestInit).toBe('usage-ingest:sts.canary#initial');

      // WEB renews -> gets 401 on old-identity -> invalidates -> starts retry with fresh-identity.
      await vi.advanceTimersByTimeAsync(145_000);
      expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#initial' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      await webRetryStarted.promise;
      expect(invalidate).toHaveBeenCalledWith('old-identity');

      // While WEB's retry is in flight, INGEST mints a healthy token under fresh-identity (gen 1)
      // and O11Y starts an in-flight call under fresh-identity (gen 1).
      const ingestFresh = tokens.get(INGEST);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await ingestFresh).toBe('usage-ingest:sts.canary#fresh-ingest');

      expect(tokens.getHeld(O11Y)).toEqual({ status: 'not_held' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await o11yStarted.promise;

      // WEB's retry hits a transient 503 -> throws PendingIdentityDenialError for WEB's gen-0 refusal.
      webRetry503.resolve();
      await vi.advanceTimersByTimeAsync(5);

      // WEB backs off for the 503 delay, but INGEST's healthy gen-1 token MUST remain held,
      // and O11Y's in-flight gen-1 call MUST still land (generation must not bump to 2).
      expect(tokens.getHeld(WEB)).toMatchObject({
        status: 'unavailable',
        error: { reason: 'unavailable', retryAfterSeconds: 30 },
      });
      expect(tokens.getHeld(INGEST)).toEqual({
        status: 'token',
        token: 'usage-ingest:sts.canary#fresh-ingest',
      });

      o11yResolve.resolve();
      await vi.advanceTimersByTimeAsync(5);
      expect(tokens.getHeld(O11Y)).toEqual({
        status: 'token',
        token: 'o11y:sts.canary#fresh-o11y',
      });
    } finally {
      webRetry503.resolve();
      o11yResolve.resolve();
    }
  });

  it('fences a concurrent HTTP call started during an async invalidate() window that still receives the rejected token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const dropped = Promise.withResolvers<boolean>();
    const invalidated = Promise.withResolvers<void>();
    const invalidate = vi.fn((_token: string) => {
      invalidated.resolve();
      return dropped.promise;
    });
    let identity = 'old-identity';
    let tokenReads = 0;
    const getIdentityToken = Object.assign(
      () => {
        tokenReads += 1;
        return identity;
      },
      { invalidate }
    );

    const webRefusal = Promise.withResolvers<void>();
    let webCalls = 0;
    let ingestCalls = 0;
    const seenPostRefusalAuth: (string | null)[] = [];

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      const audience = request.tokens[0]?.audience;

      if (auth === 'Bearer fresh-identity') {
        seenPostRefusalAuth.push(auth);
        return Response.json(issued(request, 'fresh'));
      }
      if (audience === 'web') {
        webCalls += 1;
        if (webCalls === 1) return Response.json(issued(request, 'initial'));
        await webRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      ingestCalls += 1;
      if (ingestCalls === 1) return Response.json(issued(request, 'initial'));
      seenPostRefusalAuth.push(auth);
      return Response.json(issued(request, 'stale-during-invalidate'));
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    try {
      const webInit = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await webInit).toBe('web:sts.canary#initial');

      await vi.advanceTimersByTimeAsync(100_000);
      const ingestInit = tokens.get(INGEST);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await ingestInit).toBe('usage-ingest:sts.canary#initial');

      // WEB renews and receives 401 -> async invalidate('old-identity') starts but has NOT finished.
      await vi.advanceTimersByTimeAsync(145_000);
      expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#initial' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      webRefusal.resolve();
      await invalidated.promise;
      expect(invalidate).toHaveBeenCalledWith('old-identity');

      // DURING async invalidate(), INGEST starts a new call and still receives 'old-identity'
      // from the source. It must wait for invalidation rather than sending 'old-identity' and
      // publishing a token minted under the rejected identity.
      const readsBefore = tokenReads;
      expect(tokens.getHeld(INGEST)).toEqual({ status: 'not_held' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(tokenReads).toBeGreaterThan(readsBefore);
      expect(tokens.getHeld(INGEST)).toEqual({ status: 'not_held' });
      expect(seenPostRefusalAuth).toEqual([]);

      // Once invalidation finishes and fresh-identity is served, both scopes recover cleanly.
      identity = 'fresh-identity';
      dropped.resolve(true);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#fresh' });
      expect(tokens.getHeld(INGEST)).toEqual({
        status: 'token',
        token: 'usage-ingest:sts.canary#fresh',
      });
      expect(seenPostRefusalAuth).toEqual(['Bearer fresh-identity', 'Bearer fresh-identity']);
    } finally {
      webRefusal.resolve();
      dropped.resolve(false);
    }
  });

  it('does not promote an untagged ok answer when a stale sibling call invokes onIdentityRejected', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const readRejected = Promise.withResolvers<void>();
    const readRetry = Promise.withResolvers<MintResult>();
    const writeReject = Promise.withResolvers<void>();
    const writeDone = Promise.withResolvers<void>();

    const transport = vi.fn<MintTransport>(async (request, hooks) => {
      const scope = request.tokens[0]?.scope;
      if (scope === WEB_READ.scope) {
        hooks?.onIdentityRejected?.();
        readRejected.resolve();
        return await readRetry.promise;
      }
      await writeReject.promise;
      // Stale generation (0 < 1): calling onIdentityRejected must NOT promote this untagged ok.
      hooks?.onIdentityRejected?.();
      const result = issued(request, 'stale-promoted');
      writeDone.resolve();
      return result;
    });

    const tokens = createServiceTokens(transport, { attemptTimeoutMs: 10_000 });

    try {
      expect(tokens.getHeld(WEB_READ)).toEqual({ status: 'not_held' });
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await readRejected.promise;

      writeReject.resolve();
      await writeDone.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });

      readRetry.resolve(issued({ tokens: [WEB_READ] }, 'fresh-retry'));
      await vi.advanceTimersByTimeAsync(0);
      expect(tokens.getHeld(WEB_READ)).toEqual({
        status: 'token',
        token: 'web:read#fresh-retry',
      });
    } finally {
      readRetry.resolve(issued({ tokens: [WEB_READ] }, 'fresh-retry'));
      writeReject.resolve();
    }
  });

  it('preserves this receiver on identity.invalidate and fences an in-flight mint whose token is rejected concurrently', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const dropped = Promise.withResolvers<boolean>();
    const invalidated = Promise.withResolvers<void>();
    let identity = 'old-identity';
    let observedThisTag: string | undefined;
    const identitySource = Object.assign(() => identity, {
      tag: 'bound-source',
      invalidate(this: { tag?: string }, _rejected: string) {
        observedThisTag = this?.tag;
        invalidated.resolve();
        return dropped.promise;
      },
    });

    const readStarted = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    const readRefusal = Promise.withResolvers<void>();
    const writeAnswer = Promise.withResolvers<void>();
    const writeParsed = Promise.withResolvers<void>();
    let writeCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      const scope = request.tokens[0]?.scope;
      if (auth === 'Bearer fresh-identity') {
        return Response.json(issued(request, 'fresh'));
      }
      if (scope === WEB_READ.scope) {
        readStarted.resolve();
        await readRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      writeCalls += 1;
      writeStarted.resolve();
      await writeAnswer.promise;
      return Response.json(issued(request, 'stale-in-flight'));
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: identitySource,
      fetch: fetchFn,
      onMintResult: outcome => {
        if (outcome.request.tokens[0]?.scope === WEB_WRITE.scope && writeCalls === 1) {
          writeParsed.resolve();
        }
      },
    });

    try {
      expect(tokens.getHeld(WEB_READ)).toEqual({ status: 'not_held' });
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await Promise.all([readStarted.promise, writeStarted.promise]);

      readRefusal.resolve();
      await invalidated.promise;
      expect(observedThisTag).toBe('bound-source');

      writeAnswer.resolve();
      await writeParsed.promise;
      await vi.advanceTimersByTimeAsync(0);
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });

      identity = 'fresh-identity';
      dropped.resolve(true);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(tokens.getHeld(WEB_READ)).toEqual({ status: 'token', token: 'web:read#fresh' });
      expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'token', token: 'web:write#fresh' });
    } finally {
      readRefusal.resolve();
      writeAnswer.resolve();
      dropped.resolve(false);
    }
  });

  it.each([
    {
      label: 'a per-token scope_not_allowed denial',
      denied: (request: MintRequest): MintResult => ({
        status: 'ok',
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'denied',
          audience,
          scope,
          reason: 'scope_not_allowed',
        })),
      }),
    },
    {
      label: 'a whole-call identity_rejected denial',
      denied: (_request: MintRequest): MintResult => ({ status: 'identity_rejected' }),
    },
  ])(
    'releases the running fetch slot when a stale denied outcome arrives ($label)',
    async ({ denied }) => {
      vi.useFakeTimers();
      vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

      const staleAnswer = Promise.withResolvers<MintAnswer>();
      const renewalStarted = Promise.withResolvers<void>();
      let calls = 0;
      const transport = vi.fn<MintTransport>(async request => {
        calls += 1;
        if (calls === 1) {
          return { result: issued(request, 'initial'), identityGeneration: 1 };
        }
        if (calls === 2) {
          renewalStarted.resolve();
          return await staleAnswer.promise;
        }
        return { result: issued(request, 'fresh'), identityGeneration: 1 };
      });

      const tokens = createServiceTokens(transport, {
        attemptTimeoutMs: 10_000,
        batchWindowMs: 0,
        notifyWaiters: true,
      });

      const initial = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(0);
      expect(await initial).toBe('web:sts.canary#initial');

      // Past the held token's usable window, a read starts renewal attempt 2.
      await vi.advanceTimersByTimeAsync(280_000);
      const renewal = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(0);
      await renewalStarted.promise;
      expect(calls).toBe(2);

      // A second reader waits on attempt 2's running fetch slot.
      const waiter = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(0);

      // Attempt 2 answers denied under generation 0, older than appliedGeneration 1: the
      // outcome must be dropped and its running slot released so a fresh mint starts at once.
      staleAnswer.resolve({ result: denied({ tokens: [WEB] }), identityGeneration: 0 });
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(3);

      expect(await renewal).toBe('web:sts.canary#fresh');
      expect(await waiter).toBe('web:sts.canary#fresh');
      expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#fresh' });
    }
  );

  it('releases the running fetch slot when effectiveGeneration clamps a stale denied HTTP outcome', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const OLD_A = 'old-identity-a';
    const OLD_B = 'old-identity-b';
    const FRESH_1 = 'fresh-identity-1';
    const FRESH_2 = 'fresh-identity-2';

    let identity = OLD_B;
    const invalidatedB = Promise.withResolvers<void>();
    const invalidationB = Promise.withResolvers<boolean>();
    const invalidate = vi.fn((token: string) => {
      if (token === OLD_A) {
        identity = FRESH_1;
        return Promise.resolve(true);
      }
      invalidatedB.resolve();
      return invalidationB.promise;
    });
    const getIdentityToken = Object.assign(() => identity, { invalidate });

    const o11yStarted = Promise.withResolvers<void>();
    const o11yRefusal = Promise.withResolvers<void>();
    const webRenewalStarted = Promise.withResolvers<void>();
    const webDenied = Promise.withResolvers<void>();

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      const audience = request.tokens[0]?.audience;

      if (auth === `Bearer ${OLD_A}`) {
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      if (auth === `Bearer ${OLD_B}` && audience === 'o11y') {
        o11yStarted.resolve();
        await o11yRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      if (auth === `Bearer ${OLD_B}` && audience === 'web') {
        webRenewalStarted.resolve();
        await webDenied.promise;
        return Response.json({
          status: 'ok',
          tokens: request.tokens.map(({ audience, scope }) => ({
            status: 'denied',
            audience,
            scope,
            reason: 'scope_not_allowed',
          })),
        });
      }
      if (auth === `Bearer ${FRESH_1}`) {
        return Response.json({
          status: 'ok',
          tokens: request.tokens.map(({ audience, scope }) => ({
            status: 'issued',
            audience,
            scope,
            token: `${scope}#fresh-1`,
            jti: `jti-fresh-1-${audience}`,
            expiresAt: Math.floor(Date.now() / 1000) + 31,
          })),
        });
      }
      if (auth === `Bearer ${FRESH_2}`) {
        return Response.json(issued(request, 'fresh-2'));
      }
      throw new Error(`unexpected mint authorization ${String(auth)}`);
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    try {
      // D starts under generation 0 with OLD_B and stays in flight.
      tokens.get(O11Y).catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      await o11yStarted.promise;

      // WEB starts under generation 0 with OLD_A, rejects it, advances to generation 1, and
      // publishes a fresh token with a short usable window.
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      identity = OLD_A;
      const webInit = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      expect(await webInit).toBe('web:sts.canary#fresh-1');

      // Near expiry WEB renews. It captures generation 1 but still receives OLD_B.
      await vi.advanceTimersByTimeAsync(1_500);
      identity = OLD_B;
      const renewal = tokens.get(WEB);
      const waiter = tokens.get(WEB);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      await webRenewalStarted.promise;

      // D's earlier-generation rejection records OLD_B at generation 0 without advancing the
      // already generation-1 client state.
      o11yRefusal.resolve();
      await invalidatedB.promise;
      expect(invalidate).toHaveBeenCalledWith(OLD_A);
      expect(invalidate).toHaveBeenCalledWith(OLD_B);
      identity = FRESH_2;

      // WEB's renewal is clamped to generation 0 and answers denied; the stale denial must
      // release the running slot so waiting readers start a fresh mint immediately.
      webDenied.resolve();
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      const fresh2Auth = fetchFn.mock.calls.filter(
        ([, init]) => new Headers(init?.headers).get('Authorization') === `Bearer ${FRESH_2}`
      );
      expect(fresh2Auth).toHaveLength(1);

      expect(await renewal).toBe('web:sts.canary#fresh-2');
      expect(await waiter).toBe('web:sts.canary#fresh-2');
      expect(tokens.getHeld(WEB)).toEqual({ status: 'token', token: 'web:sts.canary#fresh-2' });
    } finally {
      o11yRefusal.resolve();
      webDenied.resolve();
      invalidationB.resolve(false);
      await vi.advanceTimersByTimeAsync(0);
    }
  });
});

describe('concurrent identity invalidation', () => {
  const INVALIDATION_OUTCOMES: { label: string; outcome: boolean | Error }[] = [
    { label: 'resolves false', outcome: false },
    { label: 'throws', outcome: new Error('invalidate failed') },
  ];

  function createInvalidations() {
    const calls: PromiseWithResolvers<boolean>[] = [];
    const started = new Map<number, PromiseWithResolvers<void>>();
    const startedAt = (index: number) => {
      let signal = started.get(index);
      if (signal === undefined) {
        signal = Promise.withResolvers<void>();
        started.set(index, signal);
      }
      return signal;
    };
    const invalidate = vi.fn((_token: string) => {
      const call = Promise.withResolvers<boolean>();
      const index = calls.length;
      calls.push(call);
      startedAt(index).resolve();
      return call.promise;
    });
    const settle = (index: number, outcome: boolean | Error) => {
      const call = calls[index];
      if (call === undefined) throw new Error(`invalidate call ${index + 1} never started`);
      if (outcome instanceof Error) call.reject(outcome);
      else call.resolve(outcome);
    };
    const settleAll = () => {
      for (const call of calls) call.resolve(false);
    };
    return {
      invalidate,
      waitForCall: (index: number) => startedAt(index).promise,
      settle,
      settleAll,
    };
  }

  async function flushAsyncWork(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
    for (let turn = 0; turn < 100; turn += 1) await Promise.resolve();
  }

  function trackOutcome<T>(promise: Promise<T>): { settled: boolean; outcome: unknown } {
    const state: { settled: boolean; outcome: unknown } = {
      settled: false,
      outcome: undefined,
    };
    void promise.then(
      outcome => {
        state.settled = true;
        state.outcome = outcome;
      },
      outcome => {
        state.settled = true;
        state.outcome = outcome;
      }
    );
    return state;
  }

  async function startSiblingRefusals() {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const invalidations = createInvalidations();
    let identity = 'old-identity';
    let tokenReads = 0;
    const getIdentityToken = Object.assign(
      () => {
        tokenReads += 1;
        return identity;
      },
      { invalidate: invalidations.invalidate }
    );

    const readStarted = Promise.withResolvers<void>();
    const writeStarted = Promise.withResolvers<void>();
    const readRefusal = Promise.withResolvers<void>();
    const writeRefusal = Promise.withResolvers<void>();
    const seenAuth: (string | null)[] = [];
    let readCalls = 0;
    let writeCalls = 0;

    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      const scope = request.tokens[0]?.scope;
      seenAuth.push(auth);

      if (scope === WEB_READ.scope && readCalls === 0) {
        readCalls += 1;
        readStarted.resolve();
        await readRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      if (scope === WEB_WRITE.scope && writeCalls === 0) {
        writeCalls += 1;
        writeStarted.resolve();
        await writeRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      return Response.json(issued(request, auth === 'Bearer fresh-identity' ? 'fresh' : 'reused'));
    });

    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    expect(tokens.getHeld(WEB_READ)).toEqual({ status: 'not_held' });
    expect(tokens.getHeld(WEB_WRITE)).toEqual({ status: 'not_held' });
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    await Promise.all([readStarted.promise, writeStarted.promise]);

    return {
      tokens,
      invalidations,
      fetchFn,
      seenAuth,
      get tokenReads() {
        return tokenReads;
      },
      setIdentity(next: string) {
        identity = next;
      },
      async refuseRead() {
        readRefusal.resolve();
        await invalidations.waitForCall(0);
      },
      async refuseWrite() {
        writeRefusal.resolve();
        await invalidations.waitForCall(1);
      },
      cleanup() {
        readRefusal.resolve();
        writeRefusal.resolve();
        invalidations.settleAll();
      },
    };
  }

  it.each(INVALIDATION_OUTCOMES)(
    'keeps live waiters blocked when one overlapping sibling invalidate $label while the other is in flight',
    async ({ outcome }) => {
      const siblings = await startSiblingRefusals();
      try {
        await siblings.refuseRead();
        expect(siblings.invalidations.invalidate).toHaveBeenCalledWith('old-identity');

        // This waiter starts waiting before the second sibling's invalidation joins.
        const earlyWaiter = trackOutcome(siblings.tokens.get(O11Y));
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
        await flushAsyncWork();
        expect(earlyWaiter.settled).toBe(false);
        expect(siblings.tokenReads).toBe(3);

        // The second sibling's refusal joins the token's invalidation while the waiter waits.
        await siblings.refuseWrite();
        expect(siblings.invalidations.invalidate).toHaveBeenCalledTimes(2);

        // This waiter only observes the invalidation set after both siblings joined it.
        const lateWaiter = trackOutcome(siblings.tokens.get(INGEST));
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
        await flushAsyncWork();
        expect(lateWaiter.settled).toBe(false);
        expect(siblings.tokenReads).toBe(4);
        expect(siblings.seenAuth).toEqual(['Bearer old-identity', 'Bearer old-identity']);

        // Settle the second sibling's invalidation with false/throw while the first still runs.
        siblings.invalidations.settle(1, outcome);
        await flushAsyncWork();
        expect(earlyWaiter.settled).toBe(false);
        expect(lateWaiter.settled).toBe(false);
        expect(siblings.tokenReads).toBe(4);
        expect(siblings.seenAuth).toEqual(['Bearer old-identity', 'Bearer old-identity']);

        // The last active invalidation confirms the drop; both waiters use the fresh identity.
        siblings.setIdentity('fresh-identity');
        siblings.invalidations.settle(0, true);
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
        await flushAsyncWork();
        expect(earlyWaiter.settled).toBe(true);
        expect(earlyWaiter.outcome).toBe('o11y:sts.canary#fresh');
        expect(lateWaiter.settled).toBe(true);
        expect(lateWaiter.outcome).toBe('usage-ingest:sts.canary#fresh');
        expect(siblings.seenAuth.slice(0, 2)).toEqual([
          'Bearer old-identity',
          'Bearer old-identity',
        ]);
        expect(siblings.seenAuth).toHaveLength(5);
        expect(siblings.seenAuth.slice(2).every(auth => auth === 'Bearer fresh-identity')).toBe(
          true
        );

        // The confirmed drop stays recorded through the earlier false/throw settlement.
        siblings.setIdentity('old-identity');
        const fetchCountBeforeStale = siblings.seenAuth.length;
        const stale = siblings.tokens.get(WEB).catch((caught: unknown) => caught);
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
        const error = await stale;
        expect(error).toBeInstanceOf(ServiceTokenError);
        expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
        const cause = (error as ServiceTokenError).cause;
        expect(cause).toBeInstanceOf(StsTransportError);
        expect(cause).toMatchObject({
          code: 'upstream_unavailable',
          message: 'STS identity source returned a previously rejected token',
        });
        expect(siblings.seenAuth).toHaveLength(fetchCountBeforeStale);
      } finally {
        siblings.cleanup();
      }
    }
  );

  it.each(INVALIDATION_OUTCOMES)(
    'keeps a confirmed dropped identity rejected when a later overlapping sibling invalidate $label',
    async ({ outcome }) => {
      const siblings = await startSiblingRefusals();
      try {
        await siblings.refuseRead();
        await siblings.refuseWrite();
        expect(siblings.invalidations.invalidate).toHaveBeenCalledTimes(2);

        siblings.invalidations.settle(0, true);
        await flushAsyncWork();
        // The first sibling's post-drop fresh identity attempt reads the stale token and waits
        // for the overlapping sibling invalidation instead of retrying with it.
        expect(siblings.tokenReads).toBe(3);
        expect(siblings.fetchFn).toHaveBeenCalledTimes(2);

        siblings.invalidations.settle(1, outcome);
        await flushAsyncWork();
        expect(siblings.tokenReads).toBe(4);
        expect(siblings.fetchFn).toHaveBeenCalledTimes(2);

        const stale = siblings.tokens.get(O11Y).catch((caught: unknown) => caught);
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
        const error = await stale;
        expect(error).toBeInstanceOf(ServiceTokenError);
        expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
        const cause = (error as ServiceTokenError).cause;
        expect(cause).toBeInstanceOf(StsTransportError);
        expect(cause).toMatchObject({
          code: 'upstream_unavailable',
          message: 'STS identity source returned a previously rejected token',
        });
        expect(siblings.fetchFn).toHaveBeenCalledTimes(2);
      } finally {
        siblings.cleanup();
      }
    }
  );

  it.each(INVALIDATION_OUTCOMES)(
    'clears an unconfirmed rejection only after the last overlapping sibling invalidate $label',
    async ({ outcome }) => {
      const siblings = await startSiblingRefusals();
      try {
        await siblings.refuseRead();

        const waiter = trackOutcome(siblings.tokens.get(O11Y));
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
        await flushAsyncWork();
        expect(waiter.settled).toBe(false);
        expect(siblings.tokenReads).toBe(3);

        // The second sibling joins the invalidation while the waiter is already blocked on the first.
        await siblings.refuseWrite();
        expect(siblings.invalidations.invalidate).toHaveBeenCalledTimes(2);

        // One sibling settles false/throws while the other invalidation is still active.
        siblings.invalidations.settle(0, outcome);
        await flushAsyncWork();
        expect(waiter.settled).toBe(false);
        expect(siblings.tokenReads).toBe(3);
        expect(siblings.seenAuth).toEqual(['Bearer old-identity', 'Bearer old-identity']);

        // The final sibling settles without a confirmed drop: the token is no longer rejected,
        // so the waiter and later reads may use it again instead of failing locally forever.
        siblings.invalidations.settle(1, outcome);
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
        await flushAsyncWork();
        expect(waiter.settled).toBe(true);
        expect(waiter.outcome).toBe('o11y:sts.canary#reused');

        const subsequent = siblings.tokens.get(INGEST);
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
        expect(await subsequent).toBe('usage-ingest:sts.canary#reused');
        expect(siblings.seenAuth).toEqual([
          'Bearer old-identity',
          'Bearer old-identity',
          'Bearer old-identity',
          'Bearer old-identity',
        ]);
        expect(siblings.invalidations.invalidate).toHaveBeenCalledTimes(2);
      } finally {
        siblings.cleanup();
      }
    }
  );

  it('evicts an unconfirmed rejection when a hanging invalidate expires so the same token can retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));
    const hanging = Promise.withResolvers<boolean>();
    const invalidate = vi.fn(() => hanging.promise);
    const getIdentityToken = Object.assign(() => 'old-identity', { invalidate });
    const seenAuth: (string | null)[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      seenAuth.push(auth);
      if (seenAuth.length === 1) {
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      return Response.json(issued(JSON.parse(init?.body as string) as MintRequest, 'recovered'));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    const first = tokens.get(WEB).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(HTTP_ATTEMPT_TIMEOUT_MS + MINT_BATCH_WINDOW_MS + 10);
    const firstError = await first;
    expect(firstError).toBeInstanceOf(ServiceTokenError);
    expect(firstError).toMatchObject({ reason: 'unavailable' });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    const retry = tokens.get(WEB);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(await retry).toBe('web:sts.canary#recovered');
    expect(seenAuth).toEqual([authorizationFor('old-identity'), authorizationFor('old-identity')]);
    hanging.resolve(false);
  });

  it('keeps the token blocked while an overlapping hanging invalidation outlives the first expiry, then recovers after the last expires', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));

    const invalidations: PromiseWithResolvers<boolean>[] = [];
    const invalidate = vi.fn((_token: string) => {
      const call = Promise.withResolvers<boolean>();
      invalidations.push(call);
      return call.promise;
    });
    const getIdentityToken = Object.assign(() => 'old-identity', { invalidate });

    const firstPosted = Promise.withResolvers<void>();
    const secondPosted = Promise.withResolvers<void>();
    const firstRefusal = Promise.withResolvers<void>();
    const secondRefusal = Promise.withResolvers<void>();
    const seenAuth: (string | null)[] = [];
    let fetchCalls = 0;
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      fetchCalls += 1;
      const request = JSON.parse(init?.body as string) as MintRequest;
      seenAuth.push(new Headers(init?.headers).get('Authorization'));
      if (fetchCalls === 1) {
        firstPosted.resolve();
        await firstRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      if (fetchCalls === 2) {
        secondPosted.resolve();
        await secondRefusal.promise;
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      return Response.json(issued(request, 'recovered'));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    const firstPromise = tokens.get(WEB_READ).catch((caught: unknown) => caught);
    const first = trackOutcome(firstPromise);
    try {
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await firstPosted.promise;

      // A second request is posted under the same identity 5 s later, so its attempt deadline
      // (and its invalidation expiry) is 5 s after the first one's.
      await vi.advanceTimersByTimeAsync(5_000);
      const secondPromise = tokens.get(O11Y).catch((caught: unknown) => caught);
      const second = trackOutcome(secondPromise);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      await secondPosted.promise;
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Both already-posted requests are refused for the same token, starting two overlapping
      // hanging invalidations with staggered attempt deadlines.
      firstRefusal.resolve();
      secondRefusal.resolve();
      await flushAsyncWork();
      expect(invalidate).toHaveBeenCalledTimes(2);
      expect(invalidate).toHaveBeenNthCalledWith(1, 'old-identity');
      expect(invalidate).toHaveBeenNthCalledWith(2, 'old-identity');
      expect(first.settled).toBe(false);
      expect(second.settled).toBe(false);

      // A new acquisition starts waiting on both overlapping invalidations before either expires.
      await vi.advanceTimersByTimeAsync(15_000);
      const recoveryPromise = tokens.get(WEB_WRITE).catch((caught: unknown) => caught);
      const recovery = trackOutcome(recoveryPromise);
      await vi.advanceTimersByTimeAsync(5_000);
      await flushAsyncWork();
      expect(recovery.settled).toBe(false);
      expect(first.settled).toBe(false);
      expect(second.settled).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(2);
      expect(seenAuth).toEqual([
        authorizationFor('old-identity'),
        authorizationFor('old-identity'),
      ]);

      // The first attempt's invalidation expires at its own deadline while the second attempt's
      // invalidation is still in flight: the waiting acquisition must not unblock or reuse the
      // rejected token when only the first expiry evicted its in-flight entry.
      await vi.advanceTimersByTimeAsync(6_000);
      await flushAsyncWork();
      expect(first.settled).toBe(true);
      expect(second.settled).toBe(false);
      expect(recovery.settled).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // A fresh acquisition started after the first expiry, while the second invalidation is
      // still hanging, must also wait instead of mistaking the token for recovered.
      const latePromise = tokens.get(INGEST).catch((caught: unknown) => caught);
      const late = trackOutcome(latePromise);

      // Still blocked until the last overlapping invalidation reaches its own deadline.
      await vi.advanceTimersByTimeAsync(2_000);
      await flushAsyncWork();
      expect(second.settled).toBe(false);
      expect(recovery.settled).toBe(false);
      expect(late.settled).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(2);

      // Once the last unconfirmed invalidation expires, the token leaves rejectedTokens and
      // fresh acquisitions may retry with the same identity token.
      await vi.advanceTimersByTimeAsync(2_000);
      await flushAsyncWork();
      expect(second.settled).toBe(true);
      expect(await recoveryPromise).toBe('web:write#recovered');
      expect(await latePromise).toBe('usage-ingest:sts.canary#recovered');
      expect(seenAuth).toEqual([
        authorizationFor('old-identity'),
        authorizationFor('old-identity'),
        authorizationFor('old-identity'),
        authorizationFor('old-identity'),
      ]);
      expect(fetchFn).toHaveBeenCalledTimes(4);
      expect(await firstPromise).toBeInstanceOf(ServiceTokenError);
      expect(await secondPromise).toBeInstanceOf(ServiceTokenError);
    } finally {
      firstRefusal.resolve();
      secondRefusal.resolve();
      for (const call of invalidations) call.resolve(false);
      await flushAsyncWork();
    }
  });

  it('records a late confirmed drop after its hanging invalidation expired', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));
    const hanging = Promise.withResolvers<boolean>();
    const invalidate = vi.fn(() => hanging.promise);
    const getIdentityToken = Object.assign(() => 'old-identity', { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async () =>
      Response.json({ status: 'identity_rejected' }, { status: 401 })
    );
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    const first = tokens.get(WEB).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(HTTP_ATTEMPT_TIMEOUT_MS + MINT_BATCH_WINDOW_MS + 10);
    expect(await first).toBeInstanceOf(ServiceTokenError);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    hanging.resolve(true);
    await flushAsyncWork();

    const stale = tokens.get(INGEST).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    const error = await stale;
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
    const cause = (error as ServiceTokenError).cause;
    expect(cause).toBeInstanceOf(StsTransportError);
    expect(cause).toMatchObject({
      code: 'upstream_unavailable',
      message: 'STS identity source returned a previously rejected token',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('caps late confirmed drops so repeated expired invalidations cannot grow rejected tokens', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));
    const hanging: PromiseWithResolvers<boolean>[] = [];
    const invalidate = vi.fn((_token: string) => {
      const call = Promise.withResolvers<boolean>();
      hanging.push(call);
      return call.promise;
    });
    let identity = '';
    const getIdentityToken = Object.assign(() => identity, { invalidate });
    const rejectedAuths = new Set<string>();
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth !== null && rejectedAuths.has(auth)) {
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      return Response.json(issued(request, 'recovered'));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    // Each expired attempt leaves an unconfirmed rejection that its hanging invalidation later
    // confirms, re-inserting the token as a permanently rejected entry after the attempt expired.
    for (let index = 0; index < 17; index += 1) {
      identity = `expired-token-${index}`;
      rejectedAuths.add(authorizationFor(identity));
      const attempt = tokens.get(WEB).catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(HTTP_ATTEMPT_TIMEOUT_MS + MINT_BATCH_WINDOW_MS + 61_000);
      expect(await attempt).toBeInstanceOf(ServiceTokenError);
    }
    expect(fetchFn).toHaveBeenCalledTimes(17);
    expect(invalidate).toHaveBeenCalledTimes(17);
    for (const call of hanging) call.resolve(true);
    await flushAsyncWork();

    // The rejected-token map holds at most 16 entries, so the oldest late confirmation was
    // evicted and may mint again while a recent confirmation is still refused without a fetch.
    identity = 'expired-token-0';
    rejectedAuths.delete(authorizationFor(identity));
    const recovered = tokens.get(WEB);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(await recovered).toBe('web:sts.canary#recovered');
    expect(fetchFn).toHaveBeenCalledTimes(18);

    identity = 'expired-token-16';
    const refused = tokens.get(INGEST).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    const error = await refused;
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
    expect(fetchFn).toHaveBeenCalledTimes(18);
  });

  it('times out a waiter at its own identity deadline without posting the rejected token', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));
    const hanging = Promise.withResolvers<boolean>();
    const invalidate = vi.fn(() => hanging.promise);
    const getIdentityToken = Object.assign(() => 'old-identity', { invalidate });
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      if (auth === authorizationFor('old-identity') && invalidate.mock.calls.length === 0) {
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      return Response.json(issued(JSON.parse(init?.body as string) as MintRequest, 'fresh'));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    const firstPromise = tokens.get(WEB).catch((caught: unknown) => caught);
    const first = trackOutcome(firstPromise);
    try {
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
      await flushAsyncWork();
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      expect(first.settled).toBe(false);

      const waiterPromise = tokens.get(INGEST).catch((caught: unknown) => caught);
      const waiter = trackOutcome(waiterPromise);

      // The waiter reads 'old-identity' and starts waiting on the first attempt's active
      // invalidation, which expires only at the first attempt's deadline.
      await vi.advanceTimersByTimeAsync(HTTP_ATTEMPT_TIMEOUT_MS - TOKEN_SIGNER_DEADLINE_MS - 1_500);
      await flushAsyncWork();
      expect(waiter.settled).toBe(false);
      expect(first.settled).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);

      // Cross the waiter's own identity deadline while the first invalidation is still active:
      // it times out at that deadline instead of waiting for the first attempt.
      await vi.advanceTimersByTimeAsync(2_000);
      await flushAsyncWork();
      expect(waiter.settled).toBe(true);
      expect(first.settled).toBe(false);
      expect(fetchFn).toHaveBeenCalledTimes(1);
      const error = await waiterPromise;
      expect(error).toBeInstanceOf(ServiceTokenError);
      expect(error).toMatchObject({ reason: 'unavailable', code: 'timeout' });
      const cause = (error as ServiceTokenError).cause;
      expect(cause).toBeInstanceOf(StsTransportError);
      expect(cause).toMatchObject({
        code: 'timeout',
        message: 'STS identity invalidation timed out',
      });

      // The first attempt settles at its own deadline, while the source still hangs.
      await vi.advanceTimersByTimeAsync(TOKEN_SIGNER_DEADLINE_MS);
      await flushAsyncWork();
      expect(first.settled).toBe(true);
      expect(await firstPromise).toBeInstanceOf(ServiceTokenError);
    } finally {
      hanging.resolve(false);
      await flushAsyncWork();
    }
  });

  it('refuses a confirmed dropped token on same-attempt retry and later scope mints until fresh', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 11, 13, 0, 0, 0));
    let identity = 'old-identity';
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(() => identity, { invalidate });
    const seenAuth: (string | null)[] = [];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const auth = new Headers(init?.headers).get('Authorization');
      seenAuth.push(auth);
      if (auth === authorizationFor('old-identity')) {
        return Response.json({ status: 'identity_rejected' }, { status: 401 });
      }
      return Response.json(issued(JSON.parse(init?.body as string) as MintRequest, 'fresh'));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });

    const first = tokens.get(WEB).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    await flushAsyncWork();
    const firstError = await first;
    expect(firstError).toBeInstanceOf(ServiceTokenError);
    expect(firstError).toMatchObject({ reason: 'unavailable' });
    expect((firstError as ServiceTokenError).cause).toBeInstanceOf(PendingIdentityDenialError);
    expect(invalidate).toHaveBeenCalledWith('old-identity');
    expect(fetchFn).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(5_000);
    const stale = tokens.get(INGEST).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    const staleError = await stale;
    expect(staleError).toBeInstanceOf(ServiceTokenError);
    expect(staleError).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
    expect((staleError as ServiceTokenError).cause).toMatchObject({
      code: 'upstream_unavailable',
      message: 'STS identity source returned a previously rejected token',
    });
    expect(fetchFn).toHaveBeenCalledTimes(1);

    identity = 'fresh-identity';
    await vi.advanceTimersByTimeAsync(5_000);
    const fresh = tokens.get(INGEST);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
    expect(await fresh).toBe('usage-ingest:sts.canary#fresh');
    expect(seenAuth).toEqual([
      authorizationFor('old-identity'),
      authorizationFor('fresh-identity'),
    ]);
  });
});
