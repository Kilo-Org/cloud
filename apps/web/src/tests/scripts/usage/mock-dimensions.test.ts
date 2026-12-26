import { afterEach, describe, expect, it, jest } from '@jest/globals';
import {
  API_KIND_WEIGHTS,
  FEATURE_WEIGHTS,
  MOCK_API_KINDS,
  MOCK_FEATURES,
} from '@/scripts/usage/lib/mock-dimensions';

const EXPECTED_FEATURE_WEIGHTS: Readonly<Record<string, number>> = {
  'vscode-extension': 50,
  autocomplete: 20,
  'cloud-agent': 10,
  'code-review': 5,
  cli: 5,
  'jetbrains-extension': 4,
  'agent-manager': 1,
  'managed-indexing': 1,
};
const EXPECTED_API_KIND_WEIGHTS: Readonly<Record<string, number>> = {
  chat_completions: 50,
  messages: 30,
  responses: 15,
  fim_completions: 4,
  embeddings: 1,
};

type MockDimensionsModule = {
  MOCK_FEATURES: readonly string[];
  MOCK_API_KINDS: readonly string[];
  FEATURE_WEIGHTS: ReadonlyArray<{ value: string; weight: number }>;
  API_KIND_WEIGHTS: ReadonlyArray<{ value: string; weight: number }>;
};

async function loadWithCanonicalVocabularies(
  features: readonly string[],
  apiKinds: readonly string[]
): Promise<MockDimensionsModule> {
  let loaded: MockDimensionsModule | undefined;
  await jest.isolateModulesAsync(async () => {
    jest.doMock('@kilocode/web-shared/lib/feature-detection', () => ({
      FEATURE_VALUES: features,
    }));
    jest.doMock('@kilocode/usage-contracts', () => ({
      GatewayApiKindSchema: { options: apiKinds },
    }));
    loaded = await import('@/scripts/usage/lib/mock-dimensions');
  });
  if (!loaded) {
    throw new Error('failed to load mock-dimensions');
  }
  return loaded;
}

afterEach(() => {
  jest.dontMock('@kilocode/web-shared/lib/feature-detection');
  jest.dontMock('@kilocode/usage-contracts');
  jest.resetModules();
});

describe('mock usage dimension weights', () => {
  it('derives feature weights only from the canonical feature vocabulary', () => {
    const canonical = new Set<string>(MOCK_FEATURES);
    const values = FEATURE_WEIGHTS.map(entry => entry.value);

    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(canonical.has(value)).toBe(true);
    }
    for (const { weight } of FEATURE_WEIGHTS) {
      expect(Number.isFinite(weight)).toBe(true);
      expect(weight).toBeGreaterThan(0);
    }
  });

  it('derives API kind weights only from the canonical API kind vocabulary', () => {
    const canonical = new Set<string>(MOCK_API_KINDS);
    const values = API_KIND_WEIGHTS.map(entry => entry.value);

    expect(new Set(values).size).toBe(values.length);
    for (const value of values) {
      expect(canonical.has(value)).toBe(true);
    }
    for (const { weight } of API_KIND_WEIGHTS) {
      expect(Number.isFinite(weight)).toBe(true);
      expect(weight).toBeGreaterThan(0);
    }
  });

  it('preserves the configured feature and API kind weights in canonical order', () => {
    expect(Object.fromEntries(FEATURE_WEIGHTS.map(entry => [entry.value, entry.weight]))).toEqual(
      EXPECTED_FEATURE_WEIGHTS
    );
    expect(Object.fromEntries(API_KIND_WEIGHTS.map(entry => [entry.value, entry.weight]))).toEqual(
      EXPECTED_API_KIND_WEIGHTS
    );

    expect(FEATURE_WEIGHTS.map(entry => entry.value)).toEqual(
      MOCK_FEATURES.filter(feature => feature in EXPECTED_FEATURE_WEIGHTS)
    );
    expect(API_KIND_WEIGHTS.map(entry => entry.value)).toEqual(
      MOCK_API_KINDS.filter(apiKind => apiKind in EXPECTED_API_KIND_WEIGHTS)
    );
  });

  it('tracks reordered canonical feature and API kind vocabularies', async () => {
    const features = [...MOCK_FEATURES].reverse();
    const apiKinds = [...MOCK_API_KINDS].reverse();
    const dimensions = await loadWithCanonicalVocabularies(features, apiKinds);

    expect(dimensions.FEATURE_WEIGHTS.map(entry => entry.value)).toEqual(
      features.filter(feature => feature in EXPECTED_FEATURE_WEIGHTS)
    );
    expect(dimensions.API_KIND_WEIGHTS.map(entry => entry.value)).toEqual(
      apiKinds.filter(apiKind => apiKind in EXPECTED_API_KIND_WEIGHTS)
    );
  });

  it('drops feature weights for values removed from the canonical feature vocabulary', async () => {
    const features = MOCK_FEATURES.filter(feature => feature !== 'managed-indexing');
    const dimensions = await loadWithCanonicalVocabularies(features, MOCK_API_KINDS);
    const values = dimensions.FEATURE_WEIGHTS.map(entry => entry.value);

    expect(dimensions.MOCK_FEATURES).toEqual(features);
    expect(values).not.toContain('managed-indexing');
    expect(new Set(values)).toEqual(
      new Set(Object.keys(EXPECTED_FEATURE_WEIGHTS).filter(key => key !== 'managed-indexing'))
    );
  });

  it('drops API kind weights for values removed from the canonical API kind vocabulary', async () => {
    const apiKinds = MOCK_API_KINDS.filter(apiKind => apiKind !== 'embeddings');
    const dimensions = await loadWithCanonicalVocabularies(MOCK_FEATURES, apiKinds);
    const values = dimensions.API_KIND_WEIGHTS.map(entry => entry.value);

    expect(dimensions.MOCK_API_KINDS).toEqual(apiKinds);
    expect(values).not.toContain('embeddings');
    expect(new Set(values)).toEqual(
      new Set(Object.keys(EXPECTED_API_KIND_WEIGHTS).filter(key => key !== 'embeddings'))
    );
  });
});
