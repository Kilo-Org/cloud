import { afterEach, describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import type { WebClientKeys } from '../../src/bff/client-auth';
import type * as ClientAuthModule from '../../src/bff/client-auth';
import type * as BffStoreModule from '../../src/bff/store';

vi.mock('../../src/bff/client-auth', async importOriginal => {
  const actual = await importOriginal<typeof ClientAuthModule>();
  return { ...actual, webClientKeys: vi.fn(actual.webClientKeys) };
});

vi.mock('../../src/bff/store', async importOriginal => {
  const actual = await importOriginal<typeof BffStoreModule>();
  return { ...actual, webSessionAccess: vi.fn(actual.webSessionAccess) };
});

import { webClientKeys } from '../../src/bff/client-auth';
import { browserSessionWindows } from '../../src/bff/limits';
import { createWebClientDeps, sealKeyFromStatus } from '../../src/bff/deps';
import { webSessionAccess } from '../../src/bff/store';

afterEach(() => {
  vi.clearAllMocks();
});

describe('createWebClientDeps', () => {
  it('shares the isolate windows and clock and forwards its dependencies', async () => {
    const env = {} as Parameters<typeof webClientKeys>[0];
    const config = { personalDomainSsoMode: 'enforce' } as unknown as UtsConfig;
    const ctx = { waitUntil: vi.fn() };
    const ports = {} as Parameters<typeof webSessionAccess>[2];
    const sign = vi.fn();
    const scopes = vi.fn();
    const publish = vi.fn();
    const sealKey = vi.fn(async () => ({ status: 'on' as const, key: new Uint8Array(32) }));
    const sessions = vi.fn();

    const keysAnswer: WebClientKeys = { status: 'unconfigured' };
    vi.mocked(webClientKeys).mockResolvedValueOnce(keysAnswer);
    vi.mocked(webSessionAccess).mockReturnValueOnce(sessions);

    const deps = createWebClientDeps({
      env,
      config,
      connectionString: 'postgres://uts.test/identity',
      ctx,
      ports,
      sign: sign as never,
      scopes: scopes as never,
      publish: publish as never,
      sealKey,
    });

    expect(deps.config).toBe(config);
    expect(deps.windows).toBe(browserSessionWindows);
    expect(deps.now).toBe(Date.now);
    expect(deps.sign).toBe(sign);
    expect(deps.scopes).toBe(scopes);
    expect(deps.publish).toBe(publish);
    expect(deps.sessions).toBe(sessions);
    expect(deps.sealKey).toBe(sealKey);

    await expect(deps.keys()).resolves.toBe(keysAnswer);
    expect(webClientKeys).toHaveBeenCalledWith(env);
    expect(webSessionAccess).toHaveBeenCalledWith('postgres://uts.test/identity', ctx, ports, {
      personalDomainSsoMode: 'enforce',
    });
    await expect(deps.sealKey?.()).resolves.toEqual({
      status: 'on',
      key: expect.any(Uint8Array),
    });
  });
});

describe('sealKeyFromStatus', () => {
  const key = new Uint8Array(32);

  it('returns the seal key whenever a key is supplied', () => {
    expect(sealKeyFromStatus('on', key)).toEqual({ status: 'on', key });
    expect(sealKeyFromStatus('off', key)).toEqual({ status: 'on', key });
    expect(sealKeyFromStatus('unavailable', key)).toEqual({ status: 'on', key });
    expect(sealKeyFromStatus('misconfigured', key)).toEqual({ status: 'on', key });
  });

  it('reports unavailable only when the status says so and no key was supplied', () => {
    expect(sealKeyFromStatus('unavailable', undefined)).toEqual({ status: 'unavailable' });
  });

  it('returns undefined otherwise, including an explicitly undefined key with an on status', () => {
    expect(sealKeyFromStatus('on', undefined)).toBeUndefined();
    expect(sealKeyFromStatus('off', undefined)).toBeUndefined();
    expect(sealKeyFromStatus('misconfigured', undefined)).toBeUndefined();
  });
});
