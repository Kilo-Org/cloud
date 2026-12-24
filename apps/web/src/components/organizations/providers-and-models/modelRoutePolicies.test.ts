import { describe, expect, it } from '@jest/globals';
import { kiloByokOnlyOfferings, NO_KILO_BYOK_ONLY_OFFERINGS } from './kilo-byok-only-offerings';
import { buildModelRoutePolicies } from './modelRoutePolicies';

const provider = (
  slug: string,
  protectedData: boolean,
  options: { byokOnly?: boolean; openRouter?: boolean; variant?: string; regions?: string[] } = {}
) => ({
  slug,
  displayName: slug,
  byokOnly: options.byokOnly,
  dataPolicy: { training: !protectedData, retainsPrompts: !protectedData },
  models: [
    {
      slug: 'vendor/model',
      name: 'Model',
      endpoint: {
        openrouter_required: options.openRouter,
        variant: options.variant,
        vercel_inference_regions: options.regions,
      },
    },
  ],
});

function policy(
  providers: ReturnType<typeof provider>[],
  isByokOnly = NO_KILO_BYOK_ONLY_OFFERINGS,
  enabled = providers.map(item => item.slug)
) {
  return buildModelRoutePolicies(providers as never, new Set(enabled), isByokOnly).get(
    'vendor/model'
  );
}

describe('buildModelRoutePolicies', () => {
  it('requires the protection from every enabled provider', () => {
    const providers = [provider('safe', true), provider('unsafe', false)];
    expect(policy(providers)).toMatchObject({ trains: true, retainsPrompts: true });
    expect(policy(providers, undefined, ['safe'])).toMatchObject({
      trains: false,
      retainsPrompts: false,
      byokRequired: false,
    });
    expect(policy(providers, undefined, [])).toBeUndefined();
  });

  it('ignores BYOK-only providers and offerings', () => {
    const expected = { trains: false, retainsPrompts: false, byokRequired: false };
    expect(
      policy([provider('safe', true), provider('own-key', false, { byokOnly: true })])
    ).toMatchObject(expected);
    expect(
      policy([provider('safe', true), provider('rule', false)], (_, slug) => slug === 'rule')
    ).toMatchObject(expected);
  });

  it('reports no protection when only the organization key can serve the model', () => {
    expect(policy([provider('own-key', true, { byokOnly: true })])).toMatchObject({
      trains: true,
      retainsPrompts: true,
      byokRequired: true,
    });
  });

  it('matches BYOK rules against the variant that is routed', () => {
    const providers = [provider('safe', true), provider('free', false, { variant: 'free' })];
    const rules = kiloByokOnlyOfferings([
      { includes: ['vendor/'], excludes: [':free'], providers: ['free'] },
    ]);
    expect(policy(providers, rules)).toMatchObject({ trains: true, retainsPrompts: true });
  });

  it('finds a route without requirements only when one provider needs neither', () => {
    const mixed = [
      provider('openrouter', true, { openRouter: true }),
      provider('own-key', true, { byokOnly: true }),
    ];
    expect(policy(mixed)).toMatchObject({
      openRouterRequired: false,
      byokRequired: false,
      hasUnrestrictedRoute: false,
    });
    expect(policy([...mixed, provider('plain', true)])?.hasUnrestrictedRoute).toBe(true);
  });

  it('requires OpenRouter only when every enabled provider does', () => {
    const openRouter = provider('openrouter', true, { openRouter: true });
    expect(policy([openRouter])?.openRouterRequired).toBe(true);
    expect(
      policy([openRouter, provider('own-key', true, { byokOnly: true })])?.openRouterRequired
    ).toBe(false);
  });

  it('combines the regions of enabled providers that Kilo credits can pay for', () => {
    const providers = [
      provider('one', true, { regions: ['jp', 'us'] }),
      provider('two', true, { regions: ['eu', 'us'] }),
      provider('own-key', true, { byokOnly: true, regions: ['au'] }),
      provider('none', true),
    ];
    expect(policy(providers)?.inferenceRegions).toEqual(['us', 'eu', 'jp']);
    expect(policy(providers, undefined, ['two', 'none'])?.inferenceRegions).toEqual(['us', 'eu']);
    expect(policy(providers, undefined, ['own-key'])?.inferenceRegions).toEqual([]);
  });
});
