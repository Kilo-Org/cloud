import type { ClassifierPolicy, NormalizedClassifierInput } from '@kilocode/auto-routing-contracts';
import { CLASSIFIER_WINNER_KV_KEY } from '@kilocode/auto-routing-contracts';
import { DEFAULT_CLASSIFIER_MODEL } from '@kilocode/auto-routing-contracts/classifier';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyUnderPolicy, getClassifierModelUnderPolicy } from './classifier-policy';
import { clearClassifierConfigCache, markClassifierModelUnavailable } from './classifier-config';
import { ClassifierRunError } from './model-classifier';
import { stsBinding } from './test-support/sts-bundle';
import type * as ModelClassifierModule from './model-classifier';

const classifyNormalizedInput = vi.hoisted(() => vi.fn());
vi.mock('./model-classifier', async importOriginal => ({
  ...(await importOriginal<typeof ModelClassifierModule>()),
  classifyNormalizedInput,
}));

const env = {} as Parameters<typeof classifyUnderPolicy>[0];
const input = {} as NormalizedClassifierInput;
const ctx = { waitUntil: () => {} };

beforeEach(() => {
  clearClassifierConfigCache();
  classifyNormalizedInput
    .mockReset()
    .mockImplementation(async (_env, _input, classifierModel: string) => ({ classifierModel }));
});

describe('classifyUnderPolicy', () => {
  it('sends the concrete model the policy admitted and reports the configured alias', async () => {
    const result = await classifyUnderPolicy(
      env,
      input,
      '~lab/latest',
      ctx,
      {
        classifierProvider: { data_collection: 'deny' },
        allowedClassifiers: { '~lab/latest': { model: 'lab/v1', only: ['host'] } },
      },
      4_000
    );
    expect(classifyNormalizedInput).toHaveBeenCalledWith(
      env,
      input,
      'lab/v1',
      ctx,
      { data_collection: 'deny', only: ['host'] },
      4_000
    );
    expect(result?.classifierModel).toBe('~lab/latest');
  });

  it('reports the configured alias when the concrete model fails', async () => {
    classifyNormalizedInput.mockRejectedValue(
      new ClassifierRunError('failed', {
        cost: 0.1,
        classifierModel: 'lab/v1',
        failureStage: 'invalid_response',
      })
    );
    await expect(
      classifyUnderPolicy(env, input, '~lab/latest', ctx, {
        allowedClassifiers: { '~lab/latest': { model: 'lab/v1' } },
      })
    ).rejects.toMatchObject({
      classifierModel: '~lab/latest',
      cost: 0.1,
      failureStage: 'invalid_response',
    });
  });

  it.each<[string, ClassifierPolicy]>([
    ['lab/v1', { allowedClassifiers: {} }],
    ['toString', { allowedClassifiers: {} }],
  ])('never sends the prompt to %s under %j', async (model, policy) => {
    await expect(classifyUnderPolicy(env, input, model, ctx, policy)).resolves.toBeNull();
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('falls back to the default model when the configured model returns 404', async () => {
    const err = () =>
      new ClassifierRunError('System One returned HTTP 404', {
        cost: null,
        classifierModel: '~lab/retired',
        failureStage: 'http_404',
      });
    classifyNormalizedInput.mockImplementation(
      async (_env, _input, classifierModel: string, _ctx, _provider, _budget) => {
        if (classifierModel === '~lab/retired') throw err();
        return { classifierModel };
      }
    );
    const policy: ClassifierPolicy = {
      allowedClassifiers: {
        '~lab/retired': { model: '~lab/retired' },
        [DEFAULT_CLASSIFIER_MODEL]: { model: DEFAULT_CLASSIFIER_MODEL },
      },
    };
    const result = await classifyUnderPolicy(env, input, '~lab/retired', ctx, policy);
    expect(result?.classifierModel).toBe(DEFAULT_CLASSIFIER_MODEL);
    expect(classifyNormalizedInput.mock.calls.map(call => call[2])).toEqual([
      '~lab/retired',
      DEFAULT_CLASSIFIER_MODEL,
    ]);
  });

  it('skips a retired KV winner during cooldown and classifies with the default', async () => {
    clearClassifierConfigCache();
    const winner = {
      engine: 'system-one',
      model: '~perplexity/pplx-decider-flash-latest',
      runId: 'run-retired',
      accuracy: 0.9,
      generatedAt: '2026-06-11T00:00:00.000Z',
    };
    const kvEnv = {
      AUTO_ROUTING_CONFIG: {
        get: async (key: string) =>
          key === CLASSIFIER_WINNER_KV_KEY ? JSON.stringify(winner) : null,
        getWithMetadata: async (key: string) => ({
          value: key === CLASSIFIER_WINNER_KV_KEY ? JSON.stringify(winner) : null,
          metadata: null,
        }),
      },
      BENCHMARK_SERVICE: { fetch: async () => Response.json({ winner: null }) },
    } as unknown as Parameters<typeof getClassifierModelUnderPolicy>[0];
    classifyNormalizedInput.mockImplementation(async (_env, _input, classifierModel: string) => {
      if (classifierModel === winner.model) {
        throw new ClassifierRunError('System One returned HTTP 404', {
          cost: null,
          classifierModel,
          failureStage: 'http_404',
        });
      }
      return { classifierModel };
    });
    const policy: ClassifierPolicy = {
      allowedClassifiers: {
        [winner.model]: { model: winner.model },
        [DEFAULT_CLASSIFIER_MODEL]: { model: DEFAULT_CLASSIFIER_MODEL },
      },
    };

    await expect(getClassifierModelUnderPolicy(kvEnv, {})).resolves.toBe(winner.model);
    const workerEnv = kvEnv as unknown as Parameters<typeof classifyUnderPolicy>[0];
    const first = await classifyUnderPolicy(workerEnv, input, winner.model, ctx, policy);
    expect(first?.classifierModel).toBe(DEFAULT_CLASSIFIER_MODEL);

    // Subsequent requests resolve the default straight from config without another 404.
    await expect(getClassifierModelUnderPolicy(kvEnv, {})).resolves.toBe(DEFAULT_CLASSIFIER_MODEL);
    await classifyUnderPolicy(workerEnv, input, DEFAULT_CLASSIFIER_MODEL, ctx, policy);
    expect(classifyNormalizedInput.mock.calls.map(call => call[2])).toEqual([
      winner.model,
      DEFAULT_CLASSIFIER_MODEL,
      DEFAULT_CLASSIFIER_MODEL,
    ]);
  });

  it('does not put a configured model in cooldown after a policy-constrained 404', async () => {
    const winner = {
      engine: 'system-one',
      model: '~lab/constrained-retired',
      runId: 'run-constrained',
      accuracy: 0.9,
      generatedAt: '2026-06-11T00:00:00.000Z',
    };
    const kvEnv = {
      AUTO_ROUTING_CONFIG: {
        get: async (key: string) =>
          key === CLASSIFIER_WINNER_KV_KEY ? JSON.stringify(winner) : null,
        getWithMetadata: async (key: string) => ({
          value: key === CLASSIFIER_WINNER_KV_KEY ? JSON.stringify(winner) : null,
          metadata: null,
        }),
      },
      BENCHMARK_SERVICE: { fetch: async () => Response.json({ winner: null }) },
    } as unknown as Parameters<typeof getClassifierModelUnderPolicy>[0];
    const workerEnv = kvEnv as unknown as Parameters<typeof classifyUnderPolicy>[0];
    classifyNormalizedInput.mockImplementation(async (_env, _input, classifierModel: string) => {
      if (classifierModel === winner.model) {
        throw new ClassifierRunError('System One returned HTTP 404', {
          cost: null,
          classifierModel,
          failureStage: 'http_404',
        });
      }
      return { classifierModel };
    });
    const allowed = {
      [winner.model]: { model: winner.model },
      [DEFAULT_CLASSIFIER_MODEL]: { model: DEFAULT_CLASSIFIER_MODEL },
    };
    const restrictedAllowed = Object.fromEntries(
      Object.entries(allowed).map(([model, entry]) => [model, { ...entry, only: ['host'] }])
    );
    const constrainedPolicies: ClassifierPolicy[] = [
      { classifierProvider: { data_collection: 'deny' }, allowedClassifiers: allowed },
      { classifierProvider: { zdr: true }, allowedClassifiers: allowed },
      { allowedClassifiers: restrictedAllowed },
    ];

    for (const policy of constrainedPolicies) {
      clearClassifierConfigCache();
      classifyNormalizedInput.mockClear();
      await expect(
        classifyUnderPolicy(workerEnv, input, winner.model, ctx, policy)
      ).resolves.toMatchObject({ classifierModel: DEFAULT_CLASSIFIER_MODEL });
      await expect(getClassifierModelUnderPolicy(kvEnv, {})).resolves.toBe(winner.model);
    }

    clearClassifierConfigCache();
    classifyNormalizedInput.mockClear();
    const unconstrainedPolicy: ClassifierPolicy = { allowedClassifiers: allowed };
    await expect(
      classifyUnderPolicy(workerEnv, input, winner.model, ctx, unconstrainedPolicy)
    ).resolves.toMatchObject({ classifierModel: DEFAULT_CLASSIFIER_MODEL });
    await expect(getClassifierModelUnderPolicy(kvEnv, {})).resolves.toBe(DEFAULT_CLASSIFIER_MODEL);
  });

  it('does not loop when the default classifier model itself returns 404', async () => {
    classifyNormalizedInput.mockRejectedValue(
      new ClassifierRunError('System One returned HTTP 404', {
        cost: null,
        classifierModel: DEFAULT_CLASSIFIER_MODEL,
        failureStage: 'http_404',
      })
    );
    const policy: ClassifierPolicy = {
      allowedClassifiers: { [DEFAULT_CLASSIFIER_MODEL]: { model: DEFAULT_CLASSIFIER_MODEL } },
    };
    await expect(
      classifyUnderPolicy(env, input, DEFAULT_CLASSIFIER_MODEL, ctx, policy)
    ).rejects.toMatchObject({ failureStage: 'http_404' });
    expect(classifyNormalizedInput).toHaveBeenCalledTimes(1);
  });
});

describe('with an inference region', () => {
  const REGIONAL_KEY = 'AI_GATEWAY_PROVIDER_API_KEY';
  const regional = { model: 'lab/regional', only: ['host'] };
  const policy: ClassifierPolicy = {
    // A wider list must not reopen OpenRouter.
    allowedClassifiers: {
      'lab/regional': { model: 'lab/regional' },
      'lab/v1': { model: 'lab/v1' },
    },
    regionalClassifiers: { region: 'eu', models: { '~lab/regional-latest': regional } },
  };
  const envWith = (secrets: Record<string, string | undefined>) => ({
    STS_BROKER_CALLER_HMAC_KEY: 'synthetic-sts-worker-test-broker-key',
    STS: stsBinding(secrets),
  });
  const fetchMock = vi.fn<typeof fetch>();

  beforeEach(() => {
    fetchMock.mockReset().mockImplementation(async () => new Response(null, { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
  });

  it('sends the pinned request to Vercel only and reports the listed classifier', async () => {
    await expect(
      classifyUnderPolicy(
        envWith({ [REGIONAL_KEY]: 'vck-test', OPENROUTER_API_KEY: 'sk-or-test' }),
        input,
        '~lab/regional-latest',
        ctx,
        policy,
        4_000
      )
    ).rejects.toMatchObject({ classifierModel: '~lab/regional-latest', failureStage: 'http_400' });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe('https://ai-gateway.vercel.sh/typesafe/v1/systemone');
    expect(JSON.parse(init?.body as string)).toMatchObject({
      model: 'lab/regional',
      providerOptions: {
        gateway: { only: ['host'], inferenceRegion: { scope: 'zone', geoRegion: 'eu' } },
      },
    });
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it.each([
    ['the bundle reports missing', { [REGIONAL_KEY]: undefined, OPENROUTER_API_KEY: 'sk-or' }],
    ['STS does not grant yet', { OPENROUTER_API_KEY: 'sk-or' }],
    ['is empty', { [REGIONAL_KEY]: '', OPENROUTER_API_KEY: 'sk-or' }],
  ])('sends nothing while the key %s', async (_name, secrets) => {
    await expect(
      classifyUnderPolicy(envWith(secrets), input, '~lab/regional-latest', ctx, policy, 4_000)
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(classifyNormalizedInput).not.toHaveBeenCalled();
  });

  it('gives up on a slow key read within the budget', async () => {
    const slow = {
      ...envWith({}),
      STS: { ...stsBinding({}), getBundle: () => new Promise<never>(() => {}) },
    };
    await expect(
      classifyUnderPolicy(slow, input, '~lab/regional-latest', ctx, policy, 20)
    ).rejects.toThrow('timed out');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each(['lab/v1', 'lab/regional', 'toString'])(
    'sends nothing to %s, which is not listed for the region',
    async model => {
      await expect(
        classifyUnderPolicy(envWith({ [REGIONAL_KEY]: 'vck-test' }), input, model, ctx, policy)
      ).resolves.toBeNull();
      expect(fetchMock).not.toHaveBeenCalled();
      expect(classifyNormalizedInput).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['the configured one when it runs there', ['lab/v1', 'lab/regional'], null, 'lab/v1'],
    ['the regional one', ['lab/regional'], 'lab/regional', 'lab/regional'],
    [
      'the configured one, unlisted, while no regional one is set',
      ['lab/regional'],
      null,
      'lab/v1',
    ],
    ['the configured one, unlisted, when neither runs there', ['lab/other'], null, 'lab/v1'],
  ])('uses %s', async (_name, listed, override, expected) => {
    clearClassifierConfigCache();
    const config: Record<string, string | null> = {
      classifier_model: 'lab/v1',
      regional_classifier_model: override,
    };
    const kvEnv = {
      AUTO_ROUTING_CONFIG: {
        get: async (key: string) => config[key] ?? null,
        getWithMetadata: async () => ({ value: null, metadata: null }),
      },
      BENCHMARK_SERVICE: { fetch: async () => Response.json({ winner: null }) },
    } as unknown as Parameters<typeof getClassifierModelUnderPolicy>[0];
    const models = Object.fromEntries(listed.map(id => [id, regional]));
    await expect(
      getClassifierModelUnderPolicy(kvEnv, { regionalClassifiers: { region: 'eu', models } })
    ).resolves.toBe(expected);
    clearClassifierConfigCache();
  });

  it('keeps the OpenRouter unavailable cooldown out of regional classifier selection', async () => {
    clearClassifierConfigCache();
    const winnerModel = '~lab/regional-winner';
    const kvEnv = {
      AUTO_ROUTING_CONFIG: {
        get: async (key: string) =>
          key === CLASSIFIER_WINNER_KV_KEY
            ? JSON.stringify({
                engine: 'system-one',
                model: winnerModel,
                runId: 'run-regional',
                accuracy: 0.9,
                generatedAt: '2026-06-11T00:00:00.000Z',
              })
            : null,
        getWithMetadata: async (key: string) => ({
          value:
            key === CLASSIFIER_WINNER_KV_KEY
              ? JSON.stringify({
                  engine: 'system-one',
                  model: winnerModel,
                  runId: 'run-regional',
                  accuracy: 0.9,
                  generatedAt: '2026-06-11T00:00:00.000Z',
                })
              : null,
          metadata: null,
        }),
      },
      BENCHMARK_SERVICE: { fetch: async () => Response.json({ winner: null }) },
    } as unknown as Parameters<typeof getClassifierModelUnderPolicy>[0];
    markClassifierModelUnavailable(winnerModel);
    await expect(
      getClassifierModelUnderPolicy(kvEnv, {
        regionalClassifiers: {
          region: 'eu',
          models: { [winnerModel]: regional },
        },
      })
    ).resolves.toBe(winnerModel);
    clearClassifierConfigCache();
  });

  it('keeps the configured model when allowedClassifiers excludes the default model', async () => {
    clearClassifierConfigCache();
    const winnerModel = '~lab/allowlisted-winner';
    const kvEnv = {
      AUTO_ROUTING_CONFIG: {
        get: async (key: string) =>
          key === CLASSIFIER_WINNER_KV_KEY
            ? JSON.stringify({
                engine: 'system-one',
                model: winnerModel,
                runId: 'run-allowlisted',
                accuracy: 0.9,
                generatedAt: '2026-06-11T00:00:00.000Z',
              })
            : null,
        getWithMetadata: async (key: string) => ({
          value:
            key === CLASSIFIER_WINNER_KV_KEY
              ? JSON.stringify({
                  engine: 'system-one',
                  model: winnerModel,
                  runId: 'run-allowlisted',
                  accuracy: 0.9,
                  generatedAt: '2026-06-11T00:00:00.000Z',
                })
              : null,
          metadata: null,
        }),
      },
      BENCHMARK_SERVICE: { fetch: async () => Response.json({ winner: null }) },
    } as unknown as Parameters<typeof getClassifierModelUnderPolicy>[0];
    markClassifierModelUnavailable(winnerModel);
    await expect(
      getClassifierModelUnderPolicy(kvEnv, {
        allowedClassifiers: {
          [winnerModel]: { model: winnerModel },
        },
      })
    ).resolves.toBe(winnerModel);
    clearClassifierConfigCache();
  });
});
