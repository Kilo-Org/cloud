import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { and, desc, eq } from 'drizzle-orm';
import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { KILO_ORGANIZATION_ID } from '@kilocode/web-shared/lib/organizations/constants';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  organization_audit_logs,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import type { Organization, User } from '@kilocode/db/schema';

async function auditMessages(organizationId: string) {
  const rows = await db
    .select({ message: organization_audit_logs.message })
    .from(organization_audit_logs)
    .where(eq(organization_audit_logs.organization_id, organizationId))
    .orderBy(desc(organization_audit_logs.created_at));
  return rows.map(row => row.message);
}

describe('BYOK Kilo credits fallback setting', () => {
  let ownerUser: User;
  let adminUser: User;
  let billingManagerUser: User;
  let memberUser: User;
  let outsider: User;
  let organization: Organization;

  beforeAll(async () => {
    ownerUser = await insertTestUser({ google_user_email: 'byok-fallback-owner@example.com' });
    adminUser = await insertTestUser({ google_user_email: 'byok-fallback-admin@example.com' });
    billingManagerUser = await insertTestUser({
      google_user_email: 'byok-fallback-billing@example.com',
    });
    memberUser = await insertTestUser({ google_user_email: 'byok-fallback-member@example.com' });
    outsider = await insertTestUser({ google_user_email: 'byok-fallback-outsider@example.com' });
    organization = await createTestOrganization('BYOK Fallback Org', ownerUser.id, 100000);
    await addUserToOrganization(organization.id, adminUser.id, 'admin');
    await addUserToOrganization(organization.id, billingManagerUser.id, 'billing_manager');
    await addUserToOrganization(organization.id, memberUser.id, 'member');
  });

  afterAll(async () => {
    await db
      .delete(organization_memberships)
      .where(eq(organization_memberships.organization_id, KILO_ORGANIZATION_ID));
    await db.delete(organizations).where(eq(organizations.id, KILO_ORGANIZATION_ID));
  });

  describe('personal', () => {
    test('is off until the user turns it on, and is never a default', async () => {
      const caller = await createCallerForUser(memberUser.id);
      expect(await caller.byok.getKiloCreditsFallback({})).toEqual({
        enabled: false,
        isDefault: false,
      });

      expect(await caller.byok.setKiloCreditsFallback({ enabled: true })).toEqual({
        enabled: true,
        isDefault: false,
      });
      expect(await caller.byok.getKiloCreditsFallback({})).toEqual({
        enabled: true,
        isDefault: false,
      });
      const [row] = await db
        .select({ value: kilocode_users.byok_kilo_credits_fallback })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, memberUser.id));
      expect(row.value).toBe(true);

      await caller.byok.setKiloCreditsFallback({ enabled: false });
      expect(await caller.byok.getKiloCreditsFallback({})).toMatchObject({ enabled: false });
    });

    test('changes only the caller', async () => {
      const caller = await createCallerForUser(outsider.id);
      await caller.byok.setKiloCreditsFallback({ enabled: true });

      const [other] = await db
        .select({ value: kilocode_users.byok_kilo_credits_fallback })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, ownerUser.id));
      expect(other.value).toBe(false);
      await caller.byok.setKiloCreditsFallback({ enabled: false });
    });
  });

  describe('organization', () => {
    test('is off by default and reports that the value is the default', async () => {
      const caller = await createCallerForUser(memberUser.id);
      expect(await caller.byok.getKiloCreditsFallback({ organizationId: organization.id })).toEqual(
        { enabled: false, isDefault: true }
      );
    });

    test.each(['owner', 'admin'] as const)('lets an %s change it', async role => {
      const user = role === 'owner' ? ownerUser : adminUser;
      const caller = await createCallerForUser(user.id);

      expect(
        await caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: true })
      ).toEqual({ enabled: true, isDefault: false });
      expect(await caller.byok.getKiloCreditsFallback({ organizationId: organization.id })).toEqual(
        { enabled: true, isDefault: false }
      );
      const [row] = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(row.settings.byok_kilo_credits_fallback).toBe(true);

      await caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: false });
      expect(await caller.byok.getKiloCreditsFallback({ organizationId: organization.id })).toEqual(
        { enabled: false, isDefault: false }
      );
    });

    test('keeps the other organization settings when it changes', async () => {
      await db
        .update(organizations)
        .set({ settings: { minimum_balance: 7 } })
        .where(eq(organizations.id, organization.id));
      const caller = await createCallerForUser(ownerUser.id);
      await caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: true });

      const [row] = await db
        .select({ settings: organizations.settings })
        .from(organizations)
        .where(eq(organizations.id, organization.id));
      expect(row.settings).toEqual({ minimum_balance: 7, byok_kilo_credits_fallback: true });
      await db
        .update(organizations)
        .set({ settings: {} })
        .where(eq(organizations.id, organization.id));
    });

    test.each(['member', 'billing_manager', 'nonmember'] as const)(
      'denies a %s changing it, without writing the setting or an audit log',
      async role => {
        const user =
          role === 'member'
            ? memberUser
            : role === 'billing_manager'
              ? billingManagerUser
              : outsider;
        const caller = await createCallerForUser(user.id);
        const logsBefore = await auditMessages(organization.id);

        await expect(
          caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: true })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

        const [row] = await db
          .select({ settings: organizations.settings })
          .from(organizations)
          .where(eq(organizations.id, organization.id));
        expect(row.settings.byok_kilo_credits_fallback).toBeUndefined();
        expect(await auditMessages(organization.id)).toEqual(logsBefore);
      }
    );

    test.each(['member', 'billing_manager', 'admin'] as const)('lets a %s read it', async role => {
      const user =
        role === 'member'
          ? memberUser
          : role === 'billing_manager'
            ? billingManagerUser
            : adminUser;
      const caller = await createCallerForUser(user.id);
      expect(
        await caller.byok.getKiloCreditsFallback({ organizationId: organization.id })
      ).toMatchObject({ enabled: expect.any(Boolean) });
    });

    test('denies a non-member reading it', async () => {
      const caller = await createCallerForUser(outsider.id);
      await expect(
        caller.byok.getKiloCreditsFallback({ organizationId: organization.id })
      ).rejects.toThrow('You do not have access to this organization');
    });

    test('writes an audit log when the value changes, and none when it does not', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const logsBefore = await auditMessages(organization.id);

      await caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: true });
      await caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: true });
      await caller.byok.setKiloCreditsFallback({ organizationId: organization.id, enabled: false });

      const added = (await auditMessages(organization.id)).slice(
        0,
        (await auditMessages(organization.id)).length - logsBefore.length
      );
      expect(added).toEqual([
        'BYOK fallback to Kilo credits turned off',
        'BYOK fallback to Kilo credits turned on',
      ]);
      const [log] = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organization.id),
            eq(organization_audit_logs.message, 'BYOK fallback to Kilo credits turned on')
          )
        );
      expect(log).toMatchObject({
        action: 'organization.settings.change',
        actor_id: ownerUser.id,
      });
    });

    test('defaults to on for the Kilo organization, and an explicit value wins', async () => {
      await db
        .delete(organization_memberships)
        .where(eq(organization_memberships.organization_id, KILO_ORGANIZATION_ID));
      await db.delete(organizations).where(eq(organizations.id, KILO_ORGANIZATION_ID));
      await db.insert(organizations).values({
        id: KILO_ORGANIZATION_ID,
        name: 'Kilo Fallback Default Organization',
        created_by_kilo_user_id: ownerUser.id,
        plan: 'enterprise',
        require_seats: false,
        settings: {},
      });
      await addUserToOrganization(KILO_ORGANIZATION_ID, ownerUser.id, 'owner');
      await addUserToOrganization(KILO_ORGANIZATION_ID, memberUser.id, 'member');
      const owner = await createCallerForUser(ownerUser.id);
      const member = await createCallerForUser(memberUser.id);

      expect(
        await member.byok.getKiloCreditsFallback({ organizationId: KILO_ORGANIZATION_ID })
      ).toEqual({ enabled: true, isDefault: true });

      await owner.byok.setKiloCreditsFallback({
        organizationId: KILO_ORGANIZATION_ID,
        enabled: false,
      });
      expect(
        await member.byok.getKiloCreditsFallback({ organizationId: KILO_ORGANIZATION_ID })
      ).toEqual({ enabled: false, isDefault: false });

      await owner.byok.setKiloCreditsFallback({
        organizationId: KILO_ORGANIZATION_ID,
        enabled: true,
      });
      expect(
        await member.byok.getKiloCreditsFallback({ organizationId: KILO_ORGANIZATION_ID })
      ).toEqual({ enabled: true, isDefault: false });
    });
  });
});
