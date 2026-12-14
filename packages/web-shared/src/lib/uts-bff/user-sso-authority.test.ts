import { describe, expect, test } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import type { SsoAuthorityRow } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { ssoAuthorityForUser } from './user-sso-authority';

const userWithEmail = (google_user_email: string): User =>
  ({ google_user_email }) as User;

const claim: SsoAuthorityRow = {
  id: 'org-1',
  domain: 'acme.example',
  matchedDomain: 'acme.example',
  parentOrganizationId: null,
  workosOrganizationId: 'org_1',
};

describe('ssoAuthorityForUser domain fixtures', () => {
  test('gmail addresses never carry SSO authority, even when a claim row exists', () => {
    expect(ssoAuthorityForUser(userWithEmail('someone@gmail.com'), [claim], 'acme.example')).toBe(
      undefined
    );
  });

  test('a claimed non-Gmail domain requires SSO from the matching claim', () => {
    expect(
      ssoAuthorityForUser(userWithEmail('someone@acme.example'), [claim], 'acme.example')
    ).toEqual({
      status: 'required',
      domain: 'acme.example',
      sourceOrganizationId: 'org-1',
      workosOrganizationId: 'org_1',
    });
  });

  test('an unclaimed non-Gmail domain is not required', () => {
    expect(ssoAuthorityForUser(userWithEmail('someone@other.example'), [], 'other.example')).toEqual(
      { status: 'not_required', domain: 'other.example' }
    );
  });

  test('a SQL domain that disagrees with the JS domain falls back to the live resolver', () => {
    expect(
      ssoAuthorityForUser(userWithEmail('someone@acme.example'), [claim], 'other.example')
    ).toBe(undefined);
  });

  test('no user decides nothing', () => {
    expect(ssoAuthorityForUser(null, [claim], 'acme.example')).toBe(undefined);
  });
});
