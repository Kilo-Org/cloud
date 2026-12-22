import { beforeEach, describe, expect, it } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config, type User } from '@kilocode/db/schema';
import {
  VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT,
  VercelModelIdOverridesConfigSchema,
} from '@kilocode/db/schema-types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { createSessionCallerForUser } from '@/routers/test-utils';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
  getVercelModelsMetadataFromDatabase: jest.fn(),
}));

function catalog(...ids: string[]) {
  return Object.fromEntries(ids.map(id => [id, { id, name: id, endpoints: [] }]));
}

let admin: User;
let nonAdmin: User;

beforeEach(async () => {
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `vercel-model-id-overrides-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `vercel-model-id-overrides-user-${Math.random()}@example.com`,
  });
});

describe('VercelModelIdOverridesConfigSchema', () => {
  it('rejects duplicate OpenRouter model IDs', () => {
    const override = { openrouter_model_id: 'meta/muse-wonder', vercel_model_id: 'meta/a' };
    expect(
      VercelModelIdOverridesConfigSchema.safeParse({ overrides: [override, override] }).success
    ).toBe(false);
  });

  it('rejects more than the maximum number of overrides', () => {
    const overrides = Array.from({ length: VERCEL_MODEL_ID_OVERRIDES_MAX_COUNT + 1 }, (_, i) => ({
      openrouter_model_id: `provider/model-${i}`,
      vercel_model_id: `provider/model-${i}`,
    }));
    expect(VercelModelIdOverridesConfigSchema.safeParse({ overrides }).success).toBe(false);
  });
});

describe('adminVercelModelIdOverridesRouter', () => {
  it('rejects a non-admin caller', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(caller.admin.vercelModelIdOverrides.list()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('returns no mappings when the model IDs match', async () => {
    jest
      .mocked(getOpenRouterModelsMetadataFromDatabase)
      .mockResolvedValue(catalog('openai/gpt-4o'));
    jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue(catalog('openai/gpt-4o'));
    const caller = await createSessionCallerForUser(admin.id);
    await expect(caller.admin.vercelModelIdOverrides.list()).resolves.toEqual({ items: [] });
  });

  it('shows built-in mappings only for matching catalog entries with different IDs', async () => {
    jest
      .mocked(getOpenRouterModelsMetadataFromDatabase)
      .mockResolvedValue(catalog('qwen/qwen3-32b', 'qwen/openrouter-only', 'cohere/embed-v4'));
    jest
      .mocked(getVercelModelsMetadataFromDatabase)
      .mockResolvedValue(catalog('alibaba/qwen3-32b', 'cohere/embed-v4.0'));
    const caller = await createSessionCallerForUser(admin.id);
    await expect(caller.admin.vercelModelIdOverrides.list()).resolves.toEqual({
      items: [
        { openrouter_model_id: 'cohere/embed-v4', vercel_model_id: 'cohere/embed-v4.0' },
        { openrouter_model_id: 'qwen/qwen3-32b', vercel_model_id: 'alibaba/qwen3-32b' },
      ],
    });
  });

  it('merges stored overrides with built-ins, preferring the override and skipping identical IDs', async () => {
    jest
      .mocked(getOpenRouterModelsMetadataFromDatabase)
      .mockResolvedValue(catalog('qwen/qwen3-32b', 'mistralai/mistral-large', 'z-ai/glm-4.5'));
    jest
      .mocked(getVercelModelsMetadataFromDatabase)
      .mockResolvedValue(catalog('alibaba/qwen3-32b', 'mistral/mistral-large', 'zai/glm-4.5'));
    await db.insert(ai_gateway_config).values({
      vercel_model_id_overrides: {
        overrides: [
          { openrouter_model_id: 'qwen/qwen3-32b', vercel_model_id: 'alibaba/qwen-3-32b-custom' },
          { openrouter_model_id: 'z-ai/glm-4.5', vercel_model_id: 'z-ai/glm-4.5' },
          {
            openrouter_model_id: 'example/unmapped-model',
            vercel_model_id: 'example/unmapped-model-1.0',
          },
        ],
      },
    });

    const caller = await createSessionCallerForUser(admin.id);
    await expect(caller.admin.vercelModelIdOverrides.list()).resolves.toEqual({
      items: [
        {
          openrouter_model_id: 'example/unmapped-model',
          vercel_model_id: 'example/unmapped-model-1.0',
        },
        {
          openrouter_model_id: 'mistralai/mistral-large',
          vercel_model_id: 'mistral/mistral-large',
        },
        {
          openrouter_model_id: 'qwen/qwen3-32b',
          vercel_model_id: 'alibaba/qwen-3-32b-custom',
        },
      ],
    });
  });
});
