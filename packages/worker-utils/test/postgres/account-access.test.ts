import { eq, inArray, sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  organizations,
} from '@kilocode/db/schema';
import type { OrganizationRole } from '@kilocode/db/schema-types';
import {
  findOrganizationMemberBalanceRow,
  findOrganizationPayerFamily,
} from '../../src/account-access';

let client: DrizzleClient;

const createdOrganizationIds: string[] = [];
const createdUserIds: string[] = [];

beforeAll(async () => {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to a local test database');
  if (!['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)) {
    throw new Error('The account access tests require a local PostgreSQL database');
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

const PAST_TRIAL = '2025-01-01T00:00:00.000Z';
const FUTURE_TRIAL = '2999-01-01T00:00:00.000Z';

async function insertUser(): Promise<string> {
  const suffix = crypto.randomUUID().replaceAll('-', '');
  const id = `oauth/account-access-${suffix}`;
  await client.db.execute(sql`
    INSERT INTO kilocode_users (
      id, google_user_email, google_user_name, google_user_image_url, stripe_customer_id
    ) VALUES (
      ${id},
      ${`account-access-${suffix}@example.test`},
      'Account Access Test',
      'https://example.test/avatar.png',
      ${`cus_test_${suffix}`}
    )
  `);
  createdUserIds.push(id);
  return id;
}

async function createOrganization(values: typeof organizations.$inferInsert) {
  const [organization] = await client.db.insert(organizations).values(values).returning();
  createdOrganizationIds.push(organization.id);
  return organization;
}

async function addSsoDomains(organizationId: string, domains: readonly string[]) {
  if (domains.length === 0) return;
  await client.db.insert(organization_sso_domains).values(
    domains.map(domain => ({
      organization_id: organizationId,
      domain,
    }))
  );
}

async function insertMembership(
  organizationId: string,
  kiloUserId: string,
  role: OrganizationRole
) {
  await client.db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: kiloUserId,
    role,
  });
}

function domain(label: string): string {
  return `worker-account-${label}-${crypto.randomUUID()}.example.test`;
}

describe('organization payer family SSO trust', () => {
  it('trusts a past-trial family with a canonical SSO domain and no legacy column value', async () => {
    const owner = await insertUser();
    const member = await insertUser();
    const canonicalDomain = domain('canonical');
    const root = await createOrganization({
      name: 'Canonical SSO Root',
      free_trial_end_at: PAST_TRIAL,
    });
    await addSsoDomains(root.id, [canonicalDomain]);
    const child = await createOrganization({
      name: 'Canonical SSO Child',
      parent_organization_id: root.id,
      free_trial_end_at: FUTURE_TRIAL,
    });
    await insertMembership(child.id, owner, 'owner');
    await insertMembership(child.id, member, 'member');

    await expect(findOrganizationPayerFamily(client.db, child.id)).resolves.toMatchObject({
      payerRootOrganizationId: root.id,
      payerRootSsoDomain: canonicalDomain,
      payerTrustedOrganization: true,
    });
    await expect(
      findOrganizationMemberBalanceRow(client.db, child.id, member)
    ).resolves.toMatchObject({
      payerRootOrganizationId: root.id,
      payerRootSsoDomain: canonicalDomain,
      payerTrustedOrganization: true,
    });
  });

  it('does not trust a stale organizations.sso_domain without a canonical row', async () => {
    const root = await createOrganization({
      name: 'Stale SSO Root',
      free_trial_end_at: PAST_TRIAL,
      sso_domain: domain('stale'),
    });

    await expect(findOrganizationPayerFamily(client.db, root.id)).resolves.toMatchObject({
      payerRootOrganizationId: root.id,
      payerRootSsoDomain: null,
      payerTrustedOrganization: false,
    });
  });

  it('returns the lexicographically first of multiple canonical SSO domains', async () => {
    const suffix = crypto.randomUUID();
    const first = `a-${suffix}.example.test`;
    const root = await createOrganization({
      name: 'Multiple SSO Root',
      free_trial_end_at: PAST_TRIAL,
    });
    await addSsoDomains(root.id, [`c-${suffix}.example.test`, first, `b-${suffix}.example.test`]);

    await expect(findOrganizationPayerFamily(client.db, root.id)).resolves.toMatchObject({
      payerRootSsoDomain: first,
      payerTrustedOrganization: true,
    });
  });

  it('keeps a trial root with an SSO domain untrusted without paid seats', async () => {
    const root = await createOrganization({
      name: 'Trial SSO Root',
      free_trial_end_at: FUTURE_TRIAL,
    });
    const canonicalDomain = domain('trial');
    await addSsoDomains(root.id, [canonicalDomain]);

    await expect(findOrganizationPayerFamily(client.db, root.id)).resolves.toMatchObject({
      payerRootSsoDomain: canonicalDomain,
      payerTrustedOrganization: false,
    });
  });

  it('reports no payer root SSO domain when the root is soft-deleted', async () => {
    const root = await createOrganization({
      name: 'Deleted SSO Root',
      free_trial_end_at: PAST_TRIAL,
    });
    await addSsoDomains(root.id, [domain('deleted')]);
    const child = await createOrganization({
      name: 'Deleted SSO Child',
      parent_organization_id: root.id,
    });
    await client.db
      .update(organizations)
      .set({ deleted_at: new Date().toISOString() })
      .where(eq(organizations.id, root.id));

    await expect(findOrganizationPayerFamily(client.db, child.id)).resolves.toMatchObject({
      payerRootOrganizationId: root.id,
      payerRootSsoDomain: null,
      payerTrustedOrganization: false,
    });
  });
});
