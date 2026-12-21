import { createExecutionContext } from 'cloudflare:test';
import { describe, expect, it } from 'vitest';
import { type Env, readConfig } from '../../src/env';
import { getLoginRotationStub } from '../../src/dos/stubs';
import { HYPERDRIVE_CONFIG_IDS, rotationSettings } from '../../src/rotation/config';
import { rotationCredentials } from '../../src/rotation/secrets';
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
    const other = env.UTS_LOGIN_ROTATION_DO.getByName('production:login-rotation');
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
        'UTS_LOCAL_ROTATION_SECRETS',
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
      UTS_LOCAL_ROTATION_SECRETS: '{}',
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

  it('reads the requested login seed only from the dedicated STS bundle', async () => {
    const on: Env = {
      ...env,
      LOGIN_ROTATION: 'on',
      MANAGER_BASE_URL: 'http://127.0.0.1:9562',
      CLOUDFLARE_API_BASE_URL: 'http://127.0.0.1:9563',
      UTS_LOCAL_ROTATION_SECRETS: 'invalid JSON',
      STS: {
        getBundle: async () => {
          throw new Error('the runtime bundle was read');
        },
      },
      STS_ROTATION: {
        getBundle: async () => ({
          status: 'ok',
          workload: 'uts-login-rotation',
          environment: 'development',
          etag: '"synthetic-rotation-bundle"',
          stale: false,
          fetchedAt: new Date().toISOString(),
          secrets: {
            UTS_DB_LOGIN_SEED_APP_A: { value: 'first', version: 1 },
            UTS_DB_LOGIN_SEED_APP_B: { value: 'second', version: 1 },
          },
          missing: ['UTS_DB_LOGIN_SEED_PAT_A'],
        }),
      },
      IDENTITY_STORE_REPLICA: hyperdrive,
    };
    const settings = rotationSettings(on, readConfig(on));
    if (settings.status !== 'on') throw new Error('expected rotation settings');
    const credentials = rotationCredentials(
      settings.credentials,
      createExecutionContext(),
      on,
      'development'
    );
    await expect(credentials.readLoginSeed('uts_app_b')).resolves.toEqual({
      status: 'present',
      value: 'second',
    });
    await expect(credentials.readLoginSeed('uts_pat_a')).resolves.toEqual({ status: 'missing' });
    await expect(credentials.readLoginSeed('uts_pat_b')).resolves.toMatchObject({
      status: 'refused',
    });
  });

  it('refuses the local fixture and runtime bundle in production', () => {
    const production: Env = {
      ...env,
      UTS_ENVIRONMENT: 'production',
      DO_JURISDICTION: 'eu',
      PAT_LOOKUP_CONNECTIONS: '32',
      WEBAUTHN_RP_ID: 'app.kilo.ai',
      WEBAUTHN_ORIGINS: 'https://uts.kiloapps.io',
      LOGIN_ROTATION: 'on',
      STS: { getBundle: () => Promise.reject(new Error('unused')) },
      UTS_LOCAL_ROTATION_SECRETS: '{}',
      IDENTITY_STORE_REPLICA: hyperdrive,
    };
    expect(rotationSettings(production, readConfig(production))).toEqual({
      status: 'misconfigured',
      missing: ['STS_ROTATION', 'ORIGIN_PINS'],
    });
    const bound: Env = {
      ...production,
      STS_ROTATION: { getBundle: () => Promise.reject(new Error('unused')) },
    };
    // Production pins no identity-store origin before the rotation phase.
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
