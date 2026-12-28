import { createExecutionContext } from 'cloudflare:test';
import type { BundleBinding } from '@kilocode/secrets-client';
import type { BundleResult } from '@kilocode/sts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../src/env';
import { handleRequest } from '../../src/http';
import { readUtsSecrets, type UtsSecrets } from '../../src/secrets';
import { mailSettingsFor, signInConfigFor } from '../../src/signin/providers/config';
import { config, env } from './test-env';

/**
 * The runtime secrets (src/secrets.ts) come only from the UTS bundle: a bundle STS cannot deliver
 * makes the methods that need it answer 503 while every other route keeps working, and no read
 * ever reaches the legacy Worker secrets. Synthetic values only; the env also holds a legacy Worker
 * secret of a different value for the same names, so a read that reached it cannot pass.
 */

const WORKER_VALUE = 'worker-github-secret-fixture';
const BUNDLE_VALUE = 'bundle-github-secret-fixture';
const DEVICE_KEY = 'D'.repeat(43);
const PRODUCTION = { environment: 'production' } as const;

function okBundle(
  secrets: Record<string, string>,
  missing: string[] = [],
  stale = false,
  fetchedAt = '2026-11-27T00:00:00.000Z'
): BundleResult {
  return {
    status: 'ok',
    workload: 'uts',
    environment: 'production',
    // A new version per bundle, so each test sees its own `uts.secrets.read` line.
    etag: `"${crypto.randomUUID().replaceAll('-', '')}"`,
    stale,
    fetchedAt,
    secrets: Object.fromEntries(
      Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
    ),
    missing,
  };
}

const UNAVAILABLE: BundleResult = {
  status: 'unavailable',
  reason: 'manager_unreachable_no_copy',
  retryAfterSeconds: 30,
};

/** A fresh binding per test: the client keeps one bundle per binding for the isolate. */
function stsBinding(...answers: BundleResult[]) {
  let call = 0;
  const getBundle = vi.fn<BundleBinding['getBundle']>(async () => {
    const answer = answers[Math.min(call, answers.length - 1)];
    call += 1;
    return answer;
  });
  return { binding: { getBundle } satisfies BundleBinding, getBundle };
}

const lifetime = () => ({ waitUntil: vi.fn() });

/**
 * The GitHub sign-in turned on by its client id, STS bound, and legacy Worker secrets of the
 * GitHub and Google names still set, as in a deployed environment until they are deleted.
 */
function sourcesEnv(binding: BundleBinding) {
  return {
    ...env,
    STS: binding,
    SIGNIN_GITHUB_CLIENT_ID: 'github-client-fixture',
    SIGNIN_GITHUB_CLIENT_SECRET: WORKER_VALUE,
    SIGNIN_GOOGLE_CLIENT_SECRET: 'worker-google-secret-fixture',
    DEVICE_USER_CODE_KEY: DEVICE_KEY,
  };
}

/** Settles `promise` while fake time runs past the client's first-load window. */
async function pastFirstLoad<T>(promise: Promise<T>): Promise<T> {
  await vi.advanceTimersByTimeAsync(30_000);
  return await promise;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('readUtsSecrets', () => {
  it('reads only the bundle; a missing or ungranted name is absent, never the Worker secret', async () => {
    const sts = stsBinding(
      okBundle(
        {
          SIGNIN_GITHUB_CLIENT_SECRET: BUNDLE_VALUE,
          DEVICE_USER_CODE_KEY: DEVICE_KEY,
          SIGNIN_WORKOS_API_KEY: '',
        },
        ['SIGNIN_GOOGLE_CLIENT_SECRET']
      )
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = await readUtsSecrets(sourcesEnv(sts.binding), PRODUCTION, lifetime());
    expect(read).toMatchObject({ status: 'read' });
    if (read.status !== 'read') return;
    expect(read.values.SIGNIN_GITHUB_CLIENT_SECRET).toBe(BUNDLE_VALUE);
    expect(read.values).not.toHaveProperty('SIGNIN_GOOGLE_CLIENT_SECRET');
    expect(read.values).not.toHaveProperty('SIGNIN_APPLE_PRIVATE_KEY');
    expect(sts.getBundle).toHaveBeenCalledOnce();
    const lines = log.mock.calls.map(([line]) => String(line));
    const readLine = lines.find(line => line.includes('uts.secrets.read'));
    expect(readLine).toBeDefined();
    const logged: { absent: string[] } = JSON.parse(readLine ?? '{}');
    expect(logged).toMatchObject({ source: 'sts', stale: false, empty: ['SIGNIN_WORKOS_API_KEY'] });
    expect(logged.absent).toContain('SIGNIN_GOOGLE_CLIENT_SECRET');
    expect(logged.absent).not.toContain('SIGNIN_WORKOS_API_KEY');
    expect(readLine).not.toContain(BUNDLE_VALUE);
    expect(readLine).not.toContain(DEVICE_KEY);
  });

  it('never reads the retired Play Integrity service account key from the STS bundle', async () => {
    const sts = stsBinding(
      okBundle({ ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: 'retired-key-fixture' })
    );
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const read = await readUtsSecrets(sourcesEnv(sts.binding), PRODUCTION, lifetime());
    expect(read).toMatchObject({ status: 'read' });
    if (read.status !== 'read') return;
    expect(read.values).not.toHaveProperty('ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY');
    const readLine = log.mock.calls
      .map(([line]) => String(line))
      .find(line => line.includes('uts.secrets.read'));
    expect(readLine).toBeDefined();
    expect(readLine).not.toContain('ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY');
  });

  it('answers unavailable when STS has no bundle for a cold isolate', async () => {
    vi.useFakeTimers();
    const sts = stsBinding(UNAVAILABLE);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const read = await pastFirstLoad(
      readUtsSecrets(sourcesEnv(sts.binding), PRODUCTION, lifetime())
    );
    expect(read).toEqual({ status: 'unavailable' });
  });

  it('serves the held copy while STS fails, until it is 24 hours old', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding(okBundle({ SIGNIN_GITHUB_CLIENT_SECRET: BUNDLE_VALUE }), UNAVAILABLE);
    const target = sourcesEnv(sts.binding);
    const read = () => readUtsSecrets(target, PRODUCTION, lifetime());
    expect(await read()).toMatchObject({ status: 'read' });

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    const stale = await pastFirstLoad(read());
    expect(stale).toMatchObject({ status: 'read' });
    if (stale.status === 'read')
      expect(stale.values.SIGNIN_GITHUB_CLIENT_SECRET).toBe(BUNDLE_VALUE);

    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(await pastFirstLoad(read())).toEqual({ status: 'unavailable' });
  });

  it('keeps reading a copy STS reports stale', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding(
      okBundle({ SIGNIN_GITHUB_CLIENT_SECRET: BUNDLE_VALUE }, [], true, new Date().toISOString())
    );
    const read = await readUtsSecrets(sourcesEnv(sts.binding), PRODUCTION, lifetime());
    expect(read).toMatchObject({
      status: 'read',
      stale: true,
      values: { SIGNIN_GITHUB_CLIENT_SECRET: BUNDLE_VALUE },
    });
  });

  it('reads no values when STS refuses the workload or production has no STS binding', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const denied = stsBinding({ status: 'denied', reason: 'unknown_workload' });
    expect(await readUtsSecrets(sourcesEnv(denied.binding), PRODUCTION, lifetime())).toEqual({
      status: 'read',
      values: {},
    });
    // A local bundle var is ignored outside development.
    const { STS: _sts, ...unbound } = {
      ...sourcesEnv(denied.binding),
      UTS_LOCAL_SECRETS: JSON.stringify({ SIGNIN_GITHUB_CLIENT_SECRET: 'local-fixture' }),
    };
    expect(await readUtsSecrets(unbound, PRODUCTION, lifetime())).toEqual({
      status: 'read',
      values: {},
    });
    const reasons = errors.mock.calls.map(([line]) => JSON.parse(String(line)) as unknown);
    expect(reasons).toEqual([
      { event: 'uts.secrets.unavailable', source: 'sts', reason: 'denied' },
      { event: 'uts.secrets.unavailable', source: 'sts', reason: 'not_bound' },
    ]);
  });
});

describe('the local bundle of a development run', () => {
  it('reads UTS_LOCAL_SECRETS through the bundle client where STS is not bound', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { STS: _sts, ...local } = {
      ...sourcesEnv(stsBinding(UNAVAILABLE).binding),
      UTS_LOCAL_SECRETS: JSON.stringify({ SIGNIN_GITHUB_CLIENT_SECRET: 'local-github-fixture' }),
    };
    expect(await readUtsSecrets(local, config, lifetime())).toEqual({
      status: 'read',
      values: { SIGNIN_GITHUB_CLIENT_SECRET: 'local-github-fixture' },
    });
  });

  it('carries the development-only Play Integrity stand-in key in UTS_LOCAL_SECRETS', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const { STS: _sts, ...local } = {
      ...sourcesEnv(stsBinding(UNAVAILABLE).binding),
      UTS_LOCAL_SECRETS: JSON.stringify({
        ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: 'stand-in-key-fixture',
      }),
    };
    expect(await readUtsSecrets(local, config, lifetime())).toEqual({
      status: 'read',
      values: { ATTEST_PLAY_INTEGRITY_SERVICE_ACCOUNT_KEY: 'stand-in-key-fixture' },
    });
  });

  it('reads no values while UTS_LOCAL_SECRETS is unset, never the Worker secrets', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    // The test pool sets UTS_LOCAL_SECRETS (the DO RPC auth fixtures); unset it explicitly here.
    const { STS: _sts, ...rest } = sourcesEnv(stsBinding(UNAVAILABLE).binding);
    const local = { ...rest, UTS_LOCAL_SECRETS: undefined };
    expect(await readUtsSecrets(local, config, lifetime())).toEqual({
      status: 'read',
      values: {},
    });
  });

  it('refuses a UTS_LOCAL_SECRETS that is not JSON or names an unknown secret, naming no value', async () => {
    for (const value of ['{', JSON.stringify({ SIGNIN_GITHUB_CLIENT_SECRT: 'local-fixture' })]) {
      const read = readUtsSecrets({ UTS_LOCAL_SECRETS: value }, config, lifetime());
      await expect(read).rejects.toThrow(/UTS_LOCAL_SECRETS/);
      await expect(read).rejects.not.toThrow(/local-fixture/);
    }
  });

  it('quotes no part of a UTS_LOCAL_SECRETS that is not JSON, in the error or its cause', async () => {
    const secret = 'gh-local-secret-fixture';
    const malformed = `{"SIGNIN_GITHUB_CLIENT_SECRET":${secret}}`;
    // The runtime's own parse error quotes the input around the bad token, the value included.
    expect(() => JSON.parse(malformed)).toThrow(/gh-local/);
    const error = await readUtsSecrets({ UTS_LOCAL_SECRETS: malformed }, config, lifetime()).catch(
      (thrown: unknown) => thrown
    );
    expect(error).toBeInstanceOf(Error);
    if (!(error instanceof Error)) return;
    expect(error.message).toBe('UTS_LOCAL_SECRETS is not JSON');
    expect(error.cause).toBeUndefined();
    expect(`${error.message} ${String(error.cause)}`).not.toContain('gh-local');
  });
});

describe('mail settings for the notice email', () => {
  it('reads no secret where no mail var is set', async () => {
    const read = vi.fn(async (): Promise<UtsSecrets> => ({ status: 'unavailable' }));
    expect(await mailSettingsFor({}, read, config)).toEqual({ status: 'off' });
    expect(read).not.toHaveBeenCalled();
  });

  it('reads the secrets once a mail var is set', async () => {
    const read = vi.fn(async (): Promise<UtsSecrets> => ({ status: 'unavailable' }));
    expect(await mailSettingsFor({ UTS_MAILGUN_DOMAIN: 'mail.example.com' }, read, config)).toEqual(
      { status: 'misconfigured', missing: ['UTS_MAIL_FROM', 'UTS_TURNSTILE_SITE_KEY'] }
    );
    expect(read).toHaveBeenCalledOnce();
  });
});

describe('sign-in provider states from the secrets read', () => {
  const settings = (secrets: UtsSecrets) =>
    signInConfigFor(
      { SIGNIN_GITHUB_CLIENT_ID: 'github-client-fixture', SIGNIN_GOOGLE_CLIENT_ID: 'google' },
      secrets,
      config
    ).providers;

  it('turns a provider on from its bundle secret', () => {
    const github = settings({
      status: 'read',
      values: { SIGNIN_GITHUB_CLIENT_SECRET: BUNDLE_VALUE },
    }).github;
    expect(github).toMatchObject({
      status: 'on',
      credentials: { kind: 'secret', clientSecret: BUNDLE_VALUE },
    });
  });

  it('makes a provider whose secret is absent from the bundle misconfigured, naming it', () => {
    const providers = settings({ status: 'read', values: {} });
    expect(providers.google).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_GOOGLE_CLIENT_SECRET'],
    });
    expect(providers.gitlab).toEqual({ status: 'off' });
  });

  it('makes a provider with its client id set unavailable while STS gives no bundle', () => {
    const providers = settings({ status: 'unavailable' });
    expect(providers.github).toEqual({ status: 'unavailable' });
    expect(providers.gitlab).toEqual({ status: 'off' });
  });
});

describe('the mint Worker on its STS bundle', () => {
  const fetchMint = (path: string, target: Env, init?: RequestInit) =>
    handleRequest(
      new Request(`${config.endpoints.issuer}${path}`, init),
      target,
      createExecutionContext()
    );

  const appleEnv = (): Env => ({
    ...sourcesEnv(stsBinding(okBundle({ SIGNIN_APPLE_PRIVATE_KEY: 'apple-key-fixture' })).binding),
    SIGNIN_APPLE_CLIENT_ID: 'apple-client-fixture',
    SIGNIN_APPLE_TEAM_ID: 'APPLE_TEAM',
    SIGNIN_APPLE_KEY_ID: 'APPLE_KEY',
  });

  it('hides Apple and returns 404 for its start and form callback when its credentials are not set', async () => {
    const target = sourcesEnv(
      stsBinding(okBundle({ SIGNIN_APPLE_PRIVATE_KEY: 'apple-key-fixture' })).binding
    );
    const page = await fetchMint('/signin/done', target);
    expect(page.status).toBe(200);
    expect(await page.text()).not.toContain('/signin/oauth/apple/start');
    expect((await fetchMint('/signin/oauth/apple/start', target)).status).toBe(404);
    const callback = await fetchMint('/signin/oauth/apple/callback', target, {
      method: 'POST',
      body: new URLSearchParams({ code: 'fixture', state: 'S'.repeat(43) }),
    });
    expect(callback.status).toBe(404);
  });

  it('lists Apple when its credentials are available', async () => {
    const page = await fetchMint('/signin/done', appleEnv());
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('href="/signin/oauth/apple/start?');
  });

  it('answers a provider start 503 while STS gives no bundle, never using the legacy Worker secret', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const sts = stsBinding(UNAVAILABLE);
    const response = await pastFirstLoad(
      fetchMint('/signin/oauth/github/start', sourcesEnv(sts.binding))
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).not.toBeNull();
  });

  it('answers the device grant 503 and leaves it out of uncached metadata while STS gives no bundle', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const target = sourcesEnv(stsBinding(UNAVAILABLE).binding);
    const device = await pastFirstLoad(
      fetchMint('/device_authorization', target, {
        method: 'POST',
        body: new URLSearchParams({ client_id: 'kilo-cli' }),
      })
    );
    expect(device.status).toBe(503);
    expect(await device.json()).toMatchObject({ error: 'temporarily_unavailable' });

    const metadata = await pastFirstLoad(
      fetchMint('/.well-known/oauth-authorization-server', target)
    );
    expect(metadata.headers.get('Cache-Control')).toBe('no-store');
    expect(await metadata.json()).not.toHaveProperty('device_authorization_endpoint');
  });

  it('lists the device grant from the bundle key', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const sts = stsBinding(okBundle({ DEVICE_USER_CODE_KEY: DEVICE_KEY }));
    const metadata = await fetchMint(
      '/.well-known/oauth-authorization-server',
      sourcesEnv(sts.binding)
    );
    expect(metadata.headers.get('Cache-Control')).toBe('public, max-age=300');
    expect(await metadata.json()).toHaveProperty('device_authorization_endpoint');
  });

  it('serves a refresh without reading the secrets', async () => {
    const sts = stsBinding(UNAVAILABLE);
    const response = await fetchMint('/token', sourcesEnv(sts.binding), {
      method: 'POST',
      body: new URLSearchParams({ grant_type: 'refresh_token' }),
    });
    expect(response.status).toBe(400);
    expect(sts.getBundle).not.toHaveBeenCalled();
  });
});
