import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  autoProviderPreferences,
  createBatchedProviderLookup,
  resolveModelProviderAccess,
} from '@kilocode/web-shared/lib/ai-gateway/model-provider-access';
import { getEffectiveProviderPrivacy } from '@kilocode/web-shared/lib/ai-gateway/provider-privacy';
import {
  getEffectiveModelDecision,
  type EffectiveModelDecision,
  type EffectiveOrganizationModelPolicy,
} from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import {
  getProviderSlugsForModel,
  getProviderSlugsForModels,
} from './providers/openrouter/models-by-provider-index.server';

jest.mock('./providers/openrouter/models-by-provider-index.server', () => ({
  getProviderSlugsForModel: jest.fn(),
  getProviderSlugsForModels: jest.fn(),
}));
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => ({
    ...jest.requireActual<object>(
      '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server'
    ),
    getEffectiveModelDecision: jest.fn(),
  })
);

const MODEL = 'openai/gpt-5';
const policy = { policyRevision: 1 } as EffectiveOrganizationModelPolicy;
const noPrivacy = getEffectiveProviderPrivacy(undefined, undefined);

function decide(decision: EffectiveModelDecision) {
  jest.mocked(getEffectiveModelDecision).mockResolvedValue(decision);
}

function access(
  overrides: Partial<Parameters<typeof resolveModelProviderAccess>[0]> = {}
): ReturnType<typeof resolveModelProviderAccess> {
  return resolveModelProviderAccess({
    model: MODEL,
    groupPolicy: policy,
    settings: undefined,
    requestProvider: undefined,
    effectivePrivacy: noPrivacy,
    ...overrides,
  });
}

beforeEach(() => {
  jest.mocked(getEffectiveModelDecision).mockReset().mockResolvedValue({ allowed: true });
});

describe('resolveModelProviderAccess', () => {
  it('has no decision and no restrictions outside an organization policy', async () => {
    await expect(access({ groupPolicy: null })).resolves.toEqual({
      groupDecision: undefined,
      allowedProviders: undefined,
      effectiveProviderConfig: undefined,
      providerPreferencesExhausted: false,
    });
    expect(getEffectiveModelDecision).not.toHaveBeenCalled();
  });

  it('leaves the request’s provider settings alone when the policy and organization add none', async () => {
    decide({ allowed: true });

    await expect(access({ requestProvider: { only: ['openai'] } })).resolves.toEqual({
      groupDecision: { allowed: true },
      allowedProviders: undefined,
      effectiveProviderConfig: undefined,
      providerPreferencesExhausted: false,
    });
    expect(getEffectiveModelDecision).toHaveBeenCalledWith(policy, MODEL);
  });

  it('allows no provider for a model the policy denies', async () => {
    decide({ allowed: false, denialSource: 'organization_model' });

    const result = await access();

    expect(result.groupDecision).toEqual({ allowed: false, denialSource: 'organization_model' });
    expect(result.allowedProviders).toEqual(new Set());
    expect(result.providerPreferencesExhausted).toBe(false);
  });

  it('restricts the request to the policy’s eligible provider routes', async () => {
    decide({ allowed: true, eligibleProviderRoutes: new Set(['openai', 'anthropic']) });

    await expect(access()).resolves.toMatchObject({
      allowedProviders: new Set(['openai', 'anthropic']),
      effectiveProviderConfig: { only: ['openai', 'anthropic'] },
      providerPreferencesExhausted: false,
    });
  });

  it('intersects the request’s only list with the policy’s routes and drops its ignored providers', async () => {
    decide({ allowed: true, eligibleProviderRoutes: new Set(['openai', 'anthropic']) });

    await expect(
      access({ requestProvider: { only: ['openai', 'google-vertex'], data_collection: 'allow' } })
    ).resolves.toMatchObject({
      effectiveProviderConfig: { only: ['openai'], data_collection: 'allow' },
    });
    await expect(access({ requestProvider: { ignore: ['openai'] } })).resolves.toMatchObject({
      effectiveProviderConfig: { only: ['anthropic'], ignore: ['openai'] },
    });
  });

  it('is exhausted when the request and the policy share no provider', async () => {
    decide({ allowed: true, eligibleProviderRoutes: new Set(['openai']) });

    await expect(access({ requestProvider: { only: ['amazon-bedrock'] } })).resolves.toMatchObject({
      effectiveProviderConfig: undefined,
      providerPreferencesExhausted: true,
      allowedProviders: new Set(['openai']),
    });
  });

  it('applies the organization’s privacy to the request’s provider settings', async () => {
    decide({ allowed: true });
    const privacy = getEffectiveProviderPrivacy(undefined, 'deny');

    await expect(
      access({ settings: { data_collection: 'deny' }, effectivePrivacy: privacy })
    ).resolves.toMatchObject({
      effectiveProviderConfig: { data_collection: 'deny' },
      providerPreferencesExhausted: false,
    });
  });

  it('applies the organization’s privacy without a policy', async () => {
    await expect(
      access({
        groupPolicy: null,
        settings: { data_collection: 'deny' },
        effectivePrivacy: getEffectiveProviderPrivacy(undefined, 'deny'),
        requestProvider: { only: ['openai'] },
      })
    ).resolves.toMatchObject({
      groupDecision: undefined,
      effectiveProviderConfig: { only: ['openai'], data_collection: 'deny' },
    });
  });

  it('uses a request-scoped policy decision without re-evaluating the policy', async () => {
    const getModelDecision = jest.fn(async (_model: string): Promise<EffectiveModelDecision> => ({
      allowed: true,
    }));

    await expect(access({ getModelDecision })).resolves.toMatchObject({
      groupDecision: { allowed: true },
    });
    expect(getModelDecision).toHaveBeenCalledWith(MODEL);
    expect(getEffectiveModelDecision).not.toHaveBeenCalled();
  });

  it('passes a batched provider lookup to the policy decision', async () => {
    const providerLookup = jest.fn(async () => new Set(['openai']));

    await access({ providerLookup });

    expect(getEffectiveModelDecision).toHaveBeenCalledWith(policy, MODEL, providerLookup);
  });
});

describe('autoProviderPreferences', () => {
  it('treats an empty only list as unrestricted', () => {
    const preferences = autoProviderPreferences({ only: [] });
    expect(preferences.allows('openai')).toBe(true);
    expect(preferences.allows('together')).toBe(true);
  });

  it('matches aliases and case canonically and leaves endpoint-ignored providers eligible', () => {
    const preferences = autoProviderPreferences({
      only: [' Togetherai '],
      ignore: ['together/turbo', 'OpenAI'],
    });
    expect(preferences.allows('together')).toBe(true);
    expect(preferences.allows('togetherai')).toBe(true);
    expect(preferences.allows('openai/turbo')).toBe(false);
    expect(preferences.ignores('openai')).toBe(true);
    expect(preferences.ignoredVercel).toEqual(new Set(['openai']));
  });

  it('translates whole-provider ignores to Vercel ids for organization key checks', () => {
    const preferences = autoProviderPreferences({ ignore: [' GOOGLE-VERTEX '] });
    expect(preferences.ignoredVercel).toEqual(new Set(['vertex']));
    expect(preferences.ignores('google-vertex')).toBe(true);
  });
});

describe('createBatchedProviderLookup', () => {
  const batchIds = ['openai/gpt-5', 'anthropic/claude'];

  beforeEach(() => {
    jest.mocked(getProviderSlugsForModel).mockReset();
    jest.mocked(getProviderSlugsForModels).mockReset();
  });

  it('looks up an out-of-batch id directly before the batch starts', async () => {
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['synthetic']));
    const lookup = createBatchedProviderLookup(batchIds);

    await expect(lookup('synthetic/catalog')).resolves.toEqual(new Set(['synthetic']));

    expect(getProviderSlugsForModels).not.toHaveBeenCalled();
    expect(getProviderSlugsForModel).toHaveBeenCalledWith('synthetic/catalog');
  });

  it('looks up an out-of-batch id directly after the batch starts', async () => {
    let resolveBatch: (map: ReadonlyMap<string, ReadonlySet<string>>) => void = () => {};
    jest.mocked(getProviderSlugsForModels).mockReturnValue(
      new Promise<ReadonlyMap<string, ReadonlySet<string>>>(resolve => {
        resolveBatch = resolve;
      })
    );
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['synthetic']));
    const lookup = createBatchedProviderLookup(batchIds);

    const inBatch = lookup(MODEL);
    await expect(lookup('synthetic/catalog')).resolves.toEqual(new Set(['synthetic']));
    expect(getProviderSlugsForModel).toHaveBeenCalledWith('synthetic/catalog');

    resolveBatch(new Map([[MODEL, new Set(['openai'])]]));
    await expect(inBatch).resolves.toEqual(new Set(['openai']));
  });

  it('does not make an out-of-batch id inherit a failed batch', async () => {
    const failedBatch = Promise.reject(new Error('batch unavailable'));
    failedBatch.catch(() => {});
    jest.mocked(getProviderSlugsForModels).mockReturnValue(failedBatch);
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['synthetic']));
    const lookup = createBatchedProviderLookup(batchIds);

    const inBatch = lookup(MODEL);
    await expect(lookup('synthetic/catalog')).resolves.toEqual(new Set(['synthetic']));
    await expect(inBatch).rejects.toThrow('batch unavailable');
  });

  it('uses the batch map for in-batch ids and the single lookup for missing ones', async () => {
    jest
      .mocked(getProviderSlugsForModels)
      .mockResolvedValue(new Map([[MODEL, new Set(['openai'])]]));
    jest.mocked(getProviderSlugsForModel).mockResolvedValue(new Set(['anthropic']));
    const lookup = createBatchedProviderLookup(batchIds);

    await expect(Promise.all([lookup(MODEL), lookup('anthropic/claude')])).resolves.toEqual([
      new Set(['openai']),
      new Set(['anthropic']),
    ]);
    expect(getProviderSlugsForModels).toHaveBeenCalledTimes(1);
    expect(getProviderSlugsForModels).toHaveBeenCalledWith(batchIds);
    expect(getProviderSlugsForModel).toHaveBeenCalledWith('anthropic/claude');
  });
});
