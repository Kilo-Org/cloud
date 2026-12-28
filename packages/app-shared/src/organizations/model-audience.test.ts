import { describe, expect, it } from 'vitest';

import { organizationModelsPath } from './model-audience';

describe('organizationModelsPath', () => {
  it('keeps valid organization ids byte-identical', () => {
    expect(organizationModelsPath('org_1', 'member')).toBe('/api/organizations/org_1/models');
    expect(organizationModelsPath('org_1', 'shared_services')).toBe(
      '/api/organizations/org_1/models?audience=shared_services'
    );
  });

  it('percent-encodes separators, query and fragment characters as one segment', () => {
    expect(organizationModelsPath('a/b?c=1#d', 'member')).toBe(
      '/api/organizations/a%2Fb%3Fc%3D1%23d/models'
    );
  });

  it('rejects empty ids and dot-segments that URL normalization would collapse', () => {
    expect(() => organizationModelsPath('', 'member')).toThrow();
    expect(() => organizationModelsPath('.', 'member')).toThrow();
    expect(() => organizationModelsPath('..', 'member')).toThrow();
    expect(() => organizationModelsPath('..', 'shared_services')).toThrow();
  });

  it('keeps an encoded id as one path segment after URL normalization', () => {
    const url = new URL(
      organizationModelsPath('a/b?c=1#d', 'shared_services'),
      'https://api.example.com'
    );
    expect(url.pathname).toBe('/api/organizations/a%2Fb%3Fc%3D1%23d/models');
    expect(url.search).toBe('?audience=shared_services');
    expect(url.hash).toBe('');
  });

  it('replaces lone UTF-16 surrogates instead of throwing', () => {
    expect(organizationModelsPath('org\uD800', 'member')).toBe(
      '/api/organizations/org%EF%BF%BD/models'
    );
    expect(organizationModelsPath('org\uDC00', 'member')).toBe(
      '/api/organizations/org%EF%BF%BD/models'
    );
  });
});
