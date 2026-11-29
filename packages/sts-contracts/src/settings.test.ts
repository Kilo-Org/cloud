import { describe, expect, it, vi } from 'vitest';
import { BundleRequestSchema, BundleResultSchema } from './bundle';
import {
  SETTINGS,
  SETTING_NAMES,
  SettingNameSchema,
  SwitchUnavailableError,
  isSettingName,
  isSettingValue,
  resolveSwitch,
  settingValueSchema,
  switchFallbackMarker,
  type SettingName,
  type SettingRead,
  type SwitchSources,
} from './settings';

type TestRead = { state: 'delivered'; value: string; version: number } | { state: 'unavailable' };

/** Settings missing from `reads` are absent. */
function sources(
  reads: ReadonlyArray<readonly [SettingName, TestRead]>,
  variables: Record<string, string> = {}
) {
  const byName = new Map(reads);
  const onFallback = vi.fn<SwitchSources['onFallback']>();
  const source: SwitchSources = {
    setting: async <N extends SettingName>(name: N): Promise<SettingRead<N>> => {
      const read = byName.get(name);
      if (read === undefined) return { state: 'absent' };
      if (read.state === 'unavailable') return read;
      if (!isSettingValue(name, read.value)) throw new Error('test read outside the registry');
      return { state: 'delivered', value: read.value, version: read.version };
    },
    env: variable => variables[variable],
    onFallback,
  };
  return { source, onFallback };
}

const UNAVAILABLE: TestRead = { state: 'unavailable' };

describe('settings registry', () => {
  it('lists every name once, with its default and fixed env value among its values', () => {
    expect(Object.keys(SETTINGS).sort()).toEqual([...SETTING_NAMES].sort());
    for (const name of SETTING_NAMES) {
      const spec = SETTINGS[name];
      const values: readonly string[] = spec.values;
      expect(values).toContain(spec.default);
      expect(new Set(values).size).toBe(values.length);
      for (const value of values) expect(value.length).toBeLessThanOrEqual(64);
      if (spec.env.invalid.kind === 'value') expect(values).toContain(spec.env.invalid.value);
    }
  });

  it('keeps env only for sources; senders and receivers refuse', () => {
    for (const name of SETTING_NAMES) {
      expect([name, SETTINGS[name].onUnavailable]).toEqual([
        name,
        SETTINGS[name].kind === 'source' ? 'env' : 'refuse',
      ]);
    }
    expect(SETTING_NAMES.filter(name => SETTINGS[name].kind === 'source')).toEqual([
      'SECRETS_SOURCE',
      'VERCEL_SECRETS_SOURCE',
      'SECRETS_COMPARE_ENABLED',
    ]);
  });

  it('falls back only to a registered switch with the same values', () => {
    for (const name of SETTING_NAMES) {
      const unset = SETTINGS[name].env.unset;
      if (unset.kind !== 'fallback') continue;
      expect(isSettingName(unset.name)).toBe(true);
      if (!isSettingName(unset.name)) continue;
      expect(SETTINGS[unset.name].values).toEqual(SETTINGS[name].values);
    }
  });

  it('validates names and values', () => {
    expect(SettingNameSchema.safeParse('SECRETS_SOURCE').success).toBe(true);
    expect(SettingNameSchema.safeParse('NOT_A_SETTING').success).toBe(false);
    expect(settingValueSchema('SECRETS_SOURCE').safeParse('sts').success).toBe(true);
    expect(settingValueSchema('SECRETS_SOURCE').safeParse('env').success).toBe(false);
    expect(isSettingValue('VERCEL_SECRETS_SOURCE', 'env')).toBe(true);
  });
});

describe('bundle contract', () => {
  const ok = {
    status: 'ok',
    workload: 'o11y',
    environment: 'production',
    etag: '"0123456789abcdef"',
    stale: false,
    fetchedAt: '2026-11-28T00:00:00.000Z',
    secrets: {},
    missing: [],
  };

  it('accepts the settings opt-in and refuses any other value of it', () => {
    expect(BundleRequestSchema.safeParse({ settings: true }).success).toBe(true);
    expect(BundleRequestSchema.safeParse({}).success).toBe(true);
    expect(BundleRequestSchema.safeParse({ settings: false }).success).toBe(false);
  });

  it('parses an answer with and without settings, and stays strict', () => {
    expect(BundleResultSchema.safeParse(ok).success).toBe(true);
    expect(
      BundleResultSchema.safeParse({
        ...ok,
        settings: {
          ADMIN_CREDENTIAL_ACCEPT: { state: 'delivered', value: 'sts-only', version: 2 },
          WEB_INTERNAL_AUTH: { state: 'unavailable' },
          API_METRICS_CREDENTIAL_ACCEPT: { state: 'absent' },
        },
      }).success
    ).toBe(true);
    expect(BundleResultSchema.safeParse({ ...ok, extra: true }).success).toBe(false);
    for (const settings of [
      { lower: { state: 'delivered', value: 'x', version: 1 } },
      { SECRETS_SOURCE: { state: 'delivered', value: 'x'.repeat(65), version: 1 } },
      { SECRETS_SOURCE: { value: 'sts', version: 1 } },
      { SECRETS_SOURCE: { state: 'unavailable', value: 'sts' } },
      { SECRETS_SOURCE: { state: 'absent', value: 'sts' } },
    ]) {
      expect(BundleResultSchema.safeParse({ ...ok, settings }).success).toBe(false);
    }
  });
});

describe('resolveSwitch', () => {
  it.each([
    ['source', 'SECRETS_SOURCE', 'sts'],
    ['sender', 'WEB_INTERNAL_AUTH', 'sts'],
    ['receiver', 'INTERNAL_CREDENTIAL_ACCEPT', 'sts-only'],
  ] as const)('serves a delivered %s value over its variable', async (_kind, name, value) => {
    const { source, onFallback } = sources([[name, { state: 'delivered', value, version: 4 }]], {
      [SETTINGS[name].env.name]: SETTINGS[name].default,
    });
    expect(await resolveSwitch(name, source)).toBe(value);
    expect(onFallback).not.toHaveBeenCalled();
  });

  it.each([
    ['source', 'SECRETS_SOURCE', 'sts'],
    ['sender', 'WEB_INTERNAL_AUTH', 'sts'],
    ['receiver', 'INTERNAL_CREDENTIAL_ACCEPT', 'legacy-and-sts'],
  ] as const)(
    'reads an absent %s from its variable, else the default',
    async (_kind, name, value) => {
      const set = sources([], { [SETTINGS[name].env.name]: value });
      expect(await resolveSwitch(name, set.source)).toBe(value);
      expect(set.onFallback).toHaveBeenCalledWith(name, 'absent');
      expect(await resolveSwitch(name, sources([]).source)).toBe(SETTINGS[name].default);
    }
  );

  it('reads an unavailable source from its variable', async () => {
    const { source, onFallback } = sources(
      [
        ['SECRETS_SOURCE', UNAVAILABLE],
        ['SECRETS_COMPARE_ENABLED', UNAVAILABLE],
      ],
      { SECRETS_SOURCE: 'sts', SECRETS_COMPARE_ENABLED: 'true' }
    );
    expect(await resolveSwitch('SECRETS_SOURCE', source)).toBe('sts');
    expect(await resolveSwitch('SECRETS_COMPARE_ENABLED', source)).toBe('true');
    expect(onFallback).toHaveBeenCalledWith('SECRETS_SOURCE', 'unavailable');
  });

  it.each([
    ['sender', 'WEB_INTERNAL_AUTH'],
    ['receiver', 'INTERNAL_CREDENTIAL_ACCEPT'],
  ] as const)(
    'refuses an unavailable %s with a retryable error, whatever its variable',
    async (_kind, name) => {
      const { source, onFallback } = sources([[name, UNAVAILABLE]], {
        [SETTINGS[name].env.name]: SETTINGS[name].default,
      });
      const error = await resolveSwitch(name, source).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(SwitchUnavailableError);
      expect(error).toMatchObject({ setting: name, reason: 'unavailable', retryable: true });
      expect(onFallback).toHaveBeenCalledWith(name, 'unavailable');
    }
  );

  it('reads each variable as its parser did before settings existed', async () => {
    const value = (name: SettingName, variable: string) =>
      resolveSwitch(name, sources([], { [SETTINGS[name].env.name]: variable }).source).catch(
        (error: unknown) => (error instanceof SwitchUnavailableError ? error.reason : error)
      );
    // Empty: unset for `senderAuth`-style senders and receivers, refused where the parser refused it.
    expect(await value('WEB_INTERNAL_AUTH', '')).toBe('legacy');
    expect(await value('INTERNAL_CREDENTIAL_ACCEPT', '')).toBe('legacy-only');
    expect(await value('USAGE_WRITER_AUTH', '')).toBe('invalid_env');
    expect(await value('USAGE_PUBLISHER_AUTH', '')).toBe('invalid_env');
    expect(await value('SECRETS_SOURCE', '')).toBe('invalid_env');
    // Another value: refused, or the parser's fixed value.
    expect(await value('WEB_INTERNAL_AUTH', 'STS')).toBe('invalid_env');
    expect(await value('KILO_AI_GATEWAY_SECURE_PROXY_CREDENTIAL_ACCEPT', 'open')).toBe(
      'invalid_env'
    );
    expect(await value('VERCEL_SECRETS_SOURCE', 'secrets-store')).toBe('invalid_env');
    expect(await value('BOUNCER_CLIENT_AUTH', 'typo')).toBe('legacy');
    expect(await value('STS_AUTH', 'typo')).toBe('legacy');
    expect(await value('SECRETS_COMPARE_ENABLED', 'yes')).toBe('false');
    expect(await value('SECRETS_COMPARE_ENABLED', '')).toBe('false');
    // Vercel reads `SECRETS_SOURCE` under its own setting name.
    expect(await value('VERCEL_SECRETS_SOURCE', 'sts')).toBe('sts');
  });

  it('refuses an invalid variable as a configuration error, not a retryable one', async () => {
    const error = await resolveSwitch(
      'WEB_INTERNAL_AUTH',
      sources([], { WEB_INTERNAL_AUTH: 'nope' }).source
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ reason: 'invalid_env', retryable: false });
  });

  it('follows API_METRICS_CREDENTIAL_ACCEPT through to ADMIN_CREDENTIAL_ACCEPT when it is unset', async () => {
    const delivered = sources([
      ['ADMIN_CREDENTIAL_ACCEPT', { state: 'delivered', value: 'sts-only', version: 1 }],
    ]);
    expect(await resolveSwitch('API_METRICS_CREDENTIAL_ACCEPT', delivered.source)).toBe('sts-only');
    const fromEnv = sources([], {
      ADMIN_CREDENTIAL_ACCEPT: 'legacy-and-sts',
      API_METRICS_CREDENTIAL_ACCEPT: '',
    });
    expect(await resolveSwitch('API_METRICS_CREDENTIAL_ACCEPT', fromEnv.source)).toBe(
      'legacy-and-sts'
    );
    const own = sources([], {
      ADMIN_CREDENTIAL_ACCEPT: 'disabled',
      API_METRICS_CREDENTIAL_ACCEPT: 'sts-only',
    });
    expect(await resolveSwitch('API_METRICS_CREDENTIAL_ACCEPT', own.source)).toBe('sts-only');
  });

  it('refuses a valid API metrics override if the base admin variable is invalid', async () => {
    const { source } = sources([], {
      ADMIN_CREDENTIAL_ACCEPT: 'sts',
      API_METRICS_CREDENTIAL_ACCEPT: 'sts-only',
    });
    await expect(resolveSwitch('API_METRICS_CREDENTIAL_ACCEPT', source)).rejects.toMatchObject({
      setting: 'ADMIN_CREDENTIAL_ACCEPT',
      reason: 'invalid_env',
      retryable: false,
    });
  });

  it('logs one switch_fallback marker per name and state', () => {
    const log = vi.fn();
    const mark = switchFallbackMarker(log);
    mark('SECRETS_SOURCE', 'absent');
    mark('SECRETS_SOURCE', 'absent');
    mark('SECRETS_SOURCE', 'unavailable');
    mark('WEB_INTERNAL_AUTH', 'absent');
    expect(log.mock.calls).toEqual([
      [{ marker: 'switch_fallback', setting: 'SECRETS_SOURCE', state: 'absent' }],
      [{ marker: 'switch_fallback', setting: 'SECRETS_SOURCE', state: 'unavailable' }],
      [{ marker: 'switch_fallback', setting: 'WEB_INTERNAL_AUTH', state: 'absent' }],
    ]);
  });
});
