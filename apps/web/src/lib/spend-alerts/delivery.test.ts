import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { InternalDispatchSpendAlertRequest } from '@kilocode/notifications/schemas';
import { eq, inArray } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, spend_alert_deliveries } from '@kilocode/db/schema';
import { removeUserFromOrganization } from '@/lib/organizations/organization-member-removal';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  drainPendingSpendAlertDeliveries,
  pruneTerminalSpendAlertDeliveries,
  type SpendAlertDeliveryDeps,
} from './delivery';
import { organizationScopeKey } from './settings';

type EmailInput = Parameters<SpendAlertDeliveryDeps['sendEmail']>[0];
type PushInput = Parameters<SpendAlertDeliveryDeps['dispatchPush']>[0];

const OWNER_USER_ID = 'owner-spend-alerts-s5';
const PERSONAL_SCOPE_KEY = `user:${OWNER_USER_ID}`;
const DELIVERY_PAYLOAD = {
  valueMicrodollars: 5_000_000,
  thresholdMicrodollars: 5_000_000,
  windowHours: 24,
  multiplierBasisPoints: null,
  baselineHourlyMicrodollars: null,
};

const createdDeliveryIds: string[] = [];
const createdOrganizationIds: string[] = [];

/**
 * A due pending row. Other suites share this table, so each test asserts on
 * its own rows and its own scope rather than on the drain's global totals.
 */
async function insertDelivery(
  overrides: Partial<typeof spend_alert_deliveries.$inferInsert> = {}
): Promise<string> {
  const [row] = await db
    .insert(spend_alert_deliveries)
    .values({
      dedupe_key: `s5-test:${crypto.randomUUID()}`,
      scope_key: PERSONAL_SCOPE_KEY,
      kind: 'threshold',
      channel: 'email',
      fired_at: new Date().toISOString(),
      recipients: { userIds: [], emails: ['owner@example.com'] },
      payload: DELIVERY_PAYLOAD,
      status: 'pending',
      attempt_count: 0,
      next_attempt_at: new Date(Date.now() - 60_000).toISOString(),
      ...overrides,
    })
    .returning({ id: spend_alert_deliveries.id });
  createdDeliveryIds.push(row.id);
  return row.id;
}

async function readDelivery(id: string) {
  const [row] = await db
    .select()
    .from(spend_alert_deliveries)
    .where(eq(spend_alert_deliveries.id, id));
  return row;
}

function recordingDeps(overrides: Partial<SpendAlertDeliveryDeps> = {}): {
  deps: SpendAlertDeliveryDeps;
  emails: EmailInput[];
  pushes: PushInput[];
} {
  const emails: EmailInput[] = [];
  const pushes: PushInput[] = [];
  const deps: SpendAlertDeliveryDeps = {
    sendEmail: async input => {
      emails.push(input);
      return { delivered: input.to, retryable: [], undeliverable: [] };
    },
    dispatchPush: async input => {
      pushes.push(input);
      return true;
    },
    ...overrides,
  };
  return { deps, emails, pushes };
}

/** A database whose `execute` rejects whenever the statement contains `fragment`. */
function databaseFailingOn(fragment: string): typeof db {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return (query: unknown, ...args: unknown[]) => {
          if (sqlText(query).includes(fragment)) {
            return Promise.reject(new Error('database unavailable'));
          }
          const execute = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
          return Reflect.apply(execute, target, [query, ...args]);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as typeof db;
}

/** A database whose `execute` rejects the first `times` statements containing `fragment`. */
function databaseFailingOnFirst(fragment: string, times: number): typeof db {
  let remaining = times;
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return (query: unknown, ...args: unknown[]) => {
          if (remaining > 0 && sqlText(query).includes(fragment)) {
            remaining -= 1;
            return Promise.reject(new Error('database unavailable'));
          }
          const execute = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
          return Reflect.apply(execute, target, [query, ...args]);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as typeof db;
}

/** A database that records the SQL text of every statement it executes. */
function databaseRecordingQueries(queries: string[]): typeof db {
  return new Proxy(db, {
    get(target, prop, receiver) {
      if (prop === 'execute') {
        return (query: unknown, ...args: unknown[]) => {
          queries.push(sqlText(query));
          const execute = Reflect.get(target, prop, receiver) as (...a: unknown[]) => unknown;
          return Reflect.apply(execute, target, [query, ...args]);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(target)
        : value;
    },
  }) as typeof db;
}

function sqlText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map(sqlText).join('');
  if (value && typeof value === 'object') {
    const record = value as { queryChunks?: unknown; value?: unknown; text?: unknown };
    if (record.queryChunks) return sqlText(record.queryChunks);
    if (typeof record.text === 'string') return record.text;
    if (record.value) return sqlText(record.value);
  }
  return '';
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

/** Races a signal against a deadlock-escape deadline, clearing the timer on settle. */
async function signalBeforeDeadline(signal: Promise<void>, deadlineMs = 5000): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      signal.then(() => true),
      new Promise<false>(resolve => {
        timer = setTimeout(() => resolve(false), deadlineMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

afterEach(async () => {
  if (createdDeliveryIds.length > 0) {
    await db
      .delete(spend_alert_deliveries)
      .where(inArray(spend_alert_deliveries.id, createdDeliveryIds));
    createdDeliveryIds.length = 0;
  }
  if (createdOrganizationIds.length > 0) {
    // This cleanup cannot live in an `afterAll`: the jest worker teardown closes
    // the database pool in its own `afterAll`, which runs first.
    await db.delete(organizations).where(inArray(organizations.id, createdOrganizationIds));
    createdOrganizationIds.length = 0;
  }
});

describe('drainPendingSpendAlertDeliveries', () => {
  it('sends an email and a push and marks both rows sent with one attempt', async () => {
    const emailId = await insertDelivery({ channel: 'email' });
    const pushId = await insertDelivery({
      channel: 'push',
      dedupe_key: 's5-push-episode-1',
      recipients: { userIds: [OWNER_USER_ID], emails: [] },
    });
    const { deps, emails, pushes } = recordingDeps();

    await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    const emailed = emails.filter(input => input.scopeId === OWNER_USER_ID);
    expect(emailed).toHaveLength(1);
    expect(emailed[0]).toMatchObject({
      to: ['owner@example.com'],
      scopeType: 'personal',
      scopeId: OWNER_USER_ID,
      scopeName: 'Your account',
      kindLabel: 'Spend threshold',
      amountUsd: 5,
      thresholdUsd: 5,
    });

    const pushed = pushes.filter(input => input.recipientUserIds.includes(OWNER_USER_ID));
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toEqual({
      recipientUserIds: [OWNER_USER_ID],
      scope: 'personal',
      alertKind: 'threshold',
      scopeName: 'Your account',
      amountUsd: 5,
      thresholdUsd: 5,
      // The outbox row's own key carries the firing episode to the push
      // idempotency key, so a later crossing is not collapsed into this one.
      dedupeKey: 's5-push-episode-1',
    } satisfies Omit<InternalDispatchSpendAlertRequest, 'kind'>);

    for (const id of [emailId, pushId]) {
      const row = await readDelivery(id);
      expect(row?.status).toBe('sent');
      expect(row?.attempt_count).toBe(1);
      expect(row?.last_error_redacted).toBeNull();
    }
  });

  it('keeps a transport failure pending with a later next_attempt_at and an incremented count', async () => {
    const id = await insertDelivery({ channel: 'email' });
    const before = await readDelivery(id);
    const { deps } = recordingDeps({
      sendEmail: async () => {
        throw new Error('mailgun transport failed');
      },
    });

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'email',
      error: 'spend_alert_email_delivery_failed',
    });

    const after = await readDelivery(id);
    expect(after?.status).toBe('pending');
    expect(after?.attempt_count).toBe(1);
    expect(new Date(String(after?.next_attempt_at)).getTime()).toBeGreaterThan(
      new Date(String(before?.next_attempt_at)).getTime()
    );
    expect(after?.last_error_redacted).toBe('spend_alert_email_delivery_failed');
  });

  it('retries only the recipients a partial transport failure did not reach', async () => {
    const id = await insertDelivery({
      channel: 'email',
      recipients: { userIds: [], emails: ['a@example.com', 'b@example.com'] },
    });
    const { deps } = recordingDeps({
      sendEmail: async () => ({
        delivered: ['a@example.com'],
        retryable: ['b@example.com'],
        undeliverable: [],
      }),
    });

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    expect(summary.delivered).toBe(0);
    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'email',
      error: 'spend_alert_email_delivery_failed',
    });

    // The row is retried, but no longer names the recipient who already got the
    // alert, so the retry cannot email them a second time.
    const after = await readDelivery(id);
    expect(after?.status).toBe('pending');
    expect(after?.last_error_redacted).toBe('spend_alert_email_delivery_failed');
    expect(after?.recipients).toEqual({ userIds: [], emails: ['b@example.com'] });
  });

  it('does not requeue a row with recipients it already reached when the narrowing write fails', async () => {
    const id = await insertDelivery({
      channel: 'email',
      recipients: { userIds: [], emails: ['a@example.com', 'b@example.com'] },
    });
    const sends: EmailInput[] = [];
    const { deps } = recordingDeps({
      sendEmail: async input => {
        sends.push(input);
        return { delivered: ['a@example.com'], retryable: ['b@example.com'], undeliverable: [] };
      },
    });
    // The write that narrows the row to the recipients the attempt did not reach
    // fails; a@example.com already received the alert.
    const flakyDb = databaseFailingOn('jsonb_set');

    const summary = await drainPendingSpendAlertDeliveries(flakyDb, deps, { limit: 10 });

    expect(summary.delivered).toBe(0);
    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'email',
      error: 'spend_alert_email_delivery_failed',
    });

    // The row must not stay pending with the full recipient list: a later drain
    // would email a@example.com the same alert a second time.
    const after = await readDelivery(id);
    expect(after?.status).toBe('failed');
    expect(after?.last_error_redacted).toBe('spend_alert_delivery_narrow_failed');

    await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });
    expect(sends.filter(input => input.scopeId === OWNER_USER_ID)).toHaveLength(1);
  });

  it('retries the narrowing write so a transient failure still narrows the retry', async () => {
    const id = await insertDelivery({
      channel: 'email',
      recipients: { userIds: [], emails: ['a@example.com', 'b@example.com'] },
    });
    const sends: EmailInput[] = [];
    const { deps } = recordingDeps({
      sendEmail: async input => {
        sends.push(input);
        return { delivered: ['a@example.com'], retryable: ['b@example.com'], undeliverable: [] };
      },
    });
    // The narrowing+reschedule write fails once, then succeeds.
    const flakyDb = databaseFailingOnFirst('jsonb_set', 1);

    await drainPendingSpendAlertDeliveries(flakyDb, deps, { limit: 10 });

    const after = await readDelivery(id);
    expect(after?.status).toBe('pending');
    expect(after?.recipients).toEqual({ userIds: [], emails: ['b@example.com'] });
    expect(sends.filter(input => input.scopeId === OWNER_USER_ID)).toHaveLength(1);
  });

  it('does not retry a permanently rejected recipient', async () => {
    const id = await insertDelivery({ channel: 'email' });
    const { deps } = recordingDeps({
      sendEmail: async () => ({
        delivered: [],
        retryable: [],
        undeliverable: ['owner@example.com'],
      }),
    });

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    expect(summary.delivered).toBe(0);
    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'email',
      error: 'spend_alert_email_undeliverable',
    });

    // A rejection that can never succeed must leave the retry queue, not spin.
    const after = await readDelivery(id);
    expect(after?.status).toBe('failed');
    expect(after?.last_error_redacted).toBe('spend_alert_email_undeliverable');
  });

  it('reschedules a push the worker refused', async () => {
    const id = await insertDelivery({
      channel: 'push',
      recipients: { userIds: [OWNER_USER_ID], emails: [] },
    });
    const { deps } = recordingDeps({
      dispatchPush: async () => false,
    });

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    expect(summary.delivered).toBe(0);
    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'push',
      error: 'spend_alert_push_delivery_failed',
    });
    expect((await readDelivery(id))?.status).toBe('pending');
  });

  it('marks a retryable failure terminal at the attempt cap instead of requeuing forever', async () => {
    const belowCapId = await insertDelivery({ channel: 'email', attempt_count: 10 });
    const atCapId = await insertDelivery({ channel: 'email', attempt_count: 11 });
    const { deps } = recordingDeps({
      sendEmail: async () => {
        throw new Error('mailgun transport failed');
      },
    });

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    expect(summary.failed).toContainEqual({
      deliveryId: atCapId,
      channel: 'email',
      error: 'spend_alert_email_delivery_failed',
    });
    expect(summary.failed).toContainEqual({
      deliveryId: belowCapId,
      channel: 'email',
      error: 'spend_alert_email_delivery_failed',
    });

    const atCap = await readDelivery(atCapId);
    expect(atCap?.status).toBe('failed');
    expect(atCap?.attempt_count).toBe(12);
    expect(atCap?.last_error_redacted).toBe('spend_alert_email_delivery_failed');

    const belowCap = await readDelivery(belowCapId);
    expect(belowCap?.status).toBe('pending');
    expect(belowCap?.attempt_count).toBe(11);
  });

  it('does not mark a row with no recipients sent', async () => {
    const id = await insertDelivery({ channel: 'email', recipients: { userIds: [], emails: [] } });
    const { deps, emails } = recordingDeps();

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    expect(emails).toHaveLength(0);
    expect(summary.delivered).toBe(0);
    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'email',
      error: 'spend_alert_delivery_no_recipients',
    });

    // An alert nobody can receive is not delivered, and waiting will not make an
    // address appear: it leaves the pending queue instead of spinning.
    const after = await readDelivery(id);
    expect(after?.status).toBe('failed');
    expect(after?.last_error_redacted).toBe('spend_alert_delivery_no_recipients');
  });

  it('ends a row whose shape can never be delivered instead of rescheduling it forever', async () => {
    const unknownScopeId = await insertDelivery({ scope_key: 'not-a-scope' });
    const unknownKindId = await insertDelivery({ kind: null });
    const missingPayloadId = await insertDelivery({ payload: null });
    const missingWindowPayloadId = await insertDelivery({
      payload: {
        valueMicrodollars: DELIVERY_PAYLOAD.valueMicrodollars,
        thresholdMicrodollars: DELIVERY_PAYLOAD.thresholdMicrodollars,
        multiplierBasisPoints: null,
        baselineHourlyMicrodollars: null,
      } as unknown as typeof DELIVERY_PAYLOAD,
    });
    const invalidNullablePayloadId = await insertDelivery({
      payload: {
        ...DELIVERY_PAYLOAD,
        windowHours: '24',
      } as unknown as typeof DELIVERY_PAYLOAD,
    });
    const unknownChannelId = await insertDelivery({
      // The column is a plain `text` with a TypeScript-only union, so a legacy
      // or out-of-band row can hold a channel the drain does not know.
      channel: 'sms' as 'email',
    });
    const { deps, emails, pushes } = recordingDeps();

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 20 });

    expect(emails).toHaveLength(0);
    expect(pushes).toHaveLength(0);
    const errors = summary.failed.map(failure => failure.error);
    expect(errors).toContain('spend_alert_delivery_unknown_scope');
    expect(errors).toContain('spend_alert_delivery_unknown_kind');
    expect(errors).toContain('spend_alert_delivery_missing_payload');
    expect(
      summary.failed.filter(failure => failure.error === 'spend_alert_delivery_missing_payload')
        .length
    ).toBeGreaterThanOrEqual(3);
    expect(errors).toContain('spend_alert_delivery_unknown_channel');

    // A malformed row leaves the queue: only a transient failure is rescheduled,
    // so the drain does not retry an undeliverable row on every cron.
    const cases = [
      [unknownScopeId, 'spend_alert_delivery_unknown_scope'],
      [unknownKindId, 'spend_alert_delivery_unknown_kind'],
      [missingPayloadId, 'spend_alert_delivery_missing_payload'],
      [missingWindowPayloadId, 'spend_alert_delivery_missing_payload'],
      [invalidNullablePayloadId, 'spend_alert_delivery_missing_payload'],
      [unknownChannelId, 'spend_alert_delivery_unknown_channel'],
    ] as const;
    for (const [id, token] of cases) {
      const row = await readDelivery(id);
      expect(row?.status).toBe('failed');
      expect(row?.last_error_redacted).toBe(token);
    }
  });

  it('ignores non-string recipient entries when sending', async () => {
    const emailId = await insertDelivery({
      channel: 'email',
      recipients: {
        userIds: [123],
        emails: ['owner@example.com', 456, null],
      } as unknown as { userIds: string[]; emails: string[] },
    });
    const pushId = await insertDelivery({
      channel: 'push',
      recipients: {
        userIds: [OWNER_USER_ID, 789],
        emails: [],
      } as unknown as { userIds: string[]; emails: string[] },
    });
    const { deps, emails, pushes } = recordingDeps();

    const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 20 });

    expect(
      summary.failed.some(
        failure => failure.deliveryId === emailId || failure.deliveryId === pushId
      )
    ).toBe(false);
    expect(emails.find(input => input.scopeId === OWNER_USER_ID)?.to).toEqual([
      'owner@example.com',
    ]);
    expect(
      pushes.find(input => input.recipientUserIds.includes(OWNER_USER_ID))?.recipientUserIds
    ).toEqual([OWNER_USER_ID]);
    expect((await readDelivery(emailId))?.status).toBe('sent');
    expect((await readDelivery(pushId))?.status).toBe('sent');
  });

  it('claims due rows in the pending index order so the claim needs no sort', async () => {
    await insertDelivery({ channel: 'email' });
    const { deps } = recordingDeps();
    const queries: string[] = [];

    await drainPendingSpendAlertDeliveries(databaseRecordingQueries(queries), deps, { limit: 10 });

    const claim = queries.find(text => text.includes('FOR UPDATE SKIP LOCKED'));
    expect(claim).toBeDefined();
    // The order matches IDX_spend_alert_deliveries_pending
    // (status, next_attempt_at, attempt_count, id) after the status equality, so
    // Postgres reads the due rows in index order instead of sorting the whole
    // due set before LIMIT.
    expect(claim).toContain(
      'ORDER BY delivery.next_attempt_at, delivery.attempt_count, delivery.id'
    );
  });

  it('never leaves a delivered row claimable when recording the send fails', async () => {
    const id = await insertDelivery({ channel: 'email' });
    const { deps, emails } = recordingDeps();
    // The mark that records a successful send fails; the alert is already out.
    const flakyDb = databaseFailingOn("status = 'sent'");

    const summary = await drainPendingSpendAlertDeliveries(flakyDb, deps, { limit: 10 });

    expect(emails.filter(input => input.scopeId === OWNER_USER_ID)).toHaveLength(1);
    expect(summary.failed).toContainEqual({
      deliveryId: id,
      channel: 'email',
      error: 'spend_alert_delivery_mark_failed',
    });

    // The row is terminal, not pending: the next drain cannot re-claim it and
    // send the alert a second time.
    const after = await readDelivery(id);
    expect(after?.status).toBe('failed');
    expect(after?.last_error_redacted).toBe('spend_alert_delivery_mark_failed');
  });

  it('leases a claimed row so a concurrent drain cannot send it twice', async () => {
    const id = await insertDelivery({ channel: 'email' });
    const { deps, emails } = recordingDeps();

    const [first, second] = await Promise.all([
      drainPendingSpendAlertDeliveries(db, deps, { limit: 10 }),
      drainPendingSpendAlertDeliveries(db, deps, { limit: 10 }),
    ]);

    // The lease is `next_attempt_at`: the loser of the claim sees no candidate.
    expect(emails.filter(input => input.scopeId === OWNER_USER_ID)).toHaveLength(1);

    const after = await readDelivery(id);
    expect(after?.status).toBe('sent');
    expect(after?.attempt_count).toBe(1);
    expect(first.claimed + second.claimed).toBeGreaterThanOrEqual(1);
  });

  it('drops an organization member who lost access before the queued alert was sent', async () => {
    const creator = await insertTestUser({
      google_user_email: `sa-drain-creator-${Date.now()}@example.com`,
    });
    const billingManager = await insertTestUser({
      google_user_email: `sa-drain-billing-${Date.now()}@example.com`,
    });
    const removed = await insertTestUser({
      google_user_email: `sa-drain-removed-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert drain scope', creator.id);
    createdOrganizationIds.push(organization.id);
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organization.id, removed.id, 'billing_manager');

    // The sweep enqueued the alert with this recipient list, and the membership
    // was removed before the drain sent the row.
    const id = await insertDelivery({
      scope_key: organizationScopeKey(organization.id),
      recipients: {
        userIds: [creator.id, billingManager.id, removed.id],
        emails: [
          creator.google_user_email,
          billingManager.google_user_email,
          removed.google_user_email,
        ],
      },
    });
    await removeUserFromOrganization(organization.id, removed.id);
    const { deps, emails } = recordingDeps();

    await drainPendingSpendAlertDeliveries(db, deps, { limit: 20 });

    const emailed = emails.filter(input => input.scopeId === organization.id);
    expect(emailed).toHaveLength(1);
    expect(new Set(emailed[0]?.to)).toEqual(
      new Set([creator.google_user_email, billingManager.google_user_email])
    );
    expect(emailed[0]?.to).not.toContain(removed.google_user_email);
    expect((await readDelivery(id))?.status).toBe('sent');
  });

  it('resolves organization names and contacts once per batch and isolates organizations', async () => {
    const ownerA = await insertTestUser({
      google_user_email: `sa-drain-batch-a-${Date.now()}@example.com`,
    });
    const ownerB = await insertTestUser({
      google_user_email: `sa-drain-batch-b-${Date.now()}@example.com`,
    });
    const organizationA = await createOrganization('Spend alert batch A', ownerA.id);
    const organizationB = await createOrganization('Spend alert batch B', ownerB.id);
    createdOrganizationIds.push(organizationA.id, organizationB.id);

    // Two rows for organization A (email and push) and two for B, with each
    // stored snapshot naming both owners so the drain must narrow per scope.
    await insertDelivery({
      scope_key: organizationScopeKey(organizationA.id),
      recipients: {
        userIds: [ownerA.id, ownerB.id],
        emails: [ownerA.google_user_email, ownerB.google_user_email],
      },
    });
    await insertDelivery({
      scope_key: organizationScopeKey(organizationA.id),
      channel: 'push',
      recipients: { userIds: [ownerA.id, ownerB.id], emails: [] },
    });
    await insertDelivery({
      scope_key: organizationScopeKey(organizationB.id),
      recipients: {
        userIds: [ownerA.id, ownerB.id],
        emails: [ownerA.google_user_email, ownerB.google_user_email],
      },
    });
    await insertDelivery({
      scope_key: organizationScopeKey(organizationB.id),
      channel: 'push',
      recipients: { userIds: [ownerA.id, ownerB.id], emails: [] },
    });

    const { deps, emails, pushes } = recordingDeps();
    const querySpy = jest.spyOn(db.$client, 'query');
    let organizationStatements: string[];
    try {
      await drainPendingSpendAlertDeliveries(db, deps, { limit: 20 });
      organizationStatements = querySpy.mock.calls
        .map(args => sqlText(args[0]))
        .filter(text => text.includes('organizations'));
    } finally {
      querySpy.mockRestore();
    }
    expect(organizationStatements!).toHaveLength(2);

    const emailedA = emails.filter(input => input.scopeId === organizationA.id);
    const emailedB = emails.filter(input => input.scopeId === organizationB.id);
    expect(emailedA).toHaveLength(1);
    expect(emailedB).toHaveLength(1);
    expect(emailedA[0]?.scopeName).toBe('Spend alert batch A');
    expect(emailedB[0]?.scopeName).toBe('Spend alert batch B');
    expect(emailedA[0]?.to).toEqual([ownerA.google_user_email]);
    expect(emailedB[0]?.to).toEqual([ownerB.google_user_email]);

    const pushedA = pushes.filter(input => input.organizationId === organizationA.id);
    const pushedB = pushes.filter(input => input.organizationId === organizationB.id);
    expect(pushedA).toHaveLength(1);
    expect(pushedB).toHaveLength(1);
    expect(pushedA[0]?.recipientUserIds).toEqual([ownerA.id]);
    expect(pushedB[0]?.recipientUserIds).toEqual([ownerB.id]);
    expect(pushedA[0]?.scopeName).toBe('Spend alert batch A');
    expect(pushedB[0]?.scopeName).toBe('Spend alert batch B');
  });

  it('resolves an uppercase organization scope id to its contact and name', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-drain-uppercase-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert uppercase drain', owner.id);
    createdOrganizationIds.push(organization.id);
    const id = await insertDelivery({
      scope_key: organizationScopeKey(organization.id.toUpperCase()),
      recipients: { userIds: [owner.id], emails: [owner.google_user_email] },
    });
    const { deps, emails } = recordingDeps();

    await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });

    const emailed = emails.filter(input => input.scopeId === organization.id.toUpperCase());
    expect(emailed).toHaveLength(1);
    expect(emailed[0]?.scopeName).toBe('Spend alert uppercase drain');
    expect(emailed[0]?.to).toEqual([owner.google_user_email]);
    expect((await readDelivery(id))?.status).toBe('sent');
  });

  it('isolates batch organization lookup failures to the rows that need them', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-drain-lookup-failure-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert lookup failure', owner.id);
    createdOrganizationIds.push(organization.id);
    const orgDeliveryId = await insertDelivery({
      scope_key: organizationScopeKey(organization.id),
      recipients: { userIds: [owner.id], emails: [owner.google_user_email] },
    });
    const personalDeliveryId = await insertDelivery({ channel: 'email' });
    const { deps, emails } = recordingDeps();

    const originalQuery = db.$client.query.bind(db.$client) as (...args: unknown[]) => unknown;
    const querySpy = jest.spyOn(db.$client, 'query').mockImplementation(((...args: unknown[]) => {
      if (sqlText(args[0]).includes('organizations')) {
        return Promise.reject(new Error('organizations lookup unavailable'));
      }
      return originalQuery(...args);
    }) as never);
    try {
      const summary = await drainPendingSpendAlertDeliveries(db, deps, { limit: 20 });
      expect(summary.failed).toContainEqual({
        deliveryId: orgDeliveryId,
        channel: 'email',
        error: 'spend_alert_email_delivery_failed',
      });
    } finally {
      querySpy.mockRestore();
    }

    expect(emails.some(input => input.scopeId === OWNER_USER_ID)).toBe(true);
    expect(emails.some(input => input.scopeId === organization.id)).toBe(false);
    expect((await readDelivery(personalDeliveryId))?.status).toBe('sent');
    const failedOrgRow = await readDelivery(orgDeliveryId);
    expect(failedOrgRow?.status).toBe('pending');
    expect(failedOrgRow?.attempt_count).toBe(1);
    expect(failedOrgRow?.last_error_redacted).toBe('spend_alert_email_delivery_failed');
  });

  it('does not let a malformed organization scope poison valid rows in the batch', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-drain-invalid-scope-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert valid scope', owner.id);
    createdOrganizationIds.push(organization.id);

    const malformedId = await insertDelivery({
      scope_key: 'org:not-a-uuid',
      recipients: { userIds: [owner.id], emails: [owner.google_user_email] },
    });
    const validId = await insertDelivery({
      scope_key: organizationScopeKey(organization.id),
      recipients: { userIds: [owner.id], emails: [owner.google_user_email] },
    });
    const { deps, emails } = recordingDeps();
    const querySpy = jest.spyOn(db.$client, 'query');
    let organizationStatements: string[];
    try {
      await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });
      organizationStatements = querySpy.mock.calls
        .map(args => sqlText(args[0]))
        .filter(text => text.includes('organizations'));
    } finally {
      querySpy.mockRestore();
    }
    expect(organizationStatements!).toHaveLength(2);

    const emailed = emails.filter(input => input.scopeId === organization.id);
    expect(emailed).toHaveLength(1);
    expect(emailed[0]?.to).toEqual([owner.google_user_email]);
    expect((await readDelivery(validId))?.status).toBe('sent');
    expect((await readDelivery(malformedId))?.status).toBe('failed');
    expect((await readDelivery(malformedId))?.last_error_redacted).toBe(
      'spend_alert_delivery_no_recipients'
    );
  });

  it('issues no organization lookups for a personal-only batch', async () => {
    await insertDelivery({ channel: 'email' });
    const { deps } = recordingDeps();
    const querySpy = jest.spyOn(db.$client, 'query');
    let organizationStatements: string[];
    try {
      await drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });
      organizationStatements = querySpy.mock.calls
        .map(args => sqlText(args[0]))
        .filter(text => text.includes('organizations'));
    } finally {
      querySpy.mockRestore();
    }
    expect(organizationStatements!).toHaveLength(0);
  });

  it('keeps the stored recipients when nobody lost access', async () => {
    const owner = await insertTestUser({
      google_user_email: `sa-drain-kept-${Date.now()}@example.com`,
    });
    const organization = await createOrganization('Spend alert drain kept', owner.id);
    createdOrganizationIds.push(organization.id);

    const id = await insertDelivery({
      scope_key: organizationScopeKey(organization.id),
      recipients: { userIds: [owner.id], emails: [owner.google_user_email] },
    });
    const { deps, emails } = recordingDeps();

    await drainPendingSpendAlertDeliveries(db, deps, { limit: 20 });

    const emailed = emails.filter(input => input.scopeId === organization.id);
    expect(emailed).toHaveLength(1);
    expect(emailed[0]?.to).toEqual([owner.google_user_email]);
    expect((await readDelivery(id))?.status).toBe('sent');
  });

  it('overlaps independent sends instead of processing claimed rows one at a time', async () => {
    await insertDelivery({ channel: 'email' });
    await insertDelivery({ channel: 'email' });
    const release = deferred();
    const twoStarted = deferred();
    let ownStarted = 0;
    let active = 0;
    let maxActive = 0;
    const { deps } = recordingDeps({
      sendEmail: async input => {
        if (input.scopeId === OWNER_USER_ID) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          ownStarted += 1;
          if (ownStarted === 2) twoStarted.resolve();
          await release.promise;
          active -= 1;
        }
        return { delivered: input.to, retryable: [], undeliverable: [] };
      },
    });

    const drain = drainPendingSpendAlertDeliveries(db, deps, { limit: 10 });
    const overlapped = await signalBeforeDeadline(twoStarted.promise);
    release.resolve();
    await drain;

    expect(overlapped).toBe(true);
    expect(maxActive).toBe(2);
  });

  it('bounds concurrency to the configured limit and pulls the next row as a worker frees up', async () => {
    await insertDelivery({ channel: 'email' });
    await insertDelivery({ channel: 'email' });
    await insertDelivery({ channel: 'email' });
    const releaseFirst = deferred();
    const releaseSecond = deferred();
    const twoStarted = deferred();
    const thirdStarted = deferred();
    let ownStarted = 0;
    let active = 0;
    let maxActive = 0;
    const { deps } = recordingDeps({
      sendEmail: async input => {
        if (input.scopeId === OWNER_USER_ID) {
          active += 1;
          maxActive = Math.max(maxActive, active);
          ownStarted += 1;
          const started = ownStarted;
          if (started === 1) {
            await releaseFirst.promise;
          } else if (started === 2) {
            twoStarted.resolve();
            await releaseSecond.promise;
          } else if (started === 3) {
            thirdStarted.resolve();
          }
          active -= 1;
        }
        return { delivered: input.to, retryable: [], undeliverable: [] };
      },
    });

    const drain = drainPendingSpendAlertDeliveries(db, deps, { limit: 10, concurrency: 2 });
    let bothStarted = false;
    let startedWhileFull = 0;
    let thirdPulled = false;
    try {
      bothStarted = await signalBeforeDeadline(twoStarted.promise);
      if (bothStarted) {
        // Both concurrency slots are held open. Give an unbounded or
        // serialized implementation time to pull the third row through its
        // lease renewal and reach sendEmail before checking the cap.
        await new Promise(resolve => setTimeout(resolve, 100));
        startedWhileFull = ownStarted;
        // Free one slot while the other stays held: the freed worker must pull
        // the third row instead of waiting for the whole batch to finish.
        releaseSecond.resolve();
        thirdPulled = await signalBeforeDeadline(thirdStarted.promise);
      }
    } finally {
      releaseFirst.resolve();
      releaseSecond.resolve();
      await drain;
    }

    expect(bothStarted).toBe(true);
    expect(startedWhileFull).toBe(2);
    expect(thirdPulled).toBe(true);
    expect(maxActive).toBe(2);
    expect(ownStarted).toBe(3);
  });

  it('rejects a non-positive or non-integer concurrency option', async () => {
    const { deps } = recordingDeps();

    for (const concurrency of [0, -1, 1.5, Number.NaN]) {
      await expect(
        drainPendingSpendAlertDeliveries(db, deps, { limit: 10, concurrency })
      ).rejects.toThrow('Spend alert delivery concurrency must be a positive safe integer.');
    }
  });
});

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

describe('pruneTerminalSpendAlertDeliveries', () => {
  it('prunes only expired terminal rows and preserves pending and retained rows', async () => {
    const expiredSentId = await insertDelivery({
      status: 'sent',
      next_attempt_at: daysAgo(8),
      updated_at: daysAgo(8),
    });
    const expiredFailedId = await insertDelivery({
      status: 'failed',
      next_attempt_at: daysAgo(31),
      updated_at: daysAgo(31),
    });
    const recentSentId = await insertDelivery({
      status: 'sent',
      next_attempt_at: daysAgo(3),
      updated_at: daysAgo(3),
    });
    const recentUpdatedSentId = await insertDelivery({
      status: 'sent',
      next_attempt_at: daysAgo(8),
      updated_at: daysAgo(1),
    });
    const recentAttemptSentId = await insertDelivery({
      status: 'sent',
      next_attempt_at: daysAgo(1),
      updated_at: daysAgo(8),
    });
    const withinFailedRetentionId = await insertDelivery({
      status: 'failed',
      next_attempt_at: daysAgo(10),
      updated_at: daysAgo(10),
    });
    const oldPendingId = await insertDelivery({
      status: 'pending',
      next_attempt_at: daysAgo(100),
      updated_at: daysAgo(100),
    });

    const summary = await pruneTerminalSpendAlertDeliveries(db);

    expect(summary.sentPruned).toBeGreaterThanOrEqual(1);
    expect(summary.failedPruned).toBeGreaterThanOrEqual(1);
    expect(await readDelivery(expiredSentId)).toBeUndefined();
    expect(await readDelivery(expiredFailedId)).toBeUndefined();
    expect(await readDelivery(recentSentId)).toBeDefined();
    expect(await readDelivery(recentUpdatedSentId)).toBeDefined();
    expect(await readDelivery(recentAttemptSentId)).toBeDefined();
    expect(await readDelivery(withinFailedRetentionId)).toBeDefined();
    expect(await readDelivery(oldPendingId)).toBeDefined();
  });

  it('caps each status at maxBatches batches of batchSize rows', async () => {
    const oldSentIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      oldSentIds.push(
        await insertDelivery({
          status: 'sent',
          next_attempt_at: daysAgo(1000 + i),
          updated_at: daysAgo(1000 + i),
        })
      );
    }

    const summary = await pruneTerminalSpendAlertDeliveries(db, {
      sentRetentionDays: 999,
      failedRetentionDays: 2000,
      batchSize: 2,
      maxBatches: 1,
    });

    expect(summary.sentPruned).toBe(2);
    expect(summary.failedPruned).toBe(0);
    const remaining = await Promise.all(oldSentIds.map(id => readDelivery(id)));
    expect(remaining.filter(Boolean)).toHaveLength(1);
  });

  it('deletes in pending-index order with FOR UPDATE SKIP LOCKED', async () => {
    await insertDelivery({
      status: 'sent',
      next_attempt_at: daysAgo(800),
      updated_at: daysAgo(800),
    });
    const queries: string[] = [];

    await pruneTerminalSpendAlertDeliveries(databaseRecordingQueries(queries), {
      batchSize: 10,
      maxBatches: 1,
      sentRetentionDays: 7,
      failedRetentionDays: 30,
    });

    const deletes = queries.filter(text => text.includes('DELETE FROM spend_alert_deliveries'));
    expect(deletes.length).toBeGreaterThan(0);
    for (const statement of deletes) {
      expect(statement).toContain('FOR UPDATE SKIP LOCKED');
      expect(statement).toContain(
        'ORDER BY delivery.next_attempt_at, delivery.attempt_count, delivery.id'
      );
    }
  });

  it('rejects non-positive or non-integer prune options', async () => {
    for (const options of [
      { batchSize: 0 },
      { batchSize: 1.5 },
      { maxBatches: -1 },
      { sentRetentionDays: 0 },
      { failedRetentionDays: Number.NaN },
    ]) {
      await expect(pruneTerminalSpendAlertDeliveries(db, options)).rejects.toThrow(
        'Spend alert delivery prune'
      );
    }
  });
});
