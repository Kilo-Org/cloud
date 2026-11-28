import { afterEach, describe, expect, it, vi, type MockInstance } from 'vitest';
import type { BundleBinding, SecretsExecutionContext } from '@kilocode/secrets-client';
import {
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
  createSecretsComparison,
  type SecretsCompareEnv,
} from './secrets-compare';

const SELECTED = 'selected-openrouter-value';

function okBundle(secrets: Record<string, string>, missing: string[] = []) {
  return {
    status: 'ok' as const,
    workload: 'auto-routing-benchmark',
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

/** A fresh binding per test: the client keeps one bundle per binding for the isolate. */
function stsBinding(answer: BundleBinding['getBundle']) {
  const getBundle = vi.fn<BundleBinding['getBundle']>(answer);
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

function storeSecret(value: string) {
  const get = vi.fn(async () => value);
  return { secret: { get }, get };
}

function invocation() {
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    pending.push(promise);
  });
  const ctx: SecretsExecutionContext = { waitUntil };
  return { ctx, waitUntil, settle: () => Promise.all(pending) };
}

/** The fields of each comparison line: the event name is logged first, its fields second. */
function compareLines(log: MockInstance<typeof console.log>) {
  return log.mock.calls
    .filter(([event]) => event === SECRETS_COMPARE_EVENT)
    .map(([, line]) => line);
}

function enabledEnv(overrides: Partial<SecretsCompareEnv> = {}) {
  const store = storeSecret(SELECTED);
  const sts = stsBinding(async () => okBundle({ OPENROUTER_API_KEY: SELECTED }));
  const env: SecretsCompareEnv = {
    OPENROUTER_API_KEY: store.secret,
    STS: sts.binding,
    SECRETS_SOURCE: 'secrets-store',
    SECRETS_COMPARE_ENABLED: 'true',
    ...overrides,
  };
  return { env, store, sts };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('secrets comparison', () => {
  it.each([undefined, 'false', 'TRUE', ''])(
    'reads neither the context nor any value when the flag is %s',
    flag => {
      const log = vi.spyOn(console, 'log').mockImplementation(() => {});
      const { env, store, sts } = enabledEnv({ SECRETS_COMPARE_ENABLED: flag });
      const ctx = new Proxy({} as SecretsExecutionContext, {
        get() {
          throw new Error('the execution context was read');
        },
      });

      createSecretsComparison().accepted(env, ctx, SELECTED);

      expect(store.get).not.toHaveBeenCalled();
      expect(sts.getBundle).not.toHaveBeenCalled();
      expect(compareLines(log)).toEqual([]);
    }
  );

  it('compares the selected legacy value with the bundle and logs fixed fields only', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, store, sts } = enabledEnv();
    const { ctx, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    await settle();

    expect(compareLines(log)).toEqual([
      {
        route: 'classifier',
        secret: 'OPENROUTER_API_KEY',
        source: 'secrets-store',
        result: 'match',
      },
    ]);
    // The selected value is reused: the serving source is not read again.
    expect(store.get).not.toHaveBeenCalled();
    expect(sts.getBundle).toHaveBeenCalledOnce();
  });

  it('reports a differing bundle value as a mismatch without logging either value', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sts = stsBinding(async () => okBundle({ OPENROUTER_API_KEY: 'other-bundle-value' }));
    const { env } = enabledEnv({ STS: sts.binding });
    const { ctx, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    await settle();

    expect(compareLines(log)).toEqual([expect.objectContaining({ result: 'mismatch' })]);
    const output = JSON.stringify(log.mock.calls);
    expect(output).not.toContain(SELECTED);
    expect(output).not.toContain('other-bundle-value');
  });

  it('compares exact code units, never a trimmed form', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sts = stsBinding(async () => okBundle({ OPENROUTER_API_KEY: `${SELECTED}\n` }));
    const { env } = enabledEnv({ STS: sts.binding });
    const { ctx, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    await settle();

    expect(compareLines(log)).toEqual([expect.objectContaining({ result: 'mismatch' })]);
  });

  it('compares the selected bundle value with the legacy binding under sts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, store, sts } = enabledEnv({ SECRETS_SOURCE: 'sts' });
    const { ctx, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    await settle();

    expect(compareLines(log)).toEqual([
      expect.objectContaining({ source: 'sts', result: 'match' }),
    ]);
    expect(store.get).toHaveBeenCalledOnce();
    expect(sts.getBundle).not.toHaveBeenCalled();
  });

  it.each([
    ['the STS binding is missing', { STS: undefined }],
    ['the bundle lacks the name', { bundle: okBundle({}, ['OPENROUTER_API_KEY']) }],
    ['the bundle value is empty', { bundle: okBundle({ OPENROUTER_API_KEY: '' }) }],
  ] as const)('reports unproven when %s', async (_case, variant) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sts = stsBinding(async () => ('bundle' in variant ? variant.bundle : okBundle({})));
    const { env } = enabledEnv({ STS: 'STS' in variant ? variant.STS : sts.binding });
    const { ctx, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    await settle();

    expect(compareLines(log)).toEqual([expect.objectContaining({ result: 'unproven' })]);
  });

  it('reports unproven when the legacy binding is missing under sts', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env } = enabledEnv({ SECRETS_SOURCE: 'sts', OPENROUTER_API_KEY: undefined });
    const { ctx, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    await settle();

    expect(compareLines(log)).toEqual([
      expect.objectContaining({ source: 'sts', result: 'unproven' }),
    ]);
  });

  it.each([
    ['never answers', () => new Promise<never>(() => {})],
    ['keeps failing', () => Promise.reject(new Error('broker down'))],
  ] as const)('reports unproven when the bundle %s until the deadline', async (_case, answer) => {
    vi.useFakeTimers();
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const sts = stsBinding(answer);
    const { env } = enabledEnv({ STS: sts.binding });
    const { ctx, waitUntil, settle } = invocation();

    createSecretsComparison().accepted(env, ctx, SELECTED);
    const settled = settle();
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await settled;

    // The bundle read gets no execution context, so a stalled attempt adds no keep-alive.
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(compareLines(log)).toEqual([expect.objectContaining({ result: 'unproven' })]);
  });

  it('compares once per isolate and stays armed when a call cannot start', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const { env, sts } = enabledEnv();
    const comparison = createSecretsComparison();

    // No execution context, a context that refuses `waitUntil`, and an unknown source start nothing.
    comparison.accepted(env, undefined, SELECTED);
    comparison.accepted(
      env,
      {
        waitUntil: () => {
          throw new Error('invocation finished');
        },
      },
      SELECTED
    );
    comparison.accepted({ ...env, SECRETS_SOURCE: 'infisical' }, invocation().ctx, SELECTED);
    expect(sts.getBundle).not.toHaveBeenCalled();

    const first = invocation();
    comparison.accepted(env, first.ctx, SELECTED);
    await first.settle();
    const second = invocation();
    comparison.accepted(env, second.ctx, SELECTED);

    expect(second.waitUntil).not.toHaveBeenCalled();
    expect(compareLines(log)).toHaveLength(1);
  });
});
