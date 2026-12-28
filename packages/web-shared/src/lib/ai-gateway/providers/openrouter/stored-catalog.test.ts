import { describe, expect, test } from '@jest/globals';
import {
  NormalizedOpenRouterResponse,
  type StoredModelsByProvider,
} from '@kilocode/db/schema-types';
import { buildModelNonTrainingProviderSlugsIndex } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import { fromStoredModelsByProvider, toStoredModelsByProvider } from './stored-catalog';

type Stored = StoredModelsByProvider['providers'][number];
type StoredPolicy = NonNullable<Stored['models'][number]['endpoint']>['data_policy'];

function storedModel(slug: string, data_policy?: StoredPolicy): Stored['models'][number] {
  return {
    slug,
    name: slug,
    author: 'a',
    description: '',
    context_length: 1,
    input_modalities: [],
    output_modalities: [],
    group: '',
    updated_at: null,
    endpoint: {
      provider_display_name: 'A',
      is_free: false,
      pricing: { prompt: '1', completion: '1' },
      data_policy,
    },
  };
}

function storedSnapshot(
  dataPolicy: Stored['dataPolicy'],
  models: Stored['models']
): StoredModelsByProvider {
  return {
    providers: [{ name: 'A', displayName: 'A', slug: 'a', dataPolicy, models }],
    total_providers: 1,
    total_models: models.length,
    generated_at: '2026-01-01T00:00:00Z',
  };
}

const stored = storedSnapshot(
  { training: true, retainsPrompts: false, canPublish: false, privacyPolicyURL: 'https://a.test' },
  [
    storedModel('a/safe', { training: false, retainsPrompts: false, safetyRetention: true }),
    storedModel('a/risky', { training: true, retainsPrompts: true }),
    storedModel('a/unknown', {}),
    storedModel('a/none', null),
    { ...storedModel('a/no-endpoint'), endpoint: null },
  ]
);

describe('stored models_by_provider snapshot', () => {
  test('reads risks as guarantees, the same way as parsing does', () => {
    const snapshot = fromStoredModelsByProvider(stored);

    expect(snapshot.providers[0]?.dataPolicy).toEqual({
      noTraining: false,
      zdr: true,
      canPublish: false,
      privacyPolicyURL: 'https://a.test',
    });
    expect(snapshot.providers[0]?.models.map(model => model.endpoint?.data_policy)).toEqual([
      { noTraining: true, zdr: true, safetyRetention: true },
      { noTraining: false, zdr: false },
      {},
      null,
      undefined,
    ]);
    expect(NormalizedOpenRouterResponse.parse(stored)).toEqual(snapshot);
  });

  test('keeps the names other deployments and clients read', () => {
    const written = toStoredModelsByProvider(fromStoredModelsByProvider(stored));

    expect(JSON.parse(JSON.stringify(written))).toEqual(JSON.parse(JSON.stringify(stored)));
    expect(JSON.stringify(written)).not.toMatch(/noTraining|zdr/);
  });

  test('ignores guarantees stored next to the risks they contradict', () => {
    const risk = { training: true, retainsPrompts: true, noTraining: true, zdr: true };
    const snapshot = fromStoredModelsByProvider(
      storedSnapshot({ ...risk, canPublish: false }, [storedModel('a/risky', risk)])
    );

    expect(snapshot.providers[0]?.dataPolicy).toMatchObject({ noTraining: false, zdr: false });
    expect(snapshot.providers[0]?.models[0]?.endpoint?.data_policy).toEqual({
      noTraining: false,
      zdr: false,
    });
  });

  test('does not read missing flags as guarantees', () => {
    // The column is not parsed on read, so a row can lack flags that its type requires.
    const withoutFlags = { canPublish: false } as Stored['dataPolicy'];
    const snapshot = fromStoredModelsByProvider(
      storedSnapshot(withoutFlags, [storedModel('a/unknown', {}), storedModel('a/none')])
    );

    expect(snapshot.providers[0]?.dataPolicy).toMatchObject({ noTraining: false, zdr: false });
    expect([...buildModelNonTrainingProviderSlugsIndex(snapshot)]).toEqual([
      ['a/unknown', new Set()],
      ['a/none', new Set()],
    ]);
  });
});
