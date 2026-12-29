import { sql } from 'drizzle-orm';
import {
  kilo_pass_subscriptions,
  kiloclaw_subscriptions,
  user_deletion_requests,
} from '@kilocode/db/schema';
import { LEGACY_KILOCLAW_PRICE_VERSION } from '@kilocode/db';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import {
  KiloPassCadence,
  KiloPassPaymentProvider,
  KiloPassTier,
} from '@kilocode/web-shared/lib/kilo-pass/enums';
import { enqueueUserDeletionTargets } from '@/lib/user/deletion-queue/deletion-enqueue';
import { inspectDeletionTargets } from '@/lib/user/deletion-queue/deletion-preview';
import { DeletionRefusalCode } from '@/lib/user/deletion-queue/deletion-intake';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

async function deletionRequestCount(): Promise<number> {
  const [{ count }] = await db
    .select({ count: sql<number>`count(*)::int` })
    .from(user_deletion_requests);
  return count;
}

describe('inspectDeletionTargets', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  afterEach(() => {
    jest.restoreAllMocks();
    globalThis.__kilocodeServerSecretRead = undefined;
  });

  it('rejects the actor email as protected_self and allows another admin', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const actor = await insertTestUser({
      google_user_email: 'inspect-self@example.com',
      is_admin: true,
    });
    const otherAdmin = await insertTestUser({
      google_user_email: 'inspect-other-admin@example.com',
      is_admin: true,
    });
    const before = await deletionRequestCount();

    const selfResult = await inspectDeletionTargets([{ email: actor.google_user_email }], {
      id: actor.id,
      email: actor.google_user_email,
    });
    const otherResult = await inspectDeletionTargets([{ email: otherAdmin.google_user_email }], {
      id: actor.id,
      email: actor.google_user_email,
    });

    expect(selfResult.accepted).toEqual([]);
    expect(selfResult.rejected).toEqual([
      {
        ok: false,
        email: 'inspect-self@example.com',
        pylonTicket: null,
        code: DeletionRefusalCode.ProtectedSelf,
      },
    ]);
    expect(otherResult.rejected).toEqual([]);
    expect(otherResult.accepted).toEqual([
      {
        ok: true,
        email: 'inspect-other-admin@example.com',
        pylonTicket: null,
        warnings: [],
        userId: otherAdmin.id,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await deletionRequestCount()).toBe(before);
  });

  it('rejects an already-enqueued email as already_active', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const actor = await insertTestUser({ is_admin: true });
    const user = await insertTestUser({ google_user_email: 'inspect-active@example.com' });
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: actor.id },
      targets: [{ email: user.google_user_email, trustedUserId: user.id }],
    });
    expect(enqueued.status).toBe('enqueued');
    const before = await deletionRequestCount();

    const result = await inspectDeletionTargets([{ email: 'inspect-active@example.com' }]);

    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual([
      {
        ok: false,
        email: 'inspect-active@example.com',
        pylonTicket: null,
        code: DeletionRefusalCode.AlreadyActive,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await deletionRequestCount()).toBe(before);
  });

  it('rejects an already-enqueued ticket-only entry as ticket_already_active', async () => {
    const actor = await insertTestUser({ is_admin: true });
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: actor.id },
      targets: [{ pylonTicket: '#iss-ticket-only' }],
    });
    expect(enqueued.status).toBe('enqueued');

    const result = await inspectDeletionTargets([{ pylonTicket: 'iss-ticket-only' }]);

    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual([
      {
        ok: false,
        email: '',
        pylonTicket: 'iss-ticket-only',
        code: DeletionRefusalCode.TicketAlreadyActive,
      },
    ]);
  });

  it('rejects an already-enqueued Pylon ticket as ticket_already_active', async () => {
    const actor = await insertTestUser({ is_admin: true });
    const first = await insertTestUser({ google_user_email: 'inspect-ticket-one@example.com' });
    const second = await insertTestUser({ google_user_email: 'inspect-ticket-two@example.com' });
    const [enqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: actor.id },
      targets: [
        { email: first.google_user_email, pylonTicket: '#iss-shared', trustedUserId: first.id },
      ],
    });
    expect(enqueued.status).toBe('enqueued');

    const result = await inspectDeletionTargets([
      { email: second.google_user_email, pylonTicket: 'iss-shared' },
    ]);

    expect(result.accepted).toEqual([]);
    expect(result.rejected).toEqual([
      {
        ok: false,
        email: 'inspect-ticket-two@example.com',
        pylonTicket: 'iss-shared',
        code: DeletionRefusalCode.TicketAlreadyActive,
      },
    ]);
  });

  it('accepts a normal user with userId set', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const user = await insertTestUser({ google_user_email: 'inspect-normal@example.com' });
    const before = await deletionRequestCount();

    const result = await inspectDeletionTargets([
      { email: '  Inspect-Normal@Example.com ', pylonTicket: '#44' },
    ]);

    expect(result.rejected).toEqual([]);
    expect(result.accepted).toEqual([
      {
        ok: true,
        email: 'inspect-normal@example.com',
        pylonTicket: '#44',
        warnings: [],
        userId: user.id,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await deletionRequestCount()).toBe(before);
  });

  it('accepts a ticket-only entry without calling Pylon', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const before = await deletionRequestCount();

    const result = await inspectDeletionTargets([{ pylonTicket: '#5678' }]);

    expect(result.rejected).toEqual([]);
    expect(result.accepted).toEqual([
      {
        ok: true,
        email: '',
        pylonTicket: '#5678',
        warnings: ['resolves_at_preflight'],
        userId: null,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await deletionRequestCount()).toBe(before);
  });

  it('accepts an unknown email with userId null', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const before = await deletionRequestCount();

    const result = await inspectDeletionTargets([{ email: 'inspect-missing@example.com' }]);

    expect(result.rejected).toEqual([]);
    expect(result.accepted).toEqual([
      {
        ok: true,
        email: 'inspect-missing@example.com',
        pylonTicket: null,
        warnings: [],
        userId: null,
      },
    ]);
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(await deletionRequestCount()).toBe(before);
  });

  it('filters active request lookups on non-null references', async () => {
    const capturedSql: string[] = [];
    const actualSelect = db.select.bind(db);
    const selectSpy = jest.spyOn(db, 'select').mockImplementation(((...args: unknown[]) => {
      const builder = (
        actualSelect as unknown as (...selectArgs: unknown[]) => Record<string, unknown>
      )(...args);
      const originalFrom = (builder.from as (...fromArgs: unknown[]) => unknown).bind(builder);
      builder.from = (...fromArgs: unknown[]) => {
        const query = originalFrom(...fromArgs) as {
          where: (...whereArgs: unknown[]) => unknown;
        };
        const originalWhere = query.where.bind(query);
        query.where = (...whereArgs: unknown[]) => {
          const result = originalWhere(...whereArgs) as { toSQL: () => { sql: string } };
          capturedSql.push(result.toSQL().sql);
          return result;
        };
        return query;
      };
      return builder;
    }) as unknown as typeof db.select);

    const result = await inspectDeletionTargets([{ pylonTicket: '#structural-check-ticket' }]);

    expect(result.accepted).toHaveLength(1);
    const ticketLookupSql = capturedSql.find(query => query.includes('regexp_replace'));
    expect(ticketLookupSql).toBeDefined();
    expect(ticketLookupSql).toContain('"pylon_ticket_ref" is not null');
    selectSpy.mockRestore();
  });

  it('batches lookups across targets while preserving order and warning precedence', async () => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch');
    const passUser = await insertTestUser({
      google_user_email: 'inspect-batch-pass@example.com',
    });
    const clawUser = await insertTestUser({
      google_user_email: 'inspect-batch-claw@example.com',
    });
    const bothUser = await insertTestUser({
      google_user_email: 'inspect-batch-both@example.com',
    });
    const activeUser = await insertTestUser({
      google_user_email: 'inspect-batch-active@example.com',
    });
    const normalUser = await insertTestUser({
      google_user_email: 'inspect-batch-normal@example.com',
    });
    const actor = await insertTestUser({ is_admin: true });

    await db.insert(kilo_pass_subscriptions).values([
      {
        kilo_user_id: passUser.id,
        payment_provider: KiloPassPaymentProvider.Stripe,
        provider_subscription_id: 'sub_inspect_batch_pass',
        stripe_subscription_id: 'sub_inspect_batch_pass',
        tier: KiloPassTier.Tier19,
        cadence: KiloPassCadence.Monthly,
        status: 'active',
      },
      {
        kilo_user_id: bothUser.id,
        payment_provider: KiloPassPaymentProvider.Stripe,
        provider_subscription_id: 'sub_inspect_batch_both',
        stripe_subscription_id: 'sub_inspect_batch_both',
        tier: KiloPassTier.Tier49,
        cadence: KiloPassCadence.Yearly,
        status: 'active',
      },
    ]);
    await db.insert(kiloclaw_subscriptions).values([
      {
        user_id: clawUser.id,
        kiloclaw_price_version: LEGACY_KILOCLAW_PRICE_VERSION,
        plan: 'standard',
        status: 'active',
      },
      {
        user_id: bothUser.id,
        kiloclaw_price_version: LEGACY_KILOCLAW_PRICE_VERSION,
        plan: 'trial',
        status: 'trialing',
      },
    ]);

    const secretReads = jest.fn(async () => Buffer.alloc(32, 9).toString('base64'));
    installServerSecretRead(secretReads);

    const [activeEnqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: actor.id },
      targets: [{ email: activeUser.google_user_email, trustedUserId: activeUser.id }],
    });
    expect(activeEnqueued.status).toBe('enqueued');
    const [ticketEnqueued] = await enqueueUserDeletionTargets({
      actor: { kiloUserId: actor.id },
      targets: [{ pylonTicket: '#batch-existing-ticket' }],
    });
    expect(ticketEnqueued.status).toBe('enqueued');

    secretReads.mockClear();
    const selectSpy = jest.spyOn(db, 'select');

    const result = await inspectDeletionTargets([
      { email: 'not-an-email' },
      { email: passUser.google_user_email, pylonTicket: '#batch-1' },
      { email: activeUser.google_user_email, pylonTicket: '#batch-active-ticket' },
      { pylonTicket: '#batch-ticket-only' },
      { email: clawUser.google_user_email },
      { email: bothUser.google_user_email },
      { email: normalUser.google_user_email, pylonTicket: '#batch-existing-ticket' },
      { email: normalUser.google_user_email },
    ]);

    expect(result.accepted).toEqual([
      {
        ok: true,
        email: 'inspect-batch-pass@example.com',
        pylonTicket: '#batch-1',
        warnings: ['kilo_pass_active'],
        userId: passUser.id,
      },
      {
        ok: true,
        email: '',
        pylonTicket: '#batch-ticket-only',
        warnings: ['resolves_at_preflight'],
        userId: null,
      },
      {
        ok: true,
        email: 'inspect-batch-claw@example.com',
        pylonTicket: null,
        warnings: ['kiloclaw_subscription_active'],
        userId: clawUser.id,
      },
      {
        ok: true,
        email: 'inspect-batch-both@example.com',
        pylonTicket: null,
        warnings: ['kilo_pass_active'],
        userId: bothUser.id,
      },
    ]);
    expect(result.rejected).toEqual([
      {
        ok: false,
        email: 'not-an-email',
        pylonTicket: null,
        code: DeletionRefusalCode.MalformedEmail,
      },
      {
        ok: false,
        email: 'inspect-batch-normal@example.com',
        pylonTicket: null,
        code: DeletionRefusalCode.DuplicateEntry,
      },
      {
        ok: false,
        email: 'inspect-batch-active@example.com',
        pylonTicket: '#batch-active-ticket',
        code: DeletionRefusalCode.AlreadyActive,
      },
      {
        ok: false,
        email: 'inspect-batch-normal@example.com',
        pylonTicket: '#batch-existing-ticket',
        code: DeletionRefusalCode.TicketAlreadyActive,
      },
    ]);
    expect(secretReads).toHaveBeenCalledTimes(1);
    expect(selectSpy).toHaveBeenCalledTimes(5);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
