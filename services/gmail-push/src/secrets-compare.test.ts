import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  createSecretsComparison,
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
  type AcceptedKey,
  type SecretsCompareEnv,
} from './secrets-compare';

const SELECTED = 'selected-internal-value';
const OTHER = 'other-internal-value';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'cloudflare-gmail-push',
    environment: 'production' as const,
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

/** A fresh binding per call: the client keeps one bundle per binding for the isolate. */
function fixture(
  overrides: {
    store?: string;
    bundle?: BundleBinding['getBundle'];
    env?: Partial<SecretsCompareEnv>;
  } = {}
) {
  const storeGet = vi.fn(async () => overrides.store ?? SELECTED);
  const getBundle = vi.fn<BundleBinding['getBundle']>(
    overrides.bundle ?? (async () => okBundle({ INTERNAL_API_SECRET: SELECTED }))
  );
  const env: SecretsCompareEnv = {
    INTERNAL_API_SECRET: { get: storeGet },
    STS: { getBundle },
    SECRETS_SOURCE: 'secrets-store',
    SECRETS_COMPARE_ENABLED: 'true',
    ...overrides.env,
  };
  const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
  const lifetime = vi.fn(() => ({ waitUntil }));
  const settled = () => Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
  return { env, storeGet, getBundle, waitUntil, lifetime, settled };
}

function accepted(route: AcceptedKey['route'] = 'queue'): AcceptedKey {
  return { route, selected: SELECTED };
}

function line(fields: { route?: AcceptedKey['route']; source?: string; result: string }) {
  return [
    SECRETS_COMPARE_EVENT,
    {
      route: fields.route ?? 'queue',
      secret: 'INTERNAL_API_SECRET',
      source: fields.source ?? 'secrets-store',
      result: fields.result,
    },
  ];
}

function captureLogs() {
  return vi.spyOn(console, 'log').mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('gmail-push secrets comparison', () => {
  it.each([
    { SECRETS_COMPARE_ENABLED: undefined },
    { SECRETS_COMPARE_ENABLED: 'false' },
    { SECRETS_COMPARE_ENABLED: 'TRUE' },
    { SECRETS_COMPARE_ENABLED: 'on' },
  ])('reads nothing, the execution context included, when %o', async flag => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const off = fixture({ env: flag });

    comparison.accepted(off.env, off.lifetime, accepted());

    expect(off.lifetime).not.toHaveBeenCalled();
    expect(off.waitUntil).not.toHaveBeenCalled();
    expect(off.storeGet).not.toHaveBeenCalled();
    expect(off.getBundle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    // A disabled call leaves the isolate's hook armed.
    const on = fixture();
    comparison.accepted(on.env, on.lifetime, accepted());
    await on.settled();
    expect(log).toHaveBeenCalledOnce();
  });

  it('compares the accepted value with the STS copy once per isolate (legacy source)', async () => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const f = fixture();

    comparison.accepted(f.env, f.lifetime, accepted('queue'));
    comparison.accepted(f.env, f.lifetime, accepted('push'));
    comparison.accepted(f.env, f.lifetime, accepted('queue'));
    await f.settled();

    expect(f.waitUntil).toHaveBeenCalledOnce();
    // The value the accepted call sent is reused; the legacy binding is not read again.
    expect(f.storeGet).not.toHaveBeenCalled();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([line({ route: 'queue', result: 'match' })]);
  });

  it('reports a mismatch with fixed fields only', async () => {
    const log = captureLogs();
    const f = fixture({ bundle: async () => okBundle({ INTERNAL_API_SECRET: OTHER }) });

    createSecretsComparison().accepted(f.env, f.lifetime, accepted('push'));
    await f.settled();

    expect(log.mock.calls).toEqual([line({ route: 'push', result: 'mismatch' })]);
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(SELECTED);
    expect(logged).not.toContain(OTHER);
  });

  it('compares a value differing only in whitespace as a mismatch', async () => {
    const log = captureLogs();
    const f = fixture({ bundle: async () => okBundle({ INTERNAL_API_SECRET: `${SELECTED}\n` }) });

    createSecretsComparison().accepted(f.env, f.lifetime, accepted());
    await f.settled();

    expect(log.mock.calls).toEqual([line({ result: 'mismatch' })]);
  });

  it('compares the STS-served value with the legacy binding under the sts source', async () => {
    const log = captureLogs();
    const f = fixture({ store: OTHER, env: { SECRETS_SOURCE: 'sts' } });

    createSecretsComparison().accepted(f.env, f.lifetime, accepted());
    await f.settled();

    expect(f.storeGet).toHaveBeenCalledOnce();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([line({ source: 'sts', result: 'mismatch' })]);
  });

  it.each([
    ['the bundle lacks the name', { bundle: async () => okBundle({}, ['INTERNAL_API_SECRET']) }],
    [
      'the bundle holds an empty value',
      { bundle: async () => okBundle({ INTERNAL_API_SECRET: '' }) },
    ],
    ['the STS binding is absent', { env: { STS: undefined } }],
  ] as const)('reports unproven when %s', async (_case, overrides) => {
    const log = captureLogs();
    const f = fixture(overrides);

    createSecretsComparison().accepted(f.env, f.lifetime, accepted());
    await f.settled();

    expect(log.mock.calls).toEqual([line({ result: 'unproven' })]);
  });

  it('reports unproven when the legacy binding read fails under the sts source', async () => {
    const log = captureLogs();
    const f = fixture({ env: { SECRETS_SOURCE: 'sts', INTERNAL_API_SECRET: undefined } });

    createSecretsComparison().accepted(f.env, f.lifetime, accepted());
    await f.settled();

    expect(log.mock.calls).toEqual([line({ source: 'sts', result: 'unproven' })]);
  });

  // The secrets client retries a cold bundle inside its 25 s first-load window, so a failing or
  // silent broker settles only at the comparison deadline. Only the comparison's own promise is
  // awaited: the client hands a still-pending broker call to `waitUntil` for its keep-alive.
  it.each([
    [
      'fails',
      async () => {
        throw new Error(`broker failed near ${OTHER}`);
      },
    ],
    ['never answers', () => new Promise<never>(() => {})],
  ] as const)('reports unproven when the broker %s until the deadline', async (_case, bundle) => {
    vi.useFakeTimers();
    const log = captureLogs();
    const f = fixture({ bundle });

    createSecretsComparison().accepted(f.env, f.lifetime, accepted());
    const comparison = f.waitUntil.mock.calls[0]?.[0];
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await comparison;

    expect(log.mock.calls).toEqual([line({ result: 'unproven' })]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(OTHER);
  });

  it.each([
    [
      'missing',
      (): SecretsExecutionContext | undefined => {
        return undefined;
      },
    ],
    [
      'unreadable',
      (): SecretsExecutionContext | undefined => {
        throw new Error('This context has no ExecutionContext');
      },
    ],
  ] as const)('skips a call whose execution context is %s and stays armed', async (_case, ctx) => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const f = fixture();

    comparison.accepted(f.env, ctx, accepted());
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    comparison.accepted(f.env, f.lifetime, accepted());
    await f.settled();
    expect(f.waitUntil).toHaveBeenCalledOnce();
  });

  it('starts no read and stays armed when waitUntil refuses the registration', async () => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const f = fixture();
    const refusing = vi.fn(() => ({
      waitUntil: () => {
        throw new Error('waitUntil is not available');
      },
    }));

    vi.useFakeTimers();
    expect(() => comparison.accepted(f.env, refusing, accepted())).not.toThrow();
    // Flush queued work so any read the call might have started reaches the broker first.
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(refusing).toHaveBeenCalledOnce();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.storeGet).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    // The latch is unspent: the next accepted key with a working context compares.
    comparison.accepted(f.env, f.lifetime, accepted());
    await f.settled();
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual([line({ result: 'match' })]);
  });

  it('starts nothing under an unrecognised source', () => {
    const log = captureLogs();
    const f = fixture({ env: { SECRETS_SOURCE: 'infisical' } });

    createSecretsComparison().accepted(f.env, f.lifetime, accepted());

    expect(f.waitUntil).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.storeGet).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
