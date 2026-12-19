import { sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import { describe, expect, it } from 'vitest';
import {
  admitsInteractiveOrganizationCredential,
  admitsInteractiveOrganizationCredentialFromRow,
  findEffectiveOrganizationSsoStatus,
  organizationLiveDomainAuthorities,
} from './organization-sso';

type OrganizationSsoDb = Parameters<typeof admitsInteractiveOrganizationCredential>[0];

const ORG = '11111111-1111-4111-8111-111111111111';

/**
 * A read client whose selects answer from `batches` in order: the organization row first, then the
 * live domain authorities when the row claims one.
 */
function fakeDb(batches: unknown[][]): OrganizationSsoDb {
  const queue = [...batches];
  const chain: Record<string, unknown> = {};
  chain.from = () => chain;
  chain.leftJoin = () => chain;
  chain.innerJoin = () => chain;
  chain.where = () => chain;
  chain.then = (resolve: (rows: unknown[]) => unknown, reject?: (error: unknown) => unknown) =>
    Promise.resolve(queue.shift() ?? []).then(resolve, reject);
  return { select: () => chain } as unknown as OrganizationSsoDb;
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

describe('the live domain authorities subquery', () => {
  const dialect = new PgDialect();

  it('matches every live authority claiming a domain claimed by the given organizations', () => {
    const query = dialect.sqlToQuery(
      organizationLiveDomainAuthorities(sql`${ORG}`, sql`${'22222222-2222-4222-8222-222222222222'}`)
    );

    expect(query.params).toEqual([ORG, '22222222-2222-4222-8222-222222222222']);
    expect(query.sql).toContain('FROM "organization_sso_domains" live_domain');
    expect(query.sql).toContain(
      'INNER JOIN "organizations" authority ON authority.id = live_domain.organization_id'
    );
    expect(query.sql).toContain('authority.deleted_at IS NULL');
    expect(query.sql.replace(/\s+/g, ' ')).toContain(
      'lower(btrim(live_domain.domain)) IN ( SELECT lower(btrim(claimed.domain)) FROM "organization_sso_domains" claimed WHERE claimed.organization_id IN'
    );
    expect(query.sql).not.toContain('authority.id = claimed.organization_id');
  });
});

describe('the single-row interactive SSO admission', () => {
  const row = {
    id: ORG,
    deletedAt: null,
    domains: ['example.test'],
    parentOrganizationId: null,
    parentId: null,
    parentDeletedAt: null,
    parentDomains: [],
    parentParentOrganizationId: null,
    workosOrganizationId: 'org_workos',
    parentWorkosOrganizationId: null,
    authorities: [
      {
        id: ORG,
        domain: 'example.test',
        matchedDomain: 'example.test',
        parentOrganizationId: null,
        workosOrganizationId: 'org_workos',
      },
    ],
  };

  it('admits a matching SSO proof and refuses a credential without one', () => {
    expect(
      admitsInteractiveOrganizationCredentialFromRow(row, {
        amr: ['sso'],
        tokenOrganizationId: ORG,
        ssoOrganizationId: 'org_workos',
      })
    ).toBe(true);
    expect(
      admitsInteractiveOrganizationCredentialFromRow(row, {
        amr: undefined,
        tokenOrganizationId: ORG,
      })
    ).toBe(false);
    expect(
      admitsInteractiveOrganizationCredentialFromRow(row, {
        amr: ['sso'],
        tokenOrganizationId: ORG,
        ssoOrganizationId: 'org_other',
      })
    ).toBe(false);
  });

  it('refuses a row whose claimed domain has no live authority', () => {
    expect(
      admitsInteractiveOrganizationCredentialFromRow(
        { ...row, authorities: [] },
        { amr: ['sso'], tokenOrganizationId: ORG }
      )
    ).toBe(false);
  });
});
