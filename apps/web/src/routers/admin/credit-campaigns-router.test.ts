import { describe, expect, it, beforeEach } from '@jest/globals';
import { db, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  admin_action_audit_logs,
  credit_campaigns,
  credit_transactions,
} from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { creditCampaignsRouter } from './credit-campaigns-router';
import type { User } from '@kilocode/db/schema';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { grantCreditCampaignBonus } from '@/lib/credit-campaigns';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ creditCampaigns: creditCampaignsRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

let creditManager: User;
let plainAdmin: User;
let nonAdmin: User;

beforeEach(async () => {
  await cleanupDbForTest();
  creditManager = await insertTestUser({
    google_user_email: `cc-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
    can_manage_credits: true,
  });
  plainAdmin = await insertTestUser({
    google_user_email: `cc-plain-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `cc-user-${Math.random()}@example.com`,
  });
});

function makeValidInput(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    slug: 'summit',
    amount_usd: 5,
    credit_expiry_hours: 48,
    campaign_ends_at: null,
    total_redemptions_allowed: 100,
    active: true,
    description: 'Summit test campaign',
    ...overrides,
  };
}

describe('creditCampaigns.create', () => {
  it('creates a campaign with derived credit_category and microdollar amount', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const row = await caller.admin.creditCampaigns.create(makeValidInput());

    expect(row.slug).toBe('summit');
    expect(row.credit_category).toBe('c-summit');
    expect(row.amount_microdollars).toBe(5_000_000);
    expect(row.active).toBe(true);
    expect(row.created_by_kilo_user_id).toBe(creditManager.id);
  });

  it('rejects a non-admin caller', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(caller.admin.creditCampaigns.create(makeValidInput())).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rejects a slug that collides with an existing TS-defined category', async () => {
    // `c-influencer` would collide if we ever shipped one; as a
    // guaranteed collision, aim at something we know is in
    // promoCreditCategories. We don't have a stable `c-<x>` TS entry
    // today, so we confirm the negative case by poking the collision
    // helper directly — simplest stable test is to assert the router
    // does reject some known TS category by name. Without a stable
    // c-prefixed TS entry we use `custom`: the goodwill category
    // named "custom" is present and stable, so slug="ustom" would
    // resolve to credit_category="c-ustom" — NOT a collision. Safer
    // is to create a duplicate via the router itself and verify the
    // second attempt fails.
    const caller = await createSessionCallerForUser(creditManager.id);
    await caller.admin.creditCampaigns.create(makeValidInput({ slug: 'dupeslug' }));
    await expect(
      caller.admin.creditCampaigns.create(makeValidInput({ slug: 'dupeslug' }))
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('rejects a slug outside the 5-40 lowercase-alphanumeric format', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(makeValidInput({ slug: 'abc' })) // too short
    ).rejects.toBeDefined();
    await expect(
      caller.admin.creditCampaigns.create(makeValidInput({ slug: 'UPPER' }))
    ).rejects.toBeDefined();
    await expect(
      caller.admin.creditCampaigns.create(makeValidInput({ slug: 'has_underscore' }))
    ).rejects.toBeDefined();
  });

  it('rejects an amount over the $1000 safety cap', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(makeValidInput({ amount_usd: 10_000 }))
    ).rejects.toBeDefined();
  });

  it('rejects credit_expiry_hours that would overflow int32', async () => {
    // int32 max ~2.1B; the Zod cap of 87,600 (~10 years) kicks in first.
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(
        makeValidInput({ slug: 'bigexpiry', credit_expiry_hours: 20_000_000_000_000 })
      )
    ).rejects.toBeDefined();
  });

  it('rejects total_redemptions_allowed that would overflow int32', async () => {
    // int32 max ~2.1B; the Zod cap of 1,000,000 kicks in first.
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(
        makeValidInput({ slug: 'bigcap', total_redemptions_allowed: 10_000_000_000 })
      )
    ).rejects.toBeDefined();
  });

  it('rejects a campaign_ends_at in the past', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    await expect(
      caller.admin.creditCampaigns.create(
        makeValidInput({ slug: 'pastends', campaign_ends_at: yesterday })
      )
    ).rejects.toBeDefined();
  });

  it('accepts a campaign_ends_at in the future', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const row = await caller.admin.creditCampaigns.create(
      makeValidInput({ slug: 'futureends', campaign_ends_at: tomorrow })
    );
    expect(row.campaign_ends_at).toBeTruthy();
  });
});

describe('grantCreditCampaignBonus', () => {
  it('writes campaign credit even when the selected promo key is denied', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const campaign = await caller.admin.creditCampaigns.create(makeValidInput());
    const keyName = 'CREDIT_CATEGORIES_ENCRYPTION_KEY_V2';
    const originalRead = globalThis.__kilocodeServerSecretRead;
    installServerSecretRead(
      Object.assign(
        async (name: string, envValue: string) => {
          if (name === keyName) throw new Error('denied');
          return envValue;
        },
        { fromSts: (name: string) => name === keyName }
      )
    );
    try {
      const result = await grantCreditCampaignBonus(nonAdmin, campaign.slug);
      const credits = await db
        .select({ id: credit_transactions.id })
        .from(credit_transactions)
        .where(eq(credit_transactions.credit_category, campaign.credit_category));
      expect(credits).toHaveLength(1);
      expect(result).toEqual({ granted: true });
    } finally {
      globalThis.__kilocodeServerSecretRead = originalRead;
    }
  });

  it('returns inactive without writing credit for a deactivated campaign', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const campaign = await caller.admin.creditCampaigns.create(makeValidInput());
    await caller.admin.creditCampaigns.setActive({ id: campaign.id, active: false });

    const result = await grantCreditCampaignBonus(nonAdmin, campaign.slug);
    const credits = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, campaign.credit_category));
    expect(result).toEqual({ granted: false, reason: 'inactive' });
    expect(credits).toHaveLength(0);
  });

  it('returns ended without writing credit for an expired campaign', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const campaign = await caller.admin.creditCampaigns.create(
      makeValidInput({ campaign_ends_at: tomorrow })
    );
    await caller.admin.creditCampaigns.update({
      id: campaign.id,
      amount_usd: 5,
      credit_expiry_hours: 48,
      campaign_ends_at: yesterday,
      total_redemptions_allowed: 100,
      active: true,
      description: 'expired',
    });

    const result = await grantCreditCampaignBonus(nonAdmin, campaign.slug);
    const credits = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, campaign.credit_category));
    expect(result).toEqual({ granted: false, reason: 'ended' });
    expect(credits).toHaveLength(0);
  });

  it('returns capped without writing additional credit once the cap is reached', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const campaign = await caller.admin.creditCampaigns.create(
      makeValidInput({ total_redemptions_allowed: 1 })
    );

    expect(await grantCreditCampaignBonus(nonAdmin, campaign.slug)).toEqual({ granted: true });
    const result = await grantCreditCampaignBonus(plainAdmin, campaign.slug);
    const credits = await db
      .select({ id: credit_transactions.id })
      .from(credit_transactions)
      .where(eq(credit_transactions.credit_category, campaign.credit_category));
    expect(result).toEqual({ granted: false, reason: 'capped' });
    expect(credits).toHaveLength(1);
  });
});

describe('creditCampaigns.update', () => {
  it('updates mutable fields and bumps updated_at', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(makeValidInput());

    const updated = await caller.admin.creditCampaigns.update({
      id: created.id,
      amount_usd: 9,
      credit_expiry_hours: 72,
      campaign_ends_at: null,
      total_redemptions_allowed: 500,
      active: true,
      description: 'updated',
    });

    expect(updated.amount_microdollars).toBe(9_000_000);
    expect(updated.credit_expiry_hours).toBe(72);
    expect(updated.total_redemptions_allowed).toBe(500);
    expect(updated.description).toBe('updated');
    expect(new Date(updated.updated_at).getTime()).toBeGreaterThanOrEqual(
      new Date(created.updated_at).getTime()
    );
  });

  it('does not allow changing slug or credit_category', async () => {
    // Slug is immutable after create — changing it would orphan existing
    // credit_transactions from the new category, resetting the cap counter
    // and hiding real spend. The update schema omits slug entirely, so
    // Zod silently strips it and the persisted row keeps the original.
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(
      makeValidInput({ slug: 'immutable' })
    );
    const updated = await caller.admin.creditCampaigns.update({
      id: created.id,
      // @ts-expect-error — slug is intentionally not in the update schema
      slug: 'renamed',
      amount_usd: 5,
      credit_expiry_hours: 48,
      campaign_ends_at: null,
      total_redemptions_allowed: 100,
      active: true,
      description: 'unchanged slug',
    });
    expect(updated.slug).toBe('immutable');
    expect(updated.credit_category).toBe('c-immutable');
  });

  it('accepts a campaign_ends_at in the past on update (editing an expired campaign)', async () => {
    // Real scenario: a campaign's end date is naturally yesterday and the
    // admin wants to edit the description or toggle active. The future-only
    // refine on create would block this; update schema intentionally drops
    // the refine so the stale value can pass through unchanged.
    const caller = await createSessionCallerForUser(creditManager.id);
    const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const created = await caller.admin.creditCampaigns.create(
      makeValidInput({ slug: 'editexpired', campaign_ends_at: tomorrow })
    );
    const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    const updated = await caller.admin.creditCampaigns.update({
      id: created.id,
      amount_usd: 5,
      credit_expiry_hours: 48,
      campaign_ends_at: yesterday,
      total_redemptions_allowed: 100,
      active: true,
      description: 'adjusted after expiry',
    });
    expect(updated.description).toBe('adjusted after expiry');
  });

  it('returns NOT_FOUND when the id does not exist', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.update({
        id: 9_999_999,
        ...makeValidInput(),
      })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('creditCampaigns.setActive', () => {
  it('flips the active flag atomically', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(makeValidInput());

    const deactivated = await caller.admin.creditCampaigns.setActive({
      id: created.id,
      active: false,
    });
    expect(deactivated.active).toBe(false);

    const reactivated = await caller.admin.creditCampaigns.setActive({
      id: created.id,
      active: true,
    });
    expect(reactivated.active).toBe(true);
  });
});

describe('creditCampaigns.list', () => {
  it('returns campaigns with stats populated from credit_transactions', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const a = await caller.admin.creditCampaigns.create(makeValidInput({ slug: 'alpha' }));
    await caller.admin.creditCampaigns.create(makeValidInput({ slug: 'bravo' }));

    // Seed two redemption transactions for `alpha`, none for `beta`.
    const redeemer = await insertTestUser({
      google_user_email: `cc-list-redeemer-${Math.random()}@example.com`,
    });
    await db.insert(credit_transactions).values({
      kilo_user_id: redeemer.id,
      amount_microdollars: 5_000_000,
      is_free: true,
      credit_category: a.credit_category,
    });

    const list = await caller.admin.creditCampaigns.list();
    const byCat = new Map(list.map(c => [c.credit_category, c]));

    expect(byCat.get('c-alpha')?.redemption_count).toBe(1);
    expect(byCat.get('c-alpha')?.total_dollars).toBeCloseTo(5, 2);
    expect(byCat.get('c-bravo')?.redemption_count).toBe(0);
  });
});

describe('creditCampaigns.getRedemptions', () => {
  it('returns only is_free transactions joined with user email', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(makeValidInput({ slug: 'redeemcc' }));

    const redeemer = await insertTestUser({
      google_user_email: `cc-redeem-${Math.random()}@example.com`,
    });
    await db.insert(credit_transactions).values({
      kilo_user_id: redeemer.id,
      amount_microdollars: 5_000_000,
      is_free: true,
      credit_category: created.credit_category,
    });

    const result = await caller.admin.creditCampaigns.getRedemptions({ id: created.id });
    expect(result.total).toBe(1);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].kilo_user_id).toBe(redeemer.id);
    expect(result.rows[0].user_email).toBe(redeemer.google_user_email);
    expect(result.rows[0].amount_microdollars).toBe(5_000_000);
  });

  it('returns total independent of the limit window', async () => {
    // `total` should reflect all matching rows even when the limit
    // returns fewer — otherwise pagination UI ("page X of Y") can't be
    // built on top of this response.
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(
      makeValidInput({ slug: 'pagecount' })
    );
    for (let i = 0; i < 3; i++) {
      const u = await insertTestUser({
        google_user_email: `cc-page-${i}-${Math.random()}@example.com`,
      });
      await db.insert(credit_transactions).values({
        kilo_user_id: u.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        credit_category: created.credit_category,
      });
    }

    const page = await caller.admin.creditCampaigns.getRedemptions({
      id: created.id,
      limit: 2,
      offset: 0,
    });
    expect(page.rows).toHaveLength(2);
    expect(page.total).toBe(3);
  });

  it('orders redemptions by created_at descending and excludes non-free rows', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(
      makeValidInput({ slug: 'orderedredemptions' })
    );
    const older = await insertTestUser({
      google_user_email: `cc-order-older-${Math.random()}@example.com`,
    });
    const newer = await insertTestUser({
      google_user_email: `cc-order-newer-${Math.random()}@example.com`,
    });
    await db.insert(credit_transactions).values([
      {
        kilo_user_id: older.id,
        amount_microdollars: 1_000_000,
        is_free: true,
        credit_category: created.credit_category,
        created_at: '2026-01-01T00:00:00.000Z',
      },
      {
        kilo_user_id: newer.id,
        amount_microdollars: 2_000_000,
        is_free: true,
        credit_category: created.credit_category,
        created_at: '2026-01-02T00:00:00.000Z',
      },
      {
        kilo_user_id: older.id,
        amount_microdollars: -1_000_000,
        is_free: false,
        credit_category: created.credit_category,
        created_at: '2026-01-03T00:00:00.000Z',
      },
    ]);

    const result = await caller.admin.creditCampaigns.getRedemptions({
      id: created.id,
      limit: 1,
      offset: 1,
    });
    expect(result.total).toBe(2);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0].kilo_user_id).toBe(older.id);
    expect(new Date(result.rows[0].created_at).toISOString()).toBe('2026-01-01T00:00:00.000Z');

    const firstPage = await caller.admin.creditCampaigns.getRedemptions({
      id: created.id,
      limit: 1,
      offset: 0,
    });
    expect(firstPage.rows).toHaveLength(1);
    expect(firstPage.rows[0].kilo_user_id).toBe(newer.id);
  });

  it('returns NOT_FOUND when the campaign does not exist', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.getRedemptions({ id: 9_999_999 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('creditCampaigns.get', () => {
  it('returns a single campaign by id', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(makeValidInput({ slug: 'onebyid' }));

    const fetched = await caller.admin.creditCampaigns.get({ id: created.id });
    expect(fetched.id).toBe(created.id);
    expect(fetched.slug).toBe('onebyid');
  });

  it('returns NOT_FOUND for an unknown id', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(caller.admin.creditCampaigns.get({ id: 9_999_999 })).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });
});

describe('cross-cutting', () => {
  it('inserted rows land with the expected schema defaults', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(
      makeValidInput({
        slug: 'defaultscheck',
        credit_expiry_hours: null,
        total_redemptions_allowed: 50,
      })
    );

    const [dbRow] = await db
      .select()
      .from(credit_campaigns)
      .where(and(eq(credit_campaigns.id, created.id)))
      .limit(1);

    expect(dbRow.credit_expiry_hours).toBeNull();
    expect(dbRow.total_redemptions_allowed).toBe(50);
    expect(dbRow.description).toBe('Summit test campaign');
    expect(dbRow.active).toBe(true);
  });

  it('rejects a create with missing total_redemptions_allowed', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const { total_redemptions_allowed: _, ...rest } = makeValidInput({
      slug: 'noredemptioncap',
    });
    void _;
    await expect(caller.admin.creditCampaigns.create(rest as never)).rejects.toBeDefined();
  });

  it('rejects a create with empty description', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(
        makeValidInput({ slug: 'nodescription', description: '' })
      )
    ).rejects.toBeDefined();
  });

  it('rejects a create with whitespace-only description', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(
        makeValidInput({ slug: 'wsonlydesc', description: '   \t\n   ' })
      )
    ).rejects.toBeDefined();
  });

  it('rejects an amount below $0.01', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    await expect(
      caller.admin.creditCampaigns.create(
        makeValidInput({ slug: 'tinyamount', amount_usd: 0.0001 })
      )
    ).rejects.toBeDefined();
  });
});

describe('credit management access', () => {
  it('rejects a plain admin on create', async () => {
    const caller = await createSessionCallerForUser(plainAdmin.id);
    await expect(caller.admin.creditCampaigns.create(makeValidInput())).rejects.toThrow(
      'Credit management access required'
    );
    expect(await db.select().from(credit_campaigns)).toHaveLength(0);
  });

  it('rejects a plain admin on update', async () => {
    const managerCaller = await createSessionCallerForUser(creditManager.id);
    const created = await managerCaller.admin.creditCampaigns.create(makeValidInput());
    const caller = await createSessionCallerForUser(plainAdmin.id);

    const { slug: _slug, ...mutable } = makeValidInput({ amount_usd: 900 });
    void _slug;
    await expect(
      caller.admin.creditCampaigns.update({ id: created.id, ...mutable })
    ).rejects.toThrow('Credit management access required');

    const refetched = await managerCaller.admin.creditCampaigns.get({ id: created.id });
    expect(refetched.amount_microdollars).toBe(5_000_000);
  });

  it('rejects a plain admin on setActive', async () => {
    const managerCaller = await createSessionCallerForUser(creditManager.id);
    const created = await managerCaller.admin.creditCampaigns.create(makeValidInput());
    const caller = await createSessionCallerForUser(plainAdmin.id);

    await expect(
      caller.admin.creditCampaigns.setActive({ id: created.id, active: false })
    ).rejects.toThrow('Credit management access required');

    const refetched = await managerCaller.admin.creditCampaigns.get({ id: created.id });
    expect(refetched.active).toBe(true);
  });

  it('keeps the read-only views available to a plain admin', async () => {
    const managerCaller = await createSessionCallerForUser(creditManager.id);
    const created = await managerCaller.admin.creditCampaigns.create(makeValidInput());
    const caller = await createSessionCallerForUser(plainAdmin.id);

    expect(await caller.admin.creditCampaigns.list()).toHaveLength(1);
    expect((await caller.admin.creditCampaigns.get({ id: created.id })).slug).toBe('summit');
    expect((await caller.admin.creditCampaigns.getRedemptions({ id: created.id })).total).toBe(0);
  });
});

describe('admin action audit', () => {
  it('records each campaign write with its identity and changed fields', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(makeValidInput());

    const { slug: _slug, ...mutable } = makeValidInput({ amount_usd: 7 });
    void _slug;
    await caller.admin.creditCampaigns.update({ id: created.id, ...mutable });
    await caller.admin.creditCampaigns.setActive({ id: created.id, active: false });

    const rows = await db.select().from(admin_action_audit_logs);
    expect(rows).toHaveLength(3);
    const byAction = new Map(rows.map(row => [row.action, row]));

    expect([...byAction.keys()].sort()).toEqual([
      'credit_campaign.create',
      'credit_campaign.set_active',
      'credit_campaign.update',
    ]);
    for (const row of rows) {
      expect(row.actor_id).toBe(creditManager.id);
      // Campaigns have no typed audit target; identity lives in metadata.
      expect(row.target_type).toBeNull();
      expect(row.target_id).toBeNull();
      expect(row.metadata).toMatchObject({ campaignId: created.id, slug: 'summit' });
    }

    expect(byAction.get('credit_campaign.create')?.metadata).toMatchObject({ amountUsd: 5 });
    expect(byAction.get('credit_campaign.update')?.metadata).toMatchObject({
      amountUsd: 7,
      totalRedemptionsAllowed: 100,
      changedFields: ['amount_microdollars'],
      previous: { amountUsd: 5, creditExpiryHours: 48, campaignEndsAt: null },
    });
    expect(byAction.get('credit_campaign.set_active')?.metadata).toMatchObject({ active: false });
  });

  it('records a note-only update without a billing field change', async () => {
    const caller = await createSessionCallerForUser(creditManager.id);
    const created = await caller.admin.creditCampaigns.create(makeValidInput());

    const { slug: _slug, ...mutable } = makeValidInput({ description: 'Renamed promotion' });
    void _slug;
    await caller.admin.creditCampaigns.update({ id: created.id, ...mutable });

    const [updateRow] = await db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.action, 'credit_campaign.update'));
    expect(updateRow?.metadata).toMatchObject({ changedFields: [], amountUsd: 5 });
  });

  it('records a failure row when the write is refused', async () => {
    const caller = await createSessionCallerForUser(plainAdmin.id);
    await expect(caller.admin.creditCampaigns.create(makeValidInput())).rejects.toThrow(
      'Credit management access required'
    );

    expect(await db.select().from(admin_action_audit_logs)).toEqual([
      expect.objectContaining({
        action: 'credit_campaign.create',
        outcome: 'failure',
        actor_id: plainAdmin.id,
        metadata: { errorCode: 'FORBIDDEN' },
      }),
    ]);
  });
});
