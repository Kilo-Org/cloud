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
  UTS_IDEMPOTENCY_KEY_HEADER,
  UTS_ORGS_LIST_MAX,
  UTS_ORGS_LIST_PATH,
  UTS_ORGS_LIST_SCOPE,
  UtsIdempotencyKeySchema,
  UtsOrgServiceAccountCreateRequestSchema,
  UtsOrgServiceAccountSchema,
  UtsOrgsListItemSchema,
  UtsOrgsListRequestSchema,
  UtsOrgsListResponseSchema,
} from './orgs';
import {
  BITBUCKET_CODE_REVIEW_SCOPES,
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

  it('names the service-account creation idempotency header and validates compact keys', () => {
    expect(UTS_IDEMPOTENCY_KEY_HEADER).toBe('idempotency-key');
    expect(UtsIdempotencyKeySchema.parse('sa-create.v1.abc_DEF-123')).toBe(
      'sa-create.v1.abc_DEF-123'
    );
    expect(UtsIdempotencyKeySchema.safeParse('').success).toBe(false);
    expect(UtsIdempotencyKeySchema.safeParse('has space').success).toBe(false);
    expect(UtsIdempotencyKeySchema.safeParse('x'.repeat(201)).success).toBe(false);
    // The key stays in the header so the strict JSON body keeps its rolling-deploy shape.
    expect(
      UtsOrgServiceAccountCreateRequestSchema.safeParse({
        appUserId: 'user-1',
        organizationId: item.id,
        name: 'CI',
        idempotencyKey: 'nope',
      }).success
    ).toBe(false);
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
