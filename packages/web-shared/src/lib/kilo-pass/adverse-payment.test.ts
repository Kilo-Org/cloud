import { afterEach, describe, expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { kilo_pass_audit_log } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getStripeAdversePaymentForInvoice } from '@kilocode/web-shared/lib/kilo-pass/adverse-payment';
import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
} from '@kilocode/web-shared/lib/kilo-pass/enums';

describe('getStripeAdversePaymentForInvoice', () => {
  const invoiceId = `in_adverse_${crypto.randomUUID()}`;

  afterEach(async () => {
    await db
      .delete(kilo_pass_audit_log)
      .where(eq(kilo_pass_audit_log.stripe_invoice_id, invoiceId));
  });

  test.each([
    { label: 'a legacy row without fullyRefunded', refund: {}, reversed: true },
    { label: 'a full refund', refund: { fullyRefunded: true }, reversed: true },
    { label: 'a partial refund', refund: { fullyRefunded: false }, reversed: false },
  ])('reports reversed=$reversed for $label', async ({ refund, reversed }) => {
    await db.insert(kilo_pass_audit_log).values({
      action: KiloPassAuditLogAction.StripeWebhookReceived,
      result: KiloPassAuditLogResult.Success,
      stripe_invoice_id: invoiceId,
      payload_json: { type: 'charge.refunded', adverseEvent: 'refund', ...refund },
    });

    await expect(getStripeAdversePaymentForInvoice(db, { invoiceId })).resolves.toEqual({
      event: 'refund',
      reversed,
    });
  });
});
