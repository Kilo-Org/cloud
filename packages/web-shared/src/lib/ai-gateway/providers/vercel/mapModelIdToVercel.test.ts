import { beforeAll, beforeEach, describe, it, expect } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import {
  getVercelModelIdsWithAliases,
  mapModelIdToVercel,
  mapResolvedModelIdToVercel,
  mapResolvedModelIdToVercelWithoutOverrides,
  mapVercelModelIdToOpenRouter,
  readVercelModelIdOverrides,
  resolveVercelModelId,
} from '@kilocode/web-shared/lib/ai-gateway/providers/vercel/mapModelIdToVercel';
import { AUTO_SMALL_TARGET_MODELS } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { AUTO_SMALL_FREE_MODEL_UPSTREAM_ID } from '@kilocode/web-shared/lib/ai-gateway/auto-small-free-model';

const overrides = [
  { openrouter_model_id: 'meta/muse-wonder', vercel_model_id: 'meta/muse-wonder-1.0' },
  { openrouter_model_id: 'gpt-4o', vercel_model_id: 'openai/gpt-4o' },
  { openrouter_model_id: 'qwen/qwen3-14b', vercel_model_id: 'alibaba/qwen-3-14b' },
];

beforeAll(async () => {
  await cleanupDbForTest();
  await db.insert(ai_gateway_config).values({ vercel_model_id_overrides: { overrides } });
});

describe('mapModelIdToVercel', () => {
  describe('catalog aliases', () => {
    it('leaves an unresolved latest alias unchanged', async () => {
      await expect(mapModelIdToVercel('~anthropic/claude-sonnet-latest')).resolves.toBe(
        '~anthropic/claude-sonnet-latest'
      );
    });
  });

  describe('model ID overrides', () => {
    it('reads the stored overrides', async () => {
      expect(await readVercelModelIdOverrides()).toEqual(
        new Map(overrides.map(o => [o.openrouter_model_id, o.vercel_model_id]))
      );
    });

    it.each(overrides.map(o => [o.openrouter_model_id, o.vercel_model_id]))(
      'maps %s to %s',
      async (input, expected) => {
        await expect(mapModelIdToVercel(input)).resolves.toBe(expected);
      }
    );

    it('takes precedence over the built-in prefix rewrite', async () => {
      expect(mapResolvedModelIdToVercelWithoutOverrides('qwen/qwen3-14b')).toBe(
        'alibaba/qwen3-14b'
      );
      await expect(mapModelIdToVercel('qwen/qwen3-14b')).resolves.toBe('alibaba/qwen-3-14b');
    });

    it('falls back to the built-in rules for models without an override', async () => {
      await expect(mapModelIdToVercel('gpt-4o-mini')).resolves.toBe('gpt-4o-mini');
    });
  });

  describe('resolveVercelModelId', () => {
    it('applies preloaded overrides without reading the cached config', async () => {
      const preloaded = new Map([['qwen/some-new-qwen-model', 'preloaded/model']]);
      await expect(
        resolveVercelModelId('qwen/some-new-qwen-model', Promise.resolve(preloaded))
      ).resolves.toEqual({
        vercelModelId: 'preloaded/model',
        overrides: preloaded,
      });
    });
  });

  describe('model prefix mapping', () => {
    it('leaves the anthropic/ prefix unchanged', async () => {
      await expect(mapModelIdToVercel('anthropic/claude-sonnet-4.5')).resolves.toBe(
        'anthropic/claude-sonnet-4.5'
      );
    });

    it('rewrites the bytedance-seed/ prefix to bytedance/', async () => {
      await expect(mapModelIdToVercel('bytedance-seed/seed-1.6')).resolves.toBe(
        'bytedance/seed-1.6'
      );
    });

    it('rewrites the mistralai/ prefix to mistral/', async () => {
      await expect(mapModelIdToVercel('mistralai/some-new-model')).resolves.toBe(
        'mistral/some-new-model'
      );
    });

    it('rewrites the qwen/ prefix to alibaba/', async () => {
      await expect(mapModelIdToVercel('qwen/some-new-qwen-model')).resolves.toBe(
        'alibaba/some-new-qwen-model'
      );
    });

    it('rewrites x-ai/ to spacexai/', async () => {
      await expect(mapModelIdToVercel('x-ai/some-new-grok')).resolves.toBe(
        'spacexai/some-new-grok'
      );
    });

    it('rewrites z-ai/ to zai/', async () => {
      await expect(mapModelIdToVercel('z-ai/glm-5.1')).resolves.toBe('zai/glm-5.1');
    });

    it('leaves gpt-oss models unchanged', async () => {
      await expect(mapModelIdToVercel('openai/gpt-oss-20b')).resolves.toBe('openai/gpt-oss-20b');
    });

    it('leaves the OpenRouter-only Poolside model unchanged', async () => {
      await expect(mapModelIdToVercel('poolside/laguna-s-2.1:free')).resolves.toBe(
        'poolside/laguna-s-2.1:free'
      );
    });

    it('leaves a model with an unknown provider prefix unchanged', async () => {
      await expect(mapModelIdToVercel('deepseek/deepseek-v3.2')).resolves.toBe(
        'deepseek/deepseek-v3.2'
      );
    });

    it('returns the model id as-is when it contains no slash', async () => {
      await expect(mapModelIdToVercel('some-model-without-slash')).resolves.toBe(
        'some-model-without-slash'
      );
    });
  });

  it('maps the auto small free model to the paid model', async () => {
    await expect(mapModelIdToVercel(AUTO_SMALL_TARGET_MODELS.free)).resolves.toBe(
      AUTO_SMALL_FREE_MODEL_UPSTREAM_ID
    );
  });
});

describe('versioned and renamed model IDs', () => {
  it.each([
    ['typesafe/jev-1.16', 'typesafe-ai/jev-1.16.0'],
    ['typesafe/jev-2.0', 'typesafe-ai/jev-2.0.0'],
    ['cohere/embed-v4', 'cohere/embed-v4.0'],
    ['cohere/embed-5-fast', 'cohere/embed-v5.0-fast'],
    ['cohere/embed-5-pro', 'cohere/embed-v5.0-pro'],
    ['mongodb/voyage-4', 'voyage/voyage-4'],
    ['mistralai/mistral-embed-2312', 'mistral/mistral-embed'],
    ['mistralai/codestral-embed-2505', 'mistral/codestral-embed'],
    ['microsoft/microsoft-decision-1.1', 'microsoft/decision-1.1'],
    ['parallel/decisions-fast', 'parallel/parallel-decisions-fast'],
    ['scaledown/classify-1', 'scaledown/scaledown-classify-1'],
  ])('round-trips %s as %s', (openRouterId, vercelId) => {
    expect(mapResolvedModelIdToVercelWithoutOverrides(openRouterId)).toBe(vercelId);
    expect(mapVercelModelIdToOpenRouter(vercelId, new Map())).toBe(openRouterId);
  });

  it.each(['jev', 'jev-router', 'jev-1.16:free', 'jev-1.16.1'])(
    'only rewrites the TypeSafe prefix for %s',
    name => {
      expect(mapResolvedModelIdToVercelWithoutOverrides(`typesafe/${name}`)).toBe(
        `typesafe-ai/${name}`
      );
      expect(mapVercelModelIdToOpenRouter(`typesafe-ai/${name}`, new Map())).toBe(
        `typesafe/${name}`
      );
    }
  );

  it('keeps an explicit override ahead of a version rule in both directions', () => {
    const override = new Map([['typesafe/jev-1.13', 'typesafe-ai/jev']]);
    expect(mapResolvedModelIdToVercel('typesafe/jev-1.13', override)).toBe('typesafe-ai/jev');
    expect(mapVercelModelIdToOpenRouter('typesafe-ai/jev', override)).toBe('typesafe/jev-1.13');
    expect(mapVercelModelIdToOpenRouter('typesafe-ai/jev-1.13.0', override)).toBeUndefined();
  });
});

it('includes all effective aliases once without changing the preferred reverse mapping', () => {
  const target = 'cohere/embed-v4.0';
  const overrides = new Map([
    ['vendor/first', target],
    ['vendor/second', target],
    ['cohere/embed-v4', 'vendor/other'],
    ['qwen/embed', 'alibaba/embed'],
  ]);
  const models = new Set([target, 'alibaba/embed', 'typesafe-ai/jev-1.13.0']);
  expect(getVercelModelIdsWithAliases(models, overrides)).toEqual(
    new Set([...models, 'vendor/first', 'vendor/second', 'qwen/embed', 'typesafe/jev-1.13'])
  );
  expect(mapVercelModelIdToOpenRouter(target, overrides)).toBe('vendor/first');
  expect(mapResolvedModelIdToVercel('cohere/embed-v4', overrides)).toBe('vendor/other');
});

describe('mapVercelModelIdToOpenRouter', () => {
  const overrideMap = new Map(overrides.map(o => [o.openrouter_model_id, o.vercel_model_id]));

  it.each([
    ['bytedance/seed-1.8', 'bytedance-seed/seed-1.8'],
    ['mistral/mistral-large-4', 'mistralai/mistral-large-4'],
    ['alibaba/qwen3.5-flash', 'qwen/qwen3.5-flash'],
    ['spacexai/grok-4.20-reasoning', 'x-ai/grok-4.20-reasoning'],
    ['zai/glm-5.3-fast', 'z-ai/glm-5.3-fast'],
  ])('reverses the prefix of %s to %s', (vercelModelId, expected) => {
    expect(mapVercelModelIdToOpenRouter(vercelModelId, new Map())).toBe(expected);
  });

  it('leaves an unmapped prefix and an id without a slash unchanged', () => {
    expect(mapVercelModelIdToOpenRouter('amazon/nova-pro', new Map())).toBe('amazon/nova-pro');
    expect(mapVercelModelIdToOpenRouter('some-model', new Map())).toBe('some-model');
  });

  it('prefers the OpenRouter id of an override', () => {
    expect(mapVercelModelIdToOpenRouter('alibaba/qwen-3-14b', overrideMap)).toBe('qwen/qwen3-14b');
    expect(mapVercelModelIdToOpenRouter('meta/muse-wonder-1.0', overrideMap)).toBe(
      'meta/muse-wonder'
    );
  });

  it('maps a Vercel free model back to the OpenRouter free id of its override', () => {
    const freeOverrides = new Map([
      ['nvidia/nemotron-3.5-lightning:free', 'nvidia/nemotron-3.5-lightning-free'],
    ]);
    expect(mapVercelModelIdToOpenRouter('nvidia/nemotron-3.5-lightning-free', freeOverrides)).toBe(
      'nvidia/nemotron-3.5-lightning:free'
    );
    expect(mapResolvedModelIdToVercel('nvidia/nemotron-3.5-lightning:free', freeOverrides)).toBe(
      'nvidia/nemotron-3.5-lightning-free'
    );
    expect(mapResolvedModelIdToVercel('nvidia/nemotron-3.5-lightning', freeOverrides)).toBe(
      'nvidia/nemotron-3.5-lightning'
    );
  });

  it('returns undefined when an override sends the reversed id to another Vercel model', () => {
    expect(
      mapVercelModelIdToOpenRouter('alibaba/qwen-max', new Map([['qwen/qwen-max', 'other/model']]))
    ).toBeUndefined();
  });

  it('returns undefined when the forward prefix rewrite cannot produce the id', () => {
    expect(mapVercelModelIdToOpenRouter('x-ai/grok-4', new Map())).toBeUndefined();
  });

  it.each(['bytedance/seed-1.8', 'alibaba/qwen-3-14b', 'openai/gpt-5-fast', 'zai/glm-5.3-fast'])(
    'round-trips %s through mapResolvedModelIdToVercel',
    vercelModelId => {
      const openRouterModelId = mapVercelModelIdToOpenRouter(vercelModelId, overrideMap);
      expect(openRouterModelId).toBeDefined();
      expect(mapResolvedModelIdToVercel(openRouterModelId ?? '', overrideMap)).toBe(vercelModelId);
    }
  );
});

describe('readVercelModelIdOverrides', () => {
  // The uncached reader is the unit under test: the cached getter would serve its last value for a
  // minute and hide a reseed.
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('resolves an empty map when no config row exists', async () => {
    await expect(readVercelModelIdOverrides()).resolves.toEqual(new Map());
  });

  it('resolves an empty map when the column is NULL', async () => {
    await db.insert(ai_gateway_config).values({ config: {} });
    await expect(readVercelModelIdOverrides()).resolves.toEqual(new Map());
  });

  it('resolves the stored mapping', async () => {
    await db.insert(ai_gateway_config).values({ vercel_model_id_overrides: { overrides } });
    await expect(readVercelModelIdOverrides()).resolves.toEqual(
      new Map(overrides.map(o => [o.openrouter_model_id, o.vercel_model_id]))
    );
  });
});
