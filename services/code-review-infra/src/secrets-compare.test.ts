import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  createSecretsComparison,
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
  type SecretsCompareEnv,
} from './secrets-compare';

const COMPARED_NAMES = [
  'INTERNAL_API_SECRET',
  'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
  'CODE_REVIEW_WORKER_AUTH_TOKEN',
] as const;
type ComparedName = (typeof COMPARED_NAMES)[number];

const VALUE = 'fixture-backend-token';
const OTHER = 'fixture-other-token';
const ALL_VALUE = Object.fromEntries(COMPARED_NAMES.map(name => [name, VALUE]));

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

/** Every legacy binding shares one store stub, so any name resolves to `get`. */
function fixture(
  overrides: {
    store?: () => Promise<string>;
    bundle?: BundleBinding['getBundle'];
    env?: Partial<SecretsCompareEnv>;
  } = {}
) {
  const get = vi.fn(overrides.store ?? (async () => VALUE));
  const store = { get };
  const getBundle = vi.fn<BundleBinding['getBundle']>(
    overrides.bundle ?? (async () => okBundle(ALL_VALUE))
  );
  const env: SecretsCompareEnv = {
    INTERNAL_API_SECRET: store,
    CALLBACK_TOKEN_SECRET: store,
    BACKEND_AUTH_TOKEN: store,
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

function lines(results: Result | Partial<Record<ComparedName, Result>>, source = 'secrets-store') {
  return COMPARED_NAMES.map(secret => [
    SECRETS_COMPARE_EVENT,
    {
      route: 'review',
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

  it('compares every name once per isolate from one bundle fetch', async () => {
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
    expect(f.get).toHaveBeenCalledTimes(COMPARED_NAMES.length);
    expect(log.mock.calls).toEqual(lines('match'));
  });

  it('compares plain Worker secret strings', async () => {
    const log = captureLogs();
    const f = fixture({
      env: { INTERNAL_API_SECRET: VALUE, CALLBACK_TOKEN_SECRET: VALUE, BACKEND_AUTH_TOKEN: VALUE },
    });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(f.get).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual(lines('match'));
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

  it.each([
    ['same-length difference', 'fixture-backend-tokeN', 'mismatch'],
    ['different length', 'fixture-backend-token-longer', 'mismatch'],
    ['trailing newline', `${VALUE}\n`, 'mismatch'],
    ['empty bundle value', '', 'unproven'],
  ] as const)('reports %s', async (_case, bundled, result) => {
    const log = captureLogs();
    const f = fixture({
      bundle: async () => okBundle({ ...ALL_VALUE, CODE_REVIEW_WORKER_AUTH_TOKEN: bundled }),
    });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines({ CODE_REVIEW_WORKER_AUTH_TOKEN: result }));
  });

  it.each([
    [
      'the bundle does not grant the name',
      {
        bundle: async () =>
          okBundle({ INTERNAL_API_SECRET: VALUE, CODE_REVIEW_WORKER_AUTH_TOKEN: VALUE }, [
            'CODE_REVIEW_CALLBACK_TOKEN_SECRET',
          ]),
      },
      { CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'unproven' },
    ],
    [
      'the legacy binding is absent',
      { env: { INTERNAL_API_SECRET: undefined } },
      { INTERNAL_API_SECRET: 'unproven' },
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
  ] as const)('reports unproven when %s', async (_case, overrides, results) => {
    const log = captureLogs();
    const f = fixture(overrides);

    createSecretsComparison().admitted(f.env, f.lifetime);
    await f.settled();

    expect(log.mock.calls).toEqual(lines(results));
    expect(JSON.stringify(log.mock.calls)).not.toContain(OTHER);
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

    expect(f.get).toHaveBeenCalledTimes(COMPARED_NAMES.length);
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

  it('reports unproven for every name at the deadline when the broker never answers', async () => {
    vi.useFakeTimers();
    const log = captureLogs();
    const f = fixture({ bundle: () => new Promise<never>(() => {}) });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await f.settled();

    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(log.mock.calls).toEqual(lines('unproven'));
  });

  it('keeps settled results when one name is unsettled at the deadline', async () => {
    vi.useFakeTimers();
    const log = captureLogs();
    const late = Promise.withResolvers<string>();
    const f = fixture({ env: { CALLBACK_TOKEN_SECRET: { get: () => late.promise } } });

    createSecretsComparison().admitted(f.env, f.lifetime);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await f.settled();
    expect(log.mock.calls).toEqual(lines({ CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'unproven' }));

    late.resolve(VALUE);
    await vi.advanceTimersByTimeAsync(0);
    expect(log.mock.calls).toEqual(lines({ CODE_REVIEW_CALLBACK_TOKEN_SECRET: 'unproven' }));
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
