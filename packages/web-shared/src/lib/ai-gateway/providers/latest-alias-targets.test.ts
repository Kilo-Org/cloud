import { beforeEach, describe, expect, it } from '@jest/globals';
import { ai_gateway_config } from '@kilocode/db/schema';
import type { LatestAliasTarget } from '@kilocode/db/schema-types';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { getSnapshotModelVariantId } from '@kilocode/web-shared/lib/ai-gateway/model-utils';
import {
  injectVirtualModels,
  VIRTUAL_PROVIDER,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/virtual-models';
import type {
  GatewayModelMap,
  GatewayModelWithEndpoints,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import {
  LATEST_ALIAS_TARGET_MIN_AGE_MS,
  applyLatestAliasTargets,
  describeLatestAliasTarget,
  latestAliasTargetsConfig,
  readLatestAliasTargets,
  updateLatestAliasTargets,
} from '@kilocode/web-shared/lib/ai-gateway/providers/latest-alias-targets';

const NOW = Date.parse('2026-11-18T12:00:00.000Z');
const HOUR = 60 * 60 * 1000;
const ALIAS = '~vendor/model-latest';

function model(id: string, aliasTarget?: string): GatewayModelWithEndpoints {
  return {
    id,
    name: id,
    endpoints: [{ provider_name: 'test' }],
    ...(aliasTarget && { alias_target: { slug: aliasTarget } }),
  };
}

function models(aliasTarget: string, ...ids: string[]): GatewayModelMap {
  return Object.fromEntries(
    [model(ALIAS, aliasTarget), ...ids.map(id => model(id))].map(entry => [entry.id, entry])
  );
}

function stored(...entries: LatestAliasTarget[]) {
  return new Map(entries.map(entry => [entry.alias, entry]));
}

describe('updateLatestAliasTargets', () => {
  it('drops stale base pins and delisted variants, even when the upstream alias disappears', () => {
    const tee = `${ALIAS}:tee`;
    const free = `${ALIAS}:free`;
    const target = 'vendor/model';
    const previous = stored(
      { alias: ALIAS, target },
      {
        alias: tee,
        target,
        pending: { target: 'vendor/new', effective_at: new Date(NOW).toISOString() },
      },
      { alias: free, target: `${target}:free` }
    );
    expect(
      updateLatestAliasTargets({
        previous,
        models: { [tee]: model(tee, target), [target]: model(target) },
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([{ alias: ALIAS, target }]);
  });

  it.each([
    [':free', 'vendor/model', 'vendor/model:free'],
    [':tee', 'vendor/model:tee', 'vendor/model:tee'],
    [':future:large', 'vendor/model:other', 'vendor/model:future:large'],
    ['', 'vendor/model:free', 'vendor/model:free'],
  ])('pins the exact listed target for suffix "%s" and slug %s', (suffix, slug, target) => {
    const alias = ALIAS + suffix;
    const catalog = { [alias]: model(alias, slug), [target]: model(target) };
    expect(
      updateLatestAliasTargets({
        previous: new Map(),
        models: catalog,
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([{ alias, target }]);
  });

  it('does not pin a base or another variant when the matching suffix is absent', () => {
    const alias = `${ALIAS}:tee`;
    const catalog = {
      [alias]: model(alias, 'vendor/model'),
      'vendor/model': model('vendor/model'),
      'vendor/model:free': model('vendor/model:free'),
    };
    expect(
      updateLatestAliasTargets({
        previous: new Map(),
        models: catalog,
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([]);
  });

  it('retains a listed variant but drops an unsafe pending switch when the next variant is missing', () => {
    const alias = `${ALIAS}:tee`;
    const target = 'vendor/old:tee';
    const next = 'vendor/new';
    const pin = { alias, target };
    expect(
      updateLatestAliasTargets({
        previous: stored({
          ...pin,
          pending: { target: next, effective_at: new Date(NOW).toISOString() },
        }),
        models: { [alias]: model(alias, next), [target]: model(target), [next]: model(next) },
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([pin]);
  });

  it('delays a variant switch using the variant creation time, not the base model age', () => {
    const alias = `${ALIAS}:free`;
    const old = 'vendor/old:free';
    const target = 'vendor/new:free';
    const catalog = {
      [alias]: model(alias, 'vendor/new'),
      [old]: model(old),
      [target]: model(target),
      'vendor/new': model('vendor/new'),
    };
    const createdAtMs = new Map([
      ['vendor/new', NOW - 48 * HOUR],
      [target, NOW - 23 * HOUR],
    ]);
    const pending = updateLatestAliasTargets({
      previous: stored({ alias, target: old }),
      models: catalog,
      createdAtMs,
      nowMs: NOW,
    });
    expect(pending).toEqual([
      { alias, target: old, pending: { target, effective_at: new Date(NOW + HOUR).toISOString() } },
    ]);
    expect(
      applyLatestAliasTargets(catalog, stored(...pending), 'request')[alias]?.alias_target?.slug
    ).toBe(old);
    expect(
      updateLatestAliasTargets({
        previous: stored(...pending),
        models: catalog,
        createdAtMs,
        nowMs: NOW + HOUR,
      })
    ).toEqual([{ alias, target }]);
  });

  it('takes the live target at once for an alias without a stored target', () => {
    expect(
      updateLatestAliasTargets({
        previous: new Map(),
        models: models('vendor/new', 'vendor/new'),
        createdAtMs: new Map([['vendor/new', NOW]]),
        nowMs: NOW,
      })
    ).toEqual([{ alias: ALIAS, target: 'vendor/new' }]);
  });

  it('keeps the stored target until the new target is 24 hours old', () => {
    expect(
      updateLatestAliasTargets({
        previous: stored({ alias: ALIAS, target: 'vendor/old' }),
        models: models('vendor/new', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map([['vendor/new', NOW - 2 * HOUR]]),
        nowMs: NOW,
      })
    ).toEqual([
      {
        alias: ALIAS,
        target: 'vendor/old',
        pending: {
          target: 'vendor/new',
          effective_at: new Date(NOW - 2 * HOUR + LATEST_ALIAS_TARGET_MIN_AGE_MS).toISOString(),
        },
      },
    ]);
  });

  it('switches once the new target is 24 hours old', () => {
    expect(
      updateLatestAliasTargets({
        previous: stored({ alias: ALIAS, target: 'vendor/old' }),
        models: models('vendor/new', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map([['vendor/new', NOW - LATEST_ALIAS_TARGET_MIN_AGE_MS]]),
        nowMs: NOW,
      })
    ).toEqual([{ alias: ALIAS, target: 'vendor/new' }]);
  });

  it('counts from when the switch was first seen when the creation time is unknown', () => {
    const first = updateLatestAliasTargets({
      previous: stored({ alias: ALIAS, target: 'vendor/old' }),
      models: models('vendor/new', 'vendor/old', 'vendor/new'),
      createdAtMs: new Map(),
      nowMs: NOW,
    });
    expect(first[0]?.pending?.effective_at).toBe(
      new Date(NOW + LATEST_ALIAS_TARGET_MIN_AGE_MS).toISOString()
    );

    const later = updateLatestAliasTargets({
      previous: stored(...first),
      models: models('vendor/new', 'vendor/old', 'vendor/new'),
      createdAtMs: new Map(),
      nowMs: NOW + 23 * HOUR,
    });
    expect(later).toEqual(first);

    expect(
      updateLatestAliasTargets({
        previous: stored(...later),
        models: models('vendor/new', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map(),
        nowMs: NOW + LATEST_ALIAS_TARGET_MIN_AGE_MS,
      })
    ).toEqual([{ alias: ALIAS, target: 'vendor/new' }]);
  });

  it('drops a pending switch when the live target returns to the stored target', () => {
    expect(
      updateLatestAliasTargets({
        previous: stored({
          alias: ALIAS,
          target: 'vendor/old',
          pending: { target: 'vendor/new', effective_at: new Date(NOW + HOUR).toISOString() },
        }),
        models: models('vendor/old', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([{ alias: ALIAS, target: 'vendor/old' }]);
  });

  it('switches at once when the stored target left the catalog', () => {
    expect(
      updateLatestAliasTargets({
        previous: stored({ alias: ALIAS, target: 'vendor/gone' }),
        models: models('vendor/new', 'vendor/new'),
        createdAtMs: new Map([['vendor/new', NOW]]),
        nowMs: NOW,
      })
    ).toEqual([{ alias: ALIAS, target: 'vendor/new' }]);
  });

  it('keeps the stored entry while the live target is not in the catalog', () => {
    const entry = { alias: ALIAS, target: 'vendor/old' };
    expect(
      updateLatestAliasTargets({
        previous: stored(entry),
        models: models('vendor/unlisted', 'vendor/old'),
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([entry]);
  });

  it('keeps an alias the refresh omits and ignores non-alias ids', () => {
    const entry = { alias: '~vendor/gone-latest', target: 'vendor/old' };
    expect(
      updateLatestAliasTargets({
        previous: stored(entry),
        models: { 'vendor/a': model('vendor/a', 'vendor/b'), 'vendor/b': model('vendor/b') },
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([entry]);
  });

  it('keeps the stored target and pending switch when a refresh omits the alias', () => {
    const entry = {
      alias: ALIAS,
      target: 'vendor/old',
      pending: { target: 'vendor/new', effective_at: new Date(NOW + HOUR).toISOString() },
    };
    const afterOmission = updateLatestAliasTargets({
      previous: stored(entry),
      models: { 'vendor/old': model('vendor/old'), 'vendor/new': model('vendor/new') },
      createdAtMs: new Map(),
      nowMs: NOW,
    });
    expect(afterOmission).toEqual([entry]);
    expect(
      updateLatestAliasTargets({
        previous: stored(...afterOmission),
        models: models('vendor/new', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map(),
        nowMs: NOW + HOUR / 2,
      })
    ).toEqual([entry]);
    expect(
      updateLatestAliasTargets({
        previous: stored(...afterOmission),
        models: models('vendor/new', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map(),
        nowMs: NOW + HOUR,
      })
    ).toEqual([{ alias: ALIAS, target: 'vendor/new' }]);
  });

  it('keeps the stored entry while a refresh reports no live target', () => {
    const entry = {
      alias: ALIAS,
      target: 'vendor/old',
      pending: { target: 'vendor/new', effective_at: new Date(NOW + HOUR).toISOString() },
    };
    expect(
      updateLatestAliasTargets({
        previous: stored(entry),
        models: Object.fromEntries([
          [ALIAS, model(ALIAS)],
          ['vendor/old', model('vendor/old')],
        ]),
        createdAtMs: new Map(),
        nowMs: NOW,
      })
    ).toEqual([entry]);
  });

  it('keeps the switch gate when the target reappears after a refresh without one', () => {
    const first = updateLatestAliasTargets({
      previous: stored({ alias: ALIAS, target: 'vendor/old' }),
      models: models('vendor/new', 'vendor/old', 'vendor/new'),
      createdAtMs: new Map(),
      nowMs: NOW,
    });
    expect(first).toEqual([
      {
        alias: ALIAS,
        target: 'vendor/old',
        pending: {
          target: 'vendor/new',
          effective_at: new Date(NOW + LATEST_ALIAS_TARGET_MIN_AGE_MS).toISOString(),
        },
      },
    ]);

    const second = updateLatestAliasTargets({
      previous: stored(...first),
      models: Object.fromEntries([
        [ALIAS, model(ALIAS)],
        ['vendor/old', model('vendor/old')],
      ]),
      createdAtMs: new Map(),
      nowMs: NOW + HOUR,
    });
    expect(second).toEqual(first);

    expect(
      updateLatestAliasTargets({
        previous: stored(...second),
        models: models('vendor/new', 'vendor/old', 'vendor/new'),
        createdAtMs: new Map(),
        nowMs: NOW + HOUR,
      })
    ).toEqual(first);
  });
});

describe('applyLatestAliasTargets', () => {
  it('keeps a pinned :free alias off the paid base provider in the snapshot', () => {
    const alias = `${ALIAS}:free`;
    const base = 'vendor/model';
    const target = `${base}:free`;
    const catalog = { [alias]: model(alias, base), [base]: model(base), [target]: model(target) };
    const providerModelData: Parameters<typeof injectVirtualModels>[0]['providerModelData'] = [
      {
        provider: { ...VIRTUAL_PROVIDER, slug: 'paid' },
        models: [
          {
            slug: base,
            name: base,
            author: 'vendor',
            description: '',
            context_length: 8192,
            input_modalities: ['text'],
            output_modalities: ['text'],
            group: 'other',
            updated_at: new Date(NOW).toISOString(),
            endpoint: {
              provider_display_name: 'Paid',
              is_free: false,
              pricing: { prompt: '1', completion: '1' },
            },
          },
        ],
      },
    ];
    injectVirtualModels({
      providerModelData,
      catalogModels: [
        {
          id: alias,
          name: alias,
          description: '',
          created: NOW / 1000,
          context_length: 8192,
          architecture: {
            input_modalities: ['text'],
            output_modalities: ['text'],
            tokenizer: 'other',
          },
          top_provider: { is_moderated: false },
          pricing: { prompt: '0', completion: '0' },
        },
      ],
      storedModels: applyLatestAliasTargets(catalog, stored({ alias, target })),
      unavailableModelIds: new Set(),
    });

    expect(providerModelData[0]?.models.map(getSnapshotModelVariantId)).toEqual([base]);
    const virtual = providerModelData.find(
      ({ provider }) => provider.slug === VIRTUAL_PROVIDER.slug
    );
    expect(virtual?.models.map(getSnapshotModelVariantId)).toEqual([alias]);
    expect(virtual?.models[0]?.endpoint).toMatchObject({
      is_free: true,
      pricing: { prompt: '0', completion: '0' },
      data_policy: { training: true, retainsPrompts: true },
    });
  });

  it('applies a stored pin when a listed alias temporarily has no target', () => {
    const target = 'vendor/old';
    const result = applyLatestAliasTargets(
      { [ALIAS]: model(ALIAS), [target]: model(target) },
      stored({ alias: ALIAS, target })
    );
    expect(result[ALIAS]?.alias_target?.slug).toBe(target);
  });

  it('points an alias at its stored target', () => {
    const live = models('vendor/new', 'vendor/old', 'vendor/new');
    const result = applyLatestAliasTargets(live, stored({ alias: ALIAS, target: 'vendor/old' }));
    expect(result[ALIAS]?.alias_target?.slug).toBe('vendor/old');
    expect(live[ALIAS]?.alias_target?.slug).toBe('vendor/new');
  });

  it('leaves the alias unresolved when the stored target is not in the catalog', () => {
    const result = applyLatestAliasTargets(
      models('vendor/new', 'vendor/new'),
      stored({ alias: ALIAS, target: 'vendor/gone' })
    );
    expect(result[ALIAS]).toEqual(model(ALIAS));
  });
});

describe('describeLatestAliasTarget', () => {
  const namesById = new Map([
    ['vendor/old', 'Old Model'],
    ['vendor/new', 'New Model'],
  ]);

  it('names the current target', () => {
    expect(
      describeLatestAliasTarget({ target: 'vendor/old', stored: undefined, namesById, nowMs: NOW })
    ).toBe('This alias currently points to Old Model (`vendor/old`).');
  });

  it('names the pending target and roughly when the alias switches', () => {
    expect(
      describeLatestAliasTarget({
        target: 'vendor/old',
        stored: {
          alias: ALIAS,
          target: 'vendor/old',
          pending: { target: 'vendor/new', effective_at: new Date(NOW + 5.4 * HOUR).toISOString() },
        },
        namesById,
        nowMs: NOW,
      })
    ).toBe(
      'This alias currently points to Old Model (`vendor/old`). It will switch to New Model (`vendor/new`) in approximately 5 hours.'
    );
  });

  it('says one hour when the switch is less than an hour away', () => {
    expect(
      describeLatestAliasTarget({
        target: 'vendor/old',
        stored: {
          alias: ALIAS,
          target: 'vendor/old',
          pending: { target: 'unnamed/model', effective_at: new Date(NOW + 60_000).toISOString() },
        },
        namesById,
        nowMs: NOW,
      })
    ).toBe(
      'This alias currently points to Old Model (`vendor/old`). It will switch to `unnamed/model` in approximately 1 hour.'
    );
  });
});

describe('readLatestAliasTargets', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  it('reads nothing when no targets are stored', async () => {
    await expect(readLatestAliasTargets(db)).resolves.toEqual(new Map());
  });

  it('reads the stored targets by alias', async () => {
    const entry = { alias: ALIAS, target: 'vendor/old' };
    await db
      .insert(ai_gateway_config)
      .values({ latest_alias_targets: latestAliasTargetsConfig([entry]) });
    await expect(readLatestAliasTargets(db)).resolves.toEqual(new Map([[ALIAS, entry]]));
  });
});
