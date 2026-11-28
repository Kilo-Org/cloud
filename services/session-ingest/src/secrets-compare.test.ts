import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { OkBundle } from '@kilocode/sts-contracts';
import {
  createSecretsComparison,
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
  type SecretsCompareEnv,
} from './secrets-compare';

const NAME = 'SESSION_SHARE_JWT_SECRET';
const SELECTED = 'fixture-share-signer-a';
const DIFFERENT = 'fixture-share-signer-b';
const CHECK = { route: 'session_share_sign', selected: SELECTED } as const;

function fixture(bundleValue: string | null = SELECTED) {
  const bundle: OkBundle = {
    status: 'ok',
    workload: 'session-ingest',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets: bundleValue === null ? {} : { [NAME]: { value: bundleValue, version: 1 } },
    missing: bundleValue === null ? [NAME] : [],
  };
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => bundle);
  const get = vi.fn(async () => SELECTED);
  const env = {
    SECRETS_COMPARE_ENABLED: 'true',
    STS: { getBundle },
    SESSION_SHARE_JWT_SECRET_PROD: { get },
  } satisfies SecretsCompareEnv;
  const pending: Promise<unknown>[] = [];
  const waitUntil = vi.fn((promise: Promise<unknown>) => {
    pending.push(promise);
  });
  return { env, get, getBundle, ctx: { waitUntil }, settle: () => Promise.all(pending) };
}

describe('session share token source comparison', () => {
  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function expectResult(result: string, source = 'secrets-store') {
    // Exact arguments: no error text, digests, values, source-read marker or extra fields.
    expect(vi.mocked(console.log).mock.calls).toEqual([
      [SECRETS_COMPARE_EVENT, { route: CHECK.route, secret: NAME, source, result }],
    ]);
  }

  it.each([
    ['equal', SELECTED, 'match'],
    ['same-length difference', DIFFERENT, 'mismatch'],
    ['different length', 'fixture-share-signer-of-different-length', 'mismatch'],
    ['empty', '', 'unproven'],
  ])('compares only the bundle when it is %s under legacy serving', async (_case, value, res) => {
    const { env, get, getBundle, ctx, settle } = fixture(value);
    createSecretsComparison().admitted(env, ctx, CHECK);
    await settle();

    expect(get).not.toHaveBeenCalled();
    expect(getBundle).toHaveBeenCalledOnce();
    expectResult(res);
  });

  it('reads only the legacy binding when STS is serving', async () => {
    const { env, get, getBundle, ctx, settle } = fixture();
    createSecretsComparison().admitted({ ...env, SECRETS_SOURCE: 'sts' }, ctx, CHECK);
    await settle();

    expect(get).toHaveBeenCalledOnce();
    expect(getBundle).not.toHaveBeenCalled();
    expectResult('match', 'sts');
  });

  it('reports unproven if STS does not grant the name', async () => {
    const { env, getBundle, ctx, settle } = fixture(null);
    createSecretsComparison().admitted(env, ctx, CHECK);
    await settle();

    expect(getBundle).toHaveBeenCalledOnce();
    expectResult('unproven');
  });

  it('reports unproven without logging a binding error', async () => {
    const { env, get, ctx, settle } = fixture();
    get.mockRejectedValueOnce(new Error(DIFFERENT));

    createSecretsComparison().admitted({ ...env, SECRETS_SOURCE: 'sts' }, ctx, CHECK);
    await settle();

    expect(get).toHaveBeenCalledOnce();
    expectResult('unproven', 'sts');
  });

  it('does not read either source without an STS binding', async () => {
    const { env, get, getBundle, ctx, settle } = fixture();
    createSecretsComparison().admitted({ ...env, STS: undefined }, ctx, CHECK);
    await settle();

    expect(get).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expectResult('unproven');
  });

  it('reports unproven at the deadline without waiting for a stalled source', async () => {
    vi.useFakeTimers();
    const { env, get, ctx, settle } = fixture();
    const stalled = Promise.withResolvers<string>();
    get.mockReturnValue(stalled.promise);

    createSecretsComparison().admitted({ ...env, SECRETS_SOURCE: 'sts' }, ctx, CHECK);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS - 1);
    expect(get).toHaveBeenCalledOnce();
    expect(console.log).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await settle();

    expectResult('unproven', 'sts');
  });

  it('settles a stalled bundle at the deadline under its one registration', async () => {
    vi.useFakeTimers();
    const { env, getBundle, ctx, settle } = fixture();
    getBundle.mockImplementation(() => new Promise(() => {}));

    createSecretsComparison().admitted(env, ctx, CHECK);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    // The bundle read gets no execution context, so a stalled attempt adds no keep-alive.
    expect(ctx.waitUntil).toHaveBeenCalledOnce();
    await settle();

    expect(getBundle).toHaveBeenCalled();
    expectResult('unproven');
  });

  it.each([undefined, '', 'false', 'TRUE'])('does not touch the context with flag %s', flag => {
    const { env, get, getBundle } = fixture();
    const accessed = vi.fn();
    const ctx = {
      get waitUntil() {
        accessed();
        return () => undefined;
      },
    };
    createSecretsComparison().admitted({ ...env, SECRETS_COMPARE_ENABLED: flag }, ctx, CHECK);

    expect(accessed).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();
  });

  it('rejects an invalid source without registering or spending the comparison', async () => {
    const { env, ctx, getBundle, settle } = fixture();
    const comparison = createSecretsComparison();
    comparison.admitted({ ...env, SECRETS_SOURCE: 'invalid-source-fixture' }, ctx, CHECK);
    expect(ctx.waitUntil).not.toHaveBeenCalled();

    comparison.admitted(env, ctx, CHECK);
    await settle();
    expect(getBundle).toHaveBeenCalledOnce();
    expectResult('match');
  });

  it('does not spend the comparison without a context or when registration throws', async () => {
    const { env, get, getBundle, ctx, settle } = fixture();
    const comparison = createSecretsComparison();
    const pending: Promise<unknown>[] = [];
    const refused = {
      waitUntil: vi.fn((work: Promise<unknown>) => {
        pending.push(work);
        throw new Error('registration refused');
      }),
    };

    comparison.admitted(env, undefined, CHECK);
    comparison.admitted(env, refused, CHECK);
    await Promise.all(pending);

    expect(refused.waitUntil).toHaveBeenCalledOnce();
    expect(get).not.toHaveBeenCalled();
    expect(getBundle).not.toHaveBeenCalled();
    expect(console.log).not.toHaveBeenCalled();

    comparison.admitted(env, ctx, CHECK);
    await settle();
    expect(getBundle).toHaveBeenCalledOnce();
    expectResult('match');
  });

  it('registers work before either read, once per isolate even across routes', async () => {
    const { env, get, getBundle, ctx, settle } = fixture();
    const comparison = createSecretsComparison();
    const waitUntil = vi.fn((promise: Promise<unknown>) => {
      expect(get).not.toHaveBeenCalled();
      expect(getBundle).not.toHaveBeenCalled();
      ctx.waitUntil(promise);
    });

    comparison.admitted(env, { waitUntil }, CHECK);
    comparison.admitted(env, { waitUntil }, { ...CHECK, route: 'session_share_verify' });
    expect(waitUntil).toHaveBeenCalledOnce();
    expect(getBundle).not.toHaveBeenCalled();
    await settle();

    expect(getBundle).toHaveBeenCalledOnce();
    expectResult('match');
  });
});
