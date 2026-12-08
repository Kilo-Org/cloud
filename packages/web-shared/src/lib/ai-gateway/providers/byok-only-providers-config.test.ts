import { beforeEach, describe, expect, test } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import type { ByokOnlyProvidersConfig } from '@kilocode/db/schema-types';
import { readByokOnlyProvidersConfig } from '@kilocode/web-shared/lib/ai-gateway/providers/byok-only-providers-config';

describe('readByokOnlyProvidersConfig', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
  });

  test('returns no rules when no config row exists', async () => {
    expect(await readByokOnlyProvidersConfig()).toEqual({ rules: [] });
  });

  test('returns no rules when the column is null', async () => {
    await db.insert(ai_gateway_config).values({ preferred_models: { models: ['provider/a'] } });
    expect(await readByokOnlyProvidersConfig()).toEqual({ rules: [] });
  });

  test('reads the stored config, including one without rules', async () => {
    const config: ByokOnlyProvidersConfig = {
      rules: [{ includes: ['gpt'], providers: ['azure'], includePaidEnterprise: false }],
    };
    await db.insert(ai_gateway_config).values({ byok_only_providers: config });
    expect(await readByokOnlyProvidersConfig()).toEqual(config);

    await db
      .update(ai_gateway_config)
      .set({ byok_only_providers: { rules: [] } })
      .where(eq(ai_gateway_config.id, 1));
    expect(await readByokOnlyProvidersConfig()).toEqual({ rules: [] });
  });

  test('throws on an invalid stored config', async () => {
    await db.insert(ai_gateway_config).values({
      byok_only_providers: { rules: [{ includes: ['gpt'], providers: ['azure'] }] } as never,
    });
    await expect(readByokOnlyProvidersConfig()).rejects.toThrow();
  });
});
