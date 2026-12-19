import type { WorkerDb } from '@kilocode/db/client';
import {
  organizationSsoParentTable,
  type SsoAuthorityRow,
} from '@kilocode/worker-utils/organization-sso';
import {
  findAttributionIdentityVerdict,
  type AttributionIdentityClaims,
} from './attribution-identity';

const USER_ID = 'user-123';
const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';
const PARENT_ORGANIZATION_ID = '33333333-3333-4333-8333-333333333333';

type AccountRow = {
  blockedAt: string | null;
  blockedReason: string | null;
  apiTokenPepper: string | null;
};

type OrganizationRows = {
  deletedAt?: string | null;
  domains?: string[];
  parentOrganizationId?: string | null;
  parentId?: string | null;
  parentDeletedAt?: string | null;
  parentDomains?: string[];
  parentParentOrganizationId?: string | null;
  workosOrganizationId?: string | null;
  parentWorkosOrganizationId?: string | null;
  authorities?: SsoAuthorityRow[];
};

/**
 * Stands in for the single read the rule makes: the account row, its membership in the claimed
 * organization, and the live organization (plus SSO rows and authorities for interactive UTS).
 */
function database(rows: {
  account?: AccountRow[];
  membership?: { role: string }[];
  organization?: OrganizationRows;
}) {
  let selectCalls = 0;
  const selectedKeys: string[][] = [];
  const joinedTables: unknown[] = [];
  const select = (columns: Record<string, unknown>) => {
    selectCalls += 1;
    selectedKeys.push(Object.keys(columns));
    const [account] = rows.account ?? [];
    const result =
      account === undefined
        ? []
        : [
            {
              ...account,
              organizationId: ORGANIZATION_ID,
              organizationDeletedAt: rows.organization?.deletedAt ?? null,
              organizationRole: rows.membership?.[0]?.role ?? null,
              organizationDomains: rows.organization?.domains ?? [],
              parentOrganizationId: rows.organization?.parentOrganizationId ?? null,
              parentId: rows.organization?.parentId ?? null,
              parentDeletedAt: rows.organization?.parentDeletedAt ?? null,
              parentDomains: rows.organization?.parentDomains ?? [],
              parentParentOrganizationId: rows.organization?.parentParentOrganizationId ?? null,
              workosOrganizationId: rows.organization?.workosOrganizationId ?? null,
              parentWorkosOrganizationId: rows.organization?.parentWorkosOrganizationId ?? null,
              organizationAuthorities: rows.organization?.authorities ?? [],
            },
          ];
    const chain: Record<string, unknown> = {};
    chain.leftJoin = (table: unknown) => {
      joinedTables.push(table);
      return chain;
    };
    chain.where = () => chain;
    chain.limit = async () => result;
    return { from: () => chain };
  };
  return {
    select,
    get selectCalls() {
      return selectCalls;
    },
    get selectedKeys() {
      return selectedKeys;
    },
    get joinedTables() {
      return joinedTables;
    },
  } as unknown as Pick<WorkerDb, 'select'> & {
    readonly selectCalls: number;
    readonly selectedKeys: string[][];
    readonly joinedTables: unknown[];
  };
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

function ssoRequiredOrganization(overrides: OrganizationRows = {}): OrganizationRows {
  return {
    domains: ['example.test'],
    workosOrganizationId: 'org_workos',
    authorities: [
      {
        id: ORGANIZATION_ID,
        domain: 'example.test',
        matchedDomain: 'example.test',
        parentOrganizationId: null,
        workosOrganizationId: 'org_workos',
      },
    ],
    ...overrides,
  };
}

describe('findAttributionIdentityVerdict', () => {
  it('admits an active member of the claimed organization with its live role', async () => {
    const db = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });

    await expect(
      findAttributionIdentityVerdict(db, legacyClaims('pepper-current'))
    ).resolves.toEqual(admitted('member'));
  });

  it('reads the account and membership in one SELECT', async () => {
    const legacyDb = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });
    await findAttributionIdentityVerdict(legacyDb, legacyClaims('pepper-current'));
    expect(legacyDb.selectCalls).toBe(1);

    const interactiveDb = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
    });
    await findAttributionIdentityVerdict(interactiveDb, utsClaims);
    expect(interactiveDb.selectCalls).toBe(1);
  });

  it('keeps legacy and workload reads free of parent and SSO domain columns', async () => {
    const parentAndSsoColumns = [
      'parentOrganizationId',
      'parentId',
      'parentDeletedAt',
      'parentDomains',
      'parentParentOrganizationId',
      'workosOrganizationId',
      'parentWorkosOrganizationId',
      'organizationDomains',
      'organizationAuthorities',
    ];

    const legacyDb = database({
      account: activeMember('pepper-current'),
      membership: [{ role: 'member' }],
    });
    await findAttributionIdentityVerdict(legacyDb, legacyClaims('pepper-current'));
    for (const column of parentAndSsoColumns) {
      expect(legacyDb.selectedKeys[0]).not.toContain(column);
    }
    expect(legacyDb.joinedTables).not.toContain(organizationSsoParentTable);

    const workloadDb = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
    });
    await findAttributionIdentityVerdict(workloadDb, { ...utsClaims, interactive: false });
    for (const column of parentAndSsoColumns) {
      expect(workloadDb.selectedKeys[0]).not.toContain(column);
    }
    expect(workloadDb.joinedTables).not.toContain(organizationSsoParentTable);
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

  it('reports the credential before the membership lookup', async () => {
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

  it('refuses a membership in a soft-deleted organization', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: { deletedAt: '2026-10-31T00:00:00.000Z' },
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('membership_missing')
    );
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
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: ssoRequiredOrganization(),
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('sso_required')
    );
  });

  it('refuses an interactive UTS token before the role check when SSO is required', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'billing_manager' }],
      organization: ssoRequiredOrganization(),
    });

    await expect(findAttributionIdentityVerdict(db, utsClaims)).resolves.toEqual(
      refused('sso_required')
    );
  });

  it('admits an interactive UTS token that signed in through SSO', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: ssoRequiredOrganization(),
    });

    await expect(
      findAttributionIdentityVerdict(db, { ...utsClaims, amr: ['sso'] })
    ).resolves.toEqual(admitted('member'));
  });

  it('does not consult the policy for a workload token', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: ssoRequiredOrganization(),
    });

    await expect(
      findAttributionIdentityVerdict(db, { ...utsClaims, interactive: false })
    ).resolves.toEqual(admitted('member'));
  });

  it('binds sso_org: mismatched signer is sso_required, matching and legacy admitted', async () => {
    const organization = ssoRequiredOrganization();
    const mismatched = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization,
    });
    await expect(
      findAttributionIdentityVerdict(mismatched, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
        ssoOrganizationId: 'org_other',
      })
    ).resolves.toEqual(refused('sso_required'));

    for (const claims of [
      {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: ORGANIZATION_ID,
        ssoOrganizationId: 'org_workos',
      },
      { ...utsClaims, amr: ['sso'], tokenOrganizationId: ORGANIZATION_ID },
    ]) {
      const db = database({
        account: activeMember(null),
        membership: [{ role: 'member' }],
        organization,
      });
      await expect(findAttributionIdentityVerdict(db, claims)).resolves.toEqual(admitted('member'));
    }
  });

  it('refuses a credential bound to another organization under a required policy', async () => {
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization: ssoRequiredOrganization(),
    });

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: OTHER_ORGANIZATION_ID,
      })
    ).resolves.toEqual(refused('sso_required'));
  });

  it('admits a credential bound to the inherited policy source organization', async () => {
    const organization: OrganizationRows = {
      parentOrganizationId: PARENT_ORGANIZATION_ID,
      parentId: PARENT_ORGANIZATION_ID,
      parentDomains: ['parent.example.test'],
      parentWorkosOrganizationId: 'org_parent',
      authorities: [
        {
          id: PARENT_ORGANIZATION_ID,
          domain: 'parent.example.test',
          matchedDomain: 'parent.example.test',
          parentOrganizationId: null,
          workosOrganizationId: 'org_parent',
        },
      ],
    };
    const db = database({
      account: activeMember(null),
      membership: [{ role: 'member' }],
      organization,
    });

    await expect(
      findAttributionIdentityVerdict(db, {
        ...utsClaims,
        amr: ['sso'],
        tokenOrganizationId: PARENT_ORGANIZATION_ID,
      })
    ).resolves.toEqual(admitted('member'));
  });
});
