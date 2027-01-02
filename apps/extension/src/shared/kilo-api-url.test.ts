import { ORGANIZATION_ID_HEADER } from '@kilocode/uts-contracts';
import { describe, expect, it } from 'vitest';
import { withOrganizationHeader } from './kilo-api-url';

describe('organization header helper', () => {
  it('adds the organization header without mutating the base headers', () => {
    const headers = { Accept: 'application/json' };
    const result = withOrganizationHeader(headers, 'org-1');

    expect(result).toStrictEqual({
      Accept: 'application/json',
      [ORGANIZATION_ID_HEADER]: 'org-1',
    });
    expect(headers).toStrictEqual({ Accept: 'application/json' });
  });

  it.each([undefined, ''])('omits the header when the organization id is %p', organizationId => {
    const headers = { Accept: 'application/json' };

    expect(withOrganizationHeader(headers, organizationId)).toBe(headers);
  });
});
