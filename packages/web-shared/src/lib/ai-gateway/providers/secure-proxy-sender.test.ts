// Do not import `jest` from '@jest/globals': the SWC transform hoists these `jest.mock` calls only
// with the global `jest`.
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<object>('@kilocode/web-shared/lib/config.server'),
  // Read at each call, so tests can override the expected origin.
  get SECURE_PROXY_EXPECTED_ORIGIN() {
    return mockConfig.expectedOrigin;
  },
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => {
  const actual = jest.requireActual<object>('@kilocode/web-shared/lib/sts-service-tokens');
  return { ...actual, stsServiceToken: jest.fn(), stsServiceTokenWithin: jest.fn() };
});
jest.mock('@vercel/functions', () => ({
  ...jest.requireActual<object>('@vercel/functions'),
  waitUntil: jest.fn(),
}));

import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { ServiceTokenError } from '@kilocode/service-token-client';
import { STS_SECURE_PROXY_FORWARD } from '@kilocode/sts-contracts';
import {
  StsTokenTimeoutError,
  stsServiceToken,
  stsServiceTokenWithin,
} from '@kilocode/web-shared/lib/sts-service-tokens';
import { secureProxyCredential } from './secure-proxy-sender';
import { SECURE_PROXY_COLD_TOKEN_WAIT_MS } from './secure-proxy-sts';

const mockConfig: { expectedOrigin: string | undefined } = {
  expectedOrigin: undefined,
};
const mintedToken = jest.mocked(stsServiceToken);
const mintedWithin = jest.mocked(stsServiceTokenWithin);
const PROXY_URL = 'https://secure-proxy.example.com/api/proxy';
const PROXY_ORIGIN = 'https://secure-proxy.example.com';
const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' } as const;

/** The shared bounded read over the mocked mint: a real timer the fake clock advances. */
async function withinMock(
  environment: string,
  request: { audience: string; scope: string },
  options: { timeoutMs?: number; signal?: AbortSignal } = {}
): Promise<string> {
  const env = environment === 'development' ? 'development' : 'production';
  const mint = mintedToken(env, request);
  if (options.timeoutMs === undefined && options.signal === undefined) return mint;
  // A mint that loses the race keeps running in production; never let it reject unhandled.
  void mint.catch(() => undefined);
  const ended = Promise.withResolvers<never>();
  const timer =
    options.timeoutMs === undefined
      ? undefined
      : setTimeout(() => ended.reject(new StsTokenTimeoutError()), options.timeoutMs);
  const onAbort = () => ended.reject(new StsTokenTimeoutError());
  if (options.signal?.aborted === true) onAbort();
  else options.signal?.addEventListener('abort', onAbort, { once: true });
  try {
    return await Promise.race([mint, ended.promise]);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', onAbort);
  }
}

beforeEach(() => {
  mockConfig.expectedOrigin = PROXY_ORIGIN;
  mintedToken.mockReset();
  mintedWithin.mockReset().mockImplementation(withinMock);
  // As `apps/ai-gateway/next.config.mjs` inlines it; a `kilocode-app` test deletes it.
  process.env.KILO_STS_WORKLOAD = 'ai-gateway';
});

afterEach(() => {
  delete process.env.KILO_STS_WORKLOAD;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('secureProxyCredential', () => {
  it('sends only a held STS token from the deployment STS environment', async () => {
    mintedToken.mockResolvedValue('sts-token');
    await expect(
      secureProxyCredential({ proxyUrl: PROXY_URL, runtime: PRODUCTION })
    ).resolves.toEqual({ kind: 'ready', authorization: 'Bearer sts-token' });
    expect(mintedWithin).toHaveBeenCalledWith(
      'production',
      STS_SECURE_PROXY_FORWARD,
      expect.objectContaining({ timeoutMs: SECURE_PROXY_COLD_TOKEN_WAIT_MS })
    );
    expect(mintedToken).toHaveBeenCalledWith('production', STS_SECURE_PROXY_FORWARD);
  });

  it('refuses the retired staging custom environment without minting', async () => {
    mintedToken.mockResolvedValue('sts-token');
    await expect(
      secureProxyCredential({
        proxyUrl: PROXY_URL,
        runtime: { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' },
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'no_sts_environment' });
    expect(mintedToken).not.toHaveBeenCalled();
  });

  it('lets a cold instance read the token its mint answers in 100 ms', async () => {
    mintedToken.mockImplementation(() => {
      const { promise, resolve } = Promise.withResolvers<string>();
      setTimeout(() => resolve('sts-token'), 100);
      return promise;
    });
    jest.useFakeTimers();
    const pending = secureProxyCredential({
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
    });
    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(100);
    await expect(pending).resolves.toEqual({
      kind: 'ready',
      authorization: 'Bearer sts-token',
    });
  });

  it('waits exactly the 2000 ms bound for a cold mint, then refuses', async () => {
    expect(SECURE_PROXY_COLD_TOKEN_WAIT_MS).toBe(2000);
    const never = Promise.withResolvers<string>();
    mintedToken.mockReturnValue(never.promise);
    jest.useFakeTimers();
    const pending = secureProxyCredential({
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(SECURE_PROXY_COLD_TOKEN_WAIT_MS - 1);
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    await expect(pending).resolves.toEqual({ kind: 'unavailable', reason: 'credential_not_held' });
    expect(mintedToken).toHaveBeenCalledTimes(1);
  });

  it('keeps the in-flight mint alive when the cold wait times out', async () => {
    const mint = Promise.withResolvers<string>();
    mintedToken.mockReturnValue(mint.promise);
    jest.useFakeTimers();
    const pending = secureProxyCredential({
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
    });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(SECURE_PROXY_COLD_TOKEN_WAIT_MS);
    await expect(pending).resolves.toEqual({ kind: 'unavailable', reason: 'credential_not_held' });

    // One read of the client's shared attempt, never a second mint started by the timeout.
    expect(mintedToken).toHaveBeenCalledTimes(1);
    // The attempt keeps running: its late answer is neither lost nor an unhandled rejection.
    mint.resolve('sts-token');
    await mint.promise;
  });

  it('ends the cold wait early when the client aborts', async () => {
    const mint = Promise.withResolvers<string>();
    mintedToken.mockReturnValue(mint.promise);
    const controller = new AbortController();
    jest.useFakeTimers();
    const pending = secureProxyCredential({
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
      signal: controller.signal,
    });
    let settled = false;
    void pending.then(() => {
      settled = true;
    });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(100);
    expect(settled).toBe(false);
    controller.abort();
    await expect(pending).resolves.toEqual({ kind: 'unavailable', reason: 'credential_not_held' });
    mint.resolve('sts-token');
    await mint.promise;
  });

  it('shares one cold mint between concurrent calls and refuses each inside the bound', async () => {
    const mint = Promise.withResolvers<string>();
    mintedToken.mockReturnValue(mint.promise);
    jest.useFakeTimers();
    const first = secureProxyCredential({
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
    });
    const second = secureProxyCredential({
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
    });

    await jest.advanceTimersByTimeAsync(0);
    await jest.advanceTimersByTimeAsync(SECURE_PROXY_COLD_TOKEN_WAIT_MS);
    await expect(Promise.all([first, second])).resolves.toEqual([
      { kind: 'unavailable', reason: 'credential_not_held' },
      { kind: 'unavailable', reason: 'credential_not_held' },
    ]);
    // One read per call of the client's single attempt, and no mint started by the timeout.
    expect(mintedToken).toHaveBeenCalledTimes(2);
    mint.resolve('sts-token');
    await mint.promise;
  });

  it.each([
    ['unset', undefined],
    ['invalid', 'https://secure-proxy.example.com/api/proxy'],
    ['foreign', 'https://other-proxy.example.com'],
  ])('refuses an %s expected origin without minting', async (_name, origin) => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mockConfig.expectedOrigin = origin;
    await expect(
      secureProxyCredential({
        proxyUrl: PROXY_URL,
        runtime: PRODUCTION,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'proxy_origin_mismatch' });
    expect(mintedToken).not.toHaveBeenCalled();
  });

  it('refuses a proxy URL of another origin than the expected one', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      secureProxyCredential({
        proxyUrl: 'https://attacker.example.com/api/proxy',
        runtime: PRODUCTION,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'proxy_origin_mismatch' });
    expect(mintedToken).not.toHaveBeenCalled();
  });

  it('sends nothing outside the ai-gateway build', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    delete process.env.KILO_STS_WORKLOAD;
    const options = {
      proxyUrl: PROXY_URL,
      runtime: PRODUCTION,
    } as const;
    await expect(secureProxyCredential(options)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'not_ai_gateway',
    });
    await expect(secureProxyCredential(options)).resolves.toEqual({
      kind: 'unavailable',
      reason: 'not_ai_gateway',
    });
    expect(mintedToken).not.toHaveBeenCalled();
    // One line per reason and process, never one per request.
    expect(warn.mock.calls).toEqual([
      [
        '[secure-proxy-sender] no credential for the secure proxy forward',
        { reason: 'not_ai_gateway' },
      ],
    ]);
  });

  it('sends nothing on a deployment without an STS environment', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    await expect(
      secureProxyCredential({
        proxyUrl: PROXY_URL,
        runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'staging' },
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'no_sts_environment' });
    expect(mintedToken).not.toHaveBeenCalled();
  });

  it('names a denied token apart from an unavailable one', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    mintedToken.mockImplementation(() =>
      Promise.reject(
        new ServiceTokenError(
          { reason: 'denied', deniedReason: 'scope_not_allowed' },
          STS_SECURE_PROXY_FORWARD
        )
      )
    );
    await expect(
      secureProxyCredential({
        proxyUrl: PROXY_URL,
        runtime: PRODUCTION,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'token_denied' });
    expect(warn).toHaveBeenCalledWith(
      '[secure-proxy-sender] no credential for the secure proxy forward',
      {
        reason: 'token_denied',
        failure: {
          errorName: 'ServiceTokenError',
          code: 'denied',
          reason: 'denied',
          deniedReason: 'scope_not_allowed',
        },
      }
    );
  });

  it('answers token_unavailable when the mint gave no token in time', async () => {
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    mintedToken.mockImplementation(() =>
      Promise.reject(
        new ServiceTokenError(
          { reason: 'unavailable', retryAfterSeconds: 30 },
          STS_SECURE_PROXY_FORWARD
        )
      )
    );
    await expect(
      secureProxyCredential({
        proxyUrl: PROXY_URL,
        runtime: PRODUCTION,
      })
    ).resolves.toEqual({ kind: 'unavailable', reason: 'token_unavailable' });
  });
});
