import type { BundleRequest, BundleResult, BundleSetting } from '@kilocode/sts-contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSecrets } from '../src/client';
import { createHttpSecrets } from '../src/http';

const ETAG_1 = '"0123456789abcdef"';
const ETAG_2 = '"fedcba9876543210"';
const SECRET = 'O11Y_CF_AE_API_TOKEN';

type Transport = (request: BundleRequest) => Promise<BundleResult>;

function ok(
  settings?: Record<string, BundleSetting>,
  etag = ETAG_1,
  fetchedAt = '2026-11-28T00:00:00.000Z'
): BundleResult {
  return {
    status: 'ok',
    workload: 'o11y',
    environment: 'production',
    etag,
    stale: false,
    fetchedAt,
    secrets: { [SECRET]: { value: 'ae-token', version: 3 } },
    missing: [],
    ...(settings === undefined ? {} : { settings }),
  };
}

const ADMIN: Record<string, BundleSetting> = {
  ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'legacy-and-sts', version: 2 },
};

async function advance(seconds: number): Promise<void> {
  await vi.advanceTimersByTimeAsync(seconds * 1000);
}

/** Lets a read run through the first-load window and returns its answer. */
async function within<T>(read: Promise<T>, seconds: number): Promise<T> {
  const settled = read.then(
    value => ({ value }),
    (error: unknown) => ({ error })
  );
  await advance(seconds);
  const outcome = await settled;
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

beforeEach(() => {
  vi.useFakeTimers({ now: 1_700_000_000_000 });
  vi.spyOn(Math, 'random').mockReturnValue(0);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('settings', () => {
  it('sends no settings field without the opt-in, and refuses setting()', async () => {
    const transport = vi.fn<Transport>(async () => ok());
    const secrets = createSecrets(transport);
    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(transport.mock.calls[0]?.[0]).toEqual({});
    await expect(secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).rejects.toThrow(
      'created without settings: true'
    );
  });

  it('reads delivered and absent settings from the held bundle', async () => {
    const transport = vi.fn<Transport>(async () => ok(ADMIN));
    const secrets = createSecrets(transport, { settings: true });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({
      state: 'delivered',
      value: 'legacy-and-sts',
      version: 2,
    });
    expect(await secrets.setting('SECRETS_SOURCE')).toEqual({ state: 'absent' });
    expect(await secrets.get(SECRET)).toBe('ae-token');
    expect(transport).toHaveBeenCalledTimes(1);
    expect(transport.mock.calls[0]?.[0]).toEqual({ settings: true });
  });

  it('reads every setting absent when STS sends no settings field', async () => {
    const secrets = createSecrets(async () => ok(), { settings: true });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({ state: 'absent' });
  });

  it('reads unavailable with no bundle after the first-load window', async () => {
    const secrets = createSecrets(
      async () => {
        throw new Error('binding threw');
      },
      { settings: true }
    );
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 25)).toEqual({
      state: 'unavailable',
    });
  });

  it('reads unavailable when STS denies the bundle', async () => {
    const secrets = createSecrets(async () => ({ status: 'denied', reason: 'unknown_workload' }), {
      settings: true,
    });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({ state: 'unavailable' });
  });

  it('serves the held setting while STS fails, then reads unavailable past 24 hours', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok(ADMIN));
    transport.mockResolvedValue({
      status: 'unavailable',
      reason: 'internal',
      retryAfterSeconds: 30,
    });
    const secrets = createSecrets(transport, { settings: true });
    await secrets.setting('ADMIN_CREDENTIAL_ACCEPT');
    await advance(23 * 3600);
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 6)).toMatchObject({
      state: 'delivered',
    });
    await advance(3600);
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 6)).toEqual({
      state: 'unavailable',
    });
  });

  it('reads a delivered value this build does not know, or a withheld one, as unavailable', async () => {
    const secrets = createSecrets(
      async () =>
        ok({
          ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'some-later-mode', version: 9 },
          WEB_INTERNAL_AUTH: { state: 'unavailable' },
        }),
      { settings: true }
    );
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({ state: 'unavailable' });
    expect(await secrets.setting('WEB_INTERNAL_AUTH')).toEqual({ state: 'unavailable' });
    expect(await secrets.setting('SECRETS_SOURCE')).toEqual({ state: 'absent' });
  });

  it('reads settings unavailable once the manager copy is 24 hours old, through stale 304s, and keeps secrets', async () => {
    const fetchedAt = new Date(Date.now()).toISOString();
    const transport = vi.fn<Transport>(async request =>
      request.ifNoneMatch === ETAG_1
        ? { status: 'not_modified', etag: ETAG_1, stale: true, fetchedAt }
        : ok(ADMIN, ETAG_1, fetchedAt)
    );
    const secrets = createSecrets(transport, { settings: true });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toMatchObject({ state: 'delivered' });
    // STS keeps answering 304 with the old manager time; each answer renews the secrets cache.
    for (let hour = 0; hour < 23; hour += 1) {
      await advance(3600);
      await within(secrets.get(SECRET), 1);
    }
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 1)).toMatchObject({
      state: 'delivered',
    });
    await advance(3600);
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 1)).toEqual({
      state: 'unavailable',
    });
    expect(await within(secrets.get(SECRET), 1)).toBe('ae-token');
    expect(transport.mock.calls.length).toBeGreaterThan(20);
  });

  it('does not confirm absence from a manager copy past the cutoff', async () => {
    const fetchedAt = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const secrets = createSecrets(async () => ok(undefined, ETAG_1, fetchedAt), { settings: true });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({ state: 'unavailable' });
    expect(await secrets.get(SECRET)).toBe('ae-token');
  });

  it('withholds absent settings on a stale 304 while keeping a known mode', async () => {
    const fetchedAt = new Date(Date.now()).toISOString();
    const transport = vi.fn<Transport>();
    transport
      .mockResolvedValueOnce(
        ok({ ...ADMIN, WEB_INTERNAL_AUTH: { state: 'absent' } }, ETAG_1, fetchedAt)
      )
      .mockResolvedValueOnce({ status: 'not_modified', etag: ETAG_1, stale: true, fetchedAt });
    const secrets = createSecrets(transport, { settings: true });
    expect(await secrets.setting('WEB_INTERNAL_AUTH')).toEqual({ state: 'absent' });
    expect(await secrets.setting('API_METRICS_CREDENTIAL_ACCEPT')).toEqual({ state: 'absent' });
    await advance(301);
    expect(await within(secrets.setting('WEB_INTERNAL_AUTH'), 1)).toEqual({ state: 'unavailable' });
    expect(await secrets.setting('API_METRICS_CREDENTIAL_ACCEPT')).toEqual({
      state: 'unavailable',
    });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toMatchObject({ state: 'delivered' });
    expect(await secrets.get(SECRET)).toBe('ae-token');
  });

  it('requires an active grant on a cold client against a protocol-capable rollback', async () => {
    for (const response of [ok(), ok({ WEB_INTERNAL_AUTH: { state: 'absent' } })]) {
      const transport = vi.fn<Transport>(async () => response);
      const secrets = createSecrets(transport, { requiredSettings: ['ADMIN_CREDENTIAL_ACCEPT'] });
      expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({ state: 'unavailable' });
      expect(transport).toHaveBeenCalledWith({ settings: true });
      expect(await secrets.get(SECRET)).toBe('ae-token');
    }

    const secrets = createSecrets(
      async () => ok({ ADMIN_CREDENTIAL_ACCEPT: { state: 'absent' } }),
      {
        requiredSettings: ['ADMIN_CREDENTIAL_ACCEPT'],
      }
    );
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toEqual({ state: 'absent' });
  });

  it('does not infer a fresh manager timestamp from a bare HTTP 304 after opting in', async () => {
    const fetchedAt = new Date(Date.now() - (24 * 3600 - 91) * 1000).toISOString();
    const fetch = vi.fn<typeof globalThis.fetch>();
    fetch
      .mockResolvedValueOnce(Response.json(ok(ADMIN, ETAG_1, fetchedAt)))
      .mockImplementation(
        async () => new Response(null, { status: 304, headers: { ETag: ETAG_1 } })
      );
    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.test.invalid',
      getIdentityToken: () => 'fixture-identity',
      fetch,
      settings: true,
    });
    expect(await secrets.setting('ADMIN_CREDENTIAL_ACCEPT')).toMatchObject({ state: 'delivered' });
    await advance(92);
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 1)).toEqual({
      state: 'unavailable',
    });
    expect(fetch).toHaveBeenCalledTimes(2);
    expect((await secrets.snapshot()).fetchedAt).toBe(fetchedAt);
  });

  it('revalidates every 90 seconds with the opt-in, and others keep 240', async () => {
    const transport = vi.fn<Transport>();
    transport.mockResolvedValueOnce(ok(ADMIN));
    transport.mockResolvedValueOnce({
      status: 'not_modified',
      etag: ETAG_1,
      stale: false,
      fetchedAt: '2026-11-28T00:01:30.000Z',
    });
    const secrets = createSecrets(transport, { settings: true });
    await secrets.setting('ADMIN_CREDENTIAL_ACCEPT');
    await advance(89);
    await secrets.setting('ADMIN_CREDENTIAL_ACCEPT');
    expect(transport).toHaveBeenCalledTimes(1);
    await advance(2);
    await secrets.setting('ADMIN_CREDENTIAL_ACCEPT');
    await advance(0);
    expect(transport).toHaveBeenCalledTimes(2);
    expect(transport.mock.calls[1]?.[0]).toEqual({ ifNoneMatch: ETAG_1, settings: true });

    const plain = vi.fn<Transport>(async () => ok());
    const legacy = createSecrets(plain);
    await legacy.get(SECRET);
    await advance(91);
    await legacy.get(SECRET);
    expect(plain).toHaveBeenCalledTimes(1);
  });

  it('treats invalid_request from an older STS as unavailable, keeps its bundle and never drops the opt-in', async () => {
    const bodies: unknown[] = [];
    const responses = [
      new Response(JSON.stringify(ok(ADMIN)), { status: 200 }),
      new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 }),
      new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 }),
      new Response(JSON.stringify(ok({ ...ADMIN }, ETAG_2)), { status: 200 }),
    ];
    const fetchFn = vi.fn<typeof fetch>(async (_url, init) => {
      const body = init?.body;
      bodies.push(typeof body === 'string' ? JSON.parse(body) : null);
      const next = responses.shift();
      if (next === undefined) throw new Error('no more responses');
      return next;
    });
    const secrets = createHttpSecrets({
      stsUrl: 'https://sts.kiloapps.io',
      getIdentityToken: () => 'identity-token',
      fetch: fetchFn,
      settings: true,
    });
    await secrets.setting('ADMIN_CREDENTIAL_ACCEPT');

    // The held bundle keeps serving while the rolled-back STS refuses the field.
    await advance(91);
    expect(await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 1)).toMatchObject({
      state: 'delivered',
      value: 'legacy-and-sts',
    });
    expect(await secrets.get(SECRET)).toBe('ae-token');
    await advance(10);
    await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 1);
    await advance(10);
    await within(secrets.setting('ADMIN_CREDENTIAL_ACCEPT'), 1);
    expect(bodies.length).toBeGreaterThanOrEqual(3);
    for (const body of bodies) expect(body).toMatchObject({ settings: true });

    // A cold isolate against that STS gets no bundle: every setting reads unavailable.
    const cold = createHttpSecrets({
      stsUrl: 'https://sts.kiloapps.io',
      getIdentityToken: () => 'identity-token',
      fetch: async () =>
        new Response(JSON.stringify({ error: 'invalid_request' }), { status: 400 }),
      settings: true,
    });
    expect(await within(cold.setting('ADMIN_CREDENTIAL_ACCEPT'), 25)).toEqual({
      state: 'unavailable',
    });
  });
});
