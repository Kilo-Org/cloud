import { afterEach, describe, expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';

import { organization_sso_domains, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { findEffectiveOrganizationSsoStatus } from '@kilocode/worker-utils/organization-sso';

import { resolveEffectiveOrganizationSsoPolicy } from './organization-sso-policy';

/**
 * Parity proof for the Worker-side policy read: the worker-utils loader and the web loader read
 * the same fixtures, and every edge case must resolve to the same status. Both decisions come
 * from the shared pure policy, so this pins the one thing that could drift: how the rows are
 * loaded.
 */
describe('Worker SSO status parity with the web policy read', () => {
  const createdOrganizationIds: string[] = [];

  async function createOrganization(
    values: typeof organizations.$inferInsert,
    domains: readonly string[] = []
  ) {
    const [organization] = await db.insert(organizations).values(values).returning();
    createdOrganizationIds.push(organization.id);
    if (domains.length > 0) {
      await db.insert(organization_sso_domains).values(
        domains.map(domain => ({
          organization_id: organization.id,
          domain,
        }))
      );
    }
    return organization;
  }

  async function expectParity(organizationId: string) {
    const web = await resolveEffectiveOrganizationSsoPolicy(organizationId);
    const worker = await findEffectiveOrganizationSsoStatus(db, organizationId);
    expect(worker).toBe(web.status);
    return web;
  }

  afterEach(async () => {
    for (const organizationId of createdOrganizationIds.toReversed()) {
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
    createdOrganizationIds.length = 0;
  });

  test('agrees on an organization without domains or a parent', async () => {
    const organization = await createOrganization({ name: 'Parity Standard Organization' });
    await expectParity(organization.id);
  });

  test('agrees on a self-claimed domain', async () => {
    const organization = await createOrganization({ name: 'Parity Direct Organization' }, [
      'parity-direct.example.com',
    ]);
    const policy = await expectParity(organization.id);
    expect(policy.status).toBe('required');
  });

  test('agrees on a direct-parent inheritance', async () => {
    const parent = await createOrganization({ name: 'Parity Parent Organization' }, [
      'parity-parent.example.com',
    ]);
    const child = await createOrganization({
      name: 'Parity Child Organization',
      parent_organization_id: parent.id,
    });
    const policy = await expectParity(child.id);
    expect(policy.status).toBe('required');
  });

  test('agrees on a soft-deleted parent', async () => {
    const parent = await createOrganization(
      { name: 'Parity Deleted Parent', deleted_at: new Date().toISOString() },
      ['parity-deleted-parent.example.com']
    );
    const child = await createOrganization({
      name: 'Parity Deleted Parent Child',
      parent_organization_id: parent.id,
    });
    const policy = await expectParity(child.id);
    expect(policy).toEqual({
      status: 'misconfigured',
      organizationId: child.id,
      reason: 'deleted_parent',
    });
  });

  test('agrees on a nested parent', async () => {
    const root = await createOrganization({ name: 'Parity Nested Root' }, [
      'parity-nested-root.example.com',
    ]);
    const parent = await createOrganization({
      name: 'Parity Nested Parent',
      parent_organization_id: root.id,
    });
    const child = await createOrganization({
      name: 'Parity Nested Child',
      parent_organization_id: parent.id,
    });
    const policy = await expectParity(child.id);
    expect(policy.status).toBe('misconfigured');
  });

  test('agrees on a child that holds its own domain and a parent', async () => {
    const parent = await createOrganization({ name: 'Parity Conflict Parent' }, [
      'parity-conflict-parent.example.com',
    ]);
    const child = await createOrganization(
      { name: 'Parity Conflict Child', parent_organization_id: parent.id },
      ['parity-conflict-child.example.com']
    );
    const policy = await expectParity(child.id);
    expect(policy.status).toBe('misconfigured');
  });

  test('agrees on a stored invalid domain', async () => {
    const organization = await createOrganization({ name: 'Parity Invalid Domain' }, [
      'not a domain',
    ]);
    const policy = await expectParity(organization.id);
    expect(policy.status).toBe('misconfigured');
  });

  test('agrees on a legacy compatibility spelling', async () => {
    const organization = await createOrganization({ name: 'Parity Compatibility Domain' }, [
      'ｐａｒｉｔｙ-ｌｅｇａｃｙ.com',
    ]);
    const policy = await expectParity(organization.id);
    expect(policy).toEqual({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['parity-legacy.com'],
    });
  });

  test('agrees on a decomposed internationalized spelling', async () => {
    const organization = await createOrganization({ name: 'Parity Decomposed Domain' }, [
      'mu\u0308nchen-parity.de',
    ]);
    const policy = await expectParity(organization.id);
    expect(policy).toEqual({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: ['xn--mnchen-parity-wob.de'],
    });
  });
});
