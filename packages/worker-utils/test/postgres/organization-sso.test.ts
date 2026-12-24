import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import { patSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import {
  admitsInteractiveOrganizationCredential,
  findEffectiveOrganizationSsoStatus,
  readInteractiveOrganizationAccess,
  readOrganizationCredentialAccess,
} from '../../src/organization-sso';

let client: DrizzleClient;

const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The organization SSO tests require a local PostgreSQL database');
  }
  client = createDrizzleClient({ connectionString, poolConfig: { max: 1 }, ssl: false });
});

afterAll(async () => {
  if (!client) return;
  if (createdOrganizationIds.length > 0) {
    await client.db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, createdOrganizationIds));
    await client.db
      .delete(organization_sso_domains)
      .where(inArray(organization_sso_domains.organization_id, createdOrganizationIds));
    // Child rows must go before their parents: the parent reference restricts deletes.
    await client.db
      .delete(organizations)
      .where(inArray(organizations.parent_organization_id, createdOrganizationIds));
    await client.db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
  }
  if (createdUserIds.length > 0) {
    await client.db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
  }
  await client.pool.end();
});

async function createOrganization(
  values: typeof organizations.$inferInsert,
  domains: readonly string[] = []
) {
  const [organization] = await client.db.insert(organizations).values(values).returning();
  createdOrganizationIds.push(organization.id);
  if (domains.length > 0) {
    await client.db.insert(organization_sso_domains).values(
      domains.map(domain => ({
        organization_id: organization.id,
        domain,
      }))
    );
  }
  return organization;
}

function domain(): string {
  return `worker-sso-${crypto.randomUUID()}.example.test`;
}

/** Minimal kilocode_users row: the columns without defaults the table requires. */
async function insertUser(): Promise<string> {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const id = `oauth/worker-sso-${suffix}`;
  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id
    ) VALUES (
      ${id},
      ${`worker-sso-${suffix}@example.test`},
      'Worker SSO Test',
      'https://example.test/avatar.png',
      ${`cus_test_${suffix}`}
    )
  `);
  createdUserIds.push(id);
  return id;
}

async function insertMembership(
  organizationId: string,
  kiloUserId: string,
  role: string
): Promise<void> {
  await client.db.execute(sql`
    INSERT INTO organization_memberships (organization_id, kilo_user_id, role)
    VALUES (${organizationId}, ${kiloUserId}, ${role})
  `);
}

describe('findEffectiveOrganizationSsoStatus', () => {
  it('reports no requirement for an organization without domains or a parent', async () => {
    const organization = await createOrganization({ name: 'Worker Standard Organization' });

    await expect(findEffectiveOrganizationSsoStatus(client.db, organization.id)).resolves.toBe(
      'not_required'
    );
  });

  it('reports a requirement from the organization’s own domain', async () => {
    const owned = domain();
    const organization = await createOrganization({ name: 'Worker Direct SSO Organization' }, [
      owned,
    ]);

    await expect(findEffectiveOrganizationSsoStatus(client.db, organization.id)).resolves.toBe(
      'required'
    );
  });

  it('reports the same policy for either UUID case spelling', async () => {
    const organization = await createOrganization({ name: 'Worker Canonical SSO Organization' }, [
      domain(),
    ]);

    await expect(findEffectiveOrganizationSsoStatus(client.db, organization.id)).resolves.toBe(
      'required'
    );
    await expect(
      findEffectiveOrganizationSsoStatus(client.db, organization.id.toUpperCase())
    ).resolves.toBe('required');
  });

  it('reads the same SSO policy for an uppercase organization id', async () => {
    const organization = await createOrganization({ name: 'Worker Uppercase SSO Organization' }, [
      domain(),
    ]);

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id.toUpperCase(),
        amr: ['sso'],
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id.toUpperCase(),
        amr: undefined,
      })
    ).resolves.toBe(false);
  });

  it('reports a requirement inherited from a live direct parent', async () => {
    const parent = await createOrganization({ name: 'Worker Parent Organization' }, [domain()]);
    const child = await createOrganization({
      name: 'Worker Child Organization',
      parent_organization_id: parent.id,
    });

    await expect(findEffectiveOrganizationSsoStatus(client.db, child.id)).resolves.toBe('required');
  });

  it('reports a soft-deleted parent as misconfigured', async () => {
    const parent = await createOrganization(
      { name: 'Worker Deleted Parent', deleted_at: new Date().toISOString() },
      [domain()]
    );
    const child = await createOrganization({
      name: 'Worker Deleted Parent Child',
      parent_organization_id: parent.id,
    });

    await expect(findEffectiveOrganizationSsoStatus(client.db, child.id)).resolves.toBe(
      'misconfigured'
    );
  });

  it('reports a nested parent as misconfigured', async () => {
    const root = await createOrganization({ name: 'Worker Nested Root' }, [domain()]);
    const parent = await createOrganization({
      name: 'Worker Nested Parent',
      parent_organization_id: root.id,
    });
    const child = await createOrganization({
      name: 'Worker Nested Child',
      parent_organization_id: parent.id,
    });

    await expect(findEffectiveOrganizationSsoStatus(client.db, child.id)).resolves.toBe(
      'misconfigured'
    );
  });

  it('reports a child holding its own domain and a parent as misconfigured', async () => {
    const parent = await createOrganization({ name: 'Worker Conflict Parent' }, [domain()]);
    const child = await createOrganization(
      { name: 'Worker Conflict Child', parent_organization_id: parent.id },
      [domain()]
    );

    await expect(findEffectiveOrganizationSsoStatus(client.db, child.id)).resolves.toBe(
      'misconfigured'
    );
  });

  it('reports a stored invalid domain as misconfigured', async () => {
    const organization = await createOrganization({ name: 'Worker Invalid Domain' }, [
      'not a domain',
    ]);

    await expect(findEffectiveOrganizationSsoStatus(client.db, organization.id)).resolves.toBe(
      'misconfigured'
    );
  });

  it('reports an unknown organization as misconfigured', async () => {
    await expect(findEffectiveOrganizationSsoStatus(client.db, crypto.randomUUID())).resolves.toBe(
      'misconfigured'
    );
  });

  it('reports ambiguity between canonical punycode and legacy unicode claims', async () => {
    const label = `worker-legacy-${crypto.randomUUID()}`;
    const canonical = await createOrganization({ name: 'Worker Canonical Claim' }, [
      `${label}.xn--mnchen-3ya.example.test`,
    ]);
    const legacy = await createOrganization({ name: 'Worker Legacy Claim' }, [
      `${label}.münchen.example.test`,
    ]);

    await expect(findEffectiveOrganizationSsoStatus(client.db, canonical.id)).resolves.toBe(
      'misconfigured'
    );
    await expect(findEffectiveOrganizationSsoStatus(client.db, legacy.id)).resolves.toBe(
      'misconfigured'
    );
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: canonical.id,
        amr: ['sso'],
      })
    ).resolves.toBe(false);
  });

  it('reports the claiming organization of a released domain as not_required', async () => {
    const organization = await createOrganization({ name: 'Worker Released Domain' }, [domain()]);
    await client.db
      .delete(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organization.id));

    await expect(findEffectiveOrganizationSsoStatus(client.db, organization.id)).resolves.toBe(
      'not_required'
    );
  });
});

describe('admitsInteractiveOrganizationCredential', () => {
  it('admits any sign-in record when the organization requires no SSO', async () => {
    const organization = await createOrganization({ name: 'Worker Admit Standard' });

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: undefined,
      })
    ).resolves.toBe(true);
  });

  it('admits only an SSO sign-in record when the organization requires SSO', async () => {
    const organization = await createOrganization({ name: 'Worker Admit SSO' }, [domain()]);

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: undefined,
      })
    ).resolves.toBe(false);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: [],
      })
    ).resolves.toBe(false);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['email'],
      })
    ).resolves.toBe(false);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['email', 'sso'],
      })
    ).resolves.toBe(true);
  });

  it('admits a repeated SSO proof only for the organization the credential binds', async () => {
    const organization = await createOrganization({ name: 'Worker Bound SSO Organization' }, [
      domain(),
    ]);
    const other = await createOrganization({ name: 'Worker Bound SSO Other' }, [domain()]);

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
        tokenOrganizationId: organization.id.toUpperCase(),
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
        tokenOrganizationId: other.id,
      })
    ).resolves.toBe(false);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
        tokenOrganizationId: null,
      })
    ).resolves.toBe(false);
  });

  it('keeps the SSO-method rule where the credential binds no organization', async () => {
    const organization = await createOrganization({ name: 'Worker Method Only' }, [domain()]);

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['google'],
      })
    ).resolves.toBe(false);
  });

  it('admits a child organization proof inherited from its live parent', async () => {
    const parent = await createOrganization({ name: 'Worker Inherited Proof Parent' }, [domain()]);
    const child = await createOrganization({
      name: 'Worker Inherited Proof Child',
      parent_organization_id: parent.id,
    });
    const other = await createOrganization({ name: 'Worker Inherited Proof Other' }, [domain()]);

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: child.id,
        amr: ['sso'],
        tokenOrganizationId: child.id,
      })
    ).resolves.toBe(true);
    // The inherited policy's source is the parent, so a session bound through the parent is the
    // same proof for the child.
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: child.id.toUpperCase(),
        amr: ['sso'],
        tokenOrganizationId: parent.id.toUpperCase(),
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: child.id,
        amr: ['sso'],
        tokenOrganizationId: other.id,
      })
    ).resolves.toBe(false);
  });

  it('matches the WorkOS provenance against the policy source binding', async () => {
    const organization = await createOrganization(
      { name: 'Worker Provenance Organization', external_org_id: 'org_target' },
      [domain()]
    );

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
        ssoOrganizationId: 'org_target',
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
        ssoOrganizationId: 'org_other',
      })
    ).resolves.toBe(false);
    // A session minted before UTS recorded provenance keeps the amr-only admission.
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
      })
    ).resolves.toBe(true);
  });

  it('refuses a named provenance for an organization that binds no WorkOS organization', async () => {
    const organization = await createOrganization(
      { name: 'Worker Unbound Provenance Organization' },
      [domain()]
    );

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: organization.id,
        amr: ['sso'],
        ssoOrganizationId: 'org_target',
      })
    ).resolves.toBe(false);
  });

  it('matches the inherited policy provenance against the parent binding', async () => {
    const parent = await createOrganization(
      { name: 'Worker Provenance Parent', external_org_id: 'org_parent' },
      [domain()]
    );
    const child = await createOrganization({
      name: 'Worker Provenance Child',
      parent_organization_id: parent.id,
    });

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: child.id,
        amr: ['sso'],
        ssoOrganizationId: 'org_parent',
      })
    ).resolves.toBe(true);
    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: child.id,
        amr: ['sso'],
        ssoOrganizationId: 'org_target',
      })
    ).resolves.toBe(false);
  });

  it('refuses every sign-in record when the policy is misconfigured', async () => {
    const parent = await createOrganization(
      { name: 'Worker Refuse Deleted Parent', deleted_at: new Date().toISOString() },
      [domain()]
    );
    const child = await createOrganization({
      name: 'Worker Refuse Deleted Parent Child',
      parent_organization_id: parent.id,
    });

    await expect(
      admitsInteractiveOrganizationCredential(client.db, {
        organizationId: child.id,
        amr: ['sso'],
      })
    ).resolves.toBe(false);
  });
});

describe('readInteractiveOrganizationAccess', () => {
  it('answers not_member before reading any domain authority', async () => {
    const kiloUserId = await insertUser();
    const organization = await createOrganization({ name: 'Worker Access Nonmember' }, [domain()]);

    await expect(
      readInteractiveOrganizationAccess(client.db, {
        kiloUserId,
        organizationId: organization.id,
        amr: ['sso'],
      })
    ).resolves.toBe('not_member');
  });

  it('admits a direct member of an organization without an SSO policy', async () => {
    const kiloUserId = await insertUser();
    const organization = await createOrganization({ name: 'Worker Access Member' });
    await insertMembership(organization.id, kiloUserId, 'member');

    await expect(
      readInteractiveOrganizationAccess(client.db, {
        kiloUserId,
        organizationId: organization.id,
        amr: undefined,
      })
    ).resolves.toBe('admitted');
  });

  it('admits an inherited parent role while requiring the parent policy SSO', async () => {
    const kiloUserId = await insertUser();
    const parent = await createOrganization(
      { name: 'Worker Access Parent', external_org_id: 'org_access_parent' },
      [domain()]
    );
    const child = await createOrganization({
      name: 'Worker Access Child',
      parent_organization_id: parent.id,
    });
    await insertMembership(parent.id, kiloUserId, 'owner');

    await expect(
      readInteractiveOrganizationAccess(client.db, {
        kiloUserId,
        organizationId: child.id,
        amr: ['sso'],
        ssoOrganizationId: 'org_access_parent',
      })
    ).resolves.toBe('admitted');
    await expect(
      readInteractiveOrganizationAccess(client.db, {
        kiloUserId,
        organizationId: child.id,
        amr: undefined,
      })
    ).resolves.toBe('sso_required');
  });

  it('treats a soft-deleted organization as no membership', async () => {
    const kiloUserId = await insertUser();
    const organization = await createOrganization(
      { name: 'Worker Access Deleted', deleted_at: new Date().toISOString() },
      [domain()]
    );
    await insertMembership(organization.id, kiloUserId, 'member');

    await expect(
      readInteractiveOrganizationAccess(client.db, {
        kiloUserId,
        organizationId: organization.id,
        amr: ['sso'],
      })
    ).resolves.toBe('not_member');
  });
});

describe('readOrganizationCredentialAccess (PAT provenance)', () => {
  it('admits an org-bound PAT with matching WorkOS SSO provenance and refuses pre-SSO or rotated PATs', async () => {
    const kiloUserId = await insertUser();
    const parent = await createOrganization(
      { name: 'PAT SSO Parent', external_org_id: 'org_pat_parent_w1' },
      [domain()]
    );
    const child = await createOrganization({
      name: 'PAT SSO Child',
      parent_organization_id: parent.id,
    });
    await insertMembership(parent.id, kiloUserId, 'owner');

    await expect(
      readOrganizationCredentialAccess(client.db, {
        kiloUserId,
        organizationId: child.id,
        proof: patSsoProof({
          tokenOrganizationId: child.id,
          workosOrganizationId: 'org_pat_parent_w1',
        }),
      })
    ).resolves.toBe('admitted');

    await expect(
      readOrganizationCredentialAccess(client.db, {
        kiloUserId,
        organizationId: child.id,
        proof: patSsoProof({ tokenOrganizationId: child.id, workosOrganizationId: null }),
      })
    ).resolves.toBe('sso_required');

    await expect(
      readOrganizationCredentialAccess(client.db, {
        kiloUserId,
        organizationId: child.id,
        proof: patSsoProof({
          tokenOrganizationId: child.id,
          workosOrganizationId: 'org_pat_rotated_w2',
        }),
      })
    ).resolves.toBe('sso_required');

    await expect(
      readOrganizationCredentialAccess(client.db, {
        kiloUserId,
        organizationId: child.id,
        proof: patSsoProof({
          tokenOrganizationId: null,
          workosOrganizationId: 'org_pat_parent_w1',
        }),
      })
    ).resolves.toBe('sso_required');
  });

  it('admits an org-bound PAT without SSO provenance on an organization that does not require SSO', async () => {
    const kiloUserId = await insertUser();
    const organization = await createOrganization({ name: 'PAT Non-SSO Org' });
    await insertMembership(organization.id, kiloUserId, 'member');

    await expect(
      readOrganizationCredentialAccess(client.db, {
        kiloUserId,
        organizationId: organization.id,
        proof: patSsoProof({ tokenOrganizationId: organization.id, workosOrganizationId: null }),
      })
    ).resolves.toBe('admitted');
  });
});
