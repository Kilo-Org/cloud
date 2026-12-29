import {
  CHAOS_AUTH_AUDIENCE,
  CHAOS_AUTH_CALLBACK_ORIGIN_ENV,
  CHAOS_AUTH_CALLBACK_PATH,
  CHAOS_AUTH_WORKLOAD,
  chaosAuthCallbackAction,
  chaosAuthClient,
} from './chaos-auth-clients';

const LOCAL_ORIGIN = 'http://localhost:3100';
const PRODUCTION_ORIGIN = 'https://chaos.kilo.test';
const PRODUCTION_RUNTIME = {
  VERCEL: '1',
  VERCEL_ENV: 'production',
  VERCEL_TARGET_ENV: 'production',
};

describe('chaosAuthClient', () => {
  it('registers the kilo-chaos audience with its fixed callback path', () => {
    const runtime = { [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: LOCAL_ORIGIN };

    expect(chaosAuthClient(CHAOS_AUTH_AUDIENCE, runtime)).toEqual({
      audience: 'kilo-chaos',
      workload: CHAOS_AUTH_WORKLOAD,
      callbackOrigin: LOCAL_ORIGIN,
      callbackPath: CHAOS_AUTH_CALLBACK_PATH,
    });
    expect(chaosAuthCallbackAction(CHAOS_AUTH_AUDIENCE, runtime)).toBe(
      `${LOCAL_ORIGIN}/api/auth/kilo/callback`
    );
  });

  it.each([
    ['an origin URL', 'https://chaos.kilo.test'],
    ['another audience', 'pages'],
    ['an upper-case audience', 'KILO-CHAOS'],
    ['an empty audience', ''],
  ])('refuses %s as an audience', (_name, audience) => {
    expect(
      chaosAuthClient(audience, { [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: LOCAL_ORIGIN })
    ).toBeNull();
  });

  it.each([
    ['unset', undefined],
    ['empty', ''],
    ['blank', ' '],
    ['padded', ` ${LOCAL_ORIGIN}`],
    ['with a trailing slash', `${LOCAL_ORIGIN}/`],
    ['with a path', `${LOCAL_ORIGIN}/api/auth/kilo/callback`],
    ['with a query', `${LOCAL_ORIGIN}/?next=1`],
    ['with a fragment', `${LOCAL_ORIGIN}/#fragment`],
    ['with userinfo', 'http://user:pass@localhost:3100'],
    ['a non-loopback http origin in development', 'http://chaos.kilo.test'],
    ['a non-URL value', 'not-a-url'],
  ])('keeps registration closed for an origin that is %s', (_name, origin) => {
    const runtime = origin === undefined ? {} : { [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: origin };

    expect(chaosAuthClient(CHAOS_AUTH_AUDIENCE, runtime)).toBeNull();
    expect(chaosAuthCallbackAction(CHAOS_AUTH_AUDIENCE, runtime)).toBeNull();
  });

  it('accepts an HTTPS origin outside production', () => {
    expect(
      chaosAuthClient(CHAOS_AUTH_AUDIENCE, { [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: PRODUCTION_ORIGIN })
        ?.callbackOrigin
    ).toBe(PRODUCTION_ORIGIN);
  });

  it('keeps production registration disabled by default', () => {
    expect(chaosAuthClient(CHAOS_AUTH_AUDIENCE, PRODUCTION_RUNTIME)).toBeNull();
    expect(
      chaosAuthClient(CHAOS_AUTH_AUDIENCE, {
        ...PRODUCTION_RUNTIME,
        [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: '',
      })
    ).toBeNull();
  });

  it('never accepts a loopback HTTP origin in production', () => {
    expect(
      chaosAuthClient(CHAOS_AUTH_AUDIENCE, {
        ...PRODUCTION_RUNTIME,
        [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: LOCAL_ORIGIN,
      })
    ).toBeNull();
  });

  it('registers a production client only when the manifest explicitly sets an HTTPS origin', () => {
    expect(
      chaosAuthClient(CHAOS_AUTH_AUDIENCE, {
        ...PRODUCTION_RUNTIME,
        [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: PRODUCTION_ORIGIN,
      })?.callbackOrigin
    ).toBe(PRODUCTION_ORIGIN);
  });

  it.each([
    ['preview', { VERCEL: '1', VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'preview' }],
    ['staging', { VERCEL: '1', VERCEL_ENV: 'staging', VERCEL_TARGET_ENV: 'production' }],
    ['partial production labels', { VERCEL_ENV: 'production' }],
  ])('closes registration on a %s deployment', (_name, runtime) => {
    expect(
      chaosAuthClient(CHAOS_AUTH_AUDIENCE, {
        ...runtime,
        [CHAOS_AUTH_CALLBACK_ORIGIN_ENV]: PRODUCTION_ORIGIN,
      })
    ).toBeNull();
  });
});
