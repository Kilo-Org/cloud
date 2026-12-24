import { describe, expect, it } from 'vitest';

import { organizationModelsPath } from './model-audience';

describe('organizationModelsPath', () => {
  it('builds the member and shared-services endpoints', () => {
    expect(organizationModelsPath('org_1', 'member')).toBe('/api/organizations/org_1/models');
    expect(organizationModelsPath('org_1', 'shared_services')).toBe(
      '/api/organizations/org_1/models?audience=shared_services'
    );
  });

  it('percent-encodes the organization id as one path segment', () => {
    expect(organizationModelsPath('org/with space?x', 'member')).toBe(
      '/api/organizations/org%2Fwith%20space%3Fx/models'
    );
  });

  it.each(['', '.', '..'])('rejects the invalid organization id %j', organizationId => {
    expect(() => organizationModelsPath(organizationId, 'member')).toThrow(
      'Invalid organization id'
    );
  });
});
