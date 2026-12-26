import type { ContextUsage } from './context-usage';
import {
  buildContextLengthByModelId,
  buildContextLengthByProviderAndModel,
  resolveContextWindow,
} from './model-context-lengths';

const contextUsage = {
  contextTokens: 32_418,
  providerID: 'kilo',
  modelID: 'anthropic/claude-sonnet-4',
} satisfies ContextUsage;

describe('buildContextLengthByModelId', () => {
  it('maps exact catalog model ids without aliases', () => {
    const lengths = buildContextLengthByModelId([
      { id: 'anthropic/claude-sonnet-4', context_length: 200_000 },
      { id: 'kilo-auto/free', context_length: 114_688 },
      { id: 'fake-deterministic', context_length: 200_000 },
      { id: 'kilo/preview-allowed-by-policy', context_length: 80_000 },
    ]);

    expect(lengths).toEqual(
      new Map([
        ['anthropic/claude-sonnet-4', 200_000],
        ['kilo-auto/free', 114_688],
        ['fake-deterministic', 200_000],
        ['kilo/preview-allowed-by-policy', 80_000],
      ])
    );
    expect(lengths.has('preview-allowed-by-policy')).toBe(false);
  });

  it('omits invalid context lengths', () => {
    expect(
      buildContextLengthByModelId([
        { id: 'zero', context_length: 0 },
        { id: 'negative', context_length: -1 },
        { id: 'missing', context_length: undefined },
        { id: 'nan', context_length: Number.NaN },
        { id: 'infinity', context_length: Number.POSITIVE_INFINITY },
      ])
    ).toEqual(new Map());
  });

  it('retains agreeing duplicate exact ids', () => {
    expect(
      buildContextLengthByModelId([
        { id: 'anthropic/claude-sonnet-4', context_length: 200_000 },
        { id: 'anthropic/claude-sonnet-4', context_length: 200_000 },
      ])
    ).toEqual(new Map([['anthropic/claude-sonnet-4', 200_000]]));
  });

  it('permanently omits a conflicting duplicate exact id', () => {
    expect(
      buildContextLengthByModelId([
        { id: 'anthropic/claude-sonnet-4', context_length: 200_000 },
        { id: 'anthropic/claude-sonnet-4', context_length: 80_000 },
        { id: 'anthropic/claude-sonnet-4', context_length: 200_000 },
      ])
    ).toEqual(new Map());
  });
});

describe('buildContextLengthByProviderAndModel', () => {
  it('keeps duplicate model ids distinct across CLI providers', () => {
    expect(
      buildContextLengthByProviderAndModel([
        {
          id: 'anthropic-local',
          models: [{ id: 'shared/model', limits: { context: 200_000 } }],
        },
        {
          id: 'custom-openai',
          models: [{ id: 'shared/model', limits: { context: 32_000 } }],
        },
      ])
    ).toEqual(
      new Map([
        ['anthropic-local', new Map([['shared/model', 200_000]])],
        ['custom-openai', new Map([['shared/model', 32_000]])],
      ])
    );
  });

  it('blacklists conflicting duplicate model ids within one provider', () => {
    expect(
      buildContextLengthByProviderAndModel([
        {
          id: 'anthropic-local',
          models: [
            { id: 'shared/model', limits: { context: 200_000 } },
            { id: 'shared/model', limits: { context: 32_000 } },
            { id: 'shared/model', limits: { context: 200_000 } },
          ],
        },
      ])
    ).toEqual(new Map([['anthropic-local', new Map()]]));
  });

  it('does not blacklist the same model id in another provider when one provider conflicts', () => {
    expect(
      buildContextLengthByProviderAndModel([
        {
          id: 'anthropic-local',
          models: [
            { id: 'shared/model', limits: { context: 200_000 } },
            { id: 'shared/model', limits: { context: 32_000 } },
          ],
        },
        {
          id: 'custom-openai',
          models: [{ id: 'shared/model', limits: { context: 64_000 } }],
        },
      ])
    ).toEqual(
      new Map([
        ['anthropic-local', new Map()],
        ['custom-openai', new Map([['shared/model', 64_000]])],
      ])
    );
  });

  it('omits invalid provider model context limits', () => {
    expect(
      buildContextLengthByProviderAndModel([
        {
          id: 'anthropic-local',
          models: [
            { id: 'zero', limits: { context: 0 } },
            { id: 'negative', limits: { context: -1 } },
            { id: 'nan', limits: { context: Number.NaN } },
            { id: 'infinity', limits: { context: Number.POSITIVE_INFINITY } },
            { id: 'null', limits: { context: null as unknown as number } },
          ],
        },
      ])
    ).toEqual(new Map([['anthropic-local', new Map()]]));
  });
});

describe('resolveContextWindow', () => {
  it('resolves a known kilo response by exact emitted model id', () => {
    expect(resolveContextWindow(contextUsage, new Map([[contextUsage.modelID, 200_000]]))).toBe(
      200_000
    );
  });

  it('resolves kilo usage from the provider map and ignores the flat map when supplied', () => {
    const providerLengths = buildContextLengthByProviderAndModel([
      {
        id: 'kilo',
        models: [{ id: 'shared/model', limits: { context: 32_000 } }],
      },
    ]);
    const flatLengths = new Map([['shared/model', 200_000]]);

    expect(
      resolveContextWindow(
        { ...contextUsage, providerID: 'kilo', modelID: 'shared/model' },
        flatLengths,
        providerLengths
      )
    ).toBe(32_000);
    expect(
      resolveContextWindow(
        { ...contextUsage, providerID: 'kilo', modelID: 'shared/model' },
        flatLengths,
        new Map()
      )
    ).toBeUndefined();
  });

  it('resolves remote usage by exact provider and model identity', () => {
    const remoteLengths = buildContextLengthByProviderAndModel([
      {
        id: 'anthropic-local',
        models: [{ id: 'shared/model', limits: { context: 200_000 } }],
      },
      {
        id: 'custom-openai',
        models: [{ id: 'shared/model', limits: { context: 32_000 } }],
      },
    ]);

    expect(
      resolveContextWindow(
        { ...contextUsage, providerID: 'anthropic-local', modelID: 'shared/model' },
        new Map(),
        remoteLengths
      )
    ).toBe(200_000);
    expect(
      resolveContextWindow(
        { ...contextUsage, providerID: 'custom-openai', modelID: 'shared/model' },
        new Map(),
        remoteLengths
      )
    ).toBe(32_000);
  });

  it('returns undefined for missing usage or a non-kilo provider without a CLI catalog', () => {
    expect(
      resolveContextWindow(undefined, new Map([[contextUsage.modelID, 200_000]]))
    ).toBeUndefined();
    expect(
      resolveContextWindow(
        { ...contextUsage, providerID: 'anthropic' },
        new Map([[contextUsage.modelID, 200_000]])
      )
    ).toBeUndefined();
  });

  it('returns undefined for missing or non-positive capacities', () => {
    expect(resolveContextWindow(contextUsage, new Map())).toBeUndefined();
    expect(
      resolveContextWindow(contextUsage, new Map([[contextUsage.modelID, 0]]))
    ).toBeUndefined();
    expect(
      resolveContextWindow(contextUsage, new Map([[contextUsage.modelID, -1]]))
    ).toBeUndefined();
  });

  it('returns undefined rather than guessing a stripped experiment id alias', () => {
    expect(
      resolveContextWindow(
        { ...contextUsage, modelID: 'preview-allowed-by-policy' },
        new Map([['kilo/preview-allowed-by-policy', 80_000]])
      )
    ).toBeUndefined();
  });
});
