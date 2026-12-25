import type * as StsContracts from '@kilocode/sts-contracts';
import {
  PendingIdentityDenialError,
  StsTransportError,
  verifyBrokerCallerProof,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MINT_BATCH_WINDOW_MS } from '../src/client';
import { ServiceTokenError } from '../src/errors';
import { createHttpServiceTokens, HTTP_ATTEMPT_TIMEOUT_MS } from '../src/http';
import {
  brokerProofFromEnv,
  createWorkerServiceTokens,
  workerServiceTokensFor,
} from '../src/worker';

const BROKER_KEY = 'o11y-broker-key-that-is-long-enough-0123456789';
const PROOF = {
  brokerProof: { key: BROKER_KEY, caller: 'o11y', environment: 'production' },
} as const;

const WEB = { audience: 'web', scope: 'web:sts.canary' };
const INGEST = { audience: 'usage-ingest', scope: 'usage-ingest:sts.canary' };

function issued(request: MintRequest, token = 'header.payload.signature'): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token,
      jti: 'jti-1',
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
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

async function settle<T>(promise: Promise<T>, ms = MINT_BATCH_WINDOW_MS + 5): Promise<T> {
  await vi.advanceTimersByTimeAsync(ms);
  return await promise;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('createWorkerServiceTokens', () => {
  it.each(['EdDSA', 'ML-DSA-87'])('preserves the full %s JWS through mint and cache', async alg => {
    // The client transports opaque tokens. The receiver must get the exact signed bytes.
    const algorithm = alg === 'EdDSA' ? 'Ed25519' : alg;
    const pair = await crypto.subtle.generateKey(algorithm, false, ['sign', 'verify']);
    if (!('privateKey' in pair)) throw new Error('expected a signing key pair');
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
    const header = encode({ alg, kid: 'test', typ: 'at+jwt' });
    const payload = encode({ aud: WEB.audience, scope: WEB.scope });
    const input = Buffer.from(`${header}.${payload}`);
    const signature = await crypto.subtle.sign(algorithm, pair.privateKey, input);
    const token = `${header}.${payload}.${Buffer.from(signature).toString('base64url')}`;
    const tokens = createWorkerServiceTokens(
      { mintTokens: async request => issued(request, token) },
      PROOF
    );
    expect(await settle(tokens.get(WEB))).toBe(token);
    expect(await tokens.get(WEB)).toBe(token);
  });

  it('mints through the binding and disposes the RPC result', async () => {
    const dispose = vi.fn();
    const mintTokens = vi.fn(async (request: MintRequest) => ({
      ...issued(request),
      [Symbol.dispose]: dispose,
    }));
    const tokens = createWorkerServiceTokens({ mintTokens }, PROOF);

    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    expect(mintTokens).toHaveBeenCalledWith({ tokens: [WEB] }, expect.any(String));
    expect(dispose).toHaveBeenCalledTimes(1);
  });

  it.each([null, undefined, 'garbage'])(
    'classifies a %s binding answer as malformed, never a raw TypeError',
    async answer => {
      const mintTokens = vi.fn(async () => answer as unknown as MintResult);
      const tokens = createWorkerServiceTokens({ mintTokens }, PROOF);

      const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
      expect(error).toBeInstanceOf(ServiceTokenError);
      expect(error).toMatchObject({ reason: 'unavailable', code: 'malformed_response' });
      expect((error as ServiceTokenError).cause).toMatchObject({
        name: 'StsTransportError',
        code: 'malformed_response',
      });
    }
  );

  it('reuses one client for one binding and keeps separate bindings apart', () => {
    const binding = { mintTokens: vi.fn(async (request: MintRequest) => issued(request)) };
    const first = workerServiceTokensFor(binding, PROOF);
    expect(workerServiceTokensFor(binding, PROOF)).toBe(first);
    expect(workerServiceTokensFor({ mintTokens: binding.mintTokens }, PROOF)).not.toBe(first);
  });

  it('sends a caller proof the contracts verifier accepts', async () => {
    const calls: Array<[MintRequest, string]> = [];
    const mintTokens = vi.fn(async (request: MintRequest, proof: string) => {
      calls.push([request, proof]);
      return issued(request);
    });
    const tokens = createWorkerServiceTokens(
      { mintTokens },
      {
        brokerProof: brokerProofFromEnv(
          { STS_BROKER_CALLER_HMAC_KEY: BROKER_KEY },
          'o11y',
          'production'
        ),
      }
    );

    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toEqual({ tokens: [WEB] });
    await expect(
      verifyBrokerCallerProof(BROKER_KEY, 'mintTokens', 'production', 'o11y', calls[0][1])
    ).resolves.toBe(true);
  });

  it('throws at construction on a malformed broker key', () => {
    const mintTokens = vi.fn(async (request: MintRequest) => issued(request));
    expect(() =>
      brokerProofFromEnv({ STS_BROKER_CALLER_HMAC_KEY: 'short' }, 'o11y', 'production')
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is malformed/);
    expect(() =>
      createWorkerServiceTokens(
        { mintTokens },
        { brokerProof: { key: 'short', caller: 'o11y', environment: 'production' } }
      )
    ).toThrow(/STS_BROKER_CALLER_HMAC_KEY is malformed/);
    expect(mintTokens).not.toHaveBeenCalled();
  });
});

describe('createHttpServiceTokens', () => {
  it('posts the mint request with the identity token to /v1/token', async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    // The client posts a string URL and a JSON string body.
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ?? {} });
      const request = JSON.parse(init?.body as string) as MintRequest;
      return Response.json(issued(request), { status: 200 });
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test/',
      getIdentityToken: async () => 'identity-token',
      fetch: fetchFn as typeof fetch,
    });

    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://sts.test/v1/token');
    expect(calls[0].init.method).toBe('POST');
    expect(new Headers(calls[0].init.headers).get('authorization')).toBe('Bearer identity-token');
    expect(JSON.parse(calls[0].init.body as string)).toEqual({ tokens: [WEB] });
  });

  it('reports the already-parsed mint result to the observer, without cloning the response', async () => {
    const onMintResult = vi.fn();
    let minted: MintResult | undefined;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const request = JSON.parse(init?.body as string) as MintRequest;
      minted = issued(request);
      const response = Response.json(minted, { status: 200 });
      // The old counting path cloned the body to count the mint; the observer must not need to.
      Object.defineProperty(response, 'clone', {
        value: () => {
          throw new Error('clone must not be called');
        },
      });
      return response;
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => 'identity-token',
      fetch: fetchFn as typeof fetch,
      onMintResult,
    });

    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    expect(onMintResult).toHaveBeenCalledTimes(1);
    expect(onMintResult).toHaveBeenCalledWith({
      request: { tokens: [WEB] },
      result: minted,
      httpStatus: 200,
      issued: true,
    });
  });

  it('reports a 200 denial and a failed request to the observer as not issued', async () => {
    const denied = vi.fn();
    const deniedTokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => 'identity-token',
      fetch: (async (_url: string, init?: RequestInit) =>
        Response.json({
          status: 'ok',
          tokens: (JSON.parse(init?.body as string) as MintRequest).tokens.map(token => ({
            ...token,
            status: 'denied',
            reason: 'scope_not_allowed',
          })),
        })) as typeof fetch,
      onMintResult: denied,
    });
    await settle(deniedTokens.get(WEB).catch((caught: unknown) => caught));
    expect(denied).toHaveBeenCalledTimes(1);
    expect(denied.mock.calls[0]?.[0]).toMatchObject({ issued: false, httpStatus: 200 });
    expect(denied.mock.calls[0]?.[0]).toMatchObject({ result: { status: 'ok' } });

    const failed = vi.fn();
    const failedTokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => 'identity-token',
      fetch: (async () => {
        throw new Error('STS unreachable');
      }) as typeof fetch,
      onMintResult: failed,
    });
    await settle(failedTokens.get(WEB).catch((caught: unknown) => caught));
    expect(failed).toHaveBeenCalledTimes(1);
    expect(failed.mock.calls[0]?.[0]).toMatchObject({ issued: false });
    expect(failed.mock.calls[0]?.[0]).toHaveProperty('error');
  });

  it('keeps minting when the mint observer throws', async () => {
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => 'identity-token',
      fetch: (async (_url: string, init?: RequestInit) =>
        Response.json(issued(JSON.parse(init?.body as string) as MintRequest))) as typeof fetch,
      onMintResult: () => {
        throw new Error('observer broke');
      },
    });
    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
  });

  it('clears the mint request timeout once the fetch and its body settle', async () => {
    let signal: AbortSignal | undefined;
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => 'identity-token',
      fetch: (async (_url: string, init?: RequestInit) => {
        signal = init?.signal ?? undefined;
        return Response.json(issued(JSON.parse(init?.body as string) as MintRequest));
      }) as typeof fetch,
    });

    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    expect(signal).toBeInstanceOf(AbortSignal);
    // Past the 10 s request timeout: a cleared timer never aborts the settled request's signal.
    // The body read completed before `get` resolved, so this also proves it cleared after the body.
    await vi.advanceTimersByTimeAsync(11_000);
    expect(signal?.aborted).toBe(false);
  });

  it('maps a 401 identity_rejected to a denial', async () => {
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: () => 'identity-token',
      fetch: (async () =>
        Response.json({ status: 'identity_rejected' }, { status: 401 })) as typeof fetch,
    });
    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'denied', deniedReason: 'identity_rejected' });
  });

  it('drops every held scope as soon as a contract-validated identity_rejected lands', async () => {
    let identities = 0;
    const getIdentityToken = Object.assign(async () => `identity-${++identities}`, {
      invalidate: async () => {
        const dropped = Promise.withResolvers<void>();
        setTimeout(dropped.resolve, 5_000);
        await dropped.promise;
        return true;
      },
    });
    let calls = 0;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 3) return Response.json({ status: 'identity_rejected' }, { status: 401 });
      return Response.json(issued(JSON.parse(init?.body as string) as MintRequest));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn as typeof fetch,
    });
    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    // INGEST mints 100 s later, so its token is still fresh when WEB renews at 245 s.
    await vi.advanceTimersByTimeAsync(100_000);
    expect(await settle(tokens.get(INGEST))).toBe('header.payload.signature');
    await vi.advanceTimersByTimeAsync(145_000);

    const renewal = tokens.get(WEB);
    // The refusal has landed and invalidation is still running: no scope serves a token
    // the rejected identity minted, not even while the retry is in flight.
    await vi.advanceTimersByTimeAsync(50);
    expect(calls).toBe(3);
    expect(tokens.getHeld(INGEST).status).not.toBe('token');

    await vi.advanceTimersByTimeAsync(5_000);
    expect(await renewal).toBe('header.payload.signature');
  });

  it('never follows a redirect: the mint is manual and a 3xx is unavailable', async () => {
    const redirects: (RequestRedirect | undefined)[] = [];
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: () => 'identity-token',
      fetch: (async (_url: string, init?: RequestInit) => {
        redirects.push(init?.redirect);
        // A followed redirect would carry the identity token to the target and answer its body.
        return init?.redirect === 'manual'
          ? new Response(null, { status: 302, headers: { location: 'https://elsewhere.test/' } })
          : Response.json(issued(JSON.parse(init?.body as string) as MintRequest));
      }) as typeof fetch,
    });
    expect(await settle(tokens.get(WEB).catch((caught: unknown) => caught))).toMatchObject({
      reason: 'unavailable',
    });
    expect(redirects).toEqual(['manual']);
  });

  it('treats a failing identity provider and a status that disagrees with the body as unavailable', async () => {
    const failing = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: async () => {
        throw new Error('no Vercel token for the STS audience: no token before the deadline');
      },
      fetch: (async () => {
        throw new Error('not called');
      }) as typeof fetch,
    });
    expect(await settle(failing.get(WEB).catch((caught: unknown) => caught))).toMatchObject({
      reason: 'unavailable',
    });

    const mismatched = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken: () => 'identity-token',
      fetch: (async (_url: string, init?: RequestInit) =>
        Response.json(issued(JSON.parse(init?.body as string) as MintRequest), {
          status: 503,
        })) as typeof fetch,
    });
    expect(await settle(mismatched.get(WEB).catch((caught: unknown) => caught))).toMatchObject({
      reason: 'unavailable',
    });
  });

  it('ends both tries of a refused attempt before the client stops waiting', async () => {
    // STS refuses the first identity token after 9 s; the fresh one would take 20 s more, then
    // a mint: about 40 s in all without one deadline for both tries.
    let identities = 0;
    const getIdentityToken = Object.assign(
      async () => {
        identities += 1;
        if (identities > 1) {
          const fresh = Promise.withResolvers<void>();
          setTimeout(fresh.resolve, 20_000);
          await fresh.promise;
        }
        return `identity-${identities}`;
      },
      { invalidate: async () => true }
    );
    const fetchFn = vi.fn(async () => {
      const answered = Promise.withResolvers<void>();
      setTimeout(answered.resolve, 9_000);
      await answered.promise;
      return Response.json({ status: 'identity_rejected' }, { status: 401 });
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn as typeof fetch,
    });

    let settled: unknown = null;
    void tokens.get(WEB).catch((caught: unknown) => {
      settled = caught;
    });
    await vi.advanceTimersByTimeAsync(HTTP_ATTEMPT_TIMEOUT_MS - 1);
    expect(settled).toBeInstanceOf(ServiceTokenError);
    expect(settled).toMatchObject({
      reason: 'unavailable',
      cause: expect.any(PendingIdentityDenialError),
    });
    expect(identities).toBe(2);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('keeps the refusal pending when the identity source cannot invalidate before the deadline', async () => {
    const invalidate = vi.fn(() => Promise.withResolvers<boolean>().promise);
    const getIdentityToken = Object.assign(async () => 'identity-token', { invalidate });
    const fetchFn = vi.fn(async () =>
      Response.json({ status: 'identity_rejected' }, { status: 401 })
    );
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn as typeof fetch,
    });

    let settled: unknown = null;
    void tokens.get(WEB).catch((caught: unknown) => {
      settled = caught;
    });
    await vi.advanceTimersByTimeAsync(HTTP_ATTEMPT_TIMEOUT_MS - 1);
    // The source may still drop the refused token, so the refusal is never cached as a denial.
    expect(settled).toBeInstanceOf(ServiceTokenError);
    expect(settled).toMatchObject({
      reason: 'unavailable',
      cause: expect.any(PendingIdentityDenialError),
    });
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
  });

  it('a refused attempt whose fresh identity token fits the deadline still mints', async () => {
    let identities = 0;
    const getIdentityToken = Object.assign(
      async () => {
        identities += 1;
        if (identities > 1) {
          const fresh = Promise.withResolvers<void>();
          setTimeout(fresh.resolve, 10_000);
          await fresh.promise;
        }
        return `identity-${identities}`;
      },
      { invalidate: async () => true }
    );
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const answered = Promise.withResolvers<void>();
      setTimeout(answered.resolve, 9_000);
      await answered.promise;
      return new Headers(init?.headers).get('authorization') === 'Bearer identity-1'
        ? Response.json({ status: 'identity_rejected' }, { status: 401 })
        : Response.json(issued(JSON.parse(init?.body as string) as MintRequest));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn as typeof fetch,
    });
    expect(await settle(tokens.get(WEB), HTTP_ATTEMPT_TIMEOUT_MS - 1)).toBe(
      'header.payload.signature'
    );
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a transport failure on the retry after a dropped identity is a pending denial, not an outage', async () => {
    let identities = 0;
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(async () => `identity-${++identities}`, { invalidate });
    const fetchFn = vi.fn(async () => {
      if (identities <= 1) return Response.json({ status: 'identity_rejected' }, { status: 401 });
      throw new Error('STS unreachable');
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn as typeof fetch,
    });
    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      cause: expect.any(PendingIdentityDenialError),
    });
    expect(fetchFn).toHaveBeenCalledTimes(2);
  });

  it('a valid 503 on the retry after a dropped identity drops the held token for its retry delay', async () => {
    let identities = 0;
    const invalidate = vi.fn(async () => true);
    const getIdentityToken = Object.assign(async () => `identity-${++identities}`, { invalidate });
    let calls = 0;
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      calls += 1;
      if (calls === 2) return Response.json({ status: 'identity_rejected' }, { status: 401 });
      if (calls === 3) {
        return Response.json({ status: 'unavailable', retryAfterSeconds: 30 }, { status: 503 });
      }
      return Response.json(issued(JSON.parse(init?.body as string) as MintRequest));
    });
    const tokens = createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn as typeof fetch,
    });
    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    // Past renewal (240 s) but inside the held token's usable window (270 s): an ordinary
    // 503 would keep serving it, the pending denial must drop it for the 503's own delay.
    await vi.advanceTimersByTimeAsync(241_000);
    await settle(tokens.get(WEB).catch(() => undefined));
    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', retryAfterSeconds: 30 });
    expect(fetchFn).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(31_000);
    expect(await settle(tokens.get(WEB))).toBe('header.payload.signature');
    expect(fetchFn).toHaveBeenCalledTimes(4);
  });
});

describe('failure codes', () => {
  function http(fetchFn: typeof fetch, getIdentityToken: () => string | Promise<string>) {
    return createHttpServiceTokens({
      stsUrl: 'https://sts.test',
      getIdentityToken,
      fetch: fetchFn,
    });
  }

  it('times out without posting when the initial identity arrives past the mint identity reserve', async () => {
    const token = Promise.withResolvers<string>();
    const getIdentityToken = vi.fn(() => token.promise);
    const fetchFn = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(Response.json(issued({ tokens: [WEB] })));
    const tokens = http(fetchFn, getIdentityToken);

    const reading = tokens.get(WEB).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS);
    expect(getIdentityToken).toHaveBeenCalledOnce();
    // Advance past the 5-second mint reserve (24.5s) while staying before the 29.5s overall deadline,
    // without firing the timer racing the identity promise.
    vi.setSystemTime(Date.now() + HTTP_ATTEMPT_TIMEOUT_MS - 3_000);
    token.resolve('late-token');

    expect(await reading).toMatchObject({
      reason: 'unavailable',
      code: 'timeout',
      cause: {
        name: 'StsTransportError',
        code: 'timeout',
        message: 'the STS identity token was not ready in time for a mint',
      },
    });
    expect(fetchFn).not.toHaveBeenCalled();
  });

  it.each(['stalls', 'rejects'])(
    'reports the redirect promptly when cancelling its body %s',
    async outcome => {
      const cleanup = Promise.withResolvers<void>();
      const cancel = vi.fn(() =>
        outcome === 'stalls' ? cleanup.promise : Promise.reject(new Error('cancel failed'))
      );
      const tokens = http(
        () => Promise.resolve(new Response(new ReadableStream({ cancel }), { status: 302 })),
        () => 'identity-token'
      );
      const reading = tokens.get(WEB).catch((caught: unknown) => caught);

      try {
        await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 5);
        // Only report an error that settled without waiting for cancellation or the deadline.
        expect(await Promise.race([reading, Promise.resolve(undefined)])).toMatchObject({
          reason: 'unavailable',
          code: 'malformed_response',
          cause: {
            name: 'StsTransportError',
            status: 302,
            message: 'STS answered a redirect (302)',
          },
        });
        expect(cancel).toHaveBeenCalledOnce();
      } finally {
        cleanup.resolve();
      }
    }
  );

  it('classifies an attempt that never answers as a timeout', async () => {
    const tokens = http(
      (() => new Promise<Response>(() => {})) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(
      tokens.get(WEB).catch((caught: unknown) => caught),
      HTTP_ATTEMPT_TIMEOUT_MS + MINT_BATCH_WINDOW_MS + 100
    );
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'timeout' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'timeout',
    });
  });

  it('classifies an unavailable answer as the upstream and keeps its retry delay', async () => {
    const tokens = http(
      (async () =>
        Response.json(
          { status: 'unavailable', retryAfterSeconds: 5 },
          { status: 503, headers: { 'Retry-After': '5' } }
        )) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({
      reason: 'unavailable',
      retryAfterSeconds: 5,
      code: 'upstream_unavailable',
    });
    expect((error as ServiceTokenError).cause).toBeInstanceOf(StsTransportError);
    expect((error as ServiceTokenError).cause).toMatchObject({
      code: 'upstream_unavailable',
      status: 503,
      retryAfterSeconds: 5,
    });
  });

  it('classifies a mint answer whose body the deadline aborts as a timeout', async () => {
    let signal: AbortSignal | undefined;
    const tokens = http(
      async (_url, init) => {
        signal = init?.signal ?? undefined;
        if (signal === undefined) throw new Error('the request carried no signal');
        return stalledResponse(signal);
      },
      () => 'identity-token'
    );

    const reading = tokens.get(WEB).catch((caught: unknown) => caught);
    await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
    expect(signal).toBeInstanceOf(AbortSignal);
    expect(signal?.aborted).toBe(false);
    const error = await settle(reading, HTTP_ATTEMPT_TIMEOUT_MS);
    expect(signal?.aborted).toBe(true);

    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'timeout' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'timeout',
      status: 200,
    });
  });

  it('classifies a mint answer whose body fails in transit as the upstream, not as malformed', async () => {
    const tokens = http(
      (async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.error(new TypeError('terminated'));
            },
          }),
          { status: 200 }
        )) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'upstream_unavailable',
      status: 200,
    });
  });

  it('classifies a 200 mint body that is not JSON as malformed', async () => {
    const tokens = http(
      (async () => new Response('upstream proxy error', { status: 200 })) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'malformed_response' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'malformed_response',
      status: 200,
    });
  });

  it('classifies a 5xx whose body breaks the contract as the upstream, not as malformed', async () => {
    const tokens = http(
      (async () =>
        new Response('upstream proxy error', {
          status: 503,
          headers: { 'Retry-After': '30' },
        })) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toMatchObject({ reason: 'unavailable', code: 'upstream_unavailable' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'upstream_unavailable',
      status: 503,
      retryAfterSeconds: 30,
    });
  });

  it('classifies a 408 answer whose body breaks the contract as a timeout', async () => {
    const tokens = http(
      (async () =>
        new Response('upstream proxy error', {
          status: 408,
        })) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toBeInstanceOf(ServiceTokenError);
    expect(error).toMatchObject({ reason: 'unavailable', code: 'timeout' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'timeout',
      status: 408,
    });
  });

  it('classifies a contract-less answer as malformed', async () => {
    const tokens = http(
      (async () => Response.json({ status: 'ok' })) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toMatchObject({ reason: 'unavailable', code: 'malformed_response' });
    expect((error as ServiceTokenError).cause).toMatchObject({
      name: 'StsTransportError',
      code: 'malformed_response',
      status: 200,
    });
  });

  it('classifies a denial as denied', async () => {
    const tokens = http(
      (async () => Response.json({ status: 'identity_rejected' }, { status: 401 })) as typeof fetch,
      () => 'identity-token'
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toMatchObject({
      reason: 'denied',
      deniedReason: 'identity_rejected',
      code: 'denied',
    });
  });

  it('classifies an empty identity token as a configuration failure', async () => {
    const tokens = http(
      (async () => {
        throw new Error('not called');
      }) as typeof fetch,
      () => ''
    );

    const error = await settle(tokens.get(WEB).catch((caught: unknown) => caught));
    expect(error).toMatchObject({ reason: 'unavailable', code: 'configuration' });
  });

  it('classifies a request the client cannot build as a configuration failure', async () => {
    const tokens = http(
      (async () => {
        throw new Error('not called');
      }) as typeof fetch,
      () => 'identity-token'
    );

    const error = await tokens
      .get({ audience: 'web', scope: 'not a scope' })
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      reason: 'denied',
      deniedReason: 'invalid_request',
      code: 'configuration',
    });
  });
});

describe('token-signer deadline contract', () => {
  it('derives HTTP_ATTEMPT_TIMEOUT_MS from the shared Vercel deadline', async () => {
    vi.resetModules();
    vi.doMock('../src/vercel/shared-token', async importOriginal => {
      const actual = await importOriginal<{ DEFAULT_SETTINGS: Record<string, unknown> }>();
      return { ...actual, DEFAULT_SETTINGS: { ...actual.DEFAULT_SETTINGS, deadlineMs: 13_000 } };
    });
    try {
      const contracts = await vi.importActual<typeof StsContracts>('@kilocode/sts-contracts');
      const http = await import('../src/http');
      expect(http.HTTP_ATTEMPT_TIMEOUT_MS).toBe(
        13_000 + contracts.TOKEN_SIGNER_DEADLINE_MS + 5_000
      );
    } finally {
      vi.doUnmock('../src/vercel/shared-token');
      vi.resetModules();
    }
  });

  it('derives HTTP and Worker timeouts and the mint reserve from TOKEN_SIGNER_DEADLINE_MS', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/sts-contracts', async importOriginal => {
      const actual = await importOriginal<typeof StsContracts>();
      return { ...actual, TOKEN_SIGNER_DEADLINE_MS: 7_000 };
    });
    try {
      const http = await import('../src/http');
      const worker = await import('../src/worker');
      expect(http.HTTP_ATTEMPT_TIMEOUT_MS).toBe(20_000 + 7_000 + 5_000);
      expect(worker.WORKER_ATTEMPT_TIMEOUT_MS).toBe(7_000 + 5_000);

      let signal: AbortSignal | undefined;
      const tokens = http.createHttpServiceTokens({
        stsUrl: 'https://sts.test',
        getIdentityToken: () => 'identity-token',
        fetch: (async (_url, init) => {
          signal = init?.signal ?? undefined;
          if (signal === undefined) throw new Error('the request carried no signal');
          return stalledResponse(signal);
        }) as typeof fetch,
      });
      const reading = tokens.get(WEB).catch((caught: unknown) => caught);
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      expect(signal).toBeInstanceOf(AbortSignal);
      // The request timeout is the 7 s deadline plus 5 s of transit, not a fixed 10 s.
      await vi.advanceTimersByTimeAsync(11_000);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1_001);
      expect(signal?.aborted).toBe(true);
      expect(await reading).toBeInstanceOf(ServiceTokenError);

      // The mint reserve is also derived: with a pending identity token the attempt gives up
      // 7 s before its deadline (24.5 s in), not at the old hardcoded 5 s reserve (26.5 s in).
      const pendingToken = Promise.withResolvers<string>();
      const getIdentityToken = vi.fn(() => pendingToken.promise);
      const fetchFn = vi.fn<typeof fetch>();
      const identityTokens = http.createHttpServiceTokens({
        stsUrl: 'https://sts.test',
        getIdentityToken,
        fetch: fetchFn,
      });
      let identityError: unknown = null;
      void identityTokens.get(WEB).catch((caught: unknown) => {
        identityError = caught;
      });
      await vi.advanceTimersByTimeAsync(MINT_BATCH_WINDOW_MS + 1);
      expect(getIdentityToken).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(24_498);
      expect(identityError).toBeNull();
      await vi.advanceTimersByTimeAsync(2);
      expect(identityError).toMatchObject({
        reason: 'unavailable',
        code: 'timeout',
        cause: {
          name: 'StsTransportError',
          code: 'timeout',
          message: 'the STS identity token was not ready in time for a mint',
        },
      });
      expect(fetchFn).not.toHaveBeenCalled();
    } finally {
      vi.doUnmock('@kilocode/sts-contracts');
      vi.resetModules();
    }
  });
});
