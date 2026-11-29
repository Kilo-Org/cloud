import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  createSecretsComparison,
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
  type SecretsCompareEnv,
} from './secrets-compare';

const NAME = 'BACKEND_AUTH_TOKEN';
const VALUE = 'fixture-backend-token';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'kilo-code-review-worker',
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

function fixture(
  overrides: {
    store?: () => Promise<string>;
    bundle?: BundleBinding['getBundle'];
    env?: Partial<SecretsCompareEnv>;
  } = {}
) {
  const get = vi.fn(overrides.store ?? (async () => VALUE));
  const getBundle = vi.fn<BundleBinding['getBundle']>(
    overrides.bundle ?? (async () => okBundle({ [NAME]: VALUE }))
  );
  const env: SecretsCompareEnv = {
    BACKEND_AUTH_TOKEN: { get },
    STS: { getBundle },
    SECRETS_SOURCE: 'secrets-store',
    SECRETS_COMPARE_ENABLED: 'true',
    ...overrides.env,
  };
  const waitUntil = vi.fn<(promise: Promise<unknown>) => void>();
  const lifetime = vi.fn(() => ({ waitUntil }));
  const settled = () => Promise.all(waitUntil.mock.calls.map(([promise]) => promise));
  return { env, get, getBundle, waitUntil, lifetime, settled };
}

type Result = 'match' | 'mismatch' | 'unproven';

function lines(result: Result, source = 'secrets-store') {
  return [[SECRETS_COMPARE_EVENT, { route: 'review', secret: NAME, source, result }]];
}

function captureLogs() {
  return vi.spyOn(console, 'log').mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('code review worker secret source comparison', () => {
  it.each([
    { SECRETS_COMPARE_ENABLED: undefined },
    { SECRETS_COMPARE_ENABLED: 'false' },
    { SECRETS_COMPARE_ENABLED: 'TRUE' },
    { SECRETS_COMPARE_ENABLED: '' },
  ])('reads nothing, the execution context included, when %o', async flag => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const off = fixture({ env: flag });
    const untouchable = vi.fn(() => {
      throw new Error('the execution context must not be read');
    });

    comparison.admitted(off.env, untouchable);

    expect(untouchable).not.toHaveBeenCalled();
    expect(off.get).not.toHaveBeenCalled();
    expect(off.getBundle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    // A disabled call leaves the isolate's hook armed.
    const on = fixture();
    comparison.admitted(on.env, on.lifetime);
    await on.settled();
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it('compares once per isolate from one bundle fetch', async () => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const f = fixture();
    f.waitUntil.mockImplementation(() => {
      expect(f.get).not.toHaveBeenCalled();
      expect(f.getBundle).not.toHaveBeenCalled();
    });

    comparison.admitted(f.env, f.lifetime);
    comparison.admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.lifetime).toHaveBeenCalledOnce();
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(f.get).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it.each([
    ['equal', VALUE, VALUE, 'match'],
    ['same-length difference', 'fixture-backend-tokeN', VALUE, 'mismatch'],
    ['different length', 'fixture-backend-token-longer', VALUE, 'mismatch'],
    ['empty legacy value', '', VALUE, 'unproven'],
    ['empty bundle value', VALUE, '', 'unproven'],
  ] as const)('reports %s', async (_case, stored, bundled, result) => {
    const log = captureLogs();
    const f = fixture({
      store: async () => stored,
      bundle: async () => okBundle({ [NAME]: bundled }),
    });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines(result));
  });

  it('reports unproven when the bundle does not grant the name', async () => {
    const log = captureLogs();
    const f = fixture({ bundle: async () => okBundle({}, [NAME]) });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.get).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('unproven'));
  });

  it('reports unproven without logging a binding error', async () => {
    const log = captureLogs();
    const f = fixture({ store: async () => Promise.reject(new Error('fixture-value')) });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines('unproven'));
  });

  it('reads neither source without the STS binding', async () => {
    const log = captureLogs();
    const f = fixture({ env: { STS: undefined } });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.get).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual(lines('unproven'));
  });

  it('reports the serving source label and still compares both copies under sts', async () => {
    const log = captureLogs();
    const f = fixture({ env: { SECRETS_SOURCE: 'sts' } });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.get).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('match', 'sts'));
  });

  it('stays armed and reads nothing when waitUntil refuses the work', async () => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const f = fixture();
    f.waitUntil.mockImplementation(() => {
      throw new Error('refused');
    });

    comparison.admitted(f.env, f.lifetime);
    expect(f.get).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    f.waitUntil.mockReset();
    comparison.admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.lifetime).toHaveBeenCalledTimes(2);
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it('reports unproven at the deadline without waiting for a stalled read', async () => {
    vi.useFakeTimers();
    const log = captureLogs();
    const f = fixture();
    const stalled = Promise.withResolvers<string>();
    f.get.mockReturnValue(stalled.promise);

    createSecretsComparison().admitted(f.env, f.lifetime);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await f.settled();

    expect(log.mock.calls).toEqual(lines('unproven'));
  });

  it('fails closed on an unrecognised source without reading', async () => {
    const log = captureLogs();
    const f = fixture({ env: { SECRETS_SOURCE: 'infisical' } });

    createSecretsComparison().admitted(f.env, f.lifetime);

    expect(f.lifetime).toHaveBeenCalledOnce();
    expect(f.get).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });
});
