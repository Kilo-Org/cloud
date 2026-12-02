import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { eq, inArray, sql } from 'drizzle-orm';
import { Client } from 'pg';

import { computeDatabaseUrl } from '@kilocode/db';
import {
  admin_action_audit_logs,
  organization_audit_logs,
  organizations,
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
  lockSsoDomainAuthorities,
  ssoDomainAuthorityDomains,
} from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import {
  deleteDirectoryOrganization,
  upsertDirectoryOrganization,
  upsertDirectorySubOrganization,
} from '@/lib/scim/directory-sync';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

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

async function waitForOrganizationLockWaiter(holderPid: number): Promise<void> {
  for (let attempt = 0; attempt < 2000; attempt++) {
    const waiting = await db.execute(sql`
      SELECT 1 FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND ${holderPid} = ANY(pg_blocking_pids(pid))
    `);
    if (waiting.rows.length > 0) return;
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

  beforeAll(async () => {
    admin = await insertTestUser({
      google_user_email: `sso-domain-writer-${suffix}@admin.example.com`,
      is_admin: true,
    });
  });

  afterAll(async () => {
    if (!admin) return;
    for (const organizationId of [...createdOrganizationIds].toReversed()) {
      await db
        .delete(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationId));
      await db
        .delete(admin_action_audit_logs)
        .where(eq(admin_action_audit_logs.target_id, organizationId));
      await db.delete(organizations).where(eq(organizations.id, organizationId));
    }
  });

  async function seedOrganization(name: string, ssoDomain: string | null) {
    const organization = await createOrganization(`${name} ${suffix}`, admin.id);
    createdOrganizationIds.push(organization.id);
    if (ssoDomain !== null) {
      await db
        .update(organizations)
        .set({ sso_domain: ssoDomain })
        .where(eq(organizations.id, organization.id));
    }
    return organization;
  }

  async function readSsoDomain(organizationId: string): Promise<string | null> {
    const [row] = await db
      .select({ ssoDomain: organizations.sso_domain })
      .from(organizations)
      .where(eq(organizations.id, organizationId));
    return row?.ssoDomain ?? null;
  }

  test('takes the lock for the domain a reassignment releases, not only the destination', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const releasedDomain = `released-${suffix}.test`;
    const destinationDomain = `destination-${suffix}.test`;
    const organization = await seedOrganization('Reassign', releasedDomain);

    const blocker = await holdSsoDomainLocks([releasedDomain]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = caller.organizations.sso.updateSsoDomain({
        organizationId: organization.id,
        ssoDomain: destinationDomain,
      });
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await pending;
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    await expect(readSsoDomain(organization.id)).resolves.toBe(destinationDomain);
    await expect(resolveSsoAuthorityForDomain(releasedDomain)).resolves.toEqual({
      status: 'not_required',
      domain: releasedDomain,
    });
    await expect(resolveSsoAuthorityForDomain(destinationDomain)).resolves.toEqual({
      status: 'required',
      domain: destinationDomain,
      sourceOrganizationId: organization.id,
    });
  });

  test('queues an absent-to-claim write behind the unowned domain key', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const domain = `unowned-${suffix}.test`;
    const organization = await seedOrganization('Claim', null);

    const blocker = await holdSsoDomainLocks([domain]);
    let pending: Promise<unknown> | undefined;
    try {
      pending = caller.organizations.sso.updateSsoDomain({
        organizationId: organization.id,
        ssoDomain: domain,
      });
      await waitForSsoDomainLockWaiter();
      await releaseLocks(blocker);
      await pending;
    } finally {
      await releaseLocks(blocker);
      await pending?.catch(() => undefined);
    }

    await expect(readSsoDomain(organization.id)).resolves.toBe(domain);
    await expect(resolveSsoAuthorityForDomain(domain)).resolves.toEqual({
      status: 'required',
      domain,
      sourceOrganizationId: organization.id,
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
      domain: parentDomain,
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
      .select({ ssoDomain: organizations.sso_domain, directoryId: organizations.directory_id })
      .from(organizations)
      .where(eq(organizations.directory_id, directoryId));
    await expect(row).toEqual({ ssoDomain: domain, directoryId });
  });

  for (const blockedRoot of ['old', 'new'] as const) {
    test(`queues a directory group rebind behind the ${blockedRoot} root domain key`, async () => {
      const oldDirectoryId = `old-directory-${blockedRoot}-${suffix}`;
      const newDirectoryId = `new-directory-${blockedRoot}-${suffix}`;
      const groupId = `group-${blockedRoot}-${suffix}`;
      const oldDomain = `old-root-${blockedRoot}-${suffix}.test`;
      const newDomain = `new-root-${blockedRoot}-${suffix}.test`;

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
          directory_idp_id: `idp-${blockedRoot}-${suffix}`,
        })
        .where(eq(organizations.id, child.id));

      await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
        status: 'required',
        organizationId: child.id,
        source: 'direct_parent',
        sourceOrganizationId: oldRoot.id,
        domain: oldDomain,
      });

      // The child records no domain of its own, so only the roots' keys can
      // make this write queue. Holding either one distinguishes the inherited
      // policy this move changes.
      const blocker = await holdSsoDomainLocks([blockedRoot === 'old' ? oldDomain : newDomain]);
      let pending: Promise<{ id: string }> | undefined;
      try {
        pending = upsertDirectorySubOrganization(groupId, {
          directoryId: newDirectoryId,
          directoryIdpId: `idp-${blockedRoot}-${suffix}`,
          name: `Renamed Channel ${blockedRoot} ${suffix}`,
        });
        await waitForSsoDomainLockWaiter();
        await releaseLocks(blocker);
        await pending;
      } finally {
        await releaseLocks(blocker);
        await pending?.catch(() => undefined);
      }

      const [row] = await db
        .select({
          parentId: organizations.parent_organization_id,
          directoryId: organizations.directory_id,
        })
        .from(organizations)
        .where(eq(organizations.id, child.id));
      await expect(row).toEqual({ parentId: newRoot.id, directoryId: newDirectoryId });
      // The fresh read after the waits sees the root the update bound, so the
      // child inherits the new root's policy.
      await expect(resolveEffectiveOrganizationSsoPolicy(child.id)).resolves.toEqual({
        status: 'required',
        organizationId: child.id,
        source: 'direct_parent',
        sourceOrganizationId: newRoot.id,
        domain: newDomain,
      });
    });
  }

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
            await tx.execute(sql`SELECT pg_advisory_xact_lock(20260624, 1)`);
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
        .set({ directory_id: directoryId, sso_domain: domain })
        .where(eq(organizations.id, root.id));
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

  test('overlapping acquisitions in opposite input order do not deadlock', async () => {
    const first = `order-a-${suffix}.test`;
    const second = `order-b-${suffix}.test`;

    const acquired = Promise.withResolvers<void>();
    const releaseFirst = Promise.withResolvers<void>();

    const firstHold = db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '3000ms'`);
      await lockSsoDomainAuthorities(tx, [second, first]);
      acquired.resolve();
      await releaseFirst.promise;
    });
    await acquired.promise;

    const secondHold = db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '3000ms'`);
      await lockSsoDomainAuthorities(tx, [first, second]);
    });

    // The second transaction is queued on the first key; with input-order
    // acquisition the two would hold one key each and deadlock here.
    await waitForSsoDomainLockWaiter();
    releaseFirst.resolve();

    await expect(Promise.all([firstHold, secondHold])).resolves.toEqual([undefined, undefined]);
  });

  test('a refused reassignment leaves the released domain and audit trail unchanged', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    const retainedDomain = `retained-${suffix}.test`;
    const takenDomain = `taken-${suffix}.test`;
    const organization = await seedOrganization('Refused Reassign', retainedDomain);
    const claimant = await seedOrganization('Taken Claimant', takenDomain);

    await expect(
      caller.organizations.sso.updateSsoDomain({
        organizationId: organization.id,
        ssoDomain: takenDomain,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await expect(readSsoDomain(organization.id)).resolves.toBe(retainedDomain);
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
    });
    await expect(resolveSsoAuthorityForDomain(takenDomain)).resolves.toEqual({
      status: 'required',
      domain: takenDomain,
      sourceOrganizationId: claimant.id,
    });
  });
});
