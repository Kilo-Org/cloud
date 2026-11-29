import type { Secrets } from '@kilocode/secrets-client';
import {
  STS_ISSUERS,
  SwitchUnavailableError,
  isSettingValue,
  type SettingName,
  type SettingRead,
} from '@kilocode/sts-contracts';
import { createStsSettingReader, type StsSettingReader } from './sts-secret-transport';
import { createSwitchReader, createVercelSwitchReader } from './sts-switch';

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  STS_URL: 'https://sts.kiloapps.io',
  INTERNAL_API_SECRET: 'env-only-secret',
}));

jest.mock('@vercel/functions', () => ({
  getCache: jest.fn(() => ({})),
  waitUntil: jest.fn(),
}));

jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => async () => 'identity-token'),
}));

type State = 'delivered' | 'absent' | 'unavailable';

function settingReader(state: State, value: string): StsSettingReader {
  return async <N extends SettingName>(name: N): Promise<SettingRead<N>> => {
    if (state === 'absent') return { state: 'absent' };
    if (state === 'unavailable') return { state: 'unavailable' };
    if (!isSettingValue(name, value)) throw new Error('test value outside the registry');
    return { state: 'delivered', value, version: 5 };
  };
}

const CASES = [
  {
    kind: 'source',
    name: 'VERCEL_SECRETS_SOURCE',
    variable: 'SECRETS_SOURCE',
    delivered: 'sts',
    env: 'env',
  },
  {
    kind: 'sender',
    name: 'WEB_INTERNAL_SENDER_AUTH',
    variable: 'WEB_INTERNAL_SENDER_AUTH',
    delivered: 'sts',
    env: 'legacy',
  },
  {
    kind: 'receiver',
    name: 'USAGE_RECORD_AUTH',
    variable: 'USAGE_RECORD_AUTH',
    delivered: 'sts',
    env: 'dual',
  },
] as const;

beforeEach(() => {
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('readSwitch on Vercel', () => {
  it.each(CASES)('serves a delivered $kind setting', async entry => {
    const read = createSwitchReader({
      load: async () => settingReader('delivered', entry.delivered),
      env: variable => (variable === entry.variable ? entry.env : undefined),
    });
    expect(await read(entry.name)).toBe(entry.delivered);
  });

  it.each(CASES)(
    'reads an absent $kind setting from its variable, else the default',
    async entry => {
      const variables: Record<string, string | undefined> = { [entry.variable]: entry.env };
      const read = createSwitchReader({
        load: async () => settingReader('absent', entry.delivered),
        env: variable => variables[variable],
      });
      expect(await read(entry.name)).toBe(entry.env);
      variables[entry.variable] = undefined;
      expect(await read(entry.name)).not.toBe(entry.delivered);
    }
  );

  it.each(CASES)('applies onUnavailable to an unavailable $kind setting', async entry => {
    const read = createSwitchReader({
      load: async () => settingReader('unavailable', entry.delivered),
      env: variable => (variable === entry.variable ? entry.env : undefined),
    });
    if (entry.kind === 'source') {
      expect(await read(entry.name)).toBe(entry.env);
      return;
    }
    const error = await read(entry.name).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SwitchUnavailableError);
    expect(error).toMatchObject({ reason: 'unavailable', retryable: true });
  });

  it('reads a transport that fails to load as unavailable, and loads again on the next read', async () => {
    const load = jest
      .fn<Promise<StsSettingReader>, []>()
      .mockRejectedValueOnce(new Error('module failed'))
      .mockResolvedValueOnce(settingReader('delivered', 'sts'));
    const read = createSwitchReader({ load, env: () => undefined });
    await expect(read('WEB_INTERNAL_SENDER_AUTH')).rejects.toBeInstanceOf(SwitchUnavailableError);
    expect(await read('WEB_INTERNAL_SENDER_AUTH')).toBe('sts');
    expect(load).toHaveBeenCalledTimes(2);
  });

  it('reads a deployment whose STS_URL is not its issuer as unavailable, building no client', async () => {
    const createSecrets = jest.fn<Secrets, [string]>();
    const read = createSwitchReader({
      load: async () =>
        createStsSettingReader({
          runtime: { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' },
          stsUrl: STS_ISSUERS.staging,
          createSecrets,
          waitUntil: () => {},
        }),
      env: variable => (variable === 'SECRETS_SOURCE' ? 'sts' : undefined),
    });
    expect(await read('VERCEL_SECRETS_SOURCE')).toBe('sts');
    await expect(read('USAGE_RECORD_AUTH')).rejects.toMatchObject({ reason: 'unavailable' });
    expect(createSecrets).not.toHaveBeenCalled();
  });

  it('pins a warm Vercel reader to its original deployment grants on full omission', async () => {
    jest.replaceProperty(process, 'env', {
      NODE_ENV: 'test',
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: 'production',
    });
    const fetchedAt = '2026-11-28T00:00:00.000Z';
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.parse(fetchedAt));
    const bundle = {
      status: 'ok',
      workload: 'web',
      environment: 'production',
      fetchedAt,
      stale: false,
      secrets: {},
      missing: [],
    };
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(
        Response.json({
          ...bundle,
          etag: '"0123456789abcdef"',
          settings: {
            USAGE_RECORD_AUTH: { state: 'delivered', value: 'sts', version: 1 },
            WEB_INTERNAL_SENDER_AUTH: { state: 'delivered', value: 'sts', version: 1 },
          },
        })
      )
      .mockResolvedValueOnce(Response.json({ ...bundle, etag: '"fedcba9876543210"' }));
    const pins: SettingName[] = ['USAGE_RECORD_AUTH', 'WEB_INTERNAL_SENDER_AUTH'];
    const read = createVercelSwitchReader(pins);
    pins.length = 0;

    expect(await read('USAGE_RECORD_AUTH')).toBe('sts');
    expect(await read('WEB_INTERNAL_SENDER_AUTH')).toBe('sts');
    expect(fetch).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(Date.parse(fetchedAt) + 301_000);
    await expect(read('USAGE_RECORD_AUTH')).rejects.toMatchObject({ reason: 'unavailable' });
    await expect(read('WEB_INTERNAL_SENDER_AUTH')).rejects.toMatchObject({ reason: 'unavailable' });
    expect(fetch).toHaveBeenCalledTimes(2);
  });
});
