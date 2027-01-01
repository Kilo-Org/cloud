import { describe, expect, it } from 'vitest';

import { CONNECTED_SERVICES_HREF, connectedServicesHref } from './profile-navigation';

describe('connectedServicesHref', () => {
  it('opens the personal integrations hub without a scope', () => {
    expect(connectedServicesHref()).toBe('/(app)/(tabs)/(3_profile)/integrations');
    expect(connectedServicesHref()).toBe(CONNECTED_SERVICES_HREF);
  });

  it.each(['org-1', 'org_1', '00000000-0000-4000-8000-000000000001'])(
    'keeps standard organization ids byte-identical',
    organizationId => {
      expect(connectedServicesHref(organizationId)).toBe(
        `${CONNECTED_SERVICES_HREF}?org=${organizationId}`
      );
    }
  );

  it('percent-encodes reserved query characters in the organization id', () => {
    expect(connectedServicesHref('org one/two&three#four')).toBe(
      `${CONNECTED_SERVICES_HREF}?org=org%20one%2Ftwo%26three%23four`
    );
  });
});
