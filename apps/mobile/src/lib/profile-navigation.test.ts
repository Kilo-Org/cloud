import { describe, expect, it } from 'vitest';

import { CONNECTED_SERVICES_PATH, connectedServicesHref } from '@/lib/profile-navigation';

describe('connectedServicesHref', () => {
  it('returns the personal route when no organization is given', () => {
    expect(CONNECTED_SERVICES_PATH).toBe('/(app)/(tabs)/(3_profile)/integrations');
    expect(connectedServicesHref()).toBe(CONNECTED_SERVICES_PATH);
  });

  it('appends a plain organization id as the org query', () => {
    expect(connectedServicesHref('org-1')).toBe('/(app)/(tabs)/(3_profile)/integrations?org=org-1');
  });

  it('encodes reserved query characters in the organization id', () => {
    expect(connectedServicesHref('org one/two')).toBe(
      '/(app)/(tabs)/(3_profile)/integrations?org=org%20one%2Ftwo'
    );
  });
});
