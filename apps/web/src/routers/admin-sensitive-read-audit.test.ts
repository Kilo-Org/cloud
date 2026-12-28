import { afterEach, describe, expect, test } from '@jest/globals';
import { and, eq, inArray } from 'drizzle-orm';
import { admin_action_audit_logs, kilocode_users } from '@kilocode/db/schema';
import type { AdminActionAuditAction } from '@kilocode/db/schema-types';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { STYTCH_FINGERPRINT_TYPES } from '@/types/admin';
import type * as StripeModule from '@/lib/stripe';

jest.mock('@/lib/stripe', (): typeof StripeModule => {
  const actual = jest.requireActual<typeof StripeModule>('@/lib/stripe');
  return { ...actual, getStripeInvoices: jest.fn(async () => []) };
});

const actorIds: string[] = [];

async function auditRows(actorId: string, action: AdminActionAuditAction) {
  return db
    .select()
    .from(admin_action_audit_logs)
    .where(
      and(eq(admin_action_audit_logs.actor_id, actorId), eq(admin_action_audit_logs.action, action))
    );
}

describe('admin sensitive read audit', () => {
  afterEach(async () => {
    if (actorIds.length === 0) return;
    await db
      .delete(admin_action_audit_logs)
      .where(inArray(admin_action_audit_logs.actor_id, actorIds));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, actorIds));
    actorIds.length = 0;
  });

  test('getStytchFingerprints accepts every shared fingerprint type and rejects unknown types', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser();
    actorIds.push(admin.id, target.id);
    const caller = await createSessionCallerForUser(admin.id);
    const expectedFingerprintTypes = [
      'visitor_fingerprint',
      'browser_fingerprint',
      'network_fingerprint',
      'hardware_fingerprint',
    ] as const;

    expect(STYTCH_FINGERPRINT_TYPES).toEqual(expectedFingerprintTypes);

    for (const fingerprintType of expectedFingerprintTypes) {
      const result = await caller.admin.users.getStytchFingerprints({
        kilo_user_id: target.id,
        fingerprint_type: fingerprintType,
      });
      expect(result.fingerprintType).toBe(fingerprintType);
    }

    await expect(
      caller.admin.users.getStytchFingerprints({
        kilo_user_id: target.id,
        fingerprint_type: 'unknown_fingerprint' as 'visitor_fingerprint',
      })
    ).rejects.toThrow();
  });

  test('getStytchFingerprints records the fingerprint type against the target user', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const target = await insertTestUser();
    actorIds.push(admin.id, target.id);

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.getStytchFingerprints({
      kilo_user_id: target.id,
      fingerprint_type: 'hardware_fingerprint',
    });

    const rows = await auditRows(admin.id, 'user.stytch_fingerprints.view');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target_type: 'user',
      target_id: target.id,
      metadata: { fingerprintType: 'hardware_fingerprint' },
    });
  });

  test('getInvoices targets the Kilo user that owns the Stripe customer', async () => {
    const admin = await insertTestUser({ is_admin: true });
    const customer = await insertTestUser({ stripe_customer_id: 'cus_test_linked_customer' });
    actorIds.push(admin.id, customer.id);

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.getInvoices({ stripe_customer_id: 'cus_test_linked_customer' });

    const rows = await auditRows(admin.id, 'user.invoices.view');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ target_type: 'user', target_id: customer.id });
  });

  test('getInvoices records the view without a customer target or invoice detail', async () => {
    const admin = await insertTestUser({ is_admin: true });
    actorIds.push(admin.id);

    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.users.getInvoices({ stripe_customer_id: 'cus_test_sensitive_read' });

    const rows = await auditRows(admin.id, 'user.invoices.view');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      target_type: null,
      target_id: null,
      metadata: { invoiceCount: 0 },
    });
  });
});
