import { organizations } from '@kilocode/db/schema';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  admitsInteractiveOrganizationCredential,
  admitsInteractiveOrganizationCredentials,
  buildSsoAuthoritiesByDomain,
  collectOrganizationSsoDomains,
  findEffectiveOrganizationSsoStatus,
  liveSsoDomainClaimPredicate,
  loadLiveDomainAuthorities,
  organizationSsoAuthorityRowsSql,
  organizationSsoDomainsSql,
  readInteractiveOrganizationAccess,
  ssoDomainClaimProjection,
} from './organization-sso';

const dialect = new PgDialect();
const compiledSql = (query: Parameters<PgDialect['sqlToQuery']>[0]) =>
  dialect.sqlToQuery(query).sql;

type OrganizationSsoDb = Parameters<typeof admitsInteractiveOrganizationCredential>[0];

const ORG = '11111111-1111-4111-8111-111111111111';

/**
 * A read client whose selects answer from `batches` in order: the organization row first, then the
 * live domain authorities when the row claims one.
 */
function fakeDb(batches: unknown[][], onSelect?: () => void): OrganizationSsoDb {
  const queue = [...batches];
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.leftJoin = () => chain;
  chain.innerJoin = () => chain;
  chain.where = () => chain;
  chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(queue.shift() ?? []).then(resolve, reject);
  return {
    select: () => {
      onSelect?.();
      return chain;
    },
  } as unknown as OrganizationSsoDb;
}

function thenableChain(rows: unknown[]): Record<string, unknown> {
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.leftJoin = () => chain;
  chain.where = () => chain;
  chain.limit = () => chain;
  chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(rows).then(resolve, reject);
  return chain;
}

function organizationRow(overrides: Record<string, unknown> = {}) {
  return {
    id: ORG,
    deletedAt: null,
    domains: [] as string[],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [] as string[],
    parentParentOrganizationId: null,
    ...overrides,
  };
}

function ssoRequiredDb(): OrganizationSsoDb {
  return fakeDb([
    [
      organizationRow({
        domains: ['example.test'],
        workosOrganizationId: 'org_workos',
      }),
    ],
    [
      {
        id: ORG,
        domain: 'example.test',
        matchedDomain: 'example.test',
        parentOrganizationId: null,
        workosOrganizationId: 'org_workos',
      },
    ],
  ]);
}

describe('the interactive organization SSO admission', () => {
  it('admits every interactive credential to an organization without a policy', async () => {
    const db = fakeDb([[organizationRow()]]);

    await expect(
      admitsInteractiveOrganizationCredential(db, {
        organizationId: ORG,
        amr: ['google'],
        tokenOrganizationId: null,
      })
    ).resolves.toBe(true);
  });

  it('admits a repeated SSO proof for the organization the credential binds', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG.toUpperCase(),
        amr: ['sso', 'passkey'],
        tokenOrganizationId: ORG,
      })
    ).resolves.toBe(true);
  });

  it('refuses a personal credential whose SSO proof names no organization', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: null,
      })
    ).resolves.toBe(false);
  });

  it('refuses another organization SSO proof', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: '22222222-2222-4222-8222-222222222222',
      })
    ).resolves.toBe(false);
  });

  it('keeps the SSO-method rule on a receiver whose credential binds no organization', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['google'],
      })
    ).resolves.toBe(false);
  });

  it("admits a credential that signed through the policy source's own WorkOS organization", async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
        ssoOrganizationId: 'org_workos',
      })
    ).resolves.toBe(true);
  });

  it('refuses a credential that signed through another WorkOS organization', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
        ssoOrganizationId: 'org_other',
      })
    ).resolves.toBe(false);
  });

  it('refuses a mismatched provenance even when the credential binds the organization', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: ORG,
        ssoOrganizationId: 'org_other',
      })
    ).resolves.toBe(false);
  });

  it('admits a credential minted before provenance was recorded', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: ORG,
        ssoOrganizationId: undefined,
      })
    ).resolves.toBe(true);
  });

  it('refuses a required policy when the credential records no SSO sign-in', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(ssoRequiredDb(), {
        organizationId: ORG,
        amr: undefined,
        tokenOrganizationId: ORG,
      })
    ).resolves.toBe(false);
  });

  it('refuses an organization whose policy cannot be applied', async () => {
    const missing = fakeDb([[]]);

    await expect(findEffectiveOrganizationSsoStatus(missing, ORG)).resolves.toBe('misconfigured');
    await expect(
      admitsInteractiveOrganizationCredential(missing, {
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: ORG,
      })
    ).resolves.toBe(false);
  });

  it('batches interactive admissions across organizations in one read', async () => {
    const child = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const other = '22222222-2222-4222-8222-222222222222';
    const open = '33333333-3333-4333-8333-333333333333';
    const parent = '44444444-4444-4444-8444-444444444444';
    const parentAuthority = {
      id: parent,
      domain: 'parent.test',
      matchedDomain: 'parent.test',
      parentOrganizationId: null,
      workosOrganizationId: 'org_workos_parent',
    };
    let selects = 0;
    const db = fakeDb(
      [
        [
          organizationRow({
            id: child,
            parentOrganizationId: parent,
            parentId: parent,
            parentDomains: ['parent.test'],
            parentWorkosOrganizationId: 'org_workos_parent',
            domainAuthorities: [parentAuthority],
          }),
          organizationRow({
            id: other,
            domains: ['other.test'],
            workosOrganizationId: 'org_workos_other',
            domainAuthorities: [
              {
                id: other,
                domain: 'other.test',
                matchedDomain: 'other.test',
                parentOrganizationId: null,
                workosOrganizationId: 'org_workos_other',
              },
            ],
          }),
          organizationRow({ id: open, domainAuthorities: [] }),
        ],
      ],
      () => {
        selects++;
      }
    );

    const admissions = await admitsInteractiveOrganizationCredentials(db, {
      organizationIds: [child.toUpperCase(), other, open],
      amr: ['sso'],
      tokenOrganizationId: parent,
      ssoOrganizationId: 'org_workos_parent',
    });

    expect(selects).toBe(1);
    expect(admissions.get(child)).toBe(true);
    expect(admissions.get(other)).toBe(false);
    expect(admissions.get(open)).toBe(true);
  });

  it('returns no admissions without a read when no organizations are requested', async () => {
    let selects = 0;
    const admissions = await admitsInteractiveOrganizationCredentials(
      fakeDb([], () => {
        selects++;
      }),
      { organizationIds: [], amr: ['sso'] }
    );
    expect(admissions.size).toBe(0);
    expect(selects).toBe(0);
  });

  it('resolves the organization policy and its live authorities in one query', async () => {
    const authority = {
      id: ORG,
      domain: 'example.test',
      matchedDomain: 'example.test',
      parentOrganizationId: null,
      workosOrganizationId: 'org_workos',
    };
    const row = organizationRow({
      domains: ['example.test'],
      workosOrganizationId: 'org_workos',
      domainAuthorities: [authority],
    });
    let statusSelects = 0;
    await expect(
      findEffectiveOrganizationSsoStatus(
        fakeDb([[row]], () => {
          statusSelects++;
        }),
        ORG
      )
    ).resolves.toBe('required');
    expect(statusSelects).toBe(1);

    let admissionSelects = 0;
    await expect(
      admitsInteractiveOrganizationCredential(
        fakeDb([[row]], () => {
          admissionSelects++;
        }),
        {
          organizationId: ORG,
          amr: ['sso'],
          tokenOrganizationId: ORG,
          ssoOrganizationId: 'org_workos',
        }
      )
    ).resolves.toBe(true);
    expect(admissionSelects).toBe(1);
  });
});

describe('readInteractiveOrganizationAccess', () => {
  it('preloads member domain authorities in the single access query', async () => {
    const authority = {
      id: ORG,
      domain: 'example.test',
      matchedDomain: 'example.test',
      parentOrganizationId: null,
      workosOrganizationId: 'org_workos',
    };
    const memberRow = organizationRow({
      domains: ['example.test'],
      workosOrganizationId: 'org_workos',
      directMember: true,
      inheritedMember: false,
    });
    let selects = 0;
    let captured: Record<string, unknown> = {};
    const db = {
      select(selection: Record<string, unknown>) {
        const isOrganizationQuery = selects === 0;
        selects += 1;
        if (isOrganizationQuery) captured = selection;
        const rows = isOrganizationQuery
          ? [
              {
                ...memberRow,
                ...('domainAuthorities' in selection ? { domainAuthorities: [authority] } : {}),
              },
            ]
          : [authority];
        return thenableChain(rows);
      },
    } as unknown as OrganizationSsoDb;

    await expect(
      readInteractiveOrganizationAccess(db, {
        kiloUserId: '00000000-0000-4000-8000-000000000001',
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: ORG,
      })
    ).resolves.toBe('admitted');
    expect(selects).toBe(1);

    const authoritySql = compiledSql(
      captured.domainAuthorities as Parameters<PgDialect['sqlToQuery']>[0]
    );
    expect(authoritySql).toMatch(/case\s+when/i);
    expect(authoritySql).toMatch(/deleted_at"?\s+is\s+null/i);
    expect(authoritySql).toMatch(/organization_memberships"?\."?id"?\s+is\s+not\s+null/i);
    expect(authoritySql).toMatch(/parent_organization_memberships/i);
  });

  it('returns not_member for a non-member in a single query', async () => {
    let selects = 0;
    const db = {
      select() {
        selects += 1;
        return thenableChain([
          organizationRow({
            domains: ['example.test'],
            directMember: false,
            inheritedMember: false,
          }),
        ]);
      },
    } as unknown as OrganizationSsoDb;

    await expect(
      readInteractiveOrganizationAccess(db, {
        kiloUserId: '00000000-0000-4000-8000-000000000001',
        organizationId: ORG,
        amr: ['sso'],
        tokenOrganizationId: ORG,
      })
    ).resolves.toBe('not_member');
    expect(selects).toBe(1);
  });
});

describe('the shared organization SSO domain helpers', () => {
  const authority = (id: string, domain: string) => ({
    id,
    domain,
    matchedDomain: domain,
    parentOrganizationId: null,
    workosOrganizationId: null,
  });

  it('keeps live authority SQL filtering soft-deleted organizations', () => {
    const predicate = liveSsoDomainClaimPredicate(['example.test']);
    expect(predicate).toBeDefined();
    const predicateSql = compiledSql(predicate!);
    expect(predicateSql).toMatch(/deleted_at["\s]+is\s+null/i);
    expect(predicateSql).toMatch(/in\s*\(/i);

    const authoritySql = compiledSql(organizationSsoAuthorityRowsSql(organizations.id));
    expect(authoritySql).toMatch(/authority_org\."?deleted_at"?\s+is\s+null/i);
    expect(authoritySql).toMatch(/lower\(claimed\.domain\)/i);
    expect(authoritySql).toMatch(/\[\^\[:ascii:\]\]/i);

    const projection = ssoDomainClaimProjection();
    expect(compiledSql(projection.matchedDomain)).toMatch(/lower\(/i);
    expect(compiledSql(organizationSsoDomainsSql(organizations.id))).toMatch(/array_agg/i);
  });

  it('skips the database read when no domains are requested', async () => {
    let selects = 0;
    const rows = await loadLiveDomainAuthorities(
      fakeDb([], () => {
        selects++;
      }),
      []
    );
    expect(rows).toEqual([]);
    expect(selects).toBe(0);
  });

  it('collects normalized domains and flags values changed by normalization', () => {
    const collected = collectOrganizationSsoDomains([
      {
        domains: ['Example.COM', 'example.com', 'not a domain'],
        parentDomains: ['PARENT.EXAMPLE.TEST'],
      },
    ]);
    expect([...collected.normalizedDomains].sort()).toEqual(['example.com', 'parent.example.test']);
    expect([...collected.edgeNormalizedDomains].sort()).toEqual([
      'example.com',
      'parent.example.test',
    ]);
  });

  it('reads stored non-ASCII rows for every requested domain', () => {
    const collected = collectOrganizationSsoDomains([
      {
        domains: ['münchen.de'],
        parentDomains: ['xn--mnchen-3ya.de'],
      },
    ]);
    const aLabel = 'xn--mnchen-3ya.de';
    expect([...collected.normalizedDomains]).toEqual([aLabel]);
    expect([...collected.edgeNormalizedDomains]).toEqual([aLabel]);

    const asciiPredicate = compiledSql(liveSsoDomainClaimPredicate(['example.test'])!);
    expect(asciiPredicate).toMatch(/\[\^\[:ascii:\]\]/i);

    const idnPredicate = compiledSql(liveSsoDomainClaimPredicate([aLabel])!);
    expect(idnPredicate).toMatch(/\[\^\[:ascii:\]\]/i);
  });

  it('routes a compatibility spelling with an ASCII canonical form through stored non-ASCII rows', () => {
    const collected = collectOrganizationSsoDomains([
      {
        domains: ['idn-1-ｅｘａｍｐｌｅ.com'],
        parentDomains: [],
      },
    ]);
    expect([...collected.normalizedDomains]).toEqual(['idn-1-example.com']);
    expect([...collected.edgeNormalizedDomains]).toEqual(['idn-1-example.com']);

    const asciiPredicate = compiledSql(liveSsoDomainClaimPredicate(['idn-1-example.com'])!);
    expect(asciiPredicate).toMatch(/\[\^\[:ascii:\]\]/i);
  });

  it('canonicalizes matched legacy U-label authorities under the requested A-label', () => {
    const legacy = {
      id: 'id-legacy-unmatched',
      domain: 'münchen.de',
      matchedDomain: 'münchen.de',
      parentOrganizationId: null,
      workosOrganizationId: null,
    };
    const byDomain = buildSsoAuthoritiesByDomain(
      [{ authorityRows: [legacy] }],
      new Set(['xn--mnchen-3ya.de']),
      []
    );
    expect(byDomain.get('xn--mnchen-3ya.de')).toEqual([legacy]);
  });

  it('buckets inline and fallback authorities with deduplication', () => {
    const inline = authority('id-a', 'a.test');
    const duplicate = {
      ...authority('id-a-duplicate', 'a.test'),
      parentOrganizationId: 'parent',
    };
    const fallback = authority('id-b', 'b.test');
    const excluded = authority('id-c', 'c.test');

    const byDomain = buildSsoAuthoritiesByDomain(
      [{ authorityRows: [inline] }],
      new Set(['a.test', 'b.test']),
      [duplicate, fallback, excluded]
    );

    expect(byDomain.get('a.test')).toEqual([inline]);
    expect(byDomain.get('b.test')).toEqual([fallback]);
    expect(byDomain.has('c.test')).toBe(false);
  });
});

describe('the inherited organization SSO policy', () => {
  const CHILD = '33333333-3333-4333-8333-333333333333';
  const PARENT = '44444444-4444-4444-8444-444444444444';

  /** A child organization with no domains of its own whose parent claims one. */
  function inheritedDb(): OrganizationSsoDb {
    return fakeDb([
      [
        organizationRow({
          id: CHILD,
          parentOrganizationId: PARENT,
          parentId: PARENT,
          parentDomains: ['parent.example.test'],
          parentWorkosOrganizationId: 'org_parent',
        }),
      ],
      [
        {
          id: PARENT,
          domain: 'parent.example.test',
          matchedDomain: 'parent.example.test',
          parentOrganizationId: null,
          workosOrganizationId: 'org_parent',
        },
      ],
    ]);
  }

  it('admits a credential bound to the policy source organization', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(inheritedDb(), {
        organizationId: CHILD.toUpperCase(),
        amr: ['sso'],
        tokenOrganizationId: PARENT.toUpperCase(),
      })
    ).resolves.toBe(true);
  });

  it('refuses a credential bound to another organization', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(inheritedDb(), {
        organizationId: CHILD,
        amr: ['sso'],
        tokenOrganizationId: '55555555-5555-4555-8555-555555555555',
      })
    ).resolves.toBe(false);
  });

  it('matches provenance against the inherited policy source', async () => {
    await expect(
      admitsInteractiveOrganizationCredential(inheritedDb(), {
        organizationId: CHILD,
        amr: ['sso'],
        ssoOrganizationId: 'org_parent',
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(inheritedDb(), {
        organizationId: CHILD,
        amr: ['sso'],
        ssoOrganizationId: 'org_workos',
      })
    ).resolves.toBe(false);
  });
});
