import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BundleBinding } from '@kilocode/secrets-client';
import { compareScheduledSecrets } from './secrets-compare';

const names = [
  'FLY_API_TOKEN',
  'NF_API_TOKEN',
  'NF_EDGE_HEADER_VALUE',
  'NEXTAUTH_SECRET',
  'INTERNAL_API_SECRET',
  'GATEWAY_TOKEN_SECRET',
  'AGENT_ENV_VARS_PRIVATE_KEY',
  'GOOGLE_WORKSPACE_OAUTH_CLIENT_SECRET',
  'GOOGLE_WORKSPACE_REFRESH_TOKEN_ENCRYPTION_KEY',
] as const;

const legacy = Object.fromEntries(names.map(name => [name, `fixture:${name}`]));

function fixture() {
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => ({
    status: 'ok',
    workload: 'kiloclaw',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-01-01T00:00:00.000Z',
    secrets: Object.fromEntries(
      Object.entries(legacy).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing: [],
  }));
  const env = {
    ...legacy,
    WORKER_ENV: 'production',
    SECRETS_COMPARE_ENABLED: 'true',
    STS: { getBundle },
  };
  const waitUntil = vi.fn<(work: Promise<unknown>) => void>();
  const ctx = { waitUntil };
  const settled = () => Promise.all(waitUntil.mock.calls.map(([work]) => work));
  const log = vi.spyOn(console, 'log').mockImplementation(() => {});
  return { env, getBundle, waitUntil, ctx, settled, log };
}

function expectedLines(overrides: Partial<Record<(typeof names)[number], string>> = {}) {
  return names.map(secret => [
    'kiloclaw_secrets_compare',
    { secret, result: overrides[secret] ?? 'match' },
  ]);
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('scheduled KiloClaw secret comparison', () => {
  it.each([
    { SECRETS_COMPARE_ENABLED: undefined },
    { SECRETS_COMPARE_ENABLED: 'false' },
    { SECRETS_COMPARE_ENABLED: 'TRUE' },
    { WORKER_ENV: undefined },
    { WORKER_ENV: 'development' },
    { STS: undefined },
  ])('does not read or register work with %o', overrides => {
    const f = fixture();
    compareScheduledSecrets({ ...f.env, ...overrides }, f.ctx);
    expect(f.waitUntil).not.toHaveBeenCalled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
  });

  it('uses one accepted cron lifetime and one cold bundle read per binding', async () => {
    const f = fixture();
    f.waitUntil.mockImplementation(() => expect(f.getBundle).not.toHaveBeenCalled());
    compareScheduledSecrets(f.env, f.ctx);
    compareScheduledSecrets(f.env, f.ctx);
    await f.settled();
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.getBundle).toHaveBeenCalledExactlyOnceWith({});
    expect(f.log.mock.calls).toEqual(expectedLines());
  });

  it('stays armed when waitUntil refuses registration', async () => {
    const f = fixture();
    f.waitUntil.mockImplementationOnce(() => {
      throw new Error('fixture rejected waitUntil');
    });
    compareScheduledSecrets(f.env, f.ctx);
    await f.settled();
    expect(f.getBundle).not.toHaveBeenCalled();
    expect(f.log).not.toHaveBeenCalled();
    compareScheduledSecrets(f.env, f.ctx);
    await f.settled();
    expect(f.getBundle).toHaveBeenCalledOnce();
    expect(f.log.mock.calls).toEqual(expectedLines());
  });

  it('does not let one provider credential stand in for another, or blank/missing count as parity', async () => {
    const f = fixture();
    const result = await f.getBundle({});
    f.getBundle.mockClear();
    if (result.status !== 'ok') throw new Error('expected ok fixture');
    delete result.secrets.NEXTAUTH_SECRET;
    result.missing = ['NEXTAUTH_SECRET'];
    result.secrets.NF_API_TOKEN = { value: 'fixture:FLY_API_TOKEN', version: 1 };
    f.getBundle.mockResolvedValueOnce(result);
    compareScheduledSecrets({ ...f.env, NF_EDGE_HEADER_VALUE: '' }, f.ctx);
    await f.settled();
    expect(f.log).toHaveBeenCalledTimes(names.length);
    expect(f.log.mock.calls).toEqual(
      expect.arrayContaining(
        expectedLines({
          NF_API_TOKEN: 'mismatch',
          NF_EDGE_HEADER_VALUE: 'unproven',
          NEXTAUTH_SECRET: 'unproven',
        })
      )
    );
  });

  it('reports unavailable names without exposing broker payloads or errors', async () => {
    const f = fixture();
    f.getBundle.mockResolvedValue({ status: 'denied', reason: 'unknown_workload' });
    compareScheduledSecrets(f.env, f.ctx);
    await f.settled();
    expect(f.log.mock.calls).toEqual(
      names.map(secret => ['kiloclaw_secrets_compare', { secret, result: 'unproven' }])
    );
  });

  it('does not count a stale bundle as evidence', async () => {
    const f = fixture();
    const result = await f.getBundle({});
    if (result.status !== 'ok') throw new Error('expected ok fixture');
    f.getBundle.mockResolvedValue({ ...result, stale: true });
    compareScheduledSecrets(f.env, f.ctx);
    await f.settled();
    expect(f.log.mock.calls).toEqual(
      names.map(secret => ['kiloclaw_secrets_compare', { secret, result: 'unproven' }])
    );
  });

  it('bounds an unanswered bundle under the single cron lifetime', async () => {
    vi.useFakeTimers();
    const f = fixture();
    f.getBundle.mockImplementation(() => new Promise(() => {}));
    compareScheduledSecrets(f.env, f.ctx);
    await vi.advanceTimersByTimeAsync(25_000);
    await f.settled();
    expect(f.waitUntil).toHaveBeenCalledOnce();
    expect(f.log.mock.calls).toEqual(
      names.map(secret => ['kiloclaw_secrets_compare', { secret, result: 'unproven' }])
    );
  });
});
