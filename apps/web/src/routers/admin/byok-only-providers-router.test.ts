import { beforeEach, describe, expect, it } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config, type User } from '@kilocode/db/schema';
import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSessionCallerForUser } from '@/routers/test-utils';

let admin: User;
let nonAdmin: User;

const config: ByokOnlyProvidersConfig = {
  rules: [
    {
      includes: ['openai', 'gpt'],
      excludes: ['gpt-oss'],
      providers: ['amazon-bedrock'],
      includePaidEnterprise: true,
    },
    {
      includes: ['claude'],
      providers: ['anthropic', 'google-vertex'],
      includePaidEnterprise: false,
    },
  ],
};

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `byok-only-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `byok-only-user-${Math.random()}@example.com`,
  });
});

describe('adminByokOnlyProvidersRouter', () => {
  it('rejects a non-admin caller', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(caller.admin.byokOnlyProviders.get()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    await expect(caller.admin.byokOnlyProviders.set({ config })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('returns the default when no row exists', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(caller.admin.byokOnlyProviders.get()).resolves.toEqual({
      config: null,
      defaultConfig: DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG,
    });
  });

  it('returns the default when the column is null', async () => {
    await db.insert(ai_gateway_config).values({ config: {} });
    const caller = await createSessionCallerForUser(admin.id);
    await expect(caller.admin.byokOnlyProviders.get()).resolves.toEqual({
      config: null,
      defaultConfig: DEFAULT_BYOK_ONLY_PROVIDERS_CONFIG,
    });
  });

  it('stores, updates, and clears the config without touching other columns', async () => {
    const preferredModels = { models: ['provider/model-a'] };
    await db.insert(ai_gateway_config).values({
      config: { vercel_routing_opt_out_models: [] },
      preferred_models: preferredModels,
    });
    const caller = await createSessionCallerForUser(admin.id);

    await caller.admin.byokOnlyProviders.set({ config });
    expect((await caller.admin.byokOnlyProviders.get()).config).toEqual(config);

    const updated: ByokOnlyProvidersConfig = { rules: [config.rules[1]] };
    await caller.admin.byokOnlyProviders.set({ config: updated });
    expect((await caller.admin.byokOnlyProviders.get()).config).toEqual(updated);

    await caller.admin.byokOnlyProviders.set({ config: null });
    expect((await caller.admin.byokOnlyProviders.get()).config).toBeNull();

    const [row] = await db.select().from(ai_gateway_config);
    expect(row).toMatchObject({
      config: { vercel_routing_opt_out_models: [] },
      preferred_models: preferredModels,
    });
  });

  it('stores an empty rule list as an explicit "no restrictions" config', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.byokOnlyProviders.set({ config: { rules: [] } });
    expect((await caller.admin.byokOnlyProviders.get()).config).toEqual({ rules: [] });
  });

  it('creates the singleton row when none exists', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await caller.admin.byokOnlyProviders.set({ config });

    const [row] = await db.select().from(ai_gateway_config);
    expect(row).toMatchObject({
      id: 1,
      byok_only_providers: config,
      preferred_provider_order: null,
    });
  });

  it('rejects an unknown provider id naming it, without writing', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.byokOnlyProviders.set({
        config: {
          rules: [
            { includes: ['claude'], providers: ['not-a-provider'], includePaidEnterprise: true },
          ],
        },
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('not-a-provider'),
    });
    expect(await db.select().from(ai_gateway_config)).toEqual([]);
  });

  it('rejects an invalid config without writing', async () => {
    const caller = await createSessionCallerForUser(admin.id);
    await expect(
      caller.admin.byokOnlyProviders.set({
        config: {
          rules: [
            {
              includes: ['gpt'],
              excludes: ['gpt'],
              providers: ['amazon-bedrock'],
              includePaidEnterprise: true,
            },
          ],
        },
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await db.select().from(ai_gateway_config)).toEqual([]);
  });
});
