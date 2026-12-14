import { describe, expect, jest, test } from '@jest/globals';

import {
  KiloPassAuditLogAction,
  KiloPassAuditLogResult,
  KiloPassScheduledChangeStatus,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import {
  releaseScheduledChangeForSubscription,
  type StripeSubscriptionSchedulesClient,
} from './scheduled-change-release';

type DbOrTx = Parameters<typeof releaseScheduledChangeForSubscription>[0]['dbOrTx'];

type ScheduledChangeRow = {
  id: string;
  kilo_user_id: string;
  stripe_schedule_id: string;
  stripe_subscription_id: string;
  status: KiloPassScheduledChangeStatus;
};

const RELEASED_ERROR = new Error(
  "You cannot release a subscription schedule that is currently in the 'released' status."
);

function fakeDb(row: ScheduledChangeRow | null) {
  const findFirst = jest.fn(async () => row);
  const update = jest.fn(() => {
    throw new Error('update must not be called in this branch');
  });
  // Real appendKiloPassAuditLog does db.insert(table).values(row); capture the row.
  const insertValues = jest.fn(async (_row: unknown) => undefined);
  const insert = jest.fn(() => ({ values: insertValues }));
  const dbOrTx = {
    query: { kilo_pass_scheduled_changes: { findFirst } },
    update,
    insert,
  } as unknown as DbOrTx;
  return { dbOrTx, findFirst, update, insert, insertValues };
}

function fakeStripe(
  retrieve: StripeSubscriptionSchedulesClient['subscriptionSchedules']['retrieve']
) {
  const release = jest.fn(async (_scheduleId: string): Promise<unknown> => {
    throw RELEASED_ERROR;
  });
  const stripe: StripeSubscriptionSchedulesClient = {
    subscriptionSchedules: retrieve ? { release, retrieve } : { release },
  };
  return { stripe, release };
}

describe('releaseScheduledChangeForSubscription early branches', () => {
  test('missing row: already-released Stripe schedule resolves idempotently and audits', async () => {
    const { dbOrTx, insertValues } = fakeDb(null);
    const retrieve = jest.fn(async (_scheduleId: string) => ({ status: 'released' }));
    const { stripe, release } = fakeStripe(retrieve);

    await releaseScheduledChangeForSubscription({
      dbOrTx,
      stripe,
      stripeSubscriptionId: 'sub_1',
      stripeScheduleIdIfMissingRow: 'sched_missing',
      kiloUserIdIfMissingRow: 'user_1',
      reason: 'cancel_scheduled_change',
    });

    expect(release).toHaveBeenCalledWith('sched_missing');
    expect(retrieve).toHaveBeenCalledWith('sched_missing');
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: 'user_1',
        stripe_subscription_id: 'sub_1',
        payload_json: expect.objectContaining({
          note: 'released_without_db_row_already_terminal',
          scheduleId: 'sched_missing',
          scheduleStatus: KiloPassScheduledChangeStatus.Released,
        }),
      })
    );
  });

  test('schedule id mismatch: already-terminal Stripe schedule resolves without touching the active row', async () => {
    const row: ScheduledChangeRow = {
      id: 'change_1',
      kilo_user_id: 'user_1',
      stripe_schedule_id: 'sched_active',
      stripe_subscription_id: 'sub_1',
      status: KiloPassScheduledChangeStatus.Active,
    };
    const { dbOrTx, update, insertValues } = fakeDb(row);
    const retrieve = jest.fn(async (_scheduleId: string) => ({ status: 'canceled' }));
    const { stripe, release } = fakeStripe(retrieve);

    await releaseScheduledChangeForSubscription({
      dbOrTx,
      stripe,
      stripeSubscriptionId: 'sub_1',
      stripeScheduleIdIfMissingRow: 'sched_orphan',
      kiloUserIdIfMissingRow: 'user_1',
      reason: 'cancel_subscription',
    });

    expect(release).toHaveBeenCalledTimes(1);
    expect(release).toHaveBeenCalledWith('sched_orphan');
    expect(release).not.toHaveBeenCalledWith('sched_active');
    expect(update).not.toHaveBeenCalled();
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: 'user_1',
        stripe_subscription_id: 'sub_1',
        payload_json: expect.objectContaining({
          note: 'released_schedule_id_mismatch_already_terminal',
          scheduleId: 'sched_orphan',
          scheduleStatus: KiloPassScheduledChangeStatus.Canceled,
          activeScheduledChangeId: 'change_1',
          activeScheduleId: 'sched_active',
        }),
      })
    );
  });

  test('missing row: non-terminal Stripe schedule rethrows the original release error', async () => {
    const { dbOrTx, insertValues } = fakeDb(null);
    const retrieve = jest.fn(async (_scheduleId: string) => ({ status: 'active' }));
    const { stripe } = fakeStripe(retrieve);

    await expect(
      releaseScheduledChangeForSubscription({
        dbOrTx,
        stripe,
        stripeSubscriptionId: 'sub_1',
        stripeScheduleIdIfMissingRow: 'sched_missing',
        reason: 'cancel_scheduled_change',
      })
    ).rejects.toBe(RELEASED_ERROR);
    expect(insertValues).not.toHaveBeenCalled();
  });

  test('missing row: retrieve failure rethrows the original release error', async () => {
    const { dbOrTx, insertValues } = fakeDb(null);
    const retrieve = jest.fn(async (_scheduleId: string): Promise<{ status: string }> => {
      throw new Error('stripe retrieve failed');
    });
    const { stripe } = fakeStripe(retrieve);

    await expect(
      releaseScheduledChangeForSubscription({
        dbOrTx,
        stripe,
        stripeSubscriptionId: 'sub_1',
        stripeScheduleIdIfMissingRow: 'sched_missing',
        reason: 'cancel_scheduled_change',
      })
    ).rejects.toBe(RELEASED_ERROR);
    expect(insertValues).not.toHaveBeenCalled();
  });

  test('missing row: successful release keeps the released_without_db_row audit note', async () => {
    const { dbOrTx, insertValues } = fakeDb(null);
    const release = jest.fn(async (_scheduleId: string) => ({}));
    const stripe: StripeSubscriptionSchedulesClient = { subscriptionSchedules: { release } };

    await releaseScheduledChangeForSubscription({
      dbOrTx,
      stripe,
      stripeSubscriptionId: 'sub_1',
      stripeScheduleIdIfMissingRow: 'sched_missing',
      reason: 'cancel_scheduled_change',
    });

    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        payload_json: expect.objectContaining({
          note: 'released_without_db_row',
          scheduleId: 'sched_missing',
          scheduleStatus: null,
        }),
      })
    );
  });
});
