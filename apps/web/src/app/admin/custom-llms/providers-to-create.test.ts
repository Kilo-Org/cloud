import { describe, expect, test } from '@jest/globals';
import { getProvidersToCreate } from './providers-to-create';

const existing = ['deepinfra', 'together'];
const partner = (slug: string) => ({ partner: { inference_provider: slug } });

describe('getProvidersToCreate', () => {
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
    expect(getProvidersToCreate(JSON.stringify(definition), existing)).toEqual(expected);
  });

  test('returns nothing for invalid JSON or while the existing providers are unknown', () => {
    expect(getProvidersToCreate('{', existing)).toEqual([]);
    expect(getProvidersToCreate(JSON.stringify(partner('acme')), undefined)).toEqual([]);
    expect(getProvidersToCreate(JSON.stringify(partner('acme')), null)).toEqual([]);
  });
});
