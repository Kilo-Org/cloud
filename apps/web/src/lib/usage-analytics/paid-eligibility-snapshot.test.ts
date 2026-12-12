import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  catalogFixture,
  storeCatalog,
  type CatalogFixture,
} from '@/tests/helpers/paid-eligibility.helper';
import { readPaidEligibilitySnapshot } from './paid-eligibility-snapshot';

async function eligibility(f: CatalogFixture) {
  await storeCatalog(f);
  const { models, vercelServedIds } = await readPaidEligibilitySnapshot();
  return { models: [...models].sort(), vercelServedIds: Object.fromEntries(vercelServedIds) };
}

async function expectUnavailable(f: CatalogFixture) {
  await storeCatalog(f);
  await expect(readPaidEligibilitySnapshot()).rejects.toThrow(
    new Error('Paid eligibility unavailable')
  );
}

const complete = (models: string[], vercelServedIds: Record<string, string> = {}) => ({
  models,
  vercelServedIds,
});

const languageModel = (id: string) => ({
  id,
  name: id,
  type: 'language',
  modalities: { input: ['text'], output: ['text'] },
});

const endpointsWith = (pricing: unknown) => ({ data: { endpoints: [{ pricing }] } });

beforeEach(async () => {
  await cleanupDbForTest();
  jest.spyOn(global, 'fetch').mockRejectedValue(new Error('No upstream reads allowed'));
});

afterEach(() => {
  expect(global.fetch).not.toHaveBeenCalled();
  jest.restoreAllMocks();
});

describe('readPaidEligibilitySnapshot', () => {
  test('reads complete paid and genuinely complete empty populations from stored rows', async () => {
    expect(await eligibility(catalogFixture())).toEqual(complete(['vendor/a', 'vendor/b']));
    expect(await eligibility(catalogFixture([]))).toEqual(complete([]));
  });

  test('a missing policy, model list or endpoints row rejects, never a smaller population', async () => {
    const mutations = [
      (f: CatalogFixture) => {
        f.config = null;
      },
      (f: CatalogFixture) => {
        f.models.openrouter = null;
      },
      (f: CatalogFixture) => {
        f.models.vercel = null;
      },
      (f: CatalogFixture) => {
        f.endpoints.openrouter.delete('vendor/a');
      },
    ];
    for (const mutate of mutations) {
      const f = catalogFixture();
      mutate(f);
      await expectUnavailable(f);
    }
  });

  test('a model that cannot count needs no endpoints row, but a stored row must be well formed', async () => {
    const f = catalogFixture(['vendor/a']);
    f.models.openrouter?.push({
      id: 'vendor/image',
      name: 'image',
      architecture: { output_modalities: ['image'] },
    });
    f.models.vercel = [{ id: 'vendor/embed', name: 'embed', type: 'embedding' }];
    expect(await eligibility(f)).toEqual(complete(['vendor/a']));
    for (const [gateway, id] of [
      ['openrouter', 'vendor/image'],
      ['vercel', 'vendor/embed'],
    ] as const) {
      for (const malformed of [{}, { status: 404, extra: 1 }, { data: { endpoints: 'none' } }]) {
        const bad = structuredClone(f);
        bad.endpoints[gateway].set(id, malformed);
        await expectUnavailable(bad);
      }
    }
  }, 30_000);

  test('a relevant model without an endpoints row rejects on either gateway', async () => {
    const f = catalogFixture(['vendor/a']);
    f.endpoints.openrouter.delete('vendor/a');
    await expectUnavailable(f);
    const vercel = catalogFixture(['vendor/a']);
    vercel.models.vercel = [languageModel('vendor/a')];
    await expectUnavailable(vercel);
  });

  test('a stored no-resource row with extra keys rejects', async () => {
    const f = catalogFixture(['vendor/a']);
    f.endpoints.openrouter.set('vendor/a', { status: 404, message: 'Not found' });
    await expectUnavailable(f);
  });

  test('a partial endpoint join above the picker minimum still rejects', async () => {
    const ids = Array.from({ length: 151 }, (_, i) => `vendor/model-${i}`);
    const f = catalogFixture(ids);
    f.endpoints.openrouter.delete(ids[0]);
    await expectUnavailable(f);
  });

  test('a stored no-resource row and empty endpoints mean unservable', async () => {
    const f = catalogFixture();
    f.endpoints.openrouter.set('vendor/a', { status: 404 });
    f.endpoints.openrouter.set('vendor/b', { data: { endpoints: [] } });
    expect(await eligibility(f)).toEqual(complete([]));
  });

  test('malformed prices, tiers and optional fields cannot disappear behind picker schema catches', async () => {
    const badPrices = [
      { prompt: '', completion: '0' },
      { prompt: ' ', completion: '0' },
      { prompt: 'NaN', completion: '0' },
      { prompt: '-1', completion: '0' },
      { prompt: '1usd', completion: '0' },
      { prompt: '0x10', completion: '0' },
      { completion: '0' },
      { prompt: '0', completion: '0', prompt_tiers: [{ cost: 'bad' }] },
      // The picker schema catches a wrongly typed tier list as absent.
      { prompt: '0', completion: '0', prompt_tiers: [{ cost: 1 }] },
      { prompt: '0', completion: '0', overrides: [{ prompt: 'bad' }] },
      { prompt: '0', completion: '0', peak_pricing: { multiplier: -1 } },
    ];
    for (const pricing of badPrices) {
      const f = catalogFixture(['vendor/a']);
      f.endpoints.openrouter.set('vendor/a', endpointsWith(pricing));
      await expectUnavailable(f);
    }
    for (const bad of [{}, { data: { endpoints: [{}] } }]) {
      const f = catalogFixture(['vendor/a']);
      f.endpoints.openrouter.set('vendor/a', bad);
      await expectUnavailable(f);
    }
  }, 30_000);

  test('a computed rate that is not finite rejects, even behind an earlier paid route', async () => {
    // Each part is finite, but their sum is not.
    for (const pricing of [
      { prompt: '1e308', completion: '0', input_cache_write: '1e308' },
      { prompt: '0', completion: '1e308', internal_reasoning: '1e308' },
    ]) {
      const f = catalogFixture(['vendor/a']);
      f.endpoints.openrouter.set('vendor/a', {
        data: { endpoints: [{ pricing: { prompt: '1', completion: '0' } }, { pricing }] },
      });
      await expectUnavailable(f);
    }
  });

  test('malformed relevant model, config and custom rows and ambiguous identities reject', async () => {
    const mutations = [
      (f: CatalogFixture) => {
        f.config = { ...f.config, custom_pricing: { free_models: ['not a model'] } };
      },
      (f: CatalogFixture) => {
        f.models.openrouter?.push(f.models.openrouter[0]);
      },
      (f: CatalogFixture) => {
        f.models.openrouter?.push({
          id: 'Vendor/A',
          name: 'Vendor/A',
          architecture: { output_modalities: ['text'] },
        });
      },
      (f: CatalogFixture) => {
        f.models.openrouter = [
          { id: 'vendor/a', name: 'a', architecture: { output_modalities: 'text' } },
        ];
      },
      (f: CatalogFixture) => {
        f.models.openrouter = [
          {
            id: 'vendor/a',
            name: 'a',
            architecture: { output_modalities: ['text'] },
            alias_target: 0,
          },
        ];
      },
      (f: CatalogFixture) => {
        f.customModels.push({ public_id: 'custom/broken', definition: {} });
      },
      (f: CatalogFixture) => {
        f.models.vercel = [{ ...languageModel('vendor/a'), type: 'langauge' }];
      },
    ];
    for (const mutate of mutations) {
      const f = catalogFixture(['vendor/a']);
      mutate(f);
      await expectUnavailable(f);
    }
  });

  test('positive tokens, flat request fees, cache and reasoning and long-context-only tiers count as paid', async () => {
    for (const extra of [
      { prompt: '1' },
      { completion: '1' },
      { request: '1' },
      { input_cache_read: '1' },
      { internal_reasoning: '1' },
      { prompt_tiers: [{ cost: '0' }, { cost: '1', min: 1000 }] },
      { overrides: [{ min_prompt_tokens: 1000, completion: '1' }] },
    ]) {
      const f = catalogFixture(['vendor/a']);
      f.endpoints.openrouter.set(
        'vendor/a',
        endpointsWith({ prompt: '0', completion: '0', ...extra })
      );
      expect(await eligibility(f)).toEqual(complete(['vendor/a']));
    }
    const f = catalogFixture(['vendor/a']);
    f.endpoints.openrouter.set('vendor/a', endpointsWith({ prompt: '0', completion: '0' }));
    expect(await eligibility(f)).toEqual(complete([]));
  });

  test('free, configured free, unavailable, virtual, stealth ids and stealth stats are excluded', async () => {
    const f = catalogFixture([
      'vendor/a:free',
      'vendor/a-free',
      'stealth/hidden',
      'kilo/stealth/hidden',
      'openrouter/free',
      'kilo-auto/large',
      'vendor/unavailable',
      'vendor/configured',
      'vendor/hidden',
      'vendor/batch:batch',
    ]);
    f.config = {
      ...f.config,
      custom_pricing: { free_models: ['vendor/configured'] },
      unavailable_models: { models: ['vendor/unavailable'] },
    };
    f.stats = f.stats.map(row => ({ ...row, isStealth: row.openrouterId === 'vendor/hidden' }));
    expect(await eligibility(f)).toEqual(complete([]));
  });

  test('missing stealth metadata rejects, and exact identity wins over the gateway-prefix fallback', async () => {
    const f = catalogFixture(['kilo/vendor/a']);
    f.stats = [{ openrouterId: 'vendor/a', isStealth: false }];
    expect(await eligibility(f)).toEqual(complete(['kilo/vendor/a']));
    f.stats.push({ openrouterId: 'kilo/vendor/a', isStealth: true });
    expect(await eligibility(f)).toEqual(complete([]));
    f.stats = [];
    await expectUnavailable(f);
  });

  test('aliases require a concrete served target, and exact long identities are never truncated', async () => {
    const id = 'vendor/' + 'x'.repeat(300);
    const f = catalogFixture([id, '~vendor/latest']);
    f.models.openrouter = [
      { id, name: id, architecture: { output_modalities: ['text'] } },
      {
        id: '~vendor/latest',
        name: 'latest',
        architecture: { output_modalities: ['text'] },
        alias_target: { slug: id },
      },
    ];
    expect(await eligibility(f)).toEqual(complete([id]));
    f.config = {
      ...f.config,
      latest_alias_targets: { aliases: [{ alias: '~vendor/latest', target: 'vendor/missing' }] },
    };
    await expectUnavailable(f);
  });

  test('Vercel-only identities use actual prefix mapping and reject ambiguous many-to-one overrides', async () => {
    const f = catalogFixture([]);
    f.models.vercel = [languageModel('alibaba/paid')];
    f.endpoints.vercel.set(
      'alibaba/paid',
      endpointsWith({ prompt: '0', completion: '0', completion_tiers: [{ cost: '1' }] })
    );
    f.stats.push({ openrouterId: 'qwen/paid', isStealth: false });
    expect(await eligibility(f)).toEqual(complete(['qwen/paid'], { 'alibaba/paid': 'qwen/paid' }));
    f.endpoints.vercel.delete('alibaba/paid');
    await expectUnavailable(f);
    f.endpoints.vercel.set('alibaba/paid', endpointsWith({ prompt: '1', completion: '0' }));
    f.config = { ...f.config, config: { vercel_routing_opt_out_models: ['qwen/paid'] } };
    expect(await eligibility(f)).toEqual(complete([]));
    f.config = {
      ...f.config,
      config: {},
      vercel_model_id_overrides: {
        overrides: [
          { openrouter_model_id: 'qwen/paid', vercel_model_id: 'alibaba/paid' },
          { openrouter_model_id: 'qwen/other', vercel_model_id: 'alibaba/paid' },
        ],
      },
    };
    await expectUnavailable(f);
  });

  test('two OpenRouter ids reaching one Vercel id by prefix mapping reject', async () => {
    const f = catalogFixture(['qwen/x', 'alibaba/x']);
    f.models.vercel = [languageModel('alibaba/x')];
    f.endpoints.vercel.set('alibaba/x', endpointsWith({ prompt: '1', completion: '0' }));
    await expectUnavailable(f);
    // Opting one id out of Vercel routing leaves a single owner.
    f.config = { ...f.config, config: { vercel_routing_opt_out_models: ['qwen/x'] } };
    expect(await eligibility(f)).toEqual(complete(['alibaba/x', 'qwen/x']));
  });

  test('a stealth Vercel-only model with a distinct served id has no served-id entry', async () => {
    const f = catalogFixture(['vendor/a']);
    f.models.vercel = [languageModel('alibaba/hidden')];
    f.endpoints.vercel.set('alibaba/hidden', endpointsWith({ prompt: '1', completion: '0' }));
    f.stats.push({ openrouterId: 'qwen/hidden', isStealth: true });
    expect(await eligibility(f)).toEqual(complete(['vendor/a']));
  });

  test('a private custom model shadows a Vercel-only model with the same id', async () => {
    const f = catalogFixture(['vendor/a']);
    f.models.vercel = [languageModel('acme/secret')];
    f.endpoints.vercel.set('acme/secret', endpointsWith({ prompt: '1', completion: '0' }));
    f.stats.push({ openrouterId: 'acme/secret', isStealth: false });
    expect(await eligibility(f)).toEqual(complete(['acme/secret', 'vendor/a']));
    f.customModels.push({
      public_id: 'acme/secret',
      definition: {
        display_name: 'Private custom',
        context_length: 10000,
        max_completion_tokens: 1000,
        base_url: 'https://example.test/v1',
        model_id: 'upstream',
        organization_ids: ['00000000-0000-4000-8000-000000000001'],
        pricing: [
          {
            start_context_length: 0,
            pricing: {
              prompt_per_million: 1,
              completion_per_million: 0,
              input_cache_read_per_million: null,
              input_cache_write_per_million: null,
            },
          },
        ],
      },
    });
    expect(await eligibility(f)).toEqual(complete(['vendor/a']));
  });

  test('the lowercase-stored Vercel opt-out also removes the Vercel route of a mixed-case id', async () => {
    const f = catalogFixture(['Vendor/Mixed']);
    f.endpoints.openrouter.set('Vendor/Mixed', endpointsWith({ prompt: '0', completion: '0' }));
    f.models.vercel = [languageModel('Vendor/Mixed')];
    f.endpoints.vercel.set('Vendor/Mixed', endpointsWith({ prompt: '1', completion: '0' }));
    expect(await eligibility(f)).toEqual(complete(['Vendor/Mixed']));
    f.config = { ...f.config, config: { vercel_routing_opt_out_models: ['vendor/mixed'] } };
    expect(await eligibility(f)).toEqual(complete([]));
  });

  test('an irrelevant Vercel model is never identity-checked, while a relevant one still is', async () => {
    const f = catalogFixture(['vendor/a']);
    f.models.vercel = [{ id: 'Vendor/Embed', name: 'embed', type: 'embedding' }];
    f.endpoints.vercel.set('Vendor/Embed', endpointsWith({ prompt: '1', completion: '0' }));
    expect(await eligibility(f)).toEqual(complete(['vendor/a']));
    f.models.vercel = [languageModel('Vendor/Embed')];
    await expectUnavailable(f);
  });

  test('only public custom long-context prices count; private owners shadow built-ins', async () => {
    const f = catalogFixture(['vendor/a']);
    const definition = {
      display_name: 'Paid custom',
      context_length: 10000,
      max_completion_tokens: 1000,
      base_url: 'https://example.test/v1',
      model_id: 'upstream',
      pricing: [0, 1000].map((start_context_length, i) => ({
        start_context_length,
        pricing: {
          prompt_per_million: i,
          completion_per_million: 0,
          input_cache_read_per_million: null,
          input_cache_write_per_million: null,
        },
      })),
    };
    f.customModels.push(
      {
        public_id: 'custom/public',
        definition: {
          ...definition,
          public: { description: 'Paid custom', inference_providers: ['custom'] },
        },
      },
      {
        public_id: 'custom/private',
        definition: { ...definition, organization_ids: ['00000000-0000-4000-8000-000000000001'] },
      },
      {
        public_id: 'custom/group',
        definition: { ...definition, group_ids: ['00000000-0000-4000-8000-000000000002'] },
      },
      { public_id: 'vendor/a', definition }
    );
    f.stats.push(
      ...['custom/public', 'custom/private', 'custom/group'].map(openrouterId => ({
        openrouterId,
        isStealth: false,
      }))
    );
    expect(await eligibility(f)).toEqual(complete(['custom/public']));
    f.customModels.push({ public_id: 'custom/disabled', definition: { is_enabled: false } });
    expect(await eligibility(f)).toEqual(complete(['custom/public']));
  });

  test('universally BYOK-only providers are unavailable, while enterprise exceptions retain eligibility', async () => {
    const f = catalogFixture(['vendor/a']);
    const rule = { includes: ['vendor/'], providers: ['openai'], includePaidEnterprise: true };
    f.config = { ...f.config, byok_only_providers: { rules: [rule] } };
    expect(await eligibility(f)).toEqual(complete([]));
    rule.includePaidEnterprise = false;
    expect(await eligibility(f)).toEqual(complete(['vendor/a']));
  });
});
