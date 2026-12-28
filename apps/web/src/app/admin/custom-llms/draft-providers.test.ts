import { describe, expect, test } from '@jest/globals';
import { checkDraftProviders } from './draft-providers';

const slugs = { existing: ['deepinfra', 'together'], byokOnly: ['synthetic'] };
const partner = (slug: string) => ({ partner: { inference_provider: slug } });

describe('checkDraftProviders', () => {
  test.each<[string, unknown, string[]]>([
    ['an unknown partner provider', partner('acme'), ['acme']],
    ['an existing partner provider', partner('deepinfra'), []],
    [
      'only the unknown providers of a public model, once each',
      { public: { inference_providers: ['acme', 'together', 'acme', 'other'] } },
      ['acme', 'other'],
    ],
    ['a private model', { organization_ids: [] }, []],
    ['a disabled partner', { ...partner('acme'), is_enabled: false }, []],
    ['an empty slug', partner(''), []],
  ])('returns the providers to create for %s', (_name, definition, expected) => {
    expect(checkDraftProviders(JSON.stringify(definition), slugs)).toEqual({
      toCreate: expected,
      byokOnly: [],
    });
  });

  test.each([undefined, false])('reports a BYOK-only provider with is_enabled %s', is_enabled => {
    const definition = { ...partner('synthetic'), is_enabled };
    expect(checkDraftProviders(JSON.stringify(definition), slugs)).toEqual({
      toCreate: [],
      byokOnly: ['synthetic'],
    });
  });

  test('returns nothing for invalid JSON or while the existing providers are unknown', () => {
    const nothing = { toCreate: [], byokOnly: [] };
    expect(checkDraftProviders('{', slugs)).toEqual(nothing);
    expect(checkDraftProviders(JSON.stringify(partner('acme')), undefined)).toEqual(nothing);
    expect(checkDraftProviders(JSON.stringify(partner('acme')), null)).toEqual(nothing);
  });
});
