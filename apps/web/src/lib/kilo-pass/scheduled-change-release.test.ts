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

type UpdateChain = {
  set: (values: unknown) => UpdateChain;
  where: (condition: unknown) => UpdateChain;
  returning: () => Promise<{ id: string }[]>;
};

function fakeDb(row: ScheduledChangeRow | null, options?: { claimed?: boolean }) {
  const claimed = options?.claimed ?? row !== null;
  const findFirst = jest.fn(async () => row);
  const chain: UpdateChain = {
    set: () => chain,
    where: () => chain,
    returning: async () => (claimed && row ? [{ id: row.id }] : []),
  };
  const update = jest.fn(() => chain);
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

// Marker standing in for the Stripe SDK's prototype `_makeRequest`: the real
// retrieve is a prototype method that reads `this._makeRequest`, so calling it
// detached (this === undefined) must fail the same way.
const FAKE_MAKE_REQUEST = () => undefined;

function fakeStripe(retrieveBehavior?: { status: string } | Error) {
  const release = jest.fn(async (_scheduleId: string): Promise<unknown> => {
    throw RELEASED_ERROR;
  });
  const retrieve = jest.fn(function (
    this: { _makeRequest?: unknown } | undefined,
    _scheduleId: string
  ) {
    if (this?._makeRequest !== FAKE_MAKE_REQUEST) {
      throw new TypeError("Cannot read properties of undefined (reading '_makeRequest')");
    }
    if (retrieveBehavior instanceof Error) throw retrieveBehavior;
    return Promise.resolve(retrieveBehavior as { status: string });
  });
  const subscriptionSchedules = {
    _makeRequest: FAKE_MAKE_REQUEST,
    release,
    ...(retrieveBehavior === undefined ? {} : { retrieve }),
  };
  const stripe = { subscriptionSchedules } as unknown as StripeSubscriptionSchedulesClient;
  return { stripe, release, retrieve };
}

describe('releaseScheduledChangeForSubscription early branches', () => {
  test('missing row: already-released Stripe schedule resolves idempotently and audits', async () => {
    const { dbOrTx, insertValues } = fakeDb(null);
    const { stripe, release, retrieve } = fakeStripe({ status: 'released' });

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
    const { stripe, release } = fakeStripe({ status: 'canceled' });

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
    const { stripe } = fakeStripe({ status: 'active' });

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
    const { stripe } = fakeStripe(new Error('stripe retrieve failed'));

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

describe('releaseScheduledChangeForSubscription main row branch', () => {
  const row: ScheduledChangeRow = {
    id: 'change_1',
    kilo_user_id: 'user_1',
    stripe_schedule_id: 'sched_main',
    stripe_subscription_id: 'sub_1',
    status: KiloPassScheduledChangeStatus.NotStarted,
  };

  test('release throws already-released: bound retrieve confirms terminal and resolves', async () => {
    const { dbOrTx, update, insertValues } = fakeDb(row);
    const { stripe, release, retrieve } = fakeStripe({ status: 'released' });

    await releaseScheduledChangeForSubscription({
      dbOrTx,
      stripe,
      stripeSubscriptionId: 'sub_1',
      reason: 'cancel_scheduled_change',
    });

    expect(release).toHaveBeenCalledWith('sched_main');
    expect(retrieve).toHaveBeenCalledWith('sched_main');
    // Claim update plus the terminal-status update.
    expect(update).toHaveBeenCalledTimes(2);
    expect(insertValues).toHaveBeenCalledTimes(1);
    expect(insertValues).toHaveBeenCalledWith(
      expect.objectContaining({
        action: KiloPassAuditLogAction.StripeWebhookReceived,
        result: KiloPassAuditLogResult.Success,
        kilo_user_id: 'user_1',
        payload_json: expect.objectContaining({
          note: 'release_failed_but_provider_terminal',
          scheduledChangeId: 'change_1',
          scheduleId: 'sched_main',
          scheduleStatus: KiloPassScheduledChangeStatus.Released,
        }),
      })
    );
  });

  test('claimedRows empty: bound retrieve returning terminal resolves without releasing', async () => {
    const { dbOrTx, insertValues } = fakeDb(row, { claimed: false });
    const { stripe, release, retrieve } = fakeStripe({ status: 'released' });

    await releaseScheduledChangeForSubscription({
      dbOrTx,
      stripe,
      stripeSubscriptionId: 'sub_1',
      reason: 'cancel_scheduled_change',
    });

    expect(release).not.toHaveBeenCalled();
    expect(retrieve).toHaveBeenCalledWith('sched_main');
    expect(insertValues).not.toHaveBeenCalled();
  });
});
