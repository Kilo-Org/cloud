import { describe, expect, it } from 'vitest';

import {
  NO_SSO_PROOF,
  admitsSsoPolicy,
  browserSsoContextFromProvenance,
  browserSsoFromProvenance,
  browserSsoProof,
  decideOrganizationSsoPolicy,
  interactiveSsoProof,
  patSsoProof,
  type EffectiveOrganizationSsoPolicy,
  type OrganizationSsoInput,
  type OrganizationSsoRow,
  type SsoAuthorityRow,
  type SsoDomainAuthority,
} from './sso-policy';

const ORGANIZATION_ID = '11111111-1111-4111-8111-111111111111';
const PARENT_ID = '22222222-2222-4222-8222-222222222222';
const GRANDPARENT_ID = '33333333-3333-4333-8333-333333333333';

describe('browserSsoFromProvenance', () => {
  it('maps both browser-session provenance fields', () => {
    expect(
      browserSsoFromProvenance({
        ssoSourceOrganizationId: ORGANIZATION_ID,
        browserSessionSsoOrganization: 'org_workos_1',
      })
    ).toStrictEqual({
      ssoOrganizationId: ORGANIZATION_ID,
      workosOrganizationId: 'org_workos_1',
    });
  });

  it('omits each absent field so empty provenance stays empty', () => {
    expect(browserSsoFromProvenance({})).toStrictEqual({});
    expect(browserSsoFromProvenance({ ssoSourceOrganizationId: ORGANIZATION_ID })).toStrictEqual({
      ssoOrganizationId: ORGANIZATION_ID,
    });
    expect(
      browserSsoFromProvenance({ browserSessionSsoOrganization: 'org_workos_1' })
    ).toStrictEqual({
      workosOrganizationId: 'org_workos_1',
    });
  });

  it('wraps the mapped context for browser-only callers', () => {
    expect(browserSsoContextFromProvenance({})).toStrictEqual({ browserSso: {} });
    expect(
      browserSsoContextFromProvenance({
        ssoSourceOrganizationId: ORGANIZATION_ID,
        browserSessionSsoOrganization: 'org_workos_1',
      })
    ).toStrictEqual({
      browserSso: {
        ssoOrganizationId: ORGANIZATION_ID,
        workosOrganizationId: 'org_workos_1',
      },
    });
  });
});

function organization(overrides: Partial<OrganizationSsoRow> & { id: string }): OrganizationSsoRow {
  return {
    deletedAt: null,
    domains: [],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    ...overrides,
  };
}

function authority(
  id: string,
  matchedDomain: string,
  parentOrganizationId: string | null = null
): SsoAuthorityRow {
  return {
    id,
    domain: matchedDomain,
    matchedDomain,
    parentOrganizationId,
    workosOrganizationId: null,
  };
}

function input(
  rows: readonly OrganizationSsoRow[],
  authorities: readonly SsoAuthorityRow[] = []
): OrganizationSsoInput {
  const authoritiesByDomain = new Map<string, SsoAuthorityRow[]>();
  for (const row of authorities) {
    const matches = authoritiesByDomain.get(row.matchedDomain) ?? [];
    matches.push(row);
    authoritiesByDomain.set(row.matchedDomain, matches);
  }
  return {
    organizationsById: new Map(rows.map(row => [row.id, row])),
    authoritiesByDomain,
  };
}

describe('decideOrganizationSsoPolicy', () => {
  it('requires no SSO for an organization without domains or a parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID })]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({ status: 'not_required', organizationId: ORGANIZATION_ID });
  });

  it('reports an unknown organization as organization_not_found', () => {
    expect(decideOrganizationSsoPolicy(input([]), ORGANIZATION_ID)).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'organization_not_found',
    });
  });

  it('finds a row keyed by canonical spelling when the requested id has another case', () => {
    const requestedId = ORGANIZATION_ID.toUpperCase();
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID })]),
      requestedId
    );

    expect(policy).toEqual({ status: 'not_required', organizationId: requestedId });
  });

  it('requires SSO from the organization’s own claimed domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(ORGANIZATION_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'required',
      organizationId: ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: ORGANIZATION_ID,
      domains: ['example.com'],
    });
  });

  it('inherits SSO from a live direct parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [
          organization({
            id: ORGANIZATION_ID,
            parentOrganizationId: PARENT_ID,
            parentId: PARENT_ID,
            parentDomains: ['example.com'],
          }),
        ],
        [authority(PARENT_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'required',
      organizationId: ORGANIZATION_ID,
      source: 'direct_parent',
      sourceOrganizationId: PARENT_ID,
      domains: ['example.com'],
    });
  });

  it('reports a soft-deleted parent as deleted_parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input([
        organization({
          id: ORGANIZATION_ID,
          parentOrganizationId: PARENT_ID,
          parentId: PARENT_ID,
          parentDeletedAt: '2024-01-01T00:00:00.000Z',
          parentDomains: ['example.com'],
        }),
      ]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'deleted_parent',
    });
  });

  it('reports a nested parent as unsupported_nested_parent', () => {
    const policy = decideOrganizationSsoPolicy(
      input([
        organization({
          id: ORGANIZATION_ID,
          parentOrganizationId: PARENT_ID,
          parentId: PARENT_ID,
          parentParentOrganizationId: GRANDPARENT_ID,
          parentDomains: ['example.com'],
        }),
      ]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'unsupported_nested_parent',
    });
  });

  it('reports a child holding its own domain and a parent as conflicting_child_policy', () => {
    const policy = decideOrganizationSsoPolicy(
      input([
        organization({
          id: ORGANIZATION_ID,
          domains: ['child.example.com'],
          parentOrganizationId: PARENT_ID,
          parentId: PARENT_ID,
          parentDomains: ['example.com'],
        }),
      ]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'conflicting_child_policy',
    });
  });

  it('reports a domain no live organization claims as domain_unclaimed', () => {
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID, domains: ['example.com'] })]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'domain_unclaimed',
    });
  });

  it('reports a stored invalid domain as invalid_domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input([organization({ id: ORGANIZATION_ID, domains: ['not a domain'] })]),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'invalid_domain',
    });
  });

  it('reports two live organizations claiming one domain as ambiguous_domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(ORGANIZATION_ID, 'example.com'), authority(PARENT_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'ambiguous_domain',
    });
  });

  it('treats equivalent spellings held by one organization as a single claim', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com', 'ｅｘａｍｐｌｅ.com'] })],
        [
          authority(ORGANIZATION_ID, 'example.com'),
          { ...authority(ORGANIZATION_ID, 'example.com'), domain: 'ｅｘａｍｐｌｅ.com' },
        ]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'required',
      organizationId: ORGANIZATION_ID,
      source: 'self',
      sourceOrganizationId: ORGANIZATION_ID,
      domains: ['example.com'],
    });
  });

  it('reports a domain owned by a child organization as conflicting_child_policy', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(PARENT_ID, 'example.com', PARENT_ID)]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'conflicting_child_policy',
    });
  });

  it('reports a domain claimed by another organization as ambiguous_domain', () => {
    const policy = decideOrganizationSsoPolicy(
      input(
        [organization({ id: ORGANIZATION_ID, domains: ['example.com'] })],
        [authority(PARENT_ID, 'example.com')]
      ),
      ORGANIZATION_ID
    );

    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: ORGANIZATION_ID,
      reason: 'ambiguous_domain',
    });
  });
});

describe('admitsSsoPolicy', () => {
  const CHILD_ID = '44444444-4444-4444-8444-444444444444';
  const required: EffectiveOrganizationSsoPolicy = {
    status: 'required',
    organizationId: CHILD_ID,
    source: 'direct_parent',
    sourceOrganizationId: PARENT_ID,
    domains: ['example.com'],
    workosOrganizationId: 'org_workos_parent',
  };
  const notRequired: EffectiveOrganizationSsoPolicy = {
    status: 'not_required',
    organizationId: CHILD_ID,
  };
  const misconfigured: EffectiveOrganizationSsoPolicy = {
    status: 'misconfigured',
    organizationId: CHILD_ID,
    reason: 'ambiguous_domain',
  };

  it('admits every proof to a policy that requires no SSO and none to a misconfigured policy', () => {
    for (const proof of [
      NO_SSO_PROOF,
      browserSsoProof({}),
      interactiveSsoProof({ amr: ['pwd'] }),
      interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_workos_parent' }),
      patSsoProof({ tokenOrganizationId: null, workosOrganizationId: null }),
      patSsoProof({ tokenOrganizationId: CHILD_ID, workosOrganizationId: 'org_workos_parent' }),
    ]) {
      expect(admitsSsoPolicy(notRequired, proof)).toBe(true);
      expect(admitsSsoPolicy(misconfigured, proof)).toBe(false);
    }
  });

  it('refuses a credential with no SSO provenance for a required policy', () => {
    expect(admitsSsoPolicy(required, NO_SSO_PROOF)).toBe(false);
    expect(admitsSsoPolicy(required, browserSsoProof({}))).toBe(false);
  });

  it('admits browser provenance only through the source, the target, or the bound WorkOS org', () => {
    expect(
      admitsSsoPolicy(required, browserSsoProof({ kiloSourceOrganizationId: PARENT_ID }))
    ).toBe(true);
    expect(admitsSsoPolicy(required, browserSsoProof({ kiloSourceOrganizationId: CHILD_ID }))).toBe(
      true
    );
    expect(
      admitsSsoPolicy(required, browserSsoProof({ workosOrganizationId: 'org_workos_parent' }))
    ).toBe(true);
    expect(
      admitsSsoPolicy(required, browserSsoProof({ kiloSourceOrganizationId: ORGANIZATION_ID }))
    ).toBe(false);
    expect(
      admitsSsoPolicy(required, browserSsoProof({ workosOrganizationId: 'org_workos_other' }))
    ).toBe(false);
  });

  it('keeps legacy interactive admission when sso_org is omitted and rejects foreign or unbound WorkOS orgs', () => {
    expect(admitsSsoPolicy(required, interactiveSsoProof({ amr: ['sso'] }))).toBe(true);
    expect(
      admitsSsoPolicy(
        required,
        interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_workos_parent' })
      )
    ).toBe(true);
    expect(
      admitsSsoPolicy(
        required,
        interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_workos_other' })
      )
    ).toBe(false);
    const unbound: EffectiveOrganizationSsoPolicy = {
      ...required,
      workosOrganizationId: undefined,
    };
    expect(
      admitsSsoPolicy(
        unbound,
        interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_workos_parent' })
      )
    ).toBe(false);
    expect(admitsSsoPolicy(unbound, interactiveSsoProof({ amr: ['sso'] }))).toBe(true);
  });

  it('refuses interactive credentials without SSO amr and credentials bound to another organization', () => {
    expect(admitsSsoPolicy(required, interactiveSsoProof({ amr: ['pwd'] }))).toBe(false);
    expect(admitsSsoPolicy(required, interactiveSsoProof({ amr: undefined }))).toBe(false);
    expect(
      admitsSsoPolicy(
        required,
        interactiveSsoProof({ amr: ['sso'], tokenOrganizationId: ORGANIZATION_ID })
      )
    ).toBe(false);
    expect(
      admitsSsoPolicy(required, interactiveSsoProof({ amr: ['sso'], tokenOrganizationId: null }))
    ).toBe(false);
    for (const tokenOrganizationId of [PARENT_ID, CHILD_ID, CHILD_ID.toUpperCase()]) {
      expect(
        admitsSsoPolicy(required, interactiveSsoProof({ amr: ['sso'], tokenOrganizationId }))
      ).toBe(true);
    }
  });

  it('decides personal-domain admission with the same rules', () => {
    const authority: SsoDomainAuthority = {
      status: 'required',
      domain: 'example.com',
      sourceOrganizationId: PARENT_ID,
      workosOrganizationId: 'org_workos_parent',
    };
    const policy = {
      status: 'required',
      sourceOrganizationId: authority.sourceOrganizationId,
      workosOrganizationId: authority.workosOrganizationId ?? undefined,
    } as const;
    expect(admitsSsoPolicy(policy, interactiveSsoProof({ amr: ['sso'] }))).toBe(true);
    expect(
      admitsSsoPolicy(
        policy,
        interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_workos_other' })
      )
    ).toBe(false);
    expect(admitsSsoPolicy(policy, interactiveSsoProof({ amr: ['pwd'] }))).toBe(false);
    expect(
      admitsSsoPolicy(
        { status: 'required', sourceOrganizationId: authority.sourceOrganizationId },
        interactiveSsoProof({ amr: ['sso'], workosOrganizationId: 'org_workos_parent' })
      )
    ).toBe(false);
    expect(
      admitsSsoPolicy(
        { status: 'required', sourceOrganizationId: authority.sourceOrganizationId },
        interactiveSsoProof({ amr: ['sso'] })
      )
    ).toBe(true);
  });

  it('admits a PAT for a required policy only when both org binding and WorkOS org match strictly', () => {
    const hexChildId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const hexRequired: EffectiveOrganizationSsoPolicy = {
      ...required,
      organizationId: hexChildId,
    };
    for (const tokenOrganizationId of [PARENT_ID, hexChildId, hexChildId.toUpperCase()]) {
      expect(
        admitsSsoPolicy(
          hexRequired,
          patSsoProof({ tokenOrganizationId, workosOrganizationId: 'org_workos_parent' })
        )
      ).toBe(true);
    }
    expect(
      admitsSsoPolicy(
        required,
        patSsoProof({ tokenOrganizationId: undefined, workosOrganizationId: 'org_workos_parent' })
      )
    ).toBe(false);
    // Pre-SSO PAT (no stamped WorkOS org) must fail closed.
    expect(
      admitsSsoPolicy(
        required,
        patSsoProof({ tokenOrganizationId: CHILD_ID, workosOrganizationId: null })
      )
    ).toBe(false);
    expect(
      admitsSsoPolicy(
        required,
        patSsoProof({ tokenOrganizationId: CHILD_ID, workosOrganizationId: '' })
      )
    ).toBe(false);
    // Rotated WorkOS org must fail closed.
    expect(
      admitsSsoPolicy(
        required,
        patSsoProof({ tokenOrganizationId: CHILD_ID, workosOrganizationId: 'org_workos_other' })
      )
    ).toBe(false);
    // Unbound personal PAT or PAT bound to another Kilo org must fail closed.
    expect(
      admitsSsoPolicy(
        required,
        patSsoProof({ tokenOrganizationId: null, workosOrganizationId: 'org_workos_parent' })
      )
    ).toBe(false);
    expect(
      admitsSsoPolicy(
        required,
        patSsoProof({
          tokenOrganizationId: ORGANIZATION_ID,
          workosOrganizationId: 'org_workos_parent',
        })
      )
    ).toBe(false);
    // Policy without a WorkOS org binding admits no PAT.
    expect(
      admitsSsoPolicy(
        { ...required, workosOrganizationId: undefined },
        patSsoProof({ tokenOrganizationId: CHILD_ID, workosOrganizationId: 'org_workos_parent' })
      )
    ).toBe(false);

    // Mixed-snapshot disagreement between initial org row and live domain-authority read fails closed.
    const mixedSnapshot = decideOrganizationSsoPolicy(
      {
        organizationsById: new Map([
          [
            PARENT_ID,
            {
              id: PARENT_ID,
              deletedAt: null,
              domains: ['example.com'],
              parentOrganizationId: null,
              parentId: null,
              parentDeletedAt: null,
              parentDomains: [],
              parentParentOrganizationId: null,
              workosOrganizationId: 'org_workos_old',
              parentWorkosOrganizationId: null,
            },
          ],
        ]),
        authoritiesByDomain: new Map([
          [
            'example.com',
            [
              {
                id: PARENT_ID,
                domain: 'example.com',
                matchedDomain: 'example.com',
                parentOrganizationId: null,
                workosOrganizationId: null,
              },
            ],
          ],
        ]),
      },
      PARENT_ID
    );
    expect(mixedSnapshot).toMatchObject({ status: 'required', sourceOrganizationId: PARENT_ID });
    expect(
      admitsSsoPolicy(
        mixedSnapshot,
        patSsoProof({ tokenOrganizationId: PARENT_ID, workosOrganizationId: 'org_workos_old' })
      )
    ).toBe(false);
  });
});
