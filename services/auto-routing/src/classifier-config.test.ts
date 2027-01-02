import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts/classifier';
import {
  CLASSIFIER_MODEL_CONFIG_KEY,
  clearClassifierConfigCache,
  getClassifierModel,
  getClassifierModelInfo,
  getShadowRoutingTable,
  SHADOW_ROUTING_TABLE_CONFIG_KEY,
  getManualSampleRate,
  DEFAULT_MANUAL_SAMPLE_RATE,
  MANUAL_SAMPLE_RATE_CONFIG_KEY,
  MANUAL_LABELING_ENABLED,
  MANUAL_RATE_FAIL_CLOSED,
} from './classifier-config';
import { CLASSIFIER_WINNER_KV_KEY } from '@kilocode/auto-routing-contracts';
import { stsBinding } from './test-support/sts-bundle';

type ClassifierEnvStub = Pick<
  Env,
  'AUTO_ROUTING_CONFIG' | 'BENCHMARK_SERVICE' | 'STS' | 'STS_BROKER_CALLER_HMAC_KEY'
>;

/** A bundle reader that also mints the benchmark token the always-STS origin reads ask for. */
function mintingSts(secrets: Record<string, string | undefined>) {
  return {
    ...stsBinding(secrets),
    async mintTokens(request: { tokens: { audience: string; scope: string }[] }) {
      return {
        status: 'ok' as const,
        tokens: request.tokens.map(({ audience, scope }) => ({
          status: 'issued' as const,
          audience,
          scope,
          token: 'minted-benchmark-token',
          jti: `jti-${scope}`,
          expiresAt: Math.floor(Date.now() / 1000) + 300,
        })),
      };
    },
  };
}

const EXAMPLE_WINNER = {
  engine: 'system-one',
  model: 'cloudflare/clef',
  runId: 'run-abc',
  accuracy: 0.95,
  generatedAt: '2026-06-11T00:00:00.000Z',
};

type EnvSetup = {
  env: ClassifierEnvStub;
  configGet: ReturnType<typeof vi.fn>;
  configPut: ReturnType<typeof vi.fn>;
  benchmarkFetch: ReturnType<typeof vi.fn>;
};

function makeEnv(opts: {
  overrideModel?: string | null;
  winnerKvValue?: string | null;
  originWinner?: Record<string, unknown> | null;
  originStatus?: number;
  originThrow?: boolean;
  onPut?: (key: string, value: string, options: unknown) => void;
}): EnvSetup {
  const configGet = vi.fn(async (key: string) => {
    if (key === CLASSIFIER_MODEL_CONFIG_KEY) {
      return opts.overrideModel === undefined ? null : opts.overrideModel;
    }
    if (key === CLASSIFIER_WINNER_KV_KEY) {
      return opts.winnerKvValue === undefined ? null : opts.winnerKvValue;
    }
    return null;
  });
  const configPut = vi.fn(async (key: string, value: string, options: unknown) => {
    opts.onPut?.(key, value, options);
  });
  const benchmarkFetch = vi.fn(async () => {
    if (opts.originThrow) throw new Error('benchmark unavailable');
    return {
      ok: opts.originStatus === undefined ? true : opts.originStatus < 400,
      status: opts.originStatus ?? 200,
      json: async () => ({
        winner: opts.originWinner !== undefined ? opts.originWinner : null,
      }),
    };
  });

  const env: ClassifierEnvStub = {
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    AUTO_ROUTING_CONFIG: {
      get: configGet,
      getWithMetadata: async (key: string) => ({
        value: await configGet(key),
        metadata: null,
      }),
      put: configPut,
    },
    BENCHMARK_SERVICE: {
      fetch: benchmarkFetch,
    },
    STS: mintingSts({ INTERNAL_API_SECRET: 'test-secret' }),
  } as unknown as ClassifierEnvStub;

  return { env, configGet, configPut, benchmarkFetch };
}

describe('classifier config', () => {
  beforeEach(() => {
    clearClassifierConfigCache();
  });

  it('keeps the KV key shared with the benchmark replay harness stable', () => {
    expect(CLASSIFIER_MODEL_CONFIG_KEY).toBe('classifier_model');
  });

  it('falls back to the default classifier model when KV has no value', async () => {
    const { env, configGet } = makeEnv({});

    await expect(getClassifierModel(env)).resolves.toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(configGet).toHaveBeenCalledWith(CLASSIFIER_MODEL_CONFIG_KEY);
  });

  it('uses the trimmed classifier model from KV override', async () => {
    const { env } = makeEnv({ overrideModel: '  google/gemini-2.5-flash-lite  ' });
    await expect(getClassifierModel(env)).resolves.toBe('google/gemini-2.5-flash-lite');
  });

  it('falls back to the default classifier model when KV has a blank value', async () => {
    const { env } = makeEnv({ overrideModel: '   ' });
    await expect(getClassifierModel(env)).resolves.toBe(DEFAULT_CLASSIFIER_MODEL);
  });

  it('fails closed to the default classifier model when the KV read rejects', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const configGet = vi.fn(async () => {
      throw new Error('KV unavailable');
    });
    const env: ClassifierEnvStub = {
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
      AUTO_ROUTING_CONFIG: {
        get: configGet,
        getWithMetadata: async () => {
          throw new Error('KV unavailable');
        },
        put: vi.fn(async () => {}),
      } as unknown as KVNamespace,
      BENCHMARK_SERVICE: { fetch: vi.fn() } as unknown as Fetcher,
      STS: mintingSts({ INTERNAL_API_SECRET: 'secret' }),
    };

    await expect(getClassifierModel(env)).resolves.toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();
  });

  it('serves the benchmark winner from KV without calling origin', async () => {
    const { env, benchmarkFetch } = makeEnv({ winnerKvValue: JSON.stringify(EXAMPLE_WINNER) });
    const info = await getClassifierModelInfo(env);
    expect(info.benchmarkWinner).toBe(EXAMPLE_WINNER.model);
    expect(info.model).toBe(EXAMPLE_WINNER.model);
    expect(benchmarkFetch).not.toHaveBeenCalled();
  });

  it('fetches from origin on winner KV miss, writes to KV with expirationTtl, and returns winner', async () => {
    const puts: Array<{ key: string; value: string; options: unknown }> = [];
    const { env } = makeEnv({
      winnerKvValue: null,
      originWinner: EXAMPLE_WINNER,
      onPut: (key, value, options) => puts.push({ key, value, options }),
    });

    const info = await getClassifierModelInfo(env);
    expect(info.benchmarkWinner).toBe(EXAMPLE_WINNER.model);
    expect(
      puts.some(
        p =>
          p.key === CLASSIFIER_WINNER_KV_KEY &&
          (p.options as { expirationTtl: number }).expirationTtl === 3600
      )
    ).toBe(true);
  });

  it('falls back to default model when origin returns null winner', async () => {
    const { env } = makeEnv({ winnerKvValue: null, originWinner: null });
    const info = await getClassifierModelInfo(env);
    expect(info.benchmarkWinner).toBeNull();
    expect(info.model).toBe(DEFAULT_CLASSIFIER_MODEL);
  });

  it('falls back to default model when origin fails for the winner', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env } = makeEnv({ winnerKvValue: null, originThrow: true });
    await expect(getClassifierModel(env)).resolves.toBe(DEFAULT_CLASSIFIER_MODEL);
    warn.mockRestore();
  });

  it('ignores and does not cache a winner from a benchmark worker that predates System One', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { engine: _engine, ...preCutoverWinner } = EXAMPLE_WINNER;
    const { env, configPut } = makeEnv({
      winnerKvValue: null,
      originWinner: { ...preCutoverWinner, model: 'google/gemini-2.5-flash-lite' },
    });

    const info = await getClassifierModelInfo(env);

    expect(info.benchmarkWinner).toBeNull();
    expect(info.model).toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(configPut).not.toHaveBeenCalled();
    warn.mockRestore();
  });

  it('keeps a healthy admin override when the winner origin fails', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { env } = makeEnv({ overrideModel: 'override/model', originThrow: true });
    expect(await getClassifierModelInfo(env)).toEqual({
      model: 'override/model',
      override: 'override/model',
      benchmarkWinner: null,
    });
    warn.mockRestore();
  });

  it('override takes precedence over benchmark winner from origin', async () => {
    const { env } = makeEnv({
      overrideModel: 'openai/gpt-4o',
      winnerKvValue: null,
      originWinner: EXAMPLE_WINNER,
    });
    const info = await getClassifierModelInfo(env);
    expect(info.override).toBe('openai/gpt-4o');
    expect(info.model).toBe('openai/gpt-4o');
  });

  it('hands winner cache-miss writes to ctx.waitUntil and resolves before the put settles', async () => {
    let resolvePut!: () => void;
    const putPromise = new Promise<void>(resolve => {
      resolvePut = resolve;
    });
    const put = vi.fn(() => putPromise);
    const { env } = makeEnv({ winnerKvValue: null, originWinner: EXAMPLE_WINNER });
    env.AUTO_ROUTING_CONFIG.put = put as unknown as KVNamespace['put'];
    const until: Promise<unknown>[] = [];
    const ctx = {
      waitUntil(promise: Promise<unknown>) {
        until.push(promise);
      },
    } as unknown as Parameters<typeof getClassifierModelInfo>[1];

    // The KV put stays pending: the read must still resolve once the origin
    // fetch returns and the write is handed to the invocation.
    const info = await getClassifierModelInfo(env, ctx);
    expect(info.benchmarkWinner).toBe(EXAMPLE_WINNER.model);
    expect(put).toHaveBeenCalledWith(CLASSIFIER_WINNER_KV_KEY, expect.any(String), {
      expirationTtl: 3600,
      metadata: { writtenAt: expect.any(Number) },
    });
    const writePromise = until.at(-1);
    expect(writePromise).toBeDefined();
    let writeCompleted = false;
    void writePromise?.then(() => {
      writeCompleted = true;
    });
    await Promise.resolve();
    expect(writeCompleted).toBe(false);

    resolvePut();
    await writePromise;
    expect(writeCompleted).toBe(true);
  });
});

describe('shadow routing table config', () => {
  beforeEach(() => {
    clearClassifierConfigCache();
  });

  it('caches a missing shadow key without origin calls or writes', async () => {
    const { env, configGet, configPut, benchmarkFetch } = makeEnv({});
    await expect(getShadowRoutingTable(env)).resolves.toBeNull();
    await expect(getShadowRoutingTable(env)).resolves.toBeNull();
    expect(configGet).toHaveBeenCalledTimes(1);
    expect(configGet).toHaveBeenCalledWith(SHADOW_ROUTING_TABLE_CONFIG_KEY);
    expect(configPut).not.toHaveBeenCalled();
    expect(benchmarkFetch).not.toHaveBeenCalled();
  });

  it('validates and caches the candidate with the live routing table schema', async () => {
    const { env, configGet, configPut, benchmarkFetch } = makeEnv({});
    const table = {
      version: 'shadow-fixture',
      generatedAt: '2026-01-01T00:00:00.000Z',
      minAccuracy: 0.5,
      switchCostFactor: 2,
      bestAccuracySwitchThreshold: 0.05,
      source: 'benchmark',
      routes: {
        'implementation/code_generation': [
          { model: 'fixture/model', accuracy: 1, avgCostUsd: 0.01, meetsThreshold: true },
        ],
      },
    };
    configGet.mockResolvedValue(JSON.stringify(table));
    expect(await getShadowRoutingTable(env)).toMatchObject(table);
    expect(await getShadowRoutingTable(env)).toMatchObject(table);
    expect(configGet).toHaveBeenCalledTimes(1);
    expect(configPut).not.toHaveBeenCalled();
    expect(benchmarkFetch).not.toHaveBeenCalled();
  });

  it('drops unknown taxonomy and complexity keys from a skewed shadow table', async () => {
    const { env, configGet } = makeEnv({});
    configGet.mockResolvedValue(
      JSON.stringify({
        version: 'shadow-skewed',
        generatedAt: '2026-01-01T00:00:00.000Z',
        minAccuracy: 0.5,
        switchCostFactor: 2,
        source: 'benchmark',
        routes: {
          'implementation/code_generation': [
            { model: 'fixture/model', accuracy: 1, avgCostUsd: 0.01, meetsThreshold: true },
          ],
          'retired_taxonomy/removed_route': [
            { model: 'retired/model', accuracy: 1, avgCostUsd: 0.01, meetsThreshold: true },
          ],
        },
        effortByComplexity: {
          'implementation/code_generation': {
            'fixture/model': { low: null, high: 'high', extreme: 'max' },
          },
          'retired_taxonomy/removed_route': { 'retired/model': { high: 'high' } },
        },
      })
    );
    const table = await getShadowRoutingTable(env);
    expect(table?.version).toBe('shadow-skewed');
    expect(Object.keys(table?.routes ?? {})).toEqual(['implementation/code_generation']);
    expect(table?.effortByComplexity).toEqual({
      'implementation/code_generation': { 'fixture/model': { low: null, high: 'high' } },
    });
  });

  it.each(['{', '{"version":"invalid"}'])('ignores invalid shadow data: %s', async raw => {
    const { env, configGet } = makeEnv({});
    configGet.mockResolvedValue(raw);
    await expect(getShadowRoutingTable(env)).resolves.toBeNull();
  });

  it('ignores a failed KV read and allows the next read to retry', async () => {
    const { env, configGet, configPut, benchmarkFetch } = makeEnv({});
    configGet.mockRejectedValueOnce(new Error('shadow KV unavailable')).mockResolvedValue(null);
    await expect(getShadowRoutingTable(env)).resolves.toBeNull();
    await expect(getShadowRoutingTable(env)).resolves.toBeNull();
    expect(configGet).toHaveBeenCalledTimes(2);
    expect(configPut).not.toHaveBeenCalled();
    expect(benchmarkFetch).not.toHaveBeenCalled();
  });

  it('logs a failed KV read with the config key and error attribution', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { env, configGet } = makeEnv({});
      configGet.mockRejectedValueOnce(new Error('shadow KV unavailable'));
      await expect(getShadowRoutingTable(env)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(JSON.parse(String(warn.mock.calls[0]?.[0]))).toMatchObject({
        event: 'auto_routing_config_read_failed',
        key: SHADOW_ROUTING_TABLE_CONFIG_KEY,
        error: 'shadow KV unavailable',
      });
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a malformed shadow table JSON parse failure', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { env, configGet } = makeEnv({});
      configGet.mockResolvedValue('{');
      await expect(getShadowRoutingTable(env)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      const payload = JSON.parse(String(warn.mock.calls[0]?.[0]));
      expect(payload).toMatchObject({
        event: 'auto_routing_config_read_failed',
        key: SHADOW_ROUTING_TABLE_CONFIG_KEY,
      });
      expect(payload.error).toEqual(expect.any(String));
    } finally {
      warn.mockRestore();
    }
  });
});

describe('manual rate config', () => {
  beforeEach(() => clearClassifierConfigCache());

  it('defaults a missing value to the full rate with manual labeling independently disabled', async () => {
    const { env, configGet } = makeEnv({});
    expect(DEFAULT_MANUAL_SAMPLE_RATE).toBe(1);
    expect(MANUAL_RATE_FAIL_CLOSED).toBe(0);
    expect(MANUAL_LABELING_ENABLED).toBe(false);
    expect(await getManualSampleRate(env)).toBe(1);
    expect(configGet).toHaveBeenCalledWith(MANUAL_SAMPLE_RATE_CONFIG_KEY);
  });

  it.each([
    ['0', 0],
    ['1', 1],
    ['0.25', 0.25],
    [' 0.5 ', 0.5],
    ['.5', 0.5],
    ['1.0', 1],
  ])('reads decimal rate %s as %s', async (raw, expected) => {
    const { env, configGet } = makeEnv({});
    configGet.mockResolvedValue(String(raw));
    expect(await getManualSampleRate(env)).toBe(expected);
    expect(configGet).toHaveBeenCalledWith(MANUAL_SAMPLE_RATE_CONFIG_KEY);
  });

  it.each([
    '',
    '   ',
    'NaN',
    'Infinity',
    '-Infinity',
    '0x1',
    '0b1',
    '0o1',
    '1e-1',
    'true',
    'null',
    '[]',
    '[0.5]',
    '0.5junk',
    '0,5',
    '+0.5',
    '.',
    '1 0',
  ])('fails closed to zero on malformed value %j', async raw => {
    const { env, configGet } = makeEnv({});
    configGet.mockResolvedValue(raw);
    expect(await getManualSampleRate(env)).toBe(0);
  });

  it.each(['-0.01', '1.01', '2', '100'])(
    'fails closed to zero on out-of-range value %j',
    async raw => {
      const { env, configGet } = makeEnv({});
      configGet.mockResolvedValue(raw);
      expect(await getManualSampleRate(env)).toBe(0);
    }
  );

  it('caches and explicitly clears manual rates', async () => {
    const { env, configGet } = makeEnv({});
    configGet.mockResolvedValue('0.25');
    expect(await getManualSampleRate(env)).toBe(0.25);
    configGet.mockResolvedValue('1');
    expect(await getManualSampleRate(env)).toBe(0.25);
    expect(configGet).toHaveBeenCalledTimes(1);
    clearClassifierConfigCache();
    expect(await getManualSampleRate(env)).toBe(1);
  });

  it('observes a zero kill-switch rate after the cached full rate expires', async () => {
    vi.useFakeTimers();
    try {
      const { env, configGet } = makeEnv({});
      configGet.mockResolvedValue('1');
      expect(await getManualSampleRate(env)).toBe(1);
      configGet.mockResolvedValue('0');
      expect(await getManualSampleRate(env)).toBe(1);
      await vi.advanceTimersByTimeAsync(60_001);
      expect(await getManualSampleRate(env)).toBe(0);
    } finally {
      vi.useRealTimers();
      clearClassifierConfigCache();
    }
  });

  it('fails closed to zero on a KV read failure and retries the next read', async () => {
    const { env, configGet } = makeEnv({});
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      configGet.mockRejectedValueOnce(new Error('synthetic KV failure')).mockResolvedValue(null);
      expect(await getManualSampleRate(env)).toBe(0);
      expect(warn).toHaveBeenCalled();
      expect(await getManualSampleRate(env)).toBe(1);
      expect(configGet).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });
});
