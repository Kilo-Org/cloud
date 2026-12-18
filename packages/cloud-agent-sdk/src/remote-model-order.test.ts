import { sortRemoteModelCatalogProviders } from './remote-model-order';

type TestModel = {
  id: string;
  name?: string;
  recommendedIndex?: number;
  isFree?: boolean;
  hasUserByokAvailable?: boolean;
  mayTrainOnYourPrompts?: boolean;
};

type TestProvider = {
  id: string;
  name?: string;
  models: TestModel[];
};

function provider(id: string, models: TestModel[] = [{ id: `${id}-model` }]): TestProvider {
  return { id, models };
}

function modelIds(providers: Array<{ id: string; models: readonly TestModel[] }>) {
  return providers.map(item => ({
    provider: item.id,
    models: item.models.map(model => model.id),
  }));
}

describe('sortRemoteModelCatalogProviders', () => {
  it('sorts providers and models with the documented ordering rules', () => {
    const input: TestProvider[] = [
      provider('zulu', [
        { id: 'z-model', name: 'Amber' },
        { id: 'a-model', name: 'Zebra' },
      ]),
      provider('kilo', [
        { id: 'k-plain', name: 'Alpha' },
        { id: 'k-byok', name: 'Zulu', hasUserByokAvailable: true },
        { id: 'k-recommended', name: 'Zeta', recommendedIndex: 1 },
        { id: 'k-recommended-two', name: 'Beta', recommendedIndex: 2 },
      ]),
      provider('opencode', [
        { id: 'o-paid', name: 'Paid' },
        { id: 'o-free', name: 'Free', isFree: true },
      ]),
      { id: 'alpha-id', models: [{ id: 'm' }] },
    ];

    const result = sortRemoteModelCatalogProviders(input);

    expect(modelIds(result)).toEqual([
      {
        provider: 'opencode',
        models: ['o-free', 'o-paid'],
      },
      {
        provider: 'alpha-id',
        models: ['m'],
      },
      {
        provider: 'kilo',
        models: ['k-recommended', 'k-recommended-two', 'k-byok', 'k-plain'],
      },
      {
        provider: 'zulu',
        models: ['z-model', 'a-model'],
      },
    ]);
  });

  it('does not mutate unsorted input providers or their model arrays', () => {
    const models = [{ id: 'b' }, { id: 'a' }];
    const input: TestProvider[] = [provider('b', models), provider('a')];
    const originalProviderOrder = [...input];
    const originalModelOrder = [...models];

    const result = sortRemoteModelCatalogProviders(input);

    expect(result).not.toBe(input);
    expect(input).toEqual(originalProviderOrder);
    expect(models).toEqual(originalModelOrder);
  });

  it('returns fresh arrays and providers without sorting an already-sorted catalog', () => {
    const providers: TestProvider[] = [
      provider('opencode', [{ id: 'free', isFree: true }, { id: 'paid' }]),
      provider('alpha', [{ id: 'a1' }, { id: 'a2' }]),
      provider('kilo', [
        { id: 'first', recommendedIndex: 0 },
        { id: 'second', hasUserByokAvailable: true },
        { id: 'third' },
      ]),
    ];
    const expected = modelIds(providers);
    const sortSpy = jest.spyOn(Array.prototype, 'sort');

    try {
      const result = sortRemoteModelCatalogProviders(providers);

      expect(result).not.toBe(providers);
      expect(result[0]).not.toBe(providers[0]);
      expect(result[1]).not.toBe(providers[1]);
      expect(result[2]).not.toBe(providers[2]);
      expect(result[0]!.models).not.toBe(providers[0]!.models);
      expect(result[1]!.models).not.toBe(providers[1]!.models);
      expect(result[2]!.models).not.toBe(providers[2]!.models);
      expect(modelIds(result)).toEqual(expected);
      expect(sortSpy).not.toHaveBeenCalled();

      result.push(result[0]!);
      result[0]!.id = 'mutated';
      result[0]!.models.push({ id: 'injected' });
      expect(modelIds(providers)).toEqual(expected);
    } finally {
      sortSpy.mockRestore();
    }
  });

  it('only sorts the unsorted provider models when provider order is already sorted', () => {
    const sortedModels = [{ id: 'a' }, { id: 'b' }];
    const unsortedModels = [{ id: 'b' }, { id: 'a' }];
    const sortedProvider = provider('alpha', sortedModels);
    const providers: TestProvider[] = [
      sortedProvider,
      provider('beta', unsortedModels),
      provider('gamma'),
    ];
    const sortSpy = jest.spyOn(Array.prototype, 'sort');

    try {
      const result = sortRemoteModelCatalogProviders(providers);

      expect(result).not.toBe(providers);
      expect(result[0]).not.toBe(sortedProvider);
      expect(result[0]!.models).not.toBe(sortedModels);
      expect(result[0]!.models).toEqual(sortedModels);
      expect(result[2]).not.toBe(providers[2]);
      expect(result[1]!.models).toEqual([{ id: 'a' }, { id: 'b' }]);
      expect(result[1]!.models).not.toBe(unsortedModels);
      expect(sortedModels).toEqual([{ id: 'a' }, { id: 'b' }]);
      expect(unsortedModels).toEqual([{ id: 'b' }, { id: 'a' }]);
      expect(sortSpy).toHaveBeenCalledTimes(1);
    } finally {
      sortSpy.mockRestore();
    }
  });

  it('clones provider entries and model arrays when only the outer order is unsorted', () => {
    const alphaModels = [{ id: 'a' }];
    const betaModels = [{ id: 'b' }];
    const alpha = provider('alpha', alphaModels);
    const beta = provider('beta', betaModels);
    const providers: TestProvider[] = [beta, alpha];
    const sortSpy = jest.spyOn(Array.prototype, 'sort');

    try {
      const result = sortRemoteModelCatalogProviders(providers);

      expect(result.map(item => item.id)).toEqual(['alpha', 'beta']);
      expect(result[0]).not.toBe(alpha);
      expect(result[1]).not.toBe(beta);
      expect(result[0]!.models).not.toBe(alphaModels);
      expect(result[1]!.models).not.toBe(betaModels);
      expect(result[0]!.models).toEqual(alphaModels);
      expect(result[1]!.models).toEqual(betaModels);
      expect(providers).toEqual([beta, alpha]);
      expect(sortSpy).toHaveBeenCalledTimes(1);
    } finally {
      sortSpy.mockRestore();
    }
  });

  it('compares names without calling String.prototype.localeCompare', () => {
    const localeCompareSpy = jest.spyOn(String.prototype, 'localeCompare');

    try {
      const result = sortRemoteModelCatalogProviders([
        provider('zulu', [
          { id: 'b', name: 'Beta' },
          { id: 'a', name: 'Alpha' },
        ]),
        provider('alpha', [
          { id: 'b', name: 'Bravo' },
          { id: 'a', name: 'Alpha' },
        ]),
      ]);

      expect(modelIds(result)).toEqual([
        { provider: 'alpha', models: ['a', 'b'] },
        { provider: 'zulu', models: ['a', 'b'] },
      ]);
      expect(localeCompareSpy).not.toHaveBeenCalled();
    } finally {
      localeCompareSpy.mockRestore();
    }
  });
});
