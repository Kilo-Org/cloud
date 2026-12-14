import { describe, expect, test } from '@jest/globals';
import type { SsoPolicyMisconfigurationReason } from '@kilocode/app-shared/organizations/sso-policy';
import type { User } from '@kilocode/db/schema';
import {
  UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS,
  UTS_SSO_PROVIDER_MISCONFIGURED_REASONS,
  UtsSsoMisconfiguredReasonSchema,
} from '@kilocode/uts-contracts';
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

describe('the wire SSO misconfiguration reasons', () => {
  test('are exactly the app policy reasons followed by the provider reasons', () => {
    // Compile-time parity: the contracts package cannot import the app package, so this test
    // file (which can import both) asserts the wire tuple's element union is exactly the app
    // policy's own reason union. A drift on either side fails typecheck.
    type Equal<A, B> =
      (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
    const appReasonsMatchApp: Equal<
      (typeof UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS)[number],
      SsoPolicyMisconfigurationReason
    > = true;
    expect(appReasonsMatchApp).toBe(true);
    for (const reason of [
      ...UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS,
      ...UTS_SSO_PROVIDER_MISCONFIGURED_REASONS,
    ]) {
      expect(UtsSsoMisconfiguredReasonSchema.safeParse(reason).success).toBe(true);
    }
    expect(UtsSsoMisconfiguredReasonSchema.safeParse('not_a_reason').success).toBe(false);
  });
});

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
