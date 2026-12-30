// @jest-needs-db
import { describe, expect, it, jest } from '@jest/globals';
import { VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT } from '@kilocode/db/schema-types';
import type { ModelsDevCatalog } from '@/lib/providers/direct-byok/models-dev';
import { buildVercelModelIdOverrides } from './vercel-model-id-overrides';

type CatalogModel = { id: string; canonical_model_id?: string };

function catalog(params: { openrouter: CatalogModel[]; vercel: CatalogModel[] }): ModelsDevCatalog {
  const provider = (models: CatalogModel[]) => ({
    models: Object.fromEntries(models.map(model => [model.id, model])),
  });
  return {
    openrouter: provider(params.openrouter),
    vercel: provider(params.vercel),
  };
}

function build(
  modelsDevCatalog: ModelsDevCatalog,
  openrouterModelIds: string[],
  vercelModelIds: string[]
) {
  return buildVercelModelIdOverrides({
    modelsDevCatalog,
    openrouterModelIds: new Set(openrouterModelIds),
    vercelModelIds: new Set(vercelModelIds),
  });
}

describe('buildVercelModelIdOverrides', () => {
  it('matches OpenRouter and Vercel models that share a canonical ID', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'vendor/old-name', canonical_model_id: 'vendor/new-name' }],
          vercel: [{ id: 'vendor/new-name', canonical_model_id: 'vendor/new-name' }],
        }),
        ['vendor/old-name'],
        ['vendor/new-name']
      )
    ).resolves.toEqual([
      { openrouter_model_id: 'vendor/old-name', vercel_model_id: 'vendor/new-name' },
    ]);
  });

  it('picks the shortest model ID on both sides when several share a canonical ID', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'vendor/a-much-longer-name', canonical_model_id: 'vendor/model' },
            { id: 'vendor/short', canonical_model_id: 'vendor/model' },
          ],
          vercel: [
            { id: 'vendor/longer', canonical_model_id: 'vendor/model' },
            { id: 'vendor/b', canonical_model_id: 'vendor/model' },
          ],
        }),
        ['vendor/a-much-longer-name', 'vendor/short'],
        ['vendor/longer', 'vendor/b']
      )
    ).resolves.toEqual([{ openrouter_model_id: 'vendor/short', vercel_model_id: 'vendor/b' }]);
  });

  it('picks the lexicographically smallest ID on equal-length ties regardless of catalog order', async () => {
    const openrouter = [
      { id: 'vendor/zz', canonical_model_id: 'vendor/canonical' },
      { id: 'vendor/aa', canonical_model_id: 'vendor/canonical' },
    ];
    const vercel = [
      { id: 'vendor/zy', canonical_model_id: 'vendor/canonical' },
      { id: 'vendor/ay', canonical_model_id: 'vendor/canonical' },
    ];

    await expect(
      build(catalog({ openrouter, vercel }), ['vendor/zz', 'vendor/aa'], ['vendor/zy', 'vendor/ay'])
    ).resolves.toEqual([{ openrouter_model_id: 'vendor/aa', vercel_model_id: 'vendor/ay' }]);
    await expect(
      build(
        catalog({ openrouter: [...openrouter].reverse(), vercel: [...vercel].reverse() }),
        ['vendor/aa', 'vendor/zz'],
        ['vendor/ay', 'vendor/zy']
      )
    ).resolves.toEqual([{ openrouter_model_id: 'vendor/aa', vercel_model_id: 'vendor/ay' }]);
  });

  it('prefers the ID equal to the canonical ID over a shorter alias', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'vendor/x', canonical_model_id: 'vendor/canonical' },
            { id: 'vendor/canonical', canonical_model_id: 'vendor/canonical' },
          ],
          vercel: [{ id: 'vendor/renamed', canonical_model_id: 'vendor/canonical' }],
        }),
        ['vendor/x', 'vendor/canonical'],
        ['vendor/renamed']
      )
    ).resolves.toEqual([
      { openrouter_model_id: 'vendor/canonical', vercel_model_id: 'vendor/renamed' },
    ]);
  });

  it('matches free variants with free variants of the same canonical model', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'vendor/model:free', canonical_model_id: 'vendor/model' },
            { id: 'vendor/model', canonical_model_id: 'vendor/model' },
            { id: 'vendor/other-free', canonical_model_id: 'vendor/other-free' },
          ],
          vercel: [
            { id: 'vendor/model-free', canonical_model_id: 'vendor/model' },
            { id: 'vendor/model-paid', canonical_model_id: 'vendor/model' },
            { id: 'vendor/other-model-free', canonical_model_id: 'vendor/other-free' },
          ],
        }),
        ['vendor/model:free', 'vendor/model', 'vendor/other-free'],
        ['vendor/model-free', 'vendor/model-paid', 'vendor/other-model-free']
      )
    ).resolves.toEqual([
      { openrouter_model_id: 'vendor/model', vercel_model_id: 'vendor/model-paid' },
      { openrouter_model_id: 'vendor/model:free', vercel_model_id: 'vendor/model-free' },
      { openrouter_model_id: 'vendor/other-free', vercel_model_id: 'vendor/other-model-free' },
    ]);
  });

  it('never pairs a free model with a paid model', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'vendor/paid-only', canonical_model_id: 'vendor/paid-only' },
            { id: 'vendor/free-only:free', canonical_model_id: 'vendor/free-only' },
          ],
          vercel: [
            { id: 'vendor/paid-only-free', canonical_model_id: 'vendor/paid-only' },
            { id: 'vendor/free-only', canonical_model_id: 'vendor/free-only' },
          ],
        }),
        ['vendor/paid-only', 'vendor/free-only:free'],
        ['vendor/paid-only-free', 'vendor/free-only']
      )
    ).resolves.toEqual([]);
  });

  it('picks the shortest free model ID without considering paid ones', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'vendor/m', canonical_model_id: 'vendor/model' },
            { id: 'vendor/model:free', canonical_model_id: 'vendor/model' },
          ],
          vercel: [
            { id: 'vendor/m-vercel', canonical_model_id: 'vendor/model' },
            { id: 'vendor/model-free', canonical_model_id: 'vendor/model' },
          ],
        }),
        ['vendor/m', 'vendor/model:free'],
        ['vendor/m-vercel', 'vendor/model-free']
      )
    ).resolves.toEqual([
      { openrouter_model_id: 'vendor/m', vercel_model_id: 'vendor/m-vercel' },
      { openrouter_model_id: 'vendor/model:free', vercel_model_id: 'vendor/model-free' },
    ]);
  });

  it('skips identical IDs', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'vendor/model', canonical_model_id: 'vendor/model' }],
          vercel: [{ id: 'vendor/model', canonical_model_id: 'vendor/model' }],
        }),
        ['vendor/model'],
        ['vendor/model']
      )
    ).resolves.toEqual([]);
  });

  it('skips IDs already handled by the prefix rewrite', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'qwen/qwen3-32b', canonical_model_id: 'qwen/qwen3-32b' },
            { id: 'mistralai/mistral-large', canonical_model_id: 'mistralai/mistral-large' },
          ],
          vercel: [
            { id: 'alibaba/qwen3-32b', canonical_model_id: 'qwen/qwen3-32b' },
            { id: 'mistral/mistral-large', canonical_model_id: 'mistralai/mistral-large' },
          ],
        }),
        ['qwen/qwen3-32b', 'mistralai/mistral-large'],
        ['alibaba/qwen3-32b', 'mistral/mistral-large']
      )
    ).resolves.toEqual([]);
  });

  it('rejects overrides that would change vendor prefixes', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'vendor/model', canonical_model_id: 'shared' }],
          vercel: [{ id: 'other/model', canonical_model_id: 'shared' }],
        }),
        ['vendor/model'],
        ['other/model']
      )
    ).resolves.toEqual([]);
  });

  it('rejects overrides when either model ID has no vendor prefix', async () => {
    await expect(
      build(
        catalog({
          openrouter: [
            { id: 'model-only', canonical_model_id: 'shared-a' },
            { id: 'vendor/model', canonical_model_id: 'shared-b' },
          ],
          vercel: [
            { id: 'other/model', canonical_model_id: 'shared-a' },
            { id: 'model-only', canonical_model_id: 'shared-b' },
          ],
        }),
        ['model-only', 'vendor/model'],
        ['other/model', 'model-only']
      )
    ).resolves.toEqual([]);
  });

  it('skips overrides when the built-in mapping already exists in Vercel models', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'qwen/qwen3-32b', canonical_model_id: 'shared-qwen' }],
          vercel: [
            { id: 'alibaba/qwen3-32b', canonical_model_id: 'shared-qwen' },
            { id: 'alibaba/q', canonical_model_id: 'shared-qwen' },
          ],
        }),
        ['qwen/qwen3-32b'],
        ['alibaba/qwen3-32b', 'alibaba/q']
      )
    ).resolves.toEqual([]);
  });

  it('allows overrides when the mapped vendor prefix matches after the built-in rewrite', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'qwen/qwen3-32b', canonical_model_id: 'shared-qwen' }],
          vercel: [{ id: 'alibaba/qwen3-32b-renamed', canonical_model_id: 'shared-qwen' }],
        }),
        ['qwen/qwen3-32b'],
        ['alibaba/qwen3-32b-renamed']
      )
    ).resolves.toEqual([
      {
        openrouter_model_id: 'qwen/qwen3-32b',
        vercel_model_id: 'alibaba/qwen3-32b-renamed',
      },
    ]);
  });

  it('only matches models present in the gateway model lists', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'vendor/model', canonical_model_id: 'vendor/model' }],
          vercel: [{ id: 'other/model', canonical_model_id: 'vendor/model' }],
        }),
        [],
        ['other/model']
      )
    ).resolves.toEqual([]);
  });

  it('ignores models without a canonical ID', async () => {
    await expect(
      build(
        catalog({
          openrouter: [{ id: 'vendor/model' }],
          vercel: [{ id: 'other/model' }],
        }),
        ['vendor/model'],
        ['other/model']
      )
    ).resolves.toEqual([]);
  });

  it('rejects a models.dev catalog without the expected provider entries', async () => {
    await expect(build({ openrouter: { models: {} } }, [], [])).rejects.toThrow(
      /missing a valid vercel provider entry/
    );
    await expect(build({ vercel: { models: {} } }, [], [])).rejects.toThrow(
      /missing a valid openrouter provider entry/
    );
  });

  it('sorts overrides and truncates generated entries to the configured maximum', async () => {
    const count = VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT + 1;
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    const openrouter = Array.from({ length: count }, (_, index) => ({
      id: `vendor/openrouter-${index}`,
      canonical_model_id: `canonical-${index}`,
    }));
    const vercel = Array.from({ length: count }, (_, index) => ({
      id: `vendor/vercel-${index}`,
      canonical_model_id: `canonical-${index}`,
    }));

    const overrides = await build(
      catalog({ openrouter, vercel }),
      openrouter.map(model => model.id),
      vercel.map(model => model.id)
    );

    expect(overrides).toHaveLength(VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT);
    expect(new Set(overrides.map(override => override.openrouter_model_id)).size).toBe(
      overrides.length
    );
    expect(overrides.map(override => override.openrouter_model_id)).toEqual(
      [...overrides.map(override => override.openrouter_model_id)].sort()
    );
  });
});
