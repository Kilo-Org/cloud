import { describe, expect, it, vi } from 'vitest';
import { NETWORK_SECRET_LIMITS } from './network-secrets';
import {
  resolvedNetworkSecretSchema,
  substituteNetworkSecrets,
  type NetworkSecretResolution,
  type NetworkSecretSubstitution,
} from './network-secret-substitution';

const makeAlias = (seed: string) => `kcp1.issuer.secret.${seed.repeat(64).slice(0, 64)}`;
const aliasA = makeAlias('a');
const aliasB = makeAlias('b');

const resolution = (key: string, allowedHosts = ['api.example.com']): NetworkSecretResolution => ({
  type: 'network',
  key,
  value: `secret-${key}`,
  allowedHosts,
  locations: ['header'],
});

const deps = (resolve: NetworkSecretSubstitution['resolve']): NetworkSecretSubstitution => ({
  classify: () => 'runtime',
  resolve,
});

describe('resolved network secret schema', () => {
  it.each([
    ['MAX_VALUE_LENGTH', NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH, true],
    ['MAX_VALUE_LENGTH + 1', NETWORK_SECRET_LIMITS.MAX_VALUE_LENGTH + 1, false],
  ])('enforces the shared value limit at %s', (_label, length, expected) => {
    expect(
      resolvedNetworkSecretSchema.safeParse({
        type: 'network',
        key: 'NPM_TOKEN',
        value: 'x'.repeat(length),
        allowedHosts: ['api.example.com'],
        locations: ['header'],
      }).success
    ).toBe(expected);
  });
});

describe('substituteNetworkSecrets resolution concurrency', () => {
  it('dispatches every distinct presented alias before awaiting any resolution', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>(resolve => {
      release = resolve;
    });
    const fallback = setTimeout(release, 0);
    const resolve = vi.fn(async (alias: string) => {
      calls += 1;
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      if (calls === 2) release();
      await gate;
      inFlight -= 1;
      return resolution(alias === aliasA ? 'A' : 'B');
    });

    const result = await substituteNetworkSecrets(
      new Request('https://api.example.com/', {
        headers: { 'x-keys': `${aliasA} ${aliasB}` },
      }),
      deps(resolve)
    );
    clearTimeout(fallback);

    expect(result.type).toBe('rewritten');
    expect(resolve).toHaveBeenCalledTimes(2);
    expect(maxInFlight).toBe(2);
  });

  it('resolves a deduplicated alias once across headers and Basic auth', async () => {
    const resolve = vi.fn(async () => resolution('A'));
    const basic = Buffer.from(`user:${aliasA}`).toString('base64');
    const result = await substituteNetworkSecrets(
      new Request('https://api.example.com/', {
        headers: { 'x-key': aliasA, authorization: `Basic ${basic}` },
      }),
      deps(resolve)
    );

    expect(result.type).toBe('rewritten');
    expect(resolve).toHaveBeenCalledExactlyOnceWith(aliasA);
  });

  it('evaluates settled results in presented order even when resolution settles out of order', async () => {
    const pendingA = new Promise<NetworkSecretResolution>(resolve => {
      setTimeout(() => resolve(resolution('A', ['other.example.com'])), 0);
    });
    const resolve = vi.fn(async (alias: string) => {
      if (alias === aliasA) return pendingA;
      throw new Error('synthetic fault for B');
    });

    const result = await substituteNetworkSecrets(
      new Request('https://api.example.com/', {
        headers: { 'x-keys': `${aliasA} ${aliasB}` },
      }),
      deps(resolve)
    );

    expect(result.type).toBe('denied');
    if (result.type !== 'denied') throw new Error('Expected denial');
    expect(result.response.status).toBe(403);
    expect(await result.response.json()).toMatchObject({
      error: 'network_secret_host_mismatch',
      key: 'A',
    });
  });

  it('settles a synchronous resolver throw as unavailable without rejecting', async () => {
    const resolve = vi.fn(() => {
      throw Object.assign(new Error('synthetic configuration fault'), { retryable: false });
    });

    const result = await substituteNetworkSecrets(
      new Request('https://api.example.com/', { headers: { 'x-key': aliasA } }),
      deps(resolve)
    );

    expect(result.type).toBe('denied');
    if (result.type !== 'denied') throw new Error('Expected denial');
    expect(result.response.status).toBe(503);
    expect(await result.response.json()).toMatchObject({
      error: 'network_secret_unavailable',
      retryable: false,
    });
  });

  it.each([
    ['MAX_SECRETS', NETWORK_SECRET_LIMITS.MAX_SECRETS, 'rewritten'],
    ['MAX_SECRETS + 1', NETWORK_SECRET_LIMITS.MAX_SECRETS + 1, 'denied'],
  ])('enforces the shared alias limit at %s', async (_label, count, expected) => {
    const resolve = vi.fn(async () => resolution('A'));
    const aliases = Array.from({ length: count }, (_, index) =>
      makeAlias(index.toString(16).padStart(64, '0'))
    ).join(' ');

    const result = await substituteNetworkSecrets(
      new Request('https://api.example.com/', { headers: { 'x-keys': aliases } }),
      deps(resolve)
    );

    expect(result.type).toBe(expected);
    if (expected === 'denied') expect(resolve).not.toHaveBeenCalled();
    else expect(resolve).toHaveBeenCalledTimes(count);
  });
});
