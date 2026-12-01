import { describe, expect, it } from 'vitest';
import { type Env, readConfig } from '../../src/env';
import { getLoginRotationStub } from '../../src/dos/stubs';
import { HYPERDRIVE_CONFIG_IDS, rotationSettings } from '../../src/rotation/config';
import { loginRotationStep } from '../../src/scheduled';
import { config, env } from './test-env';

/** Any bound Hyperdrive config: the settings only check that the replica binding exists. */
const hyperdrive = env.IDENTITY_STORE;

/** The rotation object namespace, made to throw, proving a step never reached it. */
const untouchable: Env['UTS_LOGIN_ROTATION_DO'] = new Proxy(env.UTS_LOGIN_ROTATION_DO, {
  get() {
    throw new Error('the rotation object was reached');
  },
});

describe('the login rotation switch', () => {
  it('is off by default: the object does nothing and the cron step never calls it', async () => {
    expect(config.loginRotation).toEqual({ status: 'off' });
    expect(await getLoginRotationStub(env, config).run()).toEqual({ status: 'off' });
    await loginRotationStep({ ...env, UTS_LOGIN_ROTATION_DO: untouchable }, config);
  });

  it('refuses phase reads from a different environment', async () => {
    const other = env.UTS_LOGIN_ROTATION_DO.getByName('staging:login-rotation');
    await expect(Promise.resolve(other.phase())).rejects.toThrow('was not created by its name');
    await expect(getLoginRotationStub(env, config).phase()).resolves.toMatchObject({
      switchedAt: {},
    });
  });

  it('reports a misconfigured environment that turned it on without its bindings', () => {
    const on: Env = { ...env, LOGIN_ROTATION: 'on' };
    expect(rotationSettings(on, readConfig(on))).toEqual({
      status: 'misconfigured',
      missing: [
        'IDENTITY_STORE_REPLICA',
        'MANAGER_BASE_URL',
        'UTS_LOCAL_SECRETS',
        'CLOUDFLARE_API_BASE_URL',
      ],
    });
  });

  it('runs development against its stand-ins with the shortened timing', () => {
    const on: Env = {
      ...env,
      LOGIN_ROTATION: 'on',
      LOGIN_ROTATION_PERIOD_SECONDS: '5',
      MANAGER_BASE_URL: 'http://127.0.0.1:9562',
      CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9563',
      UTS_LOCAL_SECRETS: '{}',
      IDENTITY_STORE_REPLICA: hyperdrive,
    };
    const settings = rotationSettings(on, readConfig(on));
    expect(settings).toMatchObject({
      status: 'on',
      timing: { periodMs: 5000, offPeakUtcHours: null },
      cloudflare: {
        baseUrl: 'http://127.0.0.1:9563',
        configIds: HYPERDRIVE_CONFIG_IDS.development,
      },
      pins: { app: { kind: 'loopback' }, pat: { kind: 'loopback' }, reader: { kind: 'loopback' } },
    });
  });

  it('reads the switch token from STS in development wherever STS is bound, as the secrets do', () => {
    const { UTS_LOCAL_SECRETS: _local, ...withoutLocal } = env;
    const on: Env = {
      ...withoutLocal,
      LOGIN_ROTATION: 'on',
      MANAGER_BASE_URL: 'http://127.0.0.1:9562',
      CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9563',
      STS: { getBundle: () => Promise.reject(new Error('unused')) },
      IDENTITY_STORE_REPLICA: hyperdrive,
    };
    expect(rotationSettings(on, readConfig(on))).toMatchObject({ status: 'on' });
  });

  it('stays misconfigured in production until STS is bound and the origins are pinned', () => {
    const production: Env = {
      ...env,
      UTS_ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      PAT_LOOKUP_CONNECTIONS: '32',
      WEBAUTHN_RP_ID: 'app.kilo.ai',
      WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io',
      LOGIN_ROTATION: 'on',
      IDENTITY_STORE_REPLICA: hyperdrive,
    };
    expect(rotationSettings(production, readConfig(production))).toEqual({
      status: 'misconfigured',
      missing: ['STS', 'ORIGIN_PINS'],
    });
    const bound: Env = {
      ...production,
      STS: { getBundle: () => Promise.reject(new Error('unused')) },
    };
    // Staging and production pin no identity-store origin before the rotation phase.
    expect(rotationSettings(bound, readConfig(bound))).toEqual({
      status: 'misconfigured',
      missing: ['ORIGIN_PINS'],
    });
    expect(() =>
      readConfig({ ...production, CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:1' })
    ).toThrow('only development names a Cloudflare API stand-in');
    expect(() => readConfig({ ...production, LOGIN_ROTATION: 'yes' })).toThrow();
  });
});
