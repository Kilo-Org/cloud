import { beforeEach, describe, expect, it } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config, type User } from '@kilocode/db/schema';
import type { CustomPricingConfig } from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';

let admin: User;
let nonAdmin: User;

const config: CustomPricingConfig = {
  free_models: ['vendor/model-a', 'vendor/model-b:free'],
  expensive_models: ['vendor/model-pro'],
};

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `custom-pricing-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `custom-pricing-user-${Math.random()}@example.com`,
  });
});

describe('adminCustomPricingRouter', () => {
  it('rejects a non-admin caller', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(caller.admin.customPricing.get()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.admin.customPricing.set({ config })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('returns null when unset', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(caller.admin.customPricing.get()).resolves.toEqual({
      config: null,
    });
  });

  it('stores, updates, and clears the config without touching other columns', async () => {
    const preferredModels = { models: ['provider/model-a'] };
    await db.insert(ai_gateway_config).values({
      config: { vercel_routing_opt_out_models: [] },
      preferred_models: preferredModels,
    });
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.customPricing.set({ config });
    expect((await caller.admin.customPricing.get()).config).toEqual(config);

    await caller.admin.customPricing.set({ config: { free_models: [] } });
    expect((await caller.admin.customPricing.get()).config).toEqual({
      free_models: [],
      expensive_models: [],
    });

    await caller.admin.customPricing.set({ config: null });
    expect((await caller.admin.customPricing.get()).config).toBeNull();

    const [row] = await db.select().from(ai_gateway_config);
    expect(row).toMatchObject({
      config: { vercel_routing_opt_out_models: [] },
      preferred_models: preferredModels,
      custom_pricing: null,
    });
  });

  it('rejects an invalid config without writing', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.customPricing.set({
        config: { free_models: ['vendor/model-a', 'vendor/model-a'] },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('Duplicate model'),
    });
    expect(await db.select().from(ai_gateway_config)).toEqual([]);
  });
});
