import {
  ORGANIZATION_BILLING_ROLES,
  ORGANIZATION_MANAGE_ROLES,
  ORGANIZATION_ROLES,
} from '@kilocode/app-shared/organizations';
import { describe, expect, it } from 'vitest';
import {
  OrgRoleSchema,
  UTS_ORGANIZATION_NAME_MAX,
  UTS_ORG_ROLES,
  UtsOrganizationNameSchema,
  utsOrganizationDisplayName,
} from './subjects';
import { BrowserInheritedMembershipSchema } from './browser-sessions';
import {
  ORGANIZATION_ID_HEADER,
  UTS_AUTHORITY_VERSION_HEADER,
  UTS_ORGS_LIST_MAX,
  UTS_ORGS_LIST_PATH,
  UTS_ORGS_LIST_SCOPE,
  UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER,
  UtsOrgServiceAccountCreateRequestSchema,
  UtsOrgServiceAccountIdempotencyKeySchema,
  UtsOrgServiceAccountSchema,
  UtsOrgsListItemSchema,
  UtsOrgsListRequestSchema,
  UtsOrgsListResponseSchema,
  deriveConsentServiceAccountId,
} from './orgs';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_ORG_ROLES as SCOPES_UTS_ORG_ROLES,
  utsScopeEntry,
} from './scopes';

const item = {
  id: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
  name: 'Acme',
  role: 'admin' as const,
  ssoEnforcement: 'required' as const,
};

describe('the organizations list contract', () => {
  it('names the organization-scoping request header', () => {
    expect(ORGANIZATION_ID_HEADER).toBe('x-kilocode-organizationid');
  });

  it('names the list scope and path UTS calls', () => {
    expect(UTS_ORGS_LIST_SCOPE).toBe('web:uts-orgs.list');
    expect(UTS_ORGS_LIST_PATH).toBe('/api/internal/uts/orgs/list');
    expect(UTS_AUTHORITY_VERSION_HEADER).toBe('x-uts-authority-version');
  });

  it('carries at most five hundred organizations', () => {
    expect(UTS_ORGS_LIST_MAX).toBe(500);
  });

  it('accepts legacy and canonical stored service account ids in org listings', () => {
    for (const kiloUserId of ['bot-user-1', `bot-sa-${item.id}`]) {
      expect(UtsOrgServiceAccountSchema.parse({ kiloUserId, name: 'CI' }).kiloUserId).toBe(
        kiloUserId
      );
    }
    expect(UtsOrgServiceAccountSchema.safeParse({ kiloUserId: '', name: 'CI' }).success).toBe(
      false
    );
  });

  it('asks about one account id', () => {
    expect(UtsOrgsListRequestSchema.parse({ appUserId: 'oauth/user-1' })).toEqual({
      appUserId: 'oauth/user-1',
    });
  });

  it('narrows to one organization when it names one', () => {
    expect(
      UtsOrgsListRequestSchema.parse({ appUserId: 'oauth/user-1', appOrganizationId: item.id })
    ).toEqual({ appUserId: 'oauth/user-1', appOrganizationId: item.id });
    // UTS may pass the organization id as it holds it; the route canonicalizes the case.
    const uppercase = item.id.toUpperCase();
    expect(
      UtsOrgsListRequestSchema.parse({ appUserId: 'oauth/user-1', appOrganizationId: uppercase })
    ).toEqual({ appUserId: 'oauth/user-1', appOrganizationId: uppercase });
  });

  it.each([
    ['an empty account id', { appUserId: '' }],
    ['a missing account id', {}],
    ['a non-uuid organization id', { appUserId: 'user-1', appOrganizationId: 'acme' }],
    ['an unknown field', { appUserId: 'user-1', organizationId: item.id }],
    [
      'an unknown field beside a known one',
      { appUserId: 'user-1', appOrganizationId: item.id, organizationId: item.id },
    ],
  ])('refuses %s', (_label, body) => {
    expect(UtsOrgsListRequestSchema.safeParse(body).success).toBe(false);
  });

  it('accepts one membership with each SSO enforcement', () => {
    for (const ssoEnforcement of ['off', 'optional', 'required'] as const) {
      expect(UtsOrgsListItemSchema.parse({ ...item, ssoEnforcement })).toMatchObject({
        ssoEnforcement,
      });
    }
    for (const role of ['owner', 'admin', 'member', 'billing_manager'] as const) {
      expect(UtsOrgsListItemSchema.parse({ ...item, role }).role).toBe(role);
    }
  });

  it.each([
    ['an unknown role', { ...item, role: 'superadmin' }],
    ['an unknown enforcement', { ...item, ssoEnforcement: 'always' }],
    ['a non-uuid id', { ...item, id: 'acme' }],
    ['an empty name', { ...item, name: '' }],
    ['an unknown field', { ...item, domain: 'acme.example' }],
  ])('refuses an item with %s', (_label, value) => {
    expect(UtsOrgsListItemSchema.safeParse(value).success).toBe(false);
  });

  it('accepts the three answers, an empty list included', () => {
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'ok', organizations: [item] })).toEqual({
      outcome: 'ok',
      organizations: [item],
    });
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'ok', organizations: [] })).toEqual({
      outcome: 'ok',
      organizations: [],
    });
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'not_found' })).toEqual({
      outcome: 'not_found',
    });
    expect(UtsOrgsListResponseSchema.parse({ outcome: 'retry' })).toEqual({ outcome: 'retry' });
  });

  it('carries the account authority version on an ok answer and refuses an invalid one', () => {
    expect(
      UtsOrgsListResponseSchema.parse({ outcome: 'ok', organizations: [], authority_version: 0 })
    ).toEqual({ outcome: 'ok', organizations: [], authority_version: 0 });
    expect(
      UtsOrgsListResponseSchema.parse({
        outcome: 'ok',
        organizations: [item],
        authority_version: 1_700_000_000_000,
      })
    ).toMatchObject({ authority_version: 1_700_000_000_000 });
    for (const authority_version of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '7']) {
      expect(
        UtsOrgsListResponseSchema.safeParse({ outcome: 'ok', organizations: [], authority_version })
          .success
      ).toBe(false);
    }
    expect(
      UtsOrgsListResponseSchema.safeParse({ outcome: 'not_found', authority_version: 0 }).success
    ).toBe(false);
  });

  it('refuses an unknown outcome and a list over the limit', () => {
    expect(UtsOrgsListResponseSchema.safeParse({ outcome: 'empty' }).success).toBe(false);
    expect(
      UtsOrgsListResponseSchema.safeParse({
        outcome: 'ok',
        organizations: Array.from({ length: UTS_ORGS_LIST_MAX + 1 }, () => item),
      }).success
    ).toBe(false);
  });
});

describe('the organization display name', () => {
  it('trims the name it carries', () => {
    expect(utsOrganizationDisplayName('  Acme  ', 'org-1')).toBe('Acme');
  });

  it('falls back to the organization id for a blank name', () => {
    expect(utsOrganizationDisplayName('', 'org-1')).toBe('org-1');
    expect(utsOrganizationDisplayName('   ', 'org-1')).toBe('org-1');
    expect(UtsOrganizationNameSchema.parse(utsOrganizationDisplayName('   ', 'org-1'))).toBe(
      'org-1'
    );
  });

  it('cuts a name past the wire bound to a name the schema accepts', () => {
    const bounded = utsOrganizationDisplayName('a'.repeat(300), 'org-1');
    expect(UTS_ORGANIZATION_NAME_MAX).toBe(255);
    expect(bounded).toHaveLength(255);
    expect(UtsOrganizationNameSchema.safeParse(bounded).success).toBe(true);
    expect(UtsOrganizationNameSchema.safeParse('a'.repeat(300)).success).toBe(false);
  });

  it('cuts at a code-point boundary, never splitting a surrogate pair', () => {
    const fits = utsOrganizationDisplayName(`${'a'.repeat(253)}🚀`, 'org-1');
    expect(fits).toHaveLength(255);
    expect(fits.endsWith('🚀')).toBe(true);
    expect(fits.isWellFormed()).toBe(true);

    const splits = utsOrganizationDisplayName(`${'a'.repeat(254)}🚀`, 'org-1');
    expect(splits).toBe('a'.repeat(254));
    expect(splits.isWellFormed()).toBe(true);
  });
});

describe('the organization role contract', () => {
  it('uses the canonical organization role list and derives the schema from it', () => {
    expect(UTS_ORG_ROLES).toBe(ORGANIZATION_ROLES);
    expect(UTS_ORG_ROLES).toEqual(['owner', 'admin', 'member', 'billing_manager']);
    expect(OrgRoleSchema.options).toEqual([...UTS_ORG_ROLES]);
  });

  it('re-exports the same role list from the scope registry entrypoint', () => {
    expect(SCOPES_UTS_ORG_ROLES).toBe(UTS_ORG_ROLES);
  });
});

describe('inline service account idempotency contract', () => {
  const ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174000';
  const OTHER_ORGANIZATION_ID = '123e4567-e89b-12d3-a456-426614174001';
  const OTHER_IDEMPOTENCY_KEY = '123e4567-e89b-12d3-a456-426614174002';
  const CLIENT_ID = 'https://example.test/oauth/relay';
  const REQUEST_URL = `https://example.test/authorize?response_type=code&client_id=${encodeURIComponent(CLIENT_ID)}&redirect_uri=${encodeURIComponent('https://example.test/callback')}&scope=${encodeURIComponent(KILO_GATEWAY_INFERENCE_SCOPE)}&code_challenge=${'A'.repeat(43)}&state=example-state`;
  const baseInput = {
    accountId: 'account-1',
    clientId: CLIENT_ID,
    organizationId: ORGANIZATION_ID,
    name: 'Agency Bot',
    requestUrl: REQUEST_URL,
  };
  const V5_SHAPED = /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('names the idempotency header and accepts the key optionally in the body', () => {
    expect(UTS_SERVICE_ACCOUNT_IDEMPOTENCY_HEADER).toBe('x-uts-idempotency-key');
    const legacyBody = {
      appUserId: 'user-1',
      organizationId: ORGANIZATION_ID,
      name: 'Bot',
    };
    expect(UtsOrgServiceAccountCreateRequestSchema.safeParse(legacyBody).success).toBe(true);
    expect(
      UtsOrgServiceAccountCreateRequestSchema.safeParse({
        ...legacyBody,
        idempotencyKey: OTHER_IDEMPOTENCY_KEY,
      }).success
    ).toBe(true);
    expect(
      UtsOrgServiceAccountCreateRequestSchema.parse({
        ...legacyBody,
        idempotencyKey: OTHER_IDEMPOTENCY_KEY.toUpperCase(),
      }).idempotencyKey
    ).toBe(OTHER_IDEMPOTENCY_KEY);
    expect(
      UtsOrgServiceAccountIdempotencyKeySchema.parse(OTHER_IDEMPOTENCY_KEY.toUpperCase())
    ).toBe(OTHER_IDEMPOTENCY_KEY);
    expect(
      UtsOrgServiceAccountCreateRequestSchema.safeParse({
        ...legacyBody,
        idempotencyKey: 'not-a-uuid',
      }).success
    ).toBe(false);
  });

  it('derives a deterministic RFC 4122 v5-shaped key independent of parameter order and retry params', async () => {
    const key = await deriveConsentServiceAccountId(baseInput);
    expect(key).toMatch(V5_SHAPED);
    expect(await deriveConsentServiceAccountId({ ...baseInput })).toBe(key);

    const shuffledQuery = new URLSearchParams([
      ['state', 'example-state'],
      ['code_challenge', 'A'.repeat(43)],
      ['scope', KILO_GATEWAY_INFERENCE_SCOPE],
      ['redirect_uri', 'https://example.test/callback'],
      ['client_id', CLIENT_ID],
      ['response_type', 'code'],
    ]);
    const shuffled = `https://example.test/authorize?${shuffledQuery.toString()}`;

    const retried = `${REQUEST_URL}&prompt=consent&retry_org=${ORGANIZATION_ID}&retry_sa=bot-sa-${OTHER_IDEMPOTENCY_KEY}&choose_method=1&mode=signup&login_hint=person%40example.test&sso=true&domain=example.test&provider=google&connection_id=conn_example`;
    expect(await deriveConsentServiceAccountId({ ...baseInput, requestUrl: shuffled })).toBe(key);
    expect(await deriveConsentServiceAccountId({ ...baseInput, requestUrl: retried })).toBe(key);
  });

  it('normalizes the organization id and name without collapsing distinct requests', async () => {
    const key = await deriveConsentServiceAccountId(baseInput);
    expect(
      await deriveConsentServiceAccountId({
        ...baseInput,
        organizationId: `  ${ORGANIZATION_ID.toUpperCase()}  `,
        name: `  ${baseInput.name}  `,
      })
    ).toBe(key);

    expect(
      await deriveConsentServiceAccountId({
        ...baseInput,
        requestUrl: REQUEST_URL.replace(
          'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
          'BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB'
        ),
      })
    ).not.toBe(key);
    expect(
      await deriveConsentServiceAccountId({
        ...baseInput,
        organizationId: OTHER_ORGANIZATION_ID,
      })
    ).not.toBe(key);
    expect(await deriveConsentServiceAccountId({ ...baseInput, name: 'Other Bot' })).not.toBe(key);
    expect(await deriveConsentServiceAccountId({ ...baseInput, accountId: 'account-2' })).not.toBe(
      key
    );
    expect(
      await deriveConsentServiceAccountId({
        ...baseInput,
        clientId: 'https://example.test/oauth/other',
      })
    ).not.toBe(key);
  });
});

describe('the UTS role subsets', () => {
  it('derives browser inherited membership roles from the manage-role contract', () => {
    expect(BrowserInheritedMembershipSchema.shape.role.options).toEqual([
      ...ORGANIZATION_MANAGE_ROLES,
    ]);
  });

  it('derives code-review scope roles from the billing-role contract in order', () => {
    for (const scope of Object.values(BITBUCKET_CODE_REVIEW_SCOPES)) {
      expect(utsScopeEntry(scope)?.subjects).toEqual({
        kind: 'org_member',
        roles: [...ORGANIZATION_BILLING_ROLES],
      });
    }
  });
});
