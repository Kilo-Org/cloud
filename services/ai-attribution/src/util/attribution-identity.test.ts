import type { SQL } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { WorkerDb } from '@kilocode/db/client';
import { kilocode_users, organization_sso_domains } from '@kilocode/db/schema';
import type { admitsInteractiveOrganizationCredentialFromRow } from '@kilocode/worker-utils/organization-sso';

const mockAdmitsInteractiveOrganizationCredentialFromRow = jest.fn();
jest.mock('@kilocode/worker-utils/organization-sso', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/worker-utils/organization-sso'),
  admitsInteractiveOrganizationCredentialFromRow: (...args: unknown[]) =>
    mockAdmitsInteractiveOrganizationCredentialFromRow(...args),
}));

import {
  findAttributionIdentityVerdict,
  type AttributionIdentityClaims,
} from './attribution-identity';

const USER_ID = 'user-123';
const ORGANIZATION_ID = 'org-123';

type AccountRow = {
  blockedAt: string | null;
  blockedReason: string | null;
  apiTokenPepper: string | null;
};

type OrganizationRow = {
  id?: string;
  deletedAt?: string | null;
  domains?: string[];
  parentOrganizationId?: string | null;
  parentId?: string | null;
  parentDeletedAt?: string | null;
  parentDomains?: string[];
  parentParentOrganizationId?: string | null;
  workosOrganizationId?: string | null;
  parentWorkosOrganizationId?: string | null;
  domainAuthorities?: AuthorityRow[];
};

type AuthorityRow = {
  id: string;
  domain: string;
  matchedDomain: string;
  parentOrganizationId: string | null;
  workosOrganizationId: string | null;
};

type DatabaseRows = {
  account?: AccountRow[];
  membership?: { role: string }[];
  inheritedRole?: string;
  organization?: OrganizationRow;
  authorities?: AuthorityRow[];
};

/**
 * Stands in for the combined account, membership and organization reads. The default shape is the
 * light identity row; interactive SSO reads also carry the organization and parent SSO fields.
 */
function database(rows: DatabaseRows) {
  const calls = {
    selects: 0,
    selections: [] as string[][],
    joins: [] as unknown[][],
    joinConditions: [] as unknown[][],
  };
  const select = (selection?: Record<string, unknown>) => {
    calls.selects += 1;
    calls.selections.push(Object.keys(selection ?? {}));
    const joined: unknown[] = [];
    calls.joins.push(joined);
    const joinedConditions: unknown[] = [];
    calls.joinConditions.push(joinedConditions);
    let table: unknown;
    const result = () => {
      if (table === kilocode_users) {
        const account = (rows.account ?? [])[0];
        if (account === undefined) return [];
        const membership = rows.membership?.[0];
        const organization = rows.organization ?? {};
        return [
          {
            ...account,
            organizationRole: membership?.role ?? null,
            inheritedOrganizationRole: rows.inheritedRole ?? null,
            organizationDeletedAt: organization.deletedAt ?? null,
            id: organization.id ?? ORGANIZATION_ID,
            domains: organization.domains ?? [],
            parentOrganizationId: organization.parentOrganizationId ?? null,
            parentId: organization.parentId ?? null,
            parentDeletedAt: organization.parentDeletedAt ?? null,
            parentDomains: organization.parentDomains ?? [],
            parentParentOrganizationId: organization.parentParentOrganizationId ?? null,
            workosOrganizationId: organization.workosOrganizationId ?? null,
            parentWorkosOrganizationId: organization.parentWorkosOrganizationId ?? null,
            domainAuthorities: organization.domainAuthorities ?? rows.authorities ?? [],
          },
        ];
      }
      if (table === organization_sso_domains) return rows.authorities ?? [];
      return [];
    };
    const chain: Record<string, unknown> = {
      from: (value: unknown) => {
        table = value;
        return chain;
      },
      leftJoin: (value: unknown, condition?: unknown) => {
        joined.push(value);
        joinedConditions.push(condition);
        return chain;
      },
      innerJoin: (value: unknown) => {
        joined.push(value);
        return chain;
      },
      where: () => chain,
      limit: () => Promise.resolve(result()),
      then: (resolve: (value: unknown) => unknown, reject?: (reason: unknown) => unknown) =>
        Promise.resolve(result()).then(resolve, reject),
    };
    return chain;
  };
  return { select, calls } as unknown as Pick<WorkerDb, 'select'> & { calls: typeof calls };
}

function organizationSsoAdmission(): typeof admitsInteractiveOrganizationCredentialFromRow {
  const actual = jest.requireActual<{
    admitsInteractiveOrganizationCredentialFromRow: typeof admitsInteractiveOrganizationCredentialFromRow;
  }>('@kilocode/worker-utils/organization-sso');
  return actual.admitsInteractiveOrganizationCredentialFromRow;
}

const activeMember = (pepper: string | null): AccountRow[] => [
  { blockedAt: null, blockedReason: null, apiTokenPepper: pepper },
];

function legacyClaims(apiTokenPepper: string | null | undefined): AttributionIdentityClaims {
  return {
    credential: 'legacy',
    kiloUserId: USER_ID,
    organizationId: ORGANIZATION_ID,
    apiTokenPepper,
  };
}

const utsClaims: AttributionIdentityClaims = {
  credential: 'uts',
  kiloUserId: USER_ID,
  organizationId: ORGANIZATION_ID,
  amr: undefined,
  interactive: true,
  tokenOrganizationId: undefined,
  ssoOrganizationId: undefined,
};

const admitted = (organizationRole: string) => ({ admitted: true, organizationRole });
const refused = (refusal: string) => ({ admitted: false, refusal });

describe('findAttributionIdentityVerdict', () => {
  beforeEach(() => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockReset().mockResolvedValue(true);
  });

  it('admits an active member of the claimed organization with its live role', async () => {
    const db = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-current'))
    ).resolves.toEqual(admitted('member'));
  });

  it('admits an inherited parent-organization owner with no direct membership', async () => {
    const db = database({
      account: activeMember('pepper-current'),
      membership: [],
      inheritedRole: 'owner',
    });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-current'))
    ).resolves.toEqual(admitted('owner'));
  });

  it('uses the strongest of the direct and inherited roles', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      inheritedRole: 'owner',
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(admitted('owner'));
  });

  it('applies UTS role eligibility to the inherited role', async () => {
    const db = database({
      account: activeMember(null),
      membership: [],
      inheritedRole: 'admin',
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('role_not_allowed')
    );
  });

  it('refuses a legacy token whose pepper is not the account pepper', async () => {
    const db = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-previous'))
    ).resolves.toEqual(refused('credential_stale'));
  });

  it.each(['pepper-current', null])(
    'refuses a legacy token that carries no pepper claim when the stored pepper is %s',
    async pepper => {
      const db = database({ account: activeMember(pepper), membership: [{ role: 'member' }] });

      await expect(findAttributionIdentityVerdict(db, legacyClaims(undefined))).resolves.toEqual(
        refused('credential_stale')
      );
    }
  );

  it('refuses a null claim against an account that holds a pepper', async () => {
    const db = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });

    await expect(findAttributionIdentityVerdict(db, legacyClaims(null))).resolves.toEqual(
      refused('credential_stale')
    );
  });

  it('admits a null claim against an account without a pepper', async () => {
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });

    await expect(findAttributionIdentityVerdict(db, legacyClaims(null))).resolves.toEqual(
      admitted('member')
    );
  });

  it('reports the credential before the membership check', async () => {
    const db = database({ account: activeMember('pepper-current'), membership: [] });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-previous'))
    ).resolves.toEqual(refused('credential_stale'));
  });

  it.each([
    [
      'a recorded block time',
      { blockedAt: '2026-10-31T00:00:00.000Z', blockedReason: null, apiTokenPepper: null },
    ],
    ['a recorded block reason', { blockedAt: null, blockedReason: 'abuse', apiTokenPepper: null }],
  ])('refuses an account with %s', async (_label, account) => {
    const db = database({ account: [account], membership: [{ role: 'member' }] });

    await expect(findAttributionIdentityVerdict(db, legacyClaims(null))).resolves.toEqual(
      refused('identity_blocked')
    );
  });

  it('refuses an identity with no account row', async () => {
    const db = database({ account: [], membership: [{ role: 'member' }] });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-current'))
    ).resolves.toEqual(refused('identity_missing'));
  });

  it('refuses an active account with no membership row for the claimed organization', async () => {
    const db = database({ account: activeMember('pepper-current'), membership: [] });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-current'))
    ).resolves.toEqual(refused('membership_missing'));
  });

  it('refuses a membership in a soft-deleted organization as membership_missing', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: { deletedAt: '2026-10-31T00:00:00.000Z' },
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('membership_missing')
    );
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).not.toHaveBeenCalled();
  });

  it.each(['owner', 'member'])('admits a UTS token held by a live %s', async role => {
    const db = database({ account: activeMember(null), membership: [{ role }] });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(admitted(role));
  });

  it('admits a UTS token against an account whose stored pepper does not match a claim', async () => {
    // A UTS token names no pepper: the verifier that admitted it already refused a revoked session
    // or key, so the pepper comparison is the legacy credential's alone.
    const db = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      admitted('member')
    );
  });

  it.each([
    [
      'a blocked account',
      { blockedAt: null, blockedReason: 'abuse', apiTokenPepper: null },
      'identity_blocked',
    ],
    ['a missing account', undefined, 'identity_missing'],
  ])('refuses a UTS token from %s', async (_label, account, refusal) => {
    const db = database({ account: account ? [account] : [], membership: [{ role: 'member' }] });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(refused(refusal));
  });

  it.each(['admin', 'billing_manager'])(
    'refuses a UTS token whose live membership role is %s',
    async role => {
      const db = database({ account: activeMember(null), membership: [{ role }] });

      await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
        refused('role_not_allowed')
      );
    }
  );

  it('refuses a UTS token whose subject holds no membership in the named organization', async () => {
    const db = database({ account: activeMember(null), membership: [] });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('membership_missing')
    );
  });

  it('refuses an interactive UTS token the live SSO policy does not admit', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockResolvedValue(false);
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('sso_required')
    );
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: ORGANIZATION_ID,
        amr: undefined,
        organization: expect.objectContaining({
          id: ORGANIZATION_ID,
          domains: [],
          parentId: null,
        }),
      })
    );
  });

  it('admits an interactive UTS token that signed in through SSO', async () => {
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });

    await expect(
      findAttributionIdentityVerdict(db, { ...utsClaims, amr: ['sso'] })
    ).resolves.toEqual(admitted('member'));
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ organizationId: ORGANIZATION_ID, amr: ['sso'] })
    );
  });

  it('does not consult the policy for a workload token', async () => {
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });

    await expect(
      findAttributionIdentityVerdict(db, { ...utsClaims, interactive: false })
    ).resolves.toEqual(admitted('member'));
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).not.toHaveBeenCalled();
  });

  it('binds sso_org: mismatched signer is sso_required, matching and legacy admitted', async () => {
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      async (_db: unknown, params: { ssoOrganizationId?: string }) =>
        params.ssoOrganizationId === undefined || params.ssoOrganizationId === 'org_target'
    );

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
        ssoOrganizationId: 'org_other',
      })
    ).resolves.toEqual(refused('sso_required'));
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organizationId: ORGANIZATION_ID,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
        ssoOrganizationId: 'org_other',
      })
    );

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
        ssoOrganizationId: 'org_target',
      })
    ).resolves.toEqual(admitted('member'));

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(admitted('member'));
  });

  it('runs a legacy token as one query without parent SSO-domain reads', async () => {
    const db = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-current'))
    ).resolves.toEqual(admitted('member'));
    expect(db.calls.selects).toBe(1);
    expect(db.calls.selections[0]).not.toContain('domains');
    expect(db.calls.selections[0]).not.toContain('parentId');
    expect(db.calls.selections[0]).not.toContain('domainAuthorities');
    expect(db.calls.joins[0]).toHaveLength(4);
  });

  it('runs a workload token as one query without parent SSO-domain reads', async () => {
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });

    await expect(
      findAttributionIdentityVerdict(db, { ...utsClaims, interactive: false })
    ).resolves.toEqual(admitted('member'));
    expect(db.calls.selects).toBe(1);
    expect(db.calls.selections[0]).not.toContain('domains');
    expect(db.calls.selections[0]).not.toContain('parentId');
    expect(db.calls.selections[0]).not.toContain('domainAuthorities');
    expect(db.calls.joins[0]).toHaveLength(4);
  });

  it('renders canonical membership joins that exclude inactive service accounts and gate deleted parents', async () => {
    const db = database({ account: activeMember(null), membership: [{ role: 'member' }] });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      admitted('member')
    );

    const dialect = new PgDialect();
    const conditions = db.calls.joinConditions[0]!;
    expect(conditions).toHaveLength(4);
    const directSql = dialect.sqlToQuery(conditions[1] as SQL).sql;
    expect(directSql).toContain('organization_memberships');
    expect(directSql).toContain('NOT EXISTS');
    expect(directSql).toContain('organization_service_accounts');
    expect(directSql).toContain(`"organization_service_accounts"."status" <> 'active'`);
    expect(directSql).toContain(`"organization_service_accounts"."deleted_at" IS NOT NULL`);

    const inheritedSql = dialect.sqlToQuery(conditions[3] as SQL).sql;
    expect(inheritedSql).toContain('parent_organization_memberships');
    expect(inheritedSql).toContain('"parent_organizations"."deleted_at" is null');
    expect(inheritedSql).toContain('NOT EXISTS');
    expect(inheritedSql).toContain('organization_service_accounts');
    expect(inheritedSql).toContain(`"organization_service_accounts"."status" <> 'active'`);
    expect(inheritedSql).toContain(`"organization_service_accounts"."deleted_at" IS NOT NULL`);
  });

  it('runs an interactive token on an organization without SSO domains as one query', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      organizationSsoAdmission()
    );
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: { domains: [] },
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      admitted('member')
    );
    expect(db.calls.selects).toBe(1);
    expect(db.calls.selections[0]).toContain('domains');
    expect(db.calls.selections[0]).toContain('parentId');
    expect(db.calls.joins[0]).toHaveLength(4);
  });

  it('runs an interactive token on an SSO organization as one query with inline domain authorities', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      organizationSsoAdmission()
    );
    const authority = {
      id: ORGANIZATION_ID,
      domain: 'example.test',
      matchedDomain: 'example.test',
      parentOrganizationId: null,
      workosOrganizationId: null,
    };
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: { domains: ['example.test'] },
      authorities: [authority],
    });

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(admitted('member'));
    expect(db.calls.selects).toBe(1);
    expect(db.calls.selections[0]).toContain('domainAuthorities');
    expect(mockAdmitsInteractiveOrganizationCredentialFromRow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        organization: expect.objectContaining({
          domains: ['example.test'],
          domainAuthorities: [authority],
        }),
      })
    );
  });

  it('evaluates the SSO policy with the joined organization canonical id for an uppercase claim', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      organizationSsoAdmission()
    );
    const canonicalOrganizationId = '00000000-0000-4000-8000-0000000000ab';
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: { id: canonicalOrganizationId, domains: ['example.test'] },
      authorities: [
        {
          id: canonicalOrganizationId,
          domain: 'example.test',
          matchedDomain: 'example.test',
          parentOrganizationId: null,
          workosOrganizationId: null,
        },
      ],
    });

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        organizationId: canonicalOrganizationId.toUpperCase(),
        amr: ['sso'],
      })
    ).resolves.toEqual(admitted('member'));
    expect(db.calls.selects).toBe(1);
  });

  it('reports a soft-deleted parent to the SSO policy as sso_required', async () => {
    mockAdmitsInteractiveOrganizationCredentialFromRow.mockImplementation(
      organizationSsoAdmission()
    );
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: {
        parentOrganizationId: 'org-parent',
        parentId: 'org-parent',
        parentDeletedAt: '2026-10-31T00:00:00.000Z',
      },
    });

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
      })
    ).resolves.toEqual(refused('sso_required'));
    expect(db.calls.selects).toBe(1);
  });
});
