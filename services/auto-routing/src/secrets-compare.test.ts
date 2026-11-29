import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  createSecretsComparison,
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
  type SecretsCompareEnv,
} from './secrets-compare';

const VALUE = 'stored-secret-value';
const OTHER = 'other-secret-value';
const COMPARED_NAMES = [
  'OPENROUTER_API_KEY',
  'O11Y_CF_AE_API_TOKEN',
  'AUTO_ROUTING_DECISION_SECRET',
] as const;

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'auto-routing',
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

const ALL_VALUE = Object.fromEntries(COMPARED_NAMES.map(name => [name, VALUE]));

/**
 * A fresh binding per call: the client keeps one bundle per binding for the isolate. Every legacy
 * binding shares one store stub, so any name resolves to `storeGet`.
 */
function fixture(
  overrides: {
    store?: () => Promise<string>;
    bundle?: BundleBinding['getBundle'];
    env?: Partial<SecretsCompareEnv>;
  } = {}
) {
  const storeGet = vi.fn(overrides.store ?? (async () => VALUE));
  const store = { get: storeGet };
  const getBundle = vi.fn<BundleBinding['getBundle']>(
    overrides.bundle ?? (async () => okBundle(ALL_VALUE))
  );
  const env: SecretsCompareEnv = {
    INTERNAL_API_SECRET_PROD: store,
    OPENROUTER_API_KEY: store,
    O11Y_CF_AE_API_TOKEN: store,
    NEXTAUTH_SECRET: store,
    AUTO_ROUTING_DECISION_SECRET: store,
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

type Result = 'match' | 'mismatch' | 'unproven';

function lines(
  results: Result | Partial<Record<(typeof COMPARED_NAMES)[number], Result>>,
  source = 'secrets-store'
) {
  return COMPARED_NAMES.map(secret => [
    SECRETS_COMPARE_EVENT,
    {
      route: 'auth',
      secret,
      source,
      result: typeof results === 'string' ? results : (results[secret] ?? 'match'),
    },
  ]);
}

function captureLogs() {
  return vi.spyOn(console, 'log').mockImplementation(() => {});
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('auto-routing secrets comparison', () => {
  it.each([
    { SECRETS_COMPARE_ENABLED: undefined },
    { SECRETS_COMPARE_ENABLED: 'false' },
    { SECRETS_COMPARE_ENABLED: 'TRUE' },
    { SECRETS_COMPARE_ENABLED: '' },
  ])('reads nothing, the execution context included, when %o', async flag => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const off = fixture({ env: flag });
    const untouchable = vi.fn((): SecretsExecutionContext => {
      throw new Error('the execution context must not be read');
    });

    comparison.admitted(off.env, untouchable);

    expect(untouchable).not.toHaveBeenCalled();
    expect(off.storeGet).not.toHaveBeenCalled();
    expect(off.getBundle).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    // A disabled call leaves the isolate's hook armed.
    const on = fixture();
    comparison.admitted(on.env, on.lifetime);
    await on.settled();
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it('compares every name once per isolate from one bundle fetch (legacy source)', async () => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const f = fixture();
    f.waitUntil.mockImplementation(() => {
      expect(f.storeGet).not.toHaveBeenCalled();
      expect(f.getBundle).not.toHaveBeenCalled();
    });

    comparison.admitted(f.env, f.lifetime);
    comparison.admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.lifetime).toHaveBeenCalledOnce();
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(f.storeGet).toHaveBeenCalledTimes(COMPARED_NAMES.length);
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it('compares symmetrically under the sts source', async () => {
    const log = captureLogs();
    const f = fixture({ env: { SECRETS_SOURCE: 'sts' } });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('match', 'sts'));
  });

  it.each(COMPARED_NAMES)('reports a mismatch on %s with fixed fields only', async name => {
    const log = captureLogs();
    const f = fixture({ bundle: async () => okBundle({ ...ALL_VALUE, [name]: OTHER }) });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines({ [name]: 'mismatch' }));
    const logged = JSON.stringify(log.mock.calls);
    expect(logged).not.toContain(VALUE);
    expect(logged).not.toContain(OTHER);
  });

  it('compares a value differing only in whitespace as a mismatch', async () => {
    const log = captureLogs();
    const f = fixture({
      bundle: async () => okBundle({ ...ALL_VALUE, OPENROUTER_API_KEY: `${VALUE}\n` }),
    });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines({ OPENROUTER_API_KEY: 'mismatch' }));
  });

  it.each([
    [
      'the bundle lacks the name',
      {
        bundle: async () =>
          okBundle({ OPENROUTER_API_KEY: VALUE, O11Y_CF_AE_API_TOKEN: VALUE }, [
            'AUTO_ROUTING_DECISION_SECRET',
          ]),
      },
      { AUTO_ROUTING_DECISION_SECRET: 'unproven' },
    ],
    [
      'the bundle holds an empty value',
      { bundle: async () => okBundle({ ...ALL_VALUE, O11Y_CF_AE_API_TOKEN: '' }) },
      { O11Y_CF_AE_API_TOKEN: 'unproven' },
    ],
    ['the legacy value is empty', { store: async (): Promise<string> => '' }, 'unproven'],
    [
      'the legacy read throws',
      {
        store: async (): Promise<string> => {
          throw new Error(`store failed near ${OTHER}`);
        },
      },
      'unproven',
    ],
    ['the STS binding is absent', { env: { STS: undefined } }, 'unproven'],
    [
      'the legacy binding is absent',
      { env: { OPENROUTER_API_KEY: undefined } },
      { OPENROUTER_API_KEY: 'unproven' },
    ],
  ] as const)('reports unproven when %s', async (_case, overrides, results) => {
    const log = captureLogs();
    const f = fixture(overrides);

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines(results));
    expect(JSON.stringify(log.mock.calls)).not.toContain(OTHER);
  });

  // The secrets client retries a cold bundle inside its 25 s first-load window.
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

    createSecretsComparison().admitted(f.env, f.lifetime);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await f.settled();

    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('unproven'));
    expect(JSON.stringify(log.mock.calls)).not.toContain(OTHER);
  });

  it('reports an unsettled name as unproven without dropping other results', async () => {
    vi.useFakeTimers();
    const log = captureLogs();
    const late = Promise.withResolvers<string>();
    const f = fixture({ env: { OPENROUTER_API_KEY: { get: () => late.promise } } });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await f.settled();
    expect(log.mock.calls).toEqual(lines({ OPENROUTER_API_KEY: 'unproven' }));

    late.resolve(VALUE);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.mock.calls).toEqual(lines({ OPENROUTER_API_KEY: 'unproven' }));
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

    comparison.admitted(f.env, ctx);
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.storeGet).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    comparison.admitted(f.env, f.lifetime);
    await f.settled();
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('match'));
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
    expect(() => comparison.admitted(f.env, refusing)).not.toThrow();
    // Flush queued work so any read the call might have started reaches the broker first.
    await vi.advanceTimersByTimeAsync(0);
    vi.useRealTimers();
    expect(refusing).toHaveBeenCalledOnce();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.storeGet).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    // The latch is unspent: the next admitted request with a working context compares.
    comparison.admitted(f.env, f.lifetime);
    await f.settled();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it('starts nothing under an unrecognised source and stays armed', async () => {
    const log = captureLogs();
    const comparison = createSecretsComparison();
    const invalid = fixture({ env: { SECRETS_SOURCE: 'infisical' } });

    comparison.admitted(invalid.env, invalid.lifetime);

    expect(invalid.waitUntil).not.toHaveBeenCalled();
    expect(invalid.getBundle).not.toHaveBeenCalled();
    expect(invalid.storeGet).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();

    const valid = fixture();
    comparison.admitted(valid.env, valid.lifetime);
    await valid.settled();
    expect(log.mock.calls).toEqual(lines('match'));
  });
});
