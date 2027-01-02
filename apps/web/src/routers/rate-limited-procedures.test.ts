import { and, eq } from 'drizzle-orm';
import {
  app_reported_messages,
  organization_invitations,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { sendViaMailgun } from '@kilocode/web-shared/lib/email-mailgun';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  verifyAppleCreditPurchase,
  verifyGooglePlayCreditPurchase,
} from '@/lib/credits/store-verifier';
import { createSessionCallerForUser } from '@/routers/test-utils';

const mockCounters = new Map<string, number>();

jest.mock('@kilocode/web-shared/lib/redis', () => {
  const client = {
    get: jest.fn(async () => null),
    set: jest.fn(async () => 'OK'),
    del: jest.fn(async () => 1),
    expire: jest.fn(async () => 1),
    incr: jest.fn(async (key: string) => {
      const next = (mockCounters.get(key) ?? 0) + 1;
      mockCounters.set(key, next);
      return next;
    }),
    multi: () => {
      const commands: Array<() => unknown> = [];
      const chain = {
        incr: (key: string) => {
          commands.push(() => {
            const next = (mockCounters.get(key) ?? 0) + 1;
            mockCounters.set(key, next);
            return next;
          });
          return chain;
        },
        expire: (key: string, seconds: number, mode?: string) => {
          commands.push(() => (mode === 'NX' ? 1 : seconds));
          return chain;
        },
        exec: async () => commands.map(command => command()),
      };
      return chain;
    },
  };
  return {
    getRedisClient: async () => client,
    getReplicaReadRedisClient: async () => client,
    getDeferredRedisClient: async () => client,
  };
});

jest.mock('@kilocode/web-shared/lib/email-mailgun', () => ({
  sendViaMailgun: jest.fn(async () => true),
}));

jest.mock('@/lib/credits/store-verifier', () => ({
  ...jest.requireActual('@/lib/credits/store-verifier'),
  verifyAppleCreditPurchase: jest.fn(async () => {
    throw new Error('store unavailable');
  }),
  verifyGooglePlayCreditPurchase: jest.fn(async () => {
    throw new Error('store unavailable');
  }),
  acknowledgeGooglePlayCreditPurchase: jest.fn(),
}));

const LIMITED = { code: 'TOO_MANY_REQUESTS' };

describe('rate-limited procedures', () => {
  let user: User;
  let organization: Organization;

  beforeAll(async () => {
    user = await insertTestUser();
    organization = await createTestOrganization('Rate limits', user.id, 0, {}, false);
  });

  afterAll(async () => {
    await db
      .delete(organization_invitations)
      .where(eq(organization_invitations.organization_id, organization.id));
    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  beforeEach(() => {
    mockCounters.clear();
    jest.clearAllMocks();
    // One fixed instant, so no test straddles two limit windows.
    jest.spyOn(Date, 'now').mockReturnValue(Date.now());
  });

  afterEach(() => {
    jest.mocked(Date.now).mockRestore();
  });

  it('stops store verification for an account past its completion budget', async () => {
    const caller = await createSessionCallerForUser(user.id);
    for (let attempt = 0; attempt < 15; attempt++) {
      await expect(
        caller.credits.completeAppStorePurchase({ signedTransactionJws: 'jws' })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      await expect(
        caller.credits.completePlayPurchase({ productId: 'pack', purchaseToken: 'token' })
      ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
    }
    await expect(
      caller.credits.completeAppStorePurchase({ signedTransactionJws: 'jws' })
    ).rejects.toMatchObject(LIMITED);
    expect(verifyAppleCreditPurchase).toHaveBeenCalledTimes(15);
    expect(verifyGooglePlayCreditPurchase).toHaveBeenCalledTimes(15);
  });

  it('refuses oversized store credentials before verification', async () => {
    const caller = await createSessionCallerForUser(user.id);
    await expect(
      caller.credits.completeAppStorePurchase({ signedTransactionJws: 'x'.repeat(65_537) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller.credits.completePlayPurchase({ productId: 'pack', purchaseToken: 'x'.repeat(4097) })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(verifyAppleCreditPurchase).not.toHaveBeenCalled();
    expect(verifyGooglePlayCreditPurchase).not.toHaveBeenCalled();
  });

  it('limits test emails to one recipient across staff members', async () => {
    const recipient = `${crypto.randomUUID()}@example.com`;
    const staff = await Promise.all([
      insertTestUser({ is_admin: true }),
      insertTestUser({ is_admin: true }),
    ]);
    const callers = await Promise.all(staff.map(member => createSessionCallerForUser(member.id)));
    const send = (index: number, to: string) =>
      callers[index % 2]!.admin.emailTesting.sendTest({ template: 'orgInvitation', recipient: to });

    for (let attempt = 0; attempt < 5; attempt++) await send(attempt, recipient);
    for (const alias of [recipient.toUpperCase(), recipient.replace('@', '+alias@')]) {
      await expect(send(0, alias)).rejects.toMatchObject(LIMITED);
    }
    expect(sendViaMailgun).toHaveBeenCalledTimes(5);
    expect([...mockCounters.keys()].join()).not.toContain(recipient);
  });

  it('stops reported messages past the account budget', async () => {
    const caller = await createSessionCallerForUser(user.id);
    const model = `rate-limit-${crypto.randomUUID()}`;
    const report = () =>
      caller.appReportedMessages.createReport({
        report_type: 'unparsed',
        message: { text: 'hello' },
        cli_session_id: null,
        mode: null,
        model,
      });
    for (let attempt = 0; attempt < 30; attempt++) await report();
    await expect(report()).rejects.toMatchObject(LIMITED);
    const stored = await db
      .delete(app_reported_messages)
      .where(eq(app_reported_messages.model, model))
      .returning({ id: app_reported_messages.report_id });
    expect(stored).toHaveLength(30);
  });

  it('counts invitations and resends to one address together', async () => {
    const caller = await createSessionCallerForUser(user.id);
    const email = `${crypto.randomUUID()}@example.com`;
    const invite = () =>
      caller.organizations.members.invite({
        organizationId: organization.id,
        email,
        role: 'member',
      });

    for (let attempt = 0; attempt < 10; attempt++) {
      const { invitationId } = await invite();
      await caller.organizations.members.deleteInvite({
        organizationId: organization.id,
        inviteId: invitationId,
      });
    }
    await expect(invite()).rejects.toMatchObject(LIMITED);
    expect(
      await db
        .select({ id: organization_invitations.id })
        .from(organization_invitations)
        .where(
          and(
            eq(organization_invitations.organization_id, organization.id),
            eq(organization_invitations.email, email)
          )
        )
    ).toHaveLength(10);
  });
});
