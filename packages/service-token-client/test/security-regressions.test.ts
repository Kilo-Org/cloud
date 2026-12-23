import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MINT_BATCH_WINDOW_MS, createServiceTokens, type MintTransport } from '../src/client';
import { createHttpServiceTokens } from '../src/http';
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
});
