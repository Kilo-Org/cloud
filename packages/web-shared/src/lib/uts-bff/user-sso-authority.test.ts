import { describe, expect, test } from '@jest/globals';
import { SSO_POLICY_MISCONFIGURATION_REASONS } from '@kilocode/app-shared/organizations/sso-policy';
import {
  UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS,
  UTS_SSO_PROVIDER_MISCONFIGURED_REASONS,
  UtsSsoMisconfiguredReasonSchema,
} from '@kilocode/uts-contracts';
import type { SsoAuthorityRow } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { ssoAuthorityForUser } from './user-sso-authority';

const userWithEmail = (google_user_email: string) => ({ google_user_email });

const claim: SsoAuthorityRow = {
  id: 'org-1',
  domain: 'acme.example',
  matchedDomain: 'acme.example',
  parentOrganizationId: null,
  workosOrganizationId: 'org_1',
};

describe('the wire SSO misconfiguration reasons', () => {
  test('are exactly the app policy reasons followed by the provider reasons', () => {
    type CanonicalReason = (typeof SSO_POLICY_MISCONFIGURATION_REASONS)[number];
    type WireReason = (typeof UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS)[number];

    // Guard both directions at compile time: the wire list and the canonical app list
    // must name exactly the same reasons, in the same order.
    const canonicalReasons: readonly CanonicalReason[] = UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS;
    const wireReasons: readonly WireReason[] = SSO_POLICY_MISCONFIGURATION_REASONS;
    void canonicalReasons;
    void wireReasons;

    expect(UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS).toEqual(SSO_POLICY_MISCONFIGURATION_REASONS);
    expect(UtsSsoMisconfiguredReasonSchema.options).toEqual([
      ...SSO_POLICY_MISCONFIGURATION_REASONS,
      ...UTS_SSO_PROVIDER_MISCONFIGURED_REASONS,
    ]);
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
    expect(
      ssoAuthorityForUser(userWithEmail('someone@other.example'), [], 'other.example')
    ).toEqual({ status: 'not_required', domain: 'other.example' });
  });

  test('a SQL domain that disagrees with the JS domain falls back to the live resolver', () => {
    expect(
      ssoAuthorityForUser(userWithEmail('someone@acme.example'), [claim], 'other.example')
    ).toBe(undefined);
  });

  test('no user decides nothing', () => {
    expect(ssoAuthorityForUser(null, [claim], 'acme.example')).toBe(undefined);
  });

  test('a compatibility-spelled claim applies to its canonical ASCII domain', () => {
    const legacyClaim: SsoAuthorityRow = {
      id: 'org-compat',
      domain: 'ｅｘａｍｐｌｅ.com',
      matchedDomain: 'ｅｘａｍｐｌｅ.com',
      parentOrganizationId: null,
      workosOrganizationId: 'org_compat',
    };
    expect(
      ssoAuthorityForUser(userWithEmail('someone@example.com'), [legacyClaim], 'example.com')
    ).toEqual({
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: 'org-compat',
      workosOrganizationId: 'org_compat',
    });
  });
});
