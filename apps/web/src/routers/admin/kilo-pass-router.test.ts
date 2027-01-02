import { describe, expect, it, beforeAll, beforeEach, afterEach, jest } from '@jest/globals';
import type Stripe from 'stripe';
import type * as Sentry from '@sentry/nextjs';

import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  kilo_pass_subscriptions,
  kilocode_users,
  user_admin_notes,
  credit_transactions,
} from '@kilocode/db/schema';
import { KiloPassCadence, KiloPassTier } from '@kilocode/web-shared/lib/kilo-pass/enums';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete';
import { eq } from 'drizzle-orm';

import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { AdminActionEntry } from '@kilocode/web-shared/lib/admin/admin-action-audit';
import type {
  runBulkCancelAndRefundKiloPass as RunBulkCancelAndRefundKiloPass,
  runWithBulkAudit as RunWithBulkAudit,
} from './kilo-pass-router';

// ── Mocks ──────────────────────────────────────────────────────────────────

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires
  const { errors } = require('stripe').default ?? require('stripe');
  const stripeMock = {
    subscriptions: {
      cancel: jest.fn(),
      retrieve: jest.fn(),
      update: jest.fn(),
    },
    subscriptionSchedules: {
      release: jest.fn(),
    },
    invoices: {
      list: jest.fn(),
    },
    invoicePayments: {
      list: jest.fn(),
    },
    refunds: {
      create: jest.fn(),
    },
    errors,
  };
  return { getStripeClient: async () => stripeMock, __stripeMock: stripeMock };
});

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual<typeof Sentry>('@sentry/nextjs'),
  captureException: jest.fn(),
}));

type AnyMock = ReturnType<typeof jest.fn>;
type StripeMock = {
  subscriptions: { cancel: AnyMock; retrieve: AnyMock; update: AnyMock };
  subscriptionSchedules: { release: AnyMock };
  invoices: { list: AnyMock };
  invoicePayments: { list: AnyMock };
  refunds: { create: AnyMock };
  errors: Stripe['errors'];
};

function getStripeMock(): StripeMock {
  const mod: { __stripeMock: StripeMock } = jest.requireMock(
    '@kilocode/web-shared/lib/stripe-client'
  );
  return mod.__stripeMock;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
let createSessionCallerForUser: (
  userId: string,
  opts?: { webSessionPepper?: string | null }
) => Promise<any>;
let runBulkCancelAndRefundKiloPass: typeof RunBulkCancelAndRefundKiloPass;
let runWithBulkAudit: typeof RunWithBulkAudit;

beforeAll(async () => {
  ({ createSessionCallerForUser } = await import('@/routers/test-utils'));
  ({ runBulkCancelAndRefundKiloPass, runWithBulkAudit } = await import('./kilo-pass-router'));
});

function testAuditEntry(targetId: string): AdminActionEntry {
  return {
    action: 'kilo_pass.cancel_refund',
    target: { type: 'user', id: targetId },
    message: 'Cancelled Kilo Pass via bulk admin cancel',
  };
}

async function insertActiveKiloPass(kiloUserId: string, stripeSubscriptionId: string) {
  const now = new Date().toISOString();
  await db.insert(kilo_pass_subscriptions).values({
    kilo_user_id: kiloUserId,
    provider_subscription_id: stripeSubscriptionId,
    stripe_subscription_id: stripeSubscriptionId,
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    status: 'active',
    cancel_at_period_end: false,
    current_streak_months: 1,
    started_at: now,
    ended_at: null,
    next_yearly_issue_at: null,
  });
}

async function insertCanceledKiloPass(kiloUserId: string, stripeSubscriptionId: string) {
  const now = new Date().toISOString();
  await db.insert(kilo_pass_subscriptions).values({
    kilo_user_id: kiloUserId,
    provider_subscription_id: stripeSubscriptionId,
    stripe_subscription_id: stripeSubscriptionId,
    tier: KiloPassTier.Tier19,
    cadence: KiloPassCadence.Monthly,
    status: 'canceled',
    cancel_at_period_end: false,
    current_streak_months: 0,
    started_at: now,
    ended_at: now,
    next_yearly_issue_at: null,
  });
}

function setupHappyPathStripe(stripe: StripeMock, opts?: { refundAmount?: number }) {
  stripe.subscriptions.cancel.mockResolvedValue({});
  stripe.invoices.list.mockResolvedValue({
    data: [{ id: 'in_test_123' }],
  });
  stripe.invoicePayments.list.mockResolvedValue({
    data: [{ payment: { payment_intent: 'pi_test_abc' } }],
  });
  stripe.refunds.create.mockResolvedValue({
    amount: opts?.refundAmount ?? 1900,
  });
}

function setupNoInvoiceStripe(stripe: StripeMock) {
  stripe.subscriptions.cancel.mockResolvedValue({});
  stripe.invoices.list.mockResolvedValue({ data: [] });
}

async function refundAuditRows(outcome: 'success' | 'failure' = 'success') {
  const rows = await db
    .select()
    .from(admin_action_audit_logs)
    .where(eq(admin_action_audit_logs.action, 'kilo_pass.cancel_refund'));
  return rows.filter(row => row.outcome === outcome);
}

describe('admin.kiloPass.cancelAndRefundKiloPassBulk', () => {
  let adminUser: Awaited<ReturnType<typeof insertTestUser>>;

  beforeEach(async () => {
    await cleanupDbForTest();
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockReset();
    stripeMock.subscriptions.retrieve.mockReset();
    stripeMock.subscriptions.update.mockReset();
    stripeMock.subscriptionSchedules.release.mockReset();
    stripeMock.invoices.list.mockReset();
    stripeMock.invoicePayments.list.mockReset();
    stripeMock.refunds.create.mockReset();

    adminUser = await insertTestUser({
      google_user_email: 'bulk-admin@example.com',
      is_admin: true,
      is_super_admin: true,
    });
  });

  afterEach(async () => {
    await cleanupDbForTest();
  });

  it('refuses a platform admin who is not a superadmin', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const platformAdmin = await insertTestUser({
      google_user_email: 'bulk-platform-admin@example.com',
      is_admin: true,
    });
    const target = await insertTestUser({ google_user_email: 'bulk-refused@example.com' });
    await insertActiveKiloPass(target.id, 'sub_refused');

    const caller = await createSessionCallerForUser(platformAdmin.id);
    await expect(
      caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
        emails: ['bulk-refused@example.com'],
        reason: 'abuse',
      })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Superadmin access required',
    });

    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_refused'),
    });
    expect(subRow?.status).toBe('active');
    expect(await refundAuditRows()).toEqual([]);
  });

  it('records one audit entry per cancelled account and none for skipped accounts', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const refunded = await insertTestUser({
      google_user_email: 'bulk-audit-refunded@example.com',
    });
    await insertActiveKiloPass(refunded.id, 'sub_audit_refunded');
    await insertTestUser({ google_user_email: 'bulk-audit-no-sub@example.com' });

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-audit-refunded@example.com', 'bulk-audit-no-sub@example.com'],
      reason: 'chargeback',
    });
    expect(result.summary).toEqual({
      total: 2,
      cancelled: 1,
      skipped: 1,
      errored: 0,
      totalRefundedCents: 1900,
    });

    const audits = await refundAuditRows();
    expect(audits).toHaveLength(1);
    expect(audits[0]).toEqual(
      expect.objectContaining({
        actor_id: adminUser.id,
        target_type: 'user',
        target_id: refunded.id,
        message: 'Cancelled Kilo Pass and refunded the latest payment via bulk admin cancel',
        metadata: expect.objectContaining({
          status: 'cancelled_and_refunded',
          reason: 'chargeback',
          refundedAmountCents: 1900,
        }),
      })
    );
    // The audit table is browsable by every platform admin, so it must not
    // carry the customer email.
    expect(JSON.stringify(audits[0]?.metadata)).not.toContain('example.com');
  });

  it('batches audit inserts for multiple cancelled accounts instead of one per account', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const emails: string[] = [];
    for (let i = 0; i < 3; i++) {
      const email = `bulk-audit-batch-${i}@example.com`;
      const target = await insertTestUser({ google_user_email: email });
      await insertActiveKiloPass(target.id, `sub_audit_batch_${i}`);
      emails.push(email);
    }

    const insertSpy = jest.spyOn(db, 'insert');
    let auditInsertCount = 0;
    try {
      const caller = await createSessionCallerForUser(adminUser.id);
      const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
        emails,
        reason: 'chargeback',
      });
      expect(result.summary.cancelled).toBe(3);
    } finally {
      // Capture calls before mockRestore, which clears the spy's recorded calls.
      auditInsertCount = insertSpy.mock.calls.filter(
        ([table]) => table === admin_action_audit_logs
      ).length;
      insertSpy.mockRestore();
    }

    expect(auditInsertCount).toBe(1);
    expect(await refundAuditRows()).toHaveLength(3);
  });

  it('flushes buffered audit entries in bounded chunks and flushes the remainder', async () => {
    const entries = Array.from({ length: 5 }, (_, index) => testAuditEntry(`user-chunk-${index}`));
    const chunks: AdminActionEntry[][] = [];

    const result = await runWithBulkAudit({
      flushSize: 2,
      flushEntries: async chunk => {
        chunks.push(chunk);
      },
      run: async onEntry => {
        for (const entry of entries) {
          await onEntry(entry);
        }
        return 'ok';
      },
    });

    expect(result).toBe('ok');
    expect(chunks.map(chunk => chunk.length)).toEqual([2, 2, 1]);
    expect(chunks.flat()).toEqual(entries);
  });

  it('flushes buffered audit entries in finally when the batch throws', async () => {
    const entry = testAuditEntry('user-finally');
    const flushed: AdminActionEntry[][] = [];

    await expect(
      runWithBulkAudit({
        flushEntries: async chunk => {
          flushed.push(chunk);
        },
        run: async onEntry => {
          await onEntry(entry);
          throw new Error('batch failed');
        },
      })
    ).rejects.toThrow('batch failed');

    expect(flushed).toEqual([[entry]]);
  });

  it('does not strand entries from a concurrent worker that finishes after a sibling rejects', async () => {
    const first = testAuditEntry('user-first');
    const late = testAuditEntry('user-late');
    const flushed: AdminActionEntry[] = [];
    const gate = Promise.withResolvers<void>();
    let lateRecord: Promise<void> | undefined;

    await expect(
      runWithBulkAudit({
        flushEntries: async chunk => {
          flushed.push(...chunk);
        },
        run: async onEntry => {
          await onEntry(first);
          lateRecord = (async () => {
            await gate.promise;
            await onEntry(late);
          })();
          throw new Error('worker failed');
        },
      })
    ).rejects.toThrow('worker failed');

    expect(flushed).toEqual([first]);
    gate.resolve();
    await lateRecord;
    expect(flushed).toEqual([first, late]);
  });

  it('chunks bulk audit inserts once the buffer fills', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const count = 51;
    const emails: string[] = [];
    for (let i = 0; i < count; i++) {
      const email = `bulk-audit-chunk-${i}@example.com`;
      const target = await insertTestUser({ google_user_email: email });
      await insertActiveKiloPass(target.id, `sub_audit_chunk_${i}`);
      emails.push(email);
    }

    const insertSpy = jest.spyOn(db, 'insert');
    let auditInsertCount = 0;
    try {
      const caller = await createSessionCallerForUser(adminUser.id);
      const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
        emails,
        reason: 'chargeback',
        refundLatestPayment: false,
      });
      expect(result.summary.cancelled).toBe(count);
    } finally {
      auditInsertCount = insertSpy.mock.calls.filter(
        ([table]) => table === admin_action_audit_logs
      ).length;
      insertSpy.mockRestore();
    }

    expect(auditInsertCount).toBe(2);
    expect(await refundAuditRows()).toHaveLength(count);
  });

  it('groups one request under one batch id and redacts an address in the reason', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const first = await insertTestUser({
      google_user_email: 'bulk-batch-1@example.com',
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 0,
    });
    const second = await insertTestUser({ google_user_email: 'bulk-batch-2@example.com' });
    const third = await insertTestUser({ google_user_email: 'bulk-batch-3@example.com' });
    await insertActiveKiloPass(first.id, 'sub_batch_1');
    await insertActiveKiloPass(second.id, 'sub_batch_2');
    await insertActiveKiloPass(third.id, 'sub_batch_3');

    const caller = await createSessionCallerForUser(adminUser.id);
    const reason = 'chargeback reported by victim@example.com';
    await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-batch-1@example.com', 'bulk-batch-2@example.com'],
      reason,
    });
    await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-batch-3@example.com'],
      reason,
    });

    const audits = await refundAuditRows();
    expect(audits).toHaveLength(3);

    const batchIds = new Map(audits.map(row => [row.target_id, row.metadata?.batchId]));
    expect(batchIds.get(first.id)).toEqual(expect.any(String));
    expect(batchIds.get(second.id)).toBe(batchIds.get(first.id));
    expect(batchIds.get(third.id)).toEqual(expect.any(String));
    expect(batchIds.get(third.id)).not.toBe(batchIds.get(first.id));

    for (const row of audits) {
      expect(row.metadata).toEqual(
        expect.objectContaining({ reason: 'chargeback reported by [redacted-email]' })
      );
      expect(JSON.stringify(row.metadata)).not.toContain('example.com');
    }

    // The block reason and the admin note are read by admins too, so each target
    // carries the same replaced address.
    for (const target of [first, second, third]) {
      const blocked = await db.query.kilocode_users.findFirst({
        where: eq(kilocode_users.id, target.id),
        columns: { blocked_reason: true },
      });
      expect(blocked?.blocked_reason).toBe('chargeback reported by [redacted-email]');
      const notes = await db
        .select()
        .from(user_admin_notes)
        .where(eq(user_admin_notes.kilo_user_id, target.id));
      expect(notes).toHaveLength(1);
      expect(notes[0]?.note_content).toContain('Reason: chargeback reported by [redacted-email]');
      expect(notes[0]?.note_content).not.toContain('victim@example.com');
    }

    // The balance-zero transaction is part of the user ledger, so it carries the
    // same replaced address.
    const ledger = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.kilo_user_id, first.id));
    expect(ledger).toHaveLength(1);
    expect(ledger[0]?.description).toBe(
      'Balance zeroed by admin: chargeback reported by [redacted-email]'
    );
  });

  it('skips unknown emails without failing the batch', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({
      google_user_email: 'bulk-target-unknown-mix@example.com',
    });
    await insertActiveKiloPass(target.id, 'sub_unknown_mix');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-target-unknown-mix@example.com', 'does-not-exist@example.com'],
      reason: 'abuse',
    });

    expect(result.summary).toEqual({
      total: 2,
      cancelled: 1,
      skipped: 1,
      errored: 0,
      totalRefundedCents: 1900,
    });

    type Row = (typeof result.results)[number];
    const byEmail = new Map<string, Row>(result.results.map((r: Row) => [r.email, r]));
    expect(byEmail.get('bulk-target-unknown-mix@example.com')?.status).toBe(
      'cancelled_and_refunded'
    );
    expect(byEmail.get('does-not-exist@example.com')?.status).toBe('skipped_no_user');
    expect(byEmail.get('does-not-exist@example.com')?.userId).toBeNull();
  });

  it('skips users with no Kilo Pass subscription', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({ google_user_email: 'bulk-no-sub@example.com' });

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-no-sub@example.com'],
      reason: 'abuse',
    });

    expect(result.summary.skipped).toBe(1);
    expect(result.summary.cancelled).toBe(0);
    expect(result.results[0].status).toBe('skipped_no_subscription');
    expect(result.results[0].userId).toBe(target.id);
    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('skips users whose subscription is already canceled', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({
      google_user_email: 'bulk-already-canceled@example.com',
    });
    await insertCanceledKiloPass(target.id, 'sub_already_canceled');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-already-canceled@example.com'],
      reason: 'abuse',
    });

    expect(result.summary.skipped).toBe(1);
    expect(result.results[0].status).toBe('skipped_already_canceled');
    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('treats charge_already_refunded as a successful cancellation with no refund', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockResolvedValue({});
    stripeMock.invoices.list.mockResolvedValue({ data: [{ id: 'in_already_refunded' }] });
    stripeMock.invoicePayments.list.mockResolvedValue({
      data: [{ payment: { payment_intent: 'pi_already_refunded' } }],
    });
    const alreadyRefundedError = new stripeMock.errors.StripeInvalidRequestError({
      message: 'charge_already_refunded',
      type: 'invalid_request_error',
      code: 'charge_already_refunded',
    });
    stripeMock.refunds.create.mockRejectedValue(alreadyRefundedError);

    const target = await insertTestUser({
      google_user_email: 'bulk-already-refunded@example.com',
    });
    await insertActiveKiloPass(target.id, 'sub_already_refunded');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-already-refunded@example.com'],
      reason: 'chargeback',
    });

    expect(result.summary).toEqual({
      total: 1,
      cancelled: 1,
      skipped: 0,
      errored: 0,
      totalRefundedCents: 0,
    });
    expect(result.results[0].status).toBe('cancelled_and_refunded');
    expect(result.results[0].refundedAmountCents).toBeNull();

    const row = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_already_refunded'),
    });
    expect(row?.status).toBe('canceled');
  });

  it('cancels, refunds, blocks and notes end-to-end for a happy-path user', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({
      google_user_email: 'bulk-happy-path@example.com',
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 1_000_000,
    });
    await insertActiveKiloPass(target.id, 'sub_happy_path');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-happy-path@example.com'],
      reason: 'fraud-ring',
    });

    expect(result.summary).toEqual({
      total: 1,
      cancelled: 1,
      skipped: 0,
      errored: 0,
      totalRefundedCents: 1900,
    });

    const row = result.results[0];
    expect(row.status).toBe('cancelled_and_refunded');
    expect(row.refundedAmountCents).toBe(1900);
    expect(row.balanceResetAmountUsd).toBeCloseTo(4, 5);
    expect(row.alreadyBlocked).toBe(false);
    expect(row.blockOutcome).toBe('blocked');

    // Subscription updated
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_happy_path'),
    });
    expect(subRow?.status).toBe('canceled');
    expect(subRow?.current_streak_months).toBe(0);

    // User blocked
    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
    });
    expect(userRow?.blocked_reason).toBe('fraud-ring');
    expect(userRow?.blocked_by_kilo_user_id).toBe(adminUser.id);
    expect(userRow?.total_microdollars_acquired).toBe(1_000_000);

    // Balance-zero credit transaction inserted
    const txnRows = await db.query.credit_transactions.findMany({
      where: eq(credit_transactions.kilo_user_id, target.id),
    });
    expect(txnRows).toHaveLength(1);
    expect(txnRows[0].amount_microdollars).toBe(-4_000_000);
    expect(txnRows[0].credit_category).toBe('admin-cancel-refund-kilo-pass');

    // Admin note inserted with [bulk] suffix
    const noteRows = await db.query.user_admin_notes.findMany({
      where: eq(user_admin_notes.kilo_user_id, target.id),
    });
    expect(noteRows).toHaveLength(1);
    expect(noteRows[0].note_content).toContain('Reason: fraud-ring');
    expect(noteRows[0].note_content).toContain('Refunded: $19.00');
    expect(noteRows[0].note_content).toContain('Balance reset: $4.00 zeroed.');
    expect(noteRows[0].note_content).toContain('Account blocked.');
    expect(noteRows[0].note_content).toContain('[bulk]');
  });

  it('cancels and blocks without refunding when refundLatestPayment is false', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockResolvedValue({});

    const target = await insertTestUser({
      google_user_email: 'bulk-no-refund@example.com',
      total_microdollars_acquired: 5_000_000,
      microdollars_used: 1_000_000,
    });
    await insertActiveKiloPass(target.id, 'sub_no_refund');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-no-refund@example.com'],
      reason: 'policy',
      refundLatestPayment: false,
    });

    expect(result.summary).toEqual({
      total: 1,
      cancelled: 1,
      skipped: 0,
      errored: 0,
      totalRefundedCents: 0,
    });
    expect(result.results[0].status).toBe('cancelled');
    expect(result.results[0].refundedAmountCents).toBeNull();
    expect(stripeMock.subscriptions.cancel).toHaveBeenCalledWith('sub_no_refund');
    expect(stripeMock.invoices.list).not.toHaveBeenCalled();
    expect(await refundAuditRows()).toEqual([
      expect.objectContaining({
        target_id: target.id,
        message: 'Cancelled Kilo Pass without a Stripe refund via bulk admin cancel',
      }),
    ]);
    expect(stripeMock.invoicePayments.list).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();

    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_no_refund'),
    });
    expect(subRow?.status).toBe('canceled');

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
    });
    expect(userRow?.blocked_reason).toBe('policy');
    expect(userRow?.blocked_by_kilo_user_id).toBe(adminUser.id);

    const txnRows = await db.query.credit_transactions.findMany({
      where: eq(credit_transactions.kilo_user_id, target.id),
    });
    expect(txnRows).toHaveLength(1);
    expect(txnRows[0].credit_category).toBe('admin-cancel-kilo-pass-no-refund');

    const noteRows = await db.query.user_admin_notes.findMany({
      where: eq(user_admin_notes.kilo_user_id, target.id),
    });
    expect(noteRows).toHaveLength(1);
    expect(noteRows[0].note_content).toContain('Kilo Pass cancelled by admin.');
    expect(noteRows[0].note_content).toContain('Stripe refund skipped.');
    expect(noteRows[0].note_content).toContain('[bulk]');
  });

  it('handles no-invoice users as cancelled with null refund', async () => {
    const stripeMock = getStripeMock();
    setupNoInvoiceStripe(stripeMock);

    const target = await insertTestUser({ google_user_email: 'bulk-no-invoice@example.com' });
    await insertActiveKiloPass(target.id, 'sub_no_invoice');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-no-invoice@example.com'],
      reason: 'policy',
    });

    expect(result.summary.cancelled).toBe(1);
    expect(result.summary.totalRefundedCents).toBe(0);
    expect(result.results[0].refundedAmountCents).toBeNull();
    expect(await refundAuditRows()).toEqual([
      expect.objectContaining({
        target_id: target.id,
        message: 'Cancelled Kilo Pass with no refundable payment via bulk admin cancel',
      }),
    ]);
  });

  it('continues the batch when one user throws; committed users stay committed', async () => {
    const stripeMock = getStripeMock();
    // First user: succeeds. Second user: throws on stripe cancel. Third user: succeeds.
    stripeMock.subscriptions.cancel
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(new Error('Stripe boom for bulk-seq-2@example.com'))
      .mockResolvedValueOnce({});
    stripeMock.invoices.list.mockResolvedValue({ data: [{ id: 'in_x' }] });
    stripeMock.invoicePayments.list.mockResolvedValue({
      data: [{ payment: { payment_intent: 'pi_x' } }],
    });
    stripeMock.refunds.create.mockResolvedValue({ amount: 1900 });

    const u1 = await insertTestUser({ google_user_email: 'bulk-seq-1@example.com' });
    const u2 = await insertTestUser({ google_user_email: 'bulk-seq-2@example.com' });
    const u3 = await insertTestUser({ google_user_email: 'bulk-seq-3@example.com' });
    await insertActiveKiloPass(u1.id, 'sub_seq_1');
    await insertActiveKiloPass(u2.id, 'sub_seq_2');
    await insertActiveKiloPass(u3.id, 'sub_seq_3');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-seq-1@example.com', 'bulk-seq-2@example.com', 'bulk-seq-3@example.com'],
      reason: 'mixed-batch',
    });

    expect(result.summary).toEqual({
      total: 3,
      cancelled: 2,
      skipped: 0,
      errored: 1,
      totalRefundedCents: 3800,
    });

    type Row = (typeof result.results)[number];
    const byEmail = new Map<string, Row>(result.results.map((r: Row) => [r.email, r]));
    expect(byEmail.get('bulk-seq-1@example.com')?.status).toBe('cancelled_and_refunded');
    expect(byEmail.get('bulk-seq-2@example.com')?.status).toBe('error');
    expect(byEmail.get('bulk-seq-2@example.com')?.error).toContain('Stripe boom');
    expect(byEmail.get('bulk-seq-3@example.com')?.status).toBe('cancelled_and_refunded');

    // u1 and u3 are committed (blocked); u2 is NOT blocked (rolled back before tx)
    const u1Row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, u1.id),
    });
    const u2Row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, u2.id),
    });
    const u3Row = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, u3.id),
    });
    expect(u1Row?.blocked_reason).toBe('mixed-batch');
    expect(u2Row?.blocked_reason).toBeNull();
    expect(u3Row?.blocked_reason).toBe('mixed-batch');

    // Subscriptions for successful users are canceled; the failed user's sub is unchanged
    const sub1 = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_seq_1'),
    });
    const sub2 = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_seq_2'),
    });
    const sub3 = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_seq_3'),
    });
    expect(sub1?.status).toBe('canceled');
    expect(sub2?.status).toBe('active');
    expect(sub3?.status).toBe('canceled');

    // Every account the batch touched is attributed to the actor exactly once,
    // including the one whose Stripe call failed after it may have created a
    // refund, which is recorded as a failure with the error's code.
    const audits = await refundAuditRows();
    expect(audits.map(row => row.target_id).sort()).toEqual([u1.id, u3.id].sort());
    const { captureException } = jest.requireMock<typeof Sentry>('@sentry/nextjs');
    const [captured, hint] = jest.mocked(captureException).mock.calls.at(-1) ?? [];
    const report = `${String(captured)} ${JSON.stringify(hint)}`;
    expect(report).toContain('Stripe boom');
    expect(report).not.toContain('bulk-seq-2@example.com');
    expect(report).not.toContain(u2.id);
    const failures = await refundAuditRows('failure');
    expect(failures).toEqual([
      expect.objectContaining({
        target_id: u2.id,
        message: 'Kilo Pass cancel attempted with unknown outcome via bulk admin cancel',
        metadata: expect.objectContaining({ status: 'error', errorCode: 'Error' }),
      }),
    ]);
    expect(JSON.stringify(failures)).not.toContain('Stripe boom');
    expect([...audits, ...failures].every(row => row.actor_id === adminUser.id)).toBe(true);
  });

  it('deduplicates emails case-insensitively before iterating', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({ google_user_email: 'bulk-dedupe@example.com' });
    await insertActiveKiloPass(target.id, 'sub_dedupe');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-dedupe@example.com', 'BULK-DEDUPE@example.com', 'bulk-dedupe@example.com'],
      reason: 'dedupe',
    });

    expect(result.summary.total).toBe(1);
    expect(result.summary.cancelled).toBe(1);
    expect(stripeMock.subscriptions.cancel).toHaveBeenCalledTimes(1);
  });

  it('does not re-block users who were already blocked', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({
      google_user_email: 'bulk-already-blocked@example.com',
      blocked_reason: 'previous-block',
      blocked_at: new Date().toISOString(),
    });
    await insertActiveKiloPass(target.id, 'sub_already_blocked');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-already-blocked@example.com'],
      reason: 'new-reason',
    });

    expect(result.results[0].status).toBe('cancelled_and_refunded');
    expect(result.results[0].alreadyBlocked).toBe(true);
    expect(result.results[0].blockOutcome).toBe('already_blocked');

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
    });
    expect(userRow?.blocked_reason).toBe('previous-block');
  });

  it('reports a superadmin target as not blocked while still cancelling and refunding', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({
      google_user_email: 'bulk-superadmin-target@example.com',
      is_admin: true,
      is_super_admin: true,
    });
    await insertActiveKiloPass(target.id, 'sub_superadmin_target');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-superadmin-target@example.com'],
      reason: 'policy',
    });

    expect(result.results[0].status).toBe('cancelled_and_refunded');
    expect(result.results[0].alreadyBlocked).toBe(false);
    expect(result.results[0].blockOutcome).toBe('superadmin_not_blocked');

    const userRow = await db.query.kilocode_users.findFirst({
      where: eq(kilocode_users.id, target.id),
      columns: { blocked_reason: true, blocked_at: true },
    });
    expect(userRow).toEqual({ blocked_reason: null, blocked_at: null });
    const notes = await db
      .select()
      .from(user_admin_notes)
      .where(eq(user_admin_notes.kilo_user_id, target.id));
    expect(notes[0]?.note_content).toContain('Account is a superadmin and was not blocked.');
  });

  it('matches stored mixed-case emails case-insensitively', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const target = await insertTestUser({
      google_user_email: 'Bulk-MixedCase@Example.com',
    });
    await insertActiveKiloPass(target.id, 'sub_mixed_case');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['bulk-mixedcase@example.com'],
      reason: 'case-insensitive',
    });

    expect(result.summary.cancelled).toBe(1);
    expect(result.results[0].status).toBe('cancelled_and_refunded');
    expect(result.results[0].userId).toBe(target.id);
  });

  it('errors on ambiguous case-only duplicates without touching either account', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const u1 = await insertTestUser({ google_user_email: 'Ambiguous@example.com' });
    const u2 = await insertTestUser({ google_user_email: 'ambiguous@example.com' });
    await insertActiveKiloPass(u1.id, 'sub_ambig_1');
    await insertActiveKiloPass(u2.id, 'sub_ambig_2');

    const caller = await createSessionCallerForUser(adminUser.id);
    const result = await caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
      emails: ['ambiguous@example.com'],
      reason: 'ambiguity',
    });

    expect(result.summary).toEqual({
      total: 1,
      cancelled: 0,
      skipped: 0,
      errored: 1,
      totalRefundedCents: 0,
    });
    expect(result.results[0].status).toBe('error');
    expect(result.results[0].error).toContain('Multiple accounts match');

    // Neither subscription was canceled
    const sub1 = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_ambig_1'),
    });
    const sub2 = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_ambig_2'),
    });
    expect(sub1?.status).toBe('active');
    expect(sub2?.status).toBe('active');
    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
  });

  it('rejects a reason longer than the bounded length', async () => {
    const stripeMock = getStripeMock();

    const caller = await createSessionCallerForUser(adminUser.id);
    await expect(
      caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
        emails: ['bulk-length-bound@example.com'],
        reason: 'x'.repeat(501),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripeMock.invoices.list).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    expect(await refundAuditRows()).toEqual([]);
  });

  it('rejects a reserved account-deletion reason before calling Stripe', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);
    const target = await insertTestUser({ google_user_email: 'bulk-reserved@example.com' });
    await insertActiveKiloPass(target.id, 'sub_reserved_bulk');

    const caller = await createSessionCallerForUser(adminUser.id);
    await expect(
      caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
        emails: ['bulk-reserved@example.com'],
        reason: createSoftDeletedBlockedReason(new Date()),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(stripeMock.subscriptions.cancel).not.toHaveBeenCalled();
    expect(stripeMock.invoices.list).not.toHaveBeenCalled();
    expect(stripeMock.refunds.create).not.toHaveBeenCalled();
    expect(await refundAuditRows()).toEqual([]);
    const subRow = await db.query.kilo_pass_subscriptions.findFirst({
      where: eq(kilo_pass_subscriptions.stripe_subscription_id, 'sub_reserved_bulk'),
    });
    expect(subRow?.status).toBe('active');
  });

  it('preloads users, subscription states and scheduled changes in at most three queries', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);

    const emails: string[] = [];
    for (let i = 0; i < 5; i++) {
      const email = `bulk-query-count-${i}@example.com`;
      const user = await insertTestUser({ google_user_email: email });
      await insertActiveKiloPass(user.id, `sub_query_count_${i}`);
      emails.push(email);
    }

    const selectSpy = jest.spyOn(db, 'select');
    try {
      const result = await runBulkCancelAndRefundKiloPass({
        emails,
        reason: 'batch-query-count',
        adminKiloUserId: adminUser.id,
        stripe: stripeMock as unknown as Parameters<
          typeof runBulkCancelAndRefundKiloPass
        >[0]['stripe'],
        refundLatestPayment: false,
      });

      expect(result.summary).toEqual({
        total: 5,
        cancelled: 5,
        skipped: 0,
        errored: 0,
        totalRefundedCents: 0,
      });
      // One batched user lookup, one batched state lookup (which builds its
      // main query and its lateral store-purchase subquery), and one batched
      // scheduled-change lookup — not O(N) per-email reads.
      expect(selectSpy).toHaveBeenCalledTimes(4);
    } finally {
      selectSpy.mockRestore();
    }
  });

  it('bounds concurrent Stripe cancellations to the configured limit', async () => {
    const stripeMock = getStripeMock();
    const gate = Promise.withResolvers<void>();
    let active = 0;
    let maxActive = 0;
    stripeMock.subscriptions.cancel.mockImplementation(async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await gate.promise;
      } finally {
        active -= 1;
      }
      return {};
    });

    const emails: string[] = [];
    for (let i = 0; i < 7; i++) {
      const email = `bulk-concurrency-${i}@example.com`;
      const user = await insertTestUser({ google_user_email: email });
      await insertActiveKiloPass(user.id, `sub_concurrency_${i}`);
      emails.push(email);
    }

    const runPromise = runBulkCancelAndRefundKiloPass({
      emails,
      reason: 'bounded-concurrency',
      adminKiloUserId: adminUser.id,
      stripe: stripeMock as unknown as Parameters<
        typeof runBulkCancelAndRefundKiloPass
      >[0]['stripe'],
      refundLatestPayment: false,
      concurrency: 3,
    });

    let result: Awaited<ReturnType<typeof runBulkCancelAndRefundKiloPass>> | undefined;
    try {
      for (let attempt = 0; attempt < 500 && active === 0; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 5));
      }
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(maxActive).toBe(3);
      gate.resolve();
      result = await runPromise;
    } finally {
      gate.resolve();
      await runPromise;
    }

    expect(result?.summary.cancelled).toBe(7);
    expect(maxActive).toBe(3);
  });

  it('stops claiming accounts when superadmin authorization is revoked mid-batch', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);
    const emails: string[] = [];
    for (let i = 0; i < 8; i++) {
      const email = `bulk-revoke-helper-${i}@example.com`;
      const target = await insertTestUser({ google_user_email: email });
      await insertActiveKiloPass(target.id, `sub_revoke_helper_${i}`);
      emails.push(email);
    }
    let revoked = false;
    stripeMock.subscriptions.cancel.mockImplementation(async () => {
      if (!revoked) {
        revoked = true;
        await db
          .update(kilocode_users)
          .set({ is_super_admin: false })
          .where(eq(kilocode_users.id, adminUser.id));
      }
      return {};
    });

    await expect(
      runBulkCancelAndRefundKiloPass({
        emails,
        reason: 'revoked-mid-batch',
        adminKiloUserId: adminUser.id,
        stripe: stripeMock as unknown as Parameters<
          typeof runBulkCancelAndRefundKiloPass
        >[0]['stripe'],
        refundLatestPayment: false,
        concurrency: 1,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Superadmin access required' });

    const cancelCalls = stripeMock.subscriptions.cancel.mock.calls.length;
    expect(cancelCalls).toBe(1);
    const subscriptions = await db.select().from(kilo_pass_subscriptions);
    expect(subscriptions.filter(row => row.status === 'active')).toHaveLength(emails.length - 1);
  });

  it('stops starting accounts and flushes audits when the superadmin web session is revoked mid-batch', async () => {
    const stripeMock = getStripeMock();
    setupHappyPathStripe(stripeMock);
    await db
      .update(kilocode_users)
      .set({ web_session_pepper: 'current-session-pepper' })
      .where(eq(kilocode_users.id, adminUser.id));
    const emails: string[] = [];
    for (let i = 0; i < 8; i++) {
      const email = `bulk-revoke-router-${i}@example.com`;
      const target = await insertTestUser({ google_user_email: email });
      await insertActiveKiloPass(target.id, `sub_revoke_router_${i}`);
      emails.push(email);
    }
    let revoked = false;
    stripeMock.subscriptions.cancel.mockImplementation(async () => {
      if (!revoked) {
        revoked = true;
        await db
          .update(kilocode_users)
          .set({ web_session_pepper: 'rotated-session-pepper' })
          .where(eq(kilocode_users.id, adminUser.id));
      }
      return {};
    });

    const caller = await createSessionCallerForUser(adminUser.id, {
      webSessionPepper: 'current-session-pepper',
    });
    await expect(
      caller.admin.kiloPass.cancelAndRefundKiloPassBulk({
        emails,
        reason: 'revoked-session-mid-batch',
        refundLatestPayment: false,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Superadmin access required' });

    const cancelCalls = stripeMock.subscriptions.cancel.mock.calls.length;
    expect(cancelCalls).toBeGreaterThan(0);
    expect(cancelCalls).toBeLessThan(emails.length);
    expect(await refundAuditRows()).toHaveLength(cancelCalls);
    const subscriptions = await db.select().from(kilo_pass_subscriptions);
    expect(subscriptions.filter(row => row.status === 'active')).toHaveLength(
      emails.length - cancelCalls
    );
  });

  it('preserves input order in results when active cancellations finish out of order', async () => {
    const stripeMock = getStripeMock();
    stripeMock.subscriptions.cancel.mockImplementation(async (subscriptionId: string) => {
      if (subscriptionId === 'sub_order_first') {
        await new Promise(resolve => setTimeout(resolve, 30));
      }
      return {};
    });

    const first = await insertTestUser({ google_user_email: 'bulk-order-1@example.com' });
    const second = await insertTestUser({ google_user_email: 'bulk-order-2@example.com' });
    await insertActiveKiloPass(first.id, 'sub_order_first');
    await insertActiveKiloPass(second.id, 'sub_order_second');

    const result = await runBulkCancelAndRefundKiloPass({
      emails: ['bulk-order-1@example.com', 'bulk-order-2@example.com'],
      reason: 'order-check',
      adminKiloUserId: adminUser.id,
      stripe: stripeMock as unknown as Parameters<
        typeof runBulkCancelAndRefundKiloPass
      >[0]['stripe'],
      refundLatestPayment: false,
      concurrency: 5,
    });

    expect(result.results.map(row => row.email)).toEqual([
      'bulk-order-1@example.com',
      'bulk-order-2@example.com',
    ]);
    expect(result.results.map(row => row.status)).toEqual(['cancelled', 'cancelled']);
  });
});
