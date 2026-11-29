import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import {
  createSecretsComparison,
  SECRETS_COMPARE_DEADLINE_MS,
  SECRETS_COMPARE_EVENT,
} from './secrets-compare';

const selected = {
  INTERNAL_API_SECRET: 'legacy-internal',
  CALLBACK_TOKEN_SECRET: 'legacy-callback',
  NEXTAUTH_SECRET: 'legacy-nextauth',
};

function fixture() {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
    status: 'ok',
    workload: 'security-auto-analysis',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets: {
      INTERNAL_API_SECRET: { value: selected.INTERNAL_API_SECRET, version: 1 },
      CALLBACK_TOKEN_SECRET: { value: `${selected.CALLBACK_TOKEN_SECRET}\n`, version: 1 },
    },
    missing: ['NEXTAUTH_SECRET'],
  }));
  const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
  return {
    comparison: createSecretsComparison(),
    env: {
      ENVIRONMENT: 'production',
      SECRETS_SOURCE: 'secrets-store',
      SECRETS_COMPARE_ENABLED: 'true',
      STS: { getBundle },
    },
    ctx: { waitUntil },
    getBundle,
    waitUntil,
    log: vi.spyOn(console, 'log').mockImplementation(() => {}),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('scheduled analysis secrets comparison', () => {
  it.each([
    { SECRETS_COMPARE_ENABLED: undefined },
    { SECRETS_COMPARE_ENABLED: 'false' },
    { SECRETS_COMPARE_ENABLED: 'TRUE' },
    { ENVIRONMENT: 'development' },
    { SECRETS_SOURCE: 'sts' },
    { SECRETS_SOURCE: 'invalid' },
  ])('reads nothing with overrides %j', override => {
    const f = fixture();
    f.comparison.accepted({ ...f.env, ...override }, f.ctx, selected);
    expect(f.waitUntil).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
  });

  it('logs only named exact-match outcomes, sharing the bundle and sampling once', async () => {
    const f = fixture();
    f.comparison.accepted(f.env, f.ctx, selected);
    f.comparison.accepted(f.env, f.ctx, selected);
    await f.waitUntil.mock.calls[0]?.[0];

    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(f.log).toHaveBeenCalledOnce();
    expect(f.log).toHaveBeenCalledWith(SECRETS_COMPARE_EVENT, {
      route: 'scheduled_analysis_launch',
      source: 'secrets-store',
      INTERNAL_API_SECRET: 'match',
      CALLBACK_TOKEN_SECRET: 'mismatch',
      NEXTAUTH_SECRET: 'unproven',
    });
  });

  it('leaves the sample armed if context is absent or waitUntil refuses registration', async () => {
    const f = fixture();
    f.waitUntil.mockImplementationOnce(() => {
      throw new Error('invocation ended');
    });
    f.comparison.accepted(f.env, undefined, selected);
    f.comparison.accepted(f.env, f.ctx, selected);
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();

    f.comparison.accepted({ ...f.env, SECRETS_SOURCE: undefined }, f.ctx, selected);
    await f.waitUntil.mock.calls[1]?.[0];
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(f.log).toHaveBeenCalledOnce();
  });

  it('settles a stalled bundle on the deadline under its one registration', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.getBundle.mockImplementation(() => new Promise(() => {}));
    f.comparison.accepted(f.env, f.ctx, selected);
    await vi.advanceTimersByTimeAsync(SECRETS_COMPARE_DEADLINE_MS);
    await f.waitUntil.mock.calls[0]?.[0];

    // The bundle reads get no execution context, so a stalled attempt adds no keep-alive.
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.log).toHaveBeenCalledOnce();
    expect(f.log).toHaveBeenCalledWith(SECRETS_COMPARE_EVENT, {
      route: 'scheduled_analysis_launch',
      source: 'secrets-store',
      INTERNAL_API_SECRET: 'unproven',
      CALLBACK_TOKEN_SECRET: 'unproven',
      NEXTAUTH_SECRET: 'unproven',
    });
  });
});
