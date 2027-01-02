jest.mock('@/lib/organizations/organization-billing', () => ({
  ...jest.requireActual('@/lib/organizations/organization-billing'),
  getOrCreateStripeCustomerIdForOrganization: jest.fn(async () => 'cus_hierarchy_fixture'),
}));

jest.mock('@/lib/workos', () => {
  const getOrganization = jest.fn(async () => {
    throw Object.assign(new Error('WorkOS organization not found'), { status: 404 });
  });
  return {
    getWorkOsClient: jest.fn(async () => ({
      organizations: { getOrganization },
    })),
    __getWorkOsOrganization: getOrganization,
  };
});

const { __getWorkOsOrganization: mockGetWorkOsOrganization } = jest.requireMock<{
  __getWorkOsOrganization: jest.Mock;
}>('@/lib/workos');

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import { createPendingAgreement } from '@/lib/kilo-pass-org/service';
import { createChildOrganization } from '@/lib/organizations/organization-hierarchy';
import { Client } from 'pg';

import { computeDatabaseUrl } from '@kilocode/db';
import {
  admin_action_audit_logs,
  kilo_pass_org_agreements,
  kilocode_users,
  organization_memberships,
  organization_sso_domains,
  uts_web_authority_outbox,
  organization_audit_logs,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import type { DirectorySyncUpsertResult } from '@kilocode/scim-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  createOrganization,
  markOrganizationAsDeleted,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import {
  lockOrganizationHierarchyMutations,
  lockSsoDomainAuthorities,
  ssoDomainAuthorityDomains,
} from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import {
  deleteDirectoryOrganization,
  deleteDirectorySubOrganization,
  upsertDirectoryOrganization,
  upsertDirectorySubOrganization,
} from '@/lib/scim/directory-sync';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { organizationSsoRouter } from './organization-sso-router';
import { organizationAdminRouter } from './organization-admin-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

const testRouter = createTRPCRouter({
  organizations: createTRPCRouter({ sso: organizationSsoRouter, admin: organizationAdminRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

/**
 * The mailbox (SSO) domain authority writers on the real schema, observed from
 * a second Postgres connection. Each test holds the shared advisory key a
 * consumer would take and proves the writer queues behind it before the
 * authority read; a writer that still mutates authority under a different key
 * settles without ever appearing as a lock waiter.
 */
const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

const SSO_DOMAIN_LOCK_WAITERS = `
  SELECT count(*)::int AS blocked
  FROM pg_locks locks
  JOIN pg_stat_activity activity ON activity.pid = locks.pid
  WHERE locks.locktype = 'advisory'
    AND NOT locks.granted
    AND activity.datname = current_database()
    AND activity.pid <> pg_backend_pid()
    AND activity.query LIKE '%sso-domain%'
`;

async function pollDelay(): Promise<void> {
  // The awaited condition is a Postgres advisory lock, which no fake timer can
  // drive; 25 ms only bounds how often the monitor looks.
  const { promise, resolve } = Promise.withResolvers<void>();
  setTimeout(resolve, 25);
  return promise;
}

async function waitForSsoDomainLockWaiter(): Promise<void> {
  const monitor = new Client({ connectionString: computeDatabaseUrl() });
  await monitor.connect();
  try {
    const deadline = Date.now() + 10_000;
    for (;;) {
      const { rows } = await monitor.query(SSO_DOMAIN_LOCK_WAITERS);
      if (rows[0].blocked > 0) return;
      if (Date.now() > deadline) {
        throw new Error('No writer queued on the SSO domain advisory lock');
      }
      await pollDelay();
    }
  } finally {
    await monitor.end().catch(() => undefined);
  }
}

async function waitForOrganizationLockWaiter(holderPid: number): Promise<number> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const waiting = await db.execute<{ pid: number }>(sql`
      SELECT pid FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND ${holderPid} = ANY(pg_blocking_pids(pid))
    `);
    if (waiting.rows[0]) return waiting.rows[0].pid;
  }
  throw new Error('No writer queued behind the organization lock holder');
}

/**
 * Holds the same normalized keys the shared contract takes, in the same sorted
 * order, until the caller commits or rolls back.
 */
async function holdSsoDomainLocks(domains: readonly string[]): Promise<Client> {
  const blocker = new Client({ connectionString: computeDatabaseUrl() });
  await blocker.connect();
  await blocker.query('BEGIN');
  for (const domain of ssoDomainAuthorityDomains(domains)) {
    await blocker.query(`SELECT pg_advisory_xact_lock(hashtextextended('sso-domain:' || $1, 0))`, [
      domain,
    ]);
  }
  return blocker;
}

async function releaseLocks(blocker: Client, commit = true): Promise<void> {
  await blocker.query(commit ? 'COMMIT' : 'ROLLBACK').catch(() => undefined);
  await blocker.end().catch(() => undefined);
}

describe('SSO domain authority writer contract', () => {
  let admin: User;
  const createdOrganizationIds: string[] = [];
  const createdUserIds: string[] = [];

  beforeAll(async () => {
    admin = await insertTestUser({
      google_user_email: `sso-domain-writer-${suffix}@kilocode.ai`,
      is_admin: true,
    });
  });

  afterAll(async () => {
    if (!admin) return;
    await db
      .update(organizations)
      .set({ parent_organization_id: null })
      .where(inArray(organizations.id, createdOrganizationIds));
    for (const organizationId of [...createdOrganizationIds].toReversed()) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.target_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
    if (createdUserIds.length > 0) {
      await db
        .delete(organization_memberships)
        .where(inArray(organization_memberships.kilo_user_id, createdUserIds));
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, createdUserIds));
    }
  });

  async function seedOrganization(name: string, ssoDomain: string | null) {
    const organization = await createOrganization(`${name} ${suffix}`, admin.id, false);
    createdOrganizationIds.push(organization.id);
    if (ssoDomain !== null) {
      await db.insert(organization_sso_domains).values({
        organization_id: organization.id,
        domain: ssoDomain,
      });
    }
    return organization;
  }

  async function readSsoDomains(organizationId: string): Promise<string[]> {
    const rows = await db
      .select({ domain: organization_sso_domains.domain })
      .from(organization_sso_domains)
      .where(eq(organization_sso_domains.organization_id, organizationId))
      .orderBy(organization_sso_domains.domain);
    return rows.map(row => row.domain);
  }

  test('queues a removal behind the domain key it releases', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const releasedDomain = `released-${suffix}.test`;
    const organization = await seedOrganization('Release', releasedDomain);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'owner',
    });

    const blocker = await holdSsoDomainLocks([releasedDomain]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = caller.organizations.sso.removeSsoDomain({
        organizationId: organization.id,
        domain: releasedDomain,
      });
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await pending;
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    await expect(readSsoDomains(organization.id)).resolves.toEqual([]);
    await expect(resolveSsoAuthorityForDomain(releasedDomain)).resolves.toEqual({
      status: 'not_required',
      domain: releasedDomain,
    });
  });

  test('queues an absent-to-claim write behind the unowned domain key', async () => {
    const domain = `unowned-${suffix}.test`;
    const claimOwner = await insertTestUser({
      google_user_email: `sso-domain-claim-${suffix}@${domain}`,
      is_admin: true,
    });
    createdUserIds.push(claimOwner.id);
    const organization = await seedOrganization('Claim', null);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: claimOwner.id,
      role: 'owner',
    });
    const caller = await createSessionCallerForUser(claimOwner.id);

    const blocker = await holdSsoDomainLocks([domain]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = caller.organizations.sso.addSsoDomain({
        organizationId: organization.id,
        domain,
      });
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await pending;
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    await expect(readSsoDomains(organization.id)).resolves.toEqual([domain]);
    await expect(resolveSsoAuthorityForDomain(domain)).resolves.toEqual({
      status: 'required',
      domain,
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
  });

  test('keeps every claimed domain and treats a repeated add as a no-op', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const first = `first-${suffix}.test`;
    const second = `second-${suffix}.test`;
    const organization = await seedOrganization('Multiple domains', first);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'owner',
    });

    await caller.organizations.sso.addSsoDomain({
      organizationId: organization.id,
      domain: second,
    });
    await caller.organizations.sso.addSsoDomain({
      organizationId: organization.id,
      domain: second,
    });

    await expect(readSsoDomains(organization.id)).resolves.toEqual([first, second].sort());
    await expect(resolveEffectiveOrganizationSsoPolicy(organization.id)).resolves.toEqual({
      status: 'required',
      organizationId: organization.id,
      source: 'self',
      sourceOrganizationId: organization.id,
      domains: [first, second].sort(),
    });
    await expect(resolveSsoAuthorityForDomain(second)).resolves.toEqual({
      status: 'required',
      domain: second,
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
  });

  test('fences a parent-membership change with the inherited domain lock', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const parentDomain = `parent-policy-${suffix}.test`;
    const parent = await seedOrganization('Parent Policy', parentDomain);
    const child = await seedOrganization('Child Policy', null);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'required',
      organizationId: child.id,
      source: 'direct_parent',
      sourceOrganizationId: parent.id,
      domains: [parentDomain],
    });

    const blocker = await holdSsoDomainLocks([parentDomain]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = caller.organizations.admin.setParent({
        organizationId: child.id,
        parentOrganizationId: null,
      });
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await pending;
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'not_required',
      organizationId: child.id,
    });
    await expect(resolveSsoAuthorityForDomain(parentDomain)).resolves.toEqual({
      status: 'required',
      domain: parentDomain,
      sourceOrganizationId: parent.id,
      workosOrganizationId: null,
    });
  });

  test('setParent waits for billing before holding hierarchy rows', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const root = await seedOrganization('Billing root', null);
    const child = await seedOrganization('Billing child', null);
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id })
      .where(eq(organizations.id, child.id));
    const agreement = await createPendingAgreement({
      parentOrganizationId: root.id,
      actorUserId: admin.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: new Date(),
      providerSubscriptionId: `billing-race-${suffix}`,
      providerSeatAddOnItemId: `billing-item-${suffix}`,
      initialAllocations: [{ organizationId: child.id, passCapacity: 1 }],
    });
    let move: Promise<unknown> | undefined;
    try {
      await db.transaction(async tx => {
        await tx
          .select({ id: kilo_pass_org_agreements.id })
          .from(kilo_pass_org_agreements)
          .where(eq(kilo_pass_org_agreements.id, agreement.agreementId))
          .for('update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        move = caller.organizations.admin.setParent({
          organizationId: child.id,
          parentOrganizationId: null,
        });
        void move.catch(() => undefined);
        await waitForOrganizationLockWaiter(rows[0].pid);
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(inArray(organizations.id, [child.id, root.id]))
          .orderBy(organizations.id)
          .for('update', { noWait: true });
      });
      await expect(move).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      const [unchanged] = await db
        .select({ parent: organizations.parent_organization_id })
        .from(organizations)
        .where(eq(organizations.id, child.id));
      expect(unchanged.parent).toBe(root.id);
    } finally {
      await move?.catch(() => undefined);
      await db
        .delete(kilo_pass_org_agreements)
        .where(eq(kilo_pass_org_agreements.id, agreement.agreementId));
    }
  });

  test('child creation waits behind checkout without blocking its user foreign key', async () => {
    const root = await seedOrganization('Checkout root', null);
    const actor = await insertTestUser();
    let agreement: Promise<{ agreementId: string; created: boolean }> | undefined;
    let child: Promise<Organization> | undefined;
    try {
      await db.transaction(async tx => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, root.id))
          .for('update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        agreement = createPendingAgreement({
          parentOrganizationId: root.id,
          actorUserId: actor.id,
          tier: 'tier_19',
          cadence: 'monthly',
          paidSeatCount: 1,
          issuanceAnchorAt: new Date(),
          providerSubscriptionId: `checkout-${suffix}`,
          providerSeatAddOnItemId: `checkout-item-${suffix}`,
          initialAllocations: [],
        });
        void agreement.catch(() => undefined);
        const billingPid = await waitForOrganizationLockWaiter(rows[0].pid);
        child = createChildOrganization('Checkout race child', root.id, actor.id);
        void child.catch(() => undefined);
        await waitForOrganizationLockWaiter(billingPid);
        await tx
          .select({ id: kilocode_users.id })
          .from(kilocode_users)
          .where(eq(kilocode_users.id, actor.id))
          .for('key share', { noWait: true });
      });
      await expect(agreement).resolves.toMatchObject({ created: true });
      await expect(child).resolves.toMatchObject({ parent_organization_id: root.id });
    } finally {
      const billing = await agreement?.catch(() => null);
      if (billing)
        await db
          .delete(kilo_pass_org_agreements)
          .where(eq(kilo_pass_org_agreements.id, billing.agreementId));
      const created = await child?.catch(() => null);
      if (created) createdOrganizationIds.push(created.id);
    }
  });

  test('setParent refuses a group that disappears while waiting on billing', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const root = await seedOrganization('Race agreement root', null);
    const child = await seedOrganization('Race directory child', null);
    const group = `deleted-race-${suffix}`;
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id, directory_group_id: group })
      .where(eq(organizations.id, child.id));
    const agreement = await createPendingAgreement({
      parentOrganizationId: root.id,
      actorUserId: admin.id,
      tier: 'tier_19',
      cadence: 'monthly',
      paidSeatCount: 1,
      issuanceAnchorAt: new Date(),
      providerSubscriptionId: `gone-${suffix}`,
      providerSeatAddOnItemId: `gone-item-${suffix}`,
      initialAllocations: [],
    });
    let moving: Promise<unknown> | undefined;
    try {
      await db.transaction(async tx => {
        await tx
          .select({ id: kilo_pass_org_agreements.id })
          .from(kilo_pass_org_agreements)
          .where(eq(kilo_pass_org_agreements.id, agreement.agreementId))
          .for('update');
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        moving = caller.organizations.admin.setParent({
          organizationId: child.id,
          parentOrganizationId: null,
        });
        void moving.catch(() => undefined);
        await waitForOrganizationLockWaiter(rows[0].pid);
        await expect(deleteDirectorySubOrganization(group)).resolves.toEqual({
          id: child.id,
          deleted: true,
        });
      });
      await expect(moving).rejects.toMatchObject({ code: 'NOT_FOUND' });
      const [retired] = await db
        .select({
          parent: organizations.parent_organization_id,
          deletedAt: organizations.deleted_at,
        })
        .from(organizations)
        .where(eq(organizations.id, child.id));
      expect(retired.parent).toBe(root.id);
      expect(retired.deletedAt).not.toBeNull();
    } finally {
      await moving?.catch(() => undefined);
      await db
        .delete(kilo_pass_org_agreements)
        .where(eq(kilo_pass_org_agreements.id, agreement.agreementId));
    }
  });

  test('setParent fences a destination named by uppercase UUID', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const domain = `uppercase-${suffix}.test`;
    const root = await seedOrganization('Uppercase root', domain);
    const child = await seedOrganization('Uppercase child', null);
    const blocker = await holdSsoDomainLocks([domain]);
    let moving: Promise<unknown> | undefined;
    try {
      moving = caller.organizations.admin.setParent({
        organizationId: child.id.toUpperCase(),
        parentOrganizationId: root.id.toUpperCase(),
      });
      void moving.catch(() => undefined);
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await moving;
    } finally {
      await releaseLocks(blocker);
      await moving?.catch(() => undefined);
    }
    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toMatchObject({
      status: 'required',
      sourceOrganizationId: root.id,
      domains: [domain],
    });
  });

  test('queues a soft delete behind the domain its claim stops appearing in', async () => {
    const domain = `deleted-${suffix}.test`;
    const organization = await seedOrganization('Deleted', domain);

    const blocker = await holdSsoDomainLocks([domain]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = markOrganizationAsDeleted(organization.id);
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await pending;
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    await expect(resolveSsoAuthorityForDomain(domain)).resolves.toEqual({
      status: 'not_required',
      domain,
    });
  });

  test('queues a directory capture behind each candidate domain key', async () => {
    const domain = `scim-${suffix}.test`;
    const directoryId = `directory_${suffix}`;
    const workOSOrganizationId = `org_${suffix}`;
    mockGetWorkOsOrganization.mockResolvedValueOnce({
      id: workOSOrganizationId,
      externalId: null,
      domains: [{ domain, state: 'verified', verificationStrategy: 'dns' }],
    });

    const blocker = await holdSsoDomainLocks([domain]);
    let pending: Promise<{ id: string }> | undefined;
    try {
      pending = upsertDirectoryOrganization(directoryId, {
        workOSOrganizationId,
        name: `SCIM Domain Capture ${suffix}`,
        capturedDomains: [domain],
      });
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      const captured = await pending;
      createdOrganizationIds.push(captured.id);
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    const [row] = await db
      .select({ directoryId: organizations.directory_id, id: organizations.id })
      .from(organizations)
      .where(eq(organizations.directory_id, directoryId));
    await expect(row?.directoryId).toBe(directoryId);
    await expect(readSsoDomains(row!.id)).resolves.toEqual([domain]);
  });

  test('refuses a directory group rebind into another directory', async () => {
    const oldDirectoryId = `old-directory-${suffix}`;
    const newDirectoryId = `new-directory-${suffix}`;
    const groupId = `group-${suffix}`;
    const oldDomain = `old-root-${suffix}.test`;
    const newDomain = `new-root-${suffix}.test`;

    const oldRoot = await seedOrganization('Old Directory Root', oldDomain);
    await db
      .update(organizations)
      .set({ directory_id: oldDirectoryId })
      .where(eq(organizations.id, oldRoot.id));
    const newRoot = await seedOrganization('New Directory Root', newDomain);
    await db
      .update(organizations)
      .set({ directory_id: newDirectoryId })
      .where(eq(organizations.id, newRoot.id));

    const child = await seedOrganization('Moving Directory Child', null);
    await db
      .update(organizations)
      .set({
        parent_organization_id: oldRoot.id,
        directory_id: oldDirectoryId,
        directory_group_id: groupId,
        directory_idp_id: `idp-${suffix}`,
      })
      .where(eq(organizations.id, child.id));

    // Moving the child would put one tenant's members under the other tenant's
    // root, so the write is refused rather than reparented.
    await expect(
      upsertDirectorySubOrganization(groupId, {
        directoryId: newDirectoryId,
        directoryIdpId: `idp-${suffix}`,
        name: `Renamed Channel ${suffix}`,
      })
    ).rejects.toMatchObject({ code: 'sub_organization_bound_to_other_directory' });

    const [row] = await db
      .select({
        parentId: organizations.parent_organization_id,
        directoryId: organizations.directory_id,
      })
      .from(organizations)
      .where(eq(organizations.id, child.id));
    await expect(row).toEqual({ parentId: oldRoot.id, directoryId: oldDirectoryId });
    await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
      status: 'required',
      organizationId: child.id,
      source: 'direct_parent',
      sourceOrganizationId: oldRoot.id,
      domains: [oldDomain],
    });
  });

  test.each(['hierarchy', 'row'] as const)(
    'refuses a directory group upsert when deletion wins at the %s lock',
    async lock => {
      const directoryId = `delete-directory-${lock}-${suffix}`;
      const groupId = `delete-group-${lock}-${suffix}`;
      const root = await seedOrganization('Directory Root', null);
      const child = await seedOrganization('Directory Child', null);
      await db
        .update(organizations)
        .set({ directory_id: directoryId })
        .where(eq(organizations.id, root.id));
      await db
        .update(organizations)
        .set({
          directory_id: directoryId,
          directory_group_id: groupId,
          parent_organization_id: root.id,
        })
        .where(eq(organizations.id, child.id));

      let pending: Promise<DirectorySyncUpsertResult> | undefined;
      try {
        await db.transaction(async tx => {
          if (lock === 'hierarchy') {
            await lockOrganizationHierarchyMutations(tx, [root.id, child.id]);
          }
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          await markOrganizationAsDeleted(child.id, tx);
          pending = upsertDirectorySubOrganization(groupId, {
            directoryId,
            directoryIdpId: `delete-idp-${lock}-${suffix}`,
            name: 'Renamed Directory Child',
          });
          void pending.catch(() => undefined);

          await waitForOrganizationLockWaiter(rows[0].pid);
        });
        await expect(pending).rejects.toMatchObject({ code: 'sub_organization_not_found' });
      } finally {
        await pending?.catch(() => undefined);
      }

      const [deleted] = await db.select().from(organizations).where(eq(organizations.id, child.id));
      expect(deleted.deleted_at).not.toBeNull();
      expect(deleted.name).toBe(child.name);
    }
  );

  test.each(['root', 'group'] as const)(
    'locks directory rows by UUID when the %s sorts first',
    async firstKind => {
      const directoryId = `disconnect-directory-${firstKind}-${suffix}`;
      const domain = `disconnect-${firstKind}-${suffix}.test`;
      const first = await seedOrganization('Disconnect A', null);
      const second = await seedOrganization('Disconnect B', null);
      const [lower, higher] = first.id < second.id ? [first, second] : [second, first];
      const [root, group] = firstKind === 'root' ? [lower, higher] : [higher, lower];
      createdOrganizationIds.splice(-2, 2, root.id, group.id);
      await db
        .update(organizations)
        .set({ directory_id: directoryId })
        .where(eq(organizations.id, root.id));
      await db.insert(organization_sso_domains).values({
        organization_id: root.id,
        domain,
      });
      await db
        .update(organizations)
        .set({
          directory_id: directoryId,
          directory_group_id: `disconnect-group-${suffix}`,
          parent_organization_id: root.id,
        })
        .where(eq(organizations.id, group.id));

      let pending: Promise<unknown> | undefined;
      try {
        await db.transaction(async tx => {
          await tx.select().from(organizations).where(eq(organizations.id, lower.id)).for('update');
          const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
          pending = deleteDirectoryOrganization(directoryId);
          void pending.catch(() => undefined);
          await waitForOrganizationLockWaiter(rows[0].pid);
          await tx
            .select({ id: organizations.id })
            .from(organizations)
            .where(eq(organizations.id, higher.id))
            .for('update', { noWait: true });
        });
        await expect(pending).resolves.toEqual({ id: root.id, deleted: true });
      } finally {
        await pending?.catch(() => undefined);
      }

      const rows = await db
        .select({ deletedAt: organizations.deleted_at })
        .from(organizations)
        .where(inArray(organizations.id, [root.id, group.id]));
      expect(rows).toHaveLength(2);
      for (const row of rows) expect(row.deletedAt).not.toBeNull();
    }
  );

  test('disconnect does not retire a group already moved by a legacy writer', async () => {
    const root = await seedOrganization('Retiring root', null);
    const group = await seedOrganization('Moving group', null);
    const destination = await seedOrganization('Retained root', null);
    const directory = `moved-directory-${suffix}`;
    await db
      .update(organizations)
      .set({ directory_id: directory })
      .where(eq(organizations.id, root.id));
    await db
      .update(organizations)
      .set({ parent_organization_id: root.id, directory_group_id: `moved-${suffix}` })
      .where(eq(organizations.id, group.id));
    let disconnect: Promise<unknown> | undefined;
    try {
      await db.transaction(async tx => {
        await tx.execute(sql`SELECT pg_advisory_xact_lock(20260624, 1)`);
        await tx
          .update(organizations)
          .set({ parent_organization_id: destination.id })
          .where(eq(organizations.id, group.id));
        const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
        disconnect = deleteDirectoryOrganization(directory);
        void disconnect.catch(() => undefined);
        await waitForOrganizationLockWaiter(rows[0].pid);
      });
      await expect(disconnect).resolves.toEqual({ id: root.id, deleted: true });
      const [moved] = await db
        .select({
          parent: organizations.parent_organization_id,
          deletedAt: organizations.deleted_at,
        })
        .from(organizations)
        .where(eq(organizations.id, group.id));
      expect(moved).toEqual({ parent: destination.id, deletedAt: null });
    } finally {
      await disconnect?.catch(() => undefined);
    }
  });

  test('a blocked disconnect leaves another directory free to retire its groups exactly once', async () => {
    const blocked = await seedOrganization('Blocked directory', null);
    const member = await insertTestUser();
    const [root, groupA, groupB] = (
      await Promise.all([
        seedOrganization('Independent A', null),
        seedOrganization('Independent B', null),
        seedOrganization('Independent C', null),
      ])
    ).sort((a, b) => a.id.localeCompare(b.id));
    const groups = [groupA.id, groupB.id];
    const blockedDirectory = `blocked-${suffix}`;
    const directory = `independent-${suffix}`;
    await db
      .update(organizations)
      .set({ directory_id: blockedDirectory })
      .where(eq(organizations.id, blocked.id));
    await db
      .update(organizations)
      .set({ directory_id: directory })
      .where(eq(organizations.id, root.id));
    for (const id of groups) {
      await db
        .update(organizations)
        .set({ parent_organization_id: root.id, directory_id: directory, directory_group_id: id })
        .where(eq(organizations.id, id));
    }
    await db.insert(organization_memberships).values(
      groups.map(organization_id => ({
        organization_id,
        kilo_user_id: member.id,
        role: 'member' as const,
      }))
    );
    const { promise: held, resolve: signalHeld } = Promise.withResolvers<number>();
    const { promise: release, resolve: releaseHeld } = Promise.withResolvers<void>();
    const holder = db.transaction(async tx => {
      await lockOrganizationHierarchyMutations(tx, [blocked.id]);
      const { rows } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      signalHeld(rows[0].pid);
      await release;
    });
    const previous = process.env.UTS_BROWSER_SESSIONS;
    let first: Promise<unknown> | undefined;
    let second: Promise<unknown> | undefined;
    try {
      process.env.UTS_BROWSER_SESSIONS = 'on';
      const pid = await held;
      first = deleteDirectoryOrganization(blockedDirectory);
      void first.catch(() => undefined);
      await waitForOrganizationLockWaiter(pid);
      let finished = false;
      second = deleteDirectoryOrganization(directory).finally(() => {
        finished = true;
      });
      void second.catch(() => undefined);
      for (let attempt = 0; attempt < 2000 && !finished; attempt++) await db.execute(sql`SELECT 1`);
      expect(finished).toBe(true);
      await expect(second).resolves.toEqual({ id: root.id, deleted: true });
      // The directory retires its groups once, and membership authority is UTS-owned now, so
      // nothing is enqueued for the removed member.
      await expect(
        db
          .select()
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, member.id))
      ).resolves.toEqual([]);
      await expect(deleteDirectoryOrganization(directory)).resolves.toEqual({
        id: '',
        deleted: false,
      });
    } finally {
      releaseHeld();
      await Promise.allSettled([holder, first, second]);
      if (previous === undefined) delete process.env.UTS_BROWSER_SESSIONS;
      else process.env.UTS_BROWSER_SESSIONS = previous;
    }
  });

  test('normalizes, de-duplicates and sorts the fenced domain keys', () => {
    expect(
      ssoDomainAuthorityDomains([
        'b.example',
        'A.Example',
        'a.example',
        null,
        undefined,
        'not a domain',
        'https://c.example',
      ])
    ).toEqual(['a.example', 'b.example']);
  });

  test('takes the smaller overlapping domain key before waiting for the larger key', async () => {
    const first = `order-a-${suffix}.test`;
    const second = `order-b-${suffix}.test`;
    const blocker = await holdSsoDomainLocks([second]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = db.transaction(tx => lockSsoDomainAuthorities(tx, [second, first]));
      void pending.catch(() => undefined);
      await waitForSsoDomainLockWaiter();
      const { rows } = await db.execute<{ free: boolean }>(sql`
        SELECT pg_try_advisory_xact_lock(hashtextextended('sso-domain:' || ${first}, 0)) AS free
      `);
      expect(rows[0]?.free).toBe(false);
    } finally {
      await releaseLocks(blocker);
      await pending;
    }
  });

  test('a refused add leaves the existing domains and audit trail unchanged', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const retainedDomain = `retained-${suffix}.test`;
    const takenDomain = `taken-${suffix}.test`;
    const organization = await seedOrganization('Refused Add', retainedDomain);
    const claimant = await seedOrganization('Taken Claimant', takenDomain);
    await db.insert(organization_memberships).values({
      organization_id: organization.id,
      kilo_user_id: admin.id,
      role: 'owner',
    });

    await expect(
      caller.organizations.sso.addSsoDomain({
        organizationId: organization.id,
        domain: takenDomain,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await expect(readSsoDomains(organization.id)).resolves.toEqual([retainedDomain]);
    await expect(
      db
        .select({ id: organization_audit_logs.id })
        .from(organization_audit_logs)
        .where(inArray(organization_audit_logs.organization_id, [organization.id, claimant.id]))
    ).resolves.toEqual([]);
    await expect(resolveSsoAuthorityForDomain(retainedDomain)).resolves.toEqual({
      status: 'required',
      domain: retainedDomain,
      sourceOrganizationId: organization.id,
      workosOrganizationId: null,
    });
    await expect(resolveSsoAuthorityForDomain(takenDomain)).resolves.toEqual({
      status: 'required',
      domain: takenDomain,
      sourceOrganizationId: claimant.id,
      workosOrganizationId: null,
    });
  });
});
