import { describe, expect, test } from '@jest/globals';
import type { SsoPolicyMisconfigurationReason } from '@kilocode/app-shared/organizations/sso-policy';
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
    type WireReason = (typeof UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS)[number];
    const appReasons: readonly SsoPolicyMisconfigurationReason[] =
      UTS_SSO_APP_POLICY_MISCONFIGURED_REASONS;
    const wireReasons: readonly WireReason[] = appReasons;
    expect(UtsSsoMisconfiguredReasonSchema.options).toEqual([
      ...wireReasons,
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

  test('a punycode domain falls back to the live resolver for legacy unicode claims', () => {
    const punycodeClaim: SsoAuthorityRow = {
      ...claim,
      domain: 'xn--mnchen-3ya.de',
      matchedDomain: 'xn--mnchen-3ya.de',
    };
    expect(
      ssoAuthorityForUser(
        userWithEmail('someone@xn--mnchen-3ya.de'),
        [punycodeClaim],
        'xn--mnchen-3ya.de'
      )
    ).toBe(undefined);
  });

  test('no user decides nothing', () => {
    expect(ssoAuthorityForUser(null, [claim], 'acme.example')).toBe(undefined);
  });
});
