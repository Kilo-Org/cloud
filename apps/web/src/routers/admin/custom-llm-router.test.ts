import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { db, readDb, cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import {
  ai_gateway_metadata_cache,
  custom_llm2,
  modelsByProvider,
  type User,
} from '@kilocode/db/schema';
import {
  invalidateProviderSlugsCache,
  openRouterProvidersSource,
  PROVIDER_SLUGS_CACHE_TTL_MS,
} from '@/lib/providers/openrouter/sync-providers';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  createSessionCallerForRouter,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { adminCustomLlmRouter } from './custom-llm-router';
import { resetAdminNetworkConfigForTest } from '@kilocode/web-shared/lib/admin/admin-network';
import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import { KILO_ORGANIZATION_ID } from '@kilocode/app-shared/organizations';
import { parseCustomLlmRows } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/custom-llm-catalog';
import { decryptCustomLlmCredentials } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/credentials-encryption';
import {
  TEST_BYOK_DATA_KEY,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';
import { eq, sql } from 'drizzle-orm';
import type {
  CustomLlmCredentialsEnvelope,
  CustomLlmDefinition,
  ModelPricing,
} from '@kilocode/db/schema-types';
import type { GatewayModelWithEndpoints } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import { getOpenRouterModelsMetadataFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';

const testRouter = createTRPCRouter({
  admin: createTRPCRouter({ customLlm: adminCustomLlmRouter }),
});
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => ({
  ...jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  ),
  getOpenRouterModelsMetadataFromDatabase: jest.fn(),
}));

let admin: User;
let nonAdmin: User;

const validDefinition: CustomLlmDefinition = {
  internal_id: 'custom-gpt-4',
  display_name: 'Custom GPT-4',
  context_length: 128000,
  max_completion_tokens: 4096,
  base_url: 'https://api.openai.com/v1',
  organization_ids: ['00000000-0000-4000-8000-000000000100'],
  group_ids: ['00000000-0000-4000-8000-000000000123'],
};

const publicDefinition: CustomLlmDefinition = {
  internal_id: 'upstream-model',
  display_name: 'Public model',
  context_length: 128000,
  max_completion_tokens: 4096,
  base_url: 'https://upstream.example.com/v1',
  public: { inference_providers: ['acme'], description: 'A public custom model' },
};

const kms = useFakeByokKms();

function decryptStoredCredentials(envelope: CustomLlmCredentialsEnvelope) {
  return JSON.parse(decryptApiKey(envelope.encrypted_data, TEST_BYOK_DATA_KEY));
}

beforeEach(async () => {
  invalidateProviderSlugsCache();
  jest
    .mocked(getOpenRouterModelsMetadataFromDatabase)
    .mockResolvedValue({ 'openai/gpt-4o': {} as GatewayModelWithEndpoints });
  await cleanupDbForTest();
  admin = await insertTestUser({
    google_user_email: `custom-llm-admin-${Math.random()}@admin.example.com`,
    is_admin: true,
  });
  nonAdmin = await insertTestUser({
    google_user_email: `custom-llm-user-${Math.random()}@example.com`,
  });
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('adminCustomLlmRouter', () => {
  it('rejects a non-admin caller', async () => {
    const caller = await createSessionCallerForUser(nonAdmin.id);
    await expect(caller.admin.customLlm.list()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  describe('listProviderSlugs', () => {
    const listProviderSlugs = async () =>
      (await createSessionCallerForUser(admin.id)).admin.customLlm.listProviderSlugs();
    const provider = (slug: string) => ({
      name: slug,
      displayName: slug,
      slug,
      dataPolicy: { training: false, retainsPrompts: false, canPublish: false },
    });

    it('returns null before the first provider sync', async () => {
      await expect(listProviderSlugs()).resolves.toBeNull();
    });

    it('lists snapshot and OpenRouter providers but not BYOK-only ones', async () => {
      await db.insert(modelsByProvider).values({
        data: {
          providers: [
            { ...provider('deepinfra'), models: [] },
            { ...provider('synthetic'), byokOnly: true, models: [] },
          ],
          total_providers: 2,
          total_models: 0,
          generated_at: '2026-12-24T00:00:00.000Z',
        },
      });
      await expect(listProviderSlugs()).resolves.toEqual({
        existing: ['deepinfra'],
        byokOnly: expect.arrayContaining(['synthetic']),
      });

      const openRouterSlugs = Array.from({ length: 10 }, (_, index) => `idle-${index}`);
      await db.insert(ai_gateway_metadata_cache).values({
        url: openRouterProvidersSource.url,
        data: { data: openRouterSlugs.map(provider) },
      });
      invalidateProviderSlugsCache();
      await expect(listProviderSlugs()).resolves.toMatchObject({
        existing: ['deepinfra', ...openRouterSlugs],
      });
    });

    async function insertSnapshot(slug: string) {
      await db.insert(modelsByProvider).values({
        data: {
          providers: [{ ...provider(slug), models: [] }],
          total_providers: 1,
          total_models: 0,
          generated_at: '2026-12-24T00:00:00.000Z',
        },
      });
    }

    it('reuses cached slugs within the TTL without querying again', async () => {
      await insertSnapshot('deepinfra');
      const caller = await createSessionCallerForUser(admin.id);
      const selectSpy = jest.spyOn(readDb, 'select');

      await expect(caller.admin.customLlm.listProviderSlugs()).resolves.toEqual({
        existing: ['deepinfra'],
        byokOnly: expect.arrayContaining(['synthetic']),
      });
      await expect(caller.admin.customLlm.listProviderSlugs()).resolves.toEqual({
        existing: ['deepinfra'],
        byokOnly: expect.arrayContaining(['synthetic']),
      });

      expect(selectSpy).toHaveBeenCalledTimes(2);
    });

    it('coalesces concurrent cache misses into one load', async () => {
      await insertSnapshot('deepinfra');
      const caller = await createSessionCallerForUser(admin.id);
      const selectSpy = jest.spyOn(readDb, 'select');

      const [first, second] = await Promise.all([
        caller.admin.customLlm.listProviderSlugs(),
        caller.admin.customLlm.listProviderSlugs(),
      ]);

      expect(first).toEqual({
        existing: ['deepinfra'],
        byokOnly: expect.arrayContaining(['synthetic']),
      });
      expect(second).toEqual(first);
      const third = await caller.admin.customLlm.listProviderSlugs();
      expect(third).toEqual(first);
      expect(selectSpy).toHaveBeenCalledTimes(2);
    });

    it('does not cache a missing snapshot', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const selectSpy = jest.spyOn(readDb, 'select');

      await expect(caller.admin.customLlm.listProviderSlugs()).resolves.toBeNull();
      await expect(caller.admin.customLlm.listProviderSlugs()).resolves.toBeNull();

      expect(selectSpy).toHaveBeenCalledTimes(4);
    });

    it('refreshes after the cache TTL expires', async () => {
      await insertSnapshot('deepinfra');
      const caller = await createSessionCallerForUser(admin.id);
      const selectSpy = jest.spyOn(readDb, 'select');
      let nowMs = 1_000_000;
      jest.spyOn(Date, 'now').mockImplementation(() => nowMs);

      await caller.admin.customLlm.listProviderSlugs();
      nowMs += PROVIDER_SLUGS_CACHE_TTL_MS - 1;
      await caller.admin.customLlm.listProviderSlugs();
      expect(selectSpy).toHaveBeenCalledTimes(2);

      nowMs += 1;
      await caller.admin.customLlm.listProviderSlugs();
      expect(selectSpy).toHaveBeenCalledTimes(4);
    });

    it('does not cache a rejected load and retries immediately', async () => {
      await insertSnapshot('deepinfra');
      const caller = await createSessionCallerForUser(admin.id);
      const selectSpy = jest.spyOn(readDb, 'select');
      selectSpy.mockImplementationOnce(() => {
        throw new Error('read failed');
      });

      await expect(caller.admin.customLlm.listProviderSlugs()).rejects.toThrow('read failed');
      await expect(caller.admin.customLlm.listProviderSlugs()).resolves.toEqual({
        existing: ['deepinfra'],
        byokOnly: expect.arrayContaining(['synthetic']),
      });
    });

    it('does not let a load started before invalidation repopulate the cache', async () => {
      await insertSnapshot('stale-provider');
      const [snapshotRow] = await db
        .select({ data: modelsByProvider.data })
        .from(modelsByProvider)
        .limit(1);
      const caller = await createSessionCallerForUser(admin.id);
      let release!: () => void;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      let loadStarted!: () => void;
      const started = new Promise<void>(resolve => {
        loadStarted = resolve;
      });
      const selectSpy = jest.spyOn(readDb, 'select');
      selectSpy.mockImplementationOnce(() => {
        loadStarted();
        return {
          from: () => ({
            orderBy: () => ({
              limit: () => gate.then(() => [snapshotRow]),
            }),
          }),
        } as unknown as ReturnType<typeof readDb.select>;
      });

      const first = caller.admin.customLlm.listProviderSlugs();
      await started;
      invalidateProviderSlugsCache();
      await db.delete(modelsByProvider).where(sql`true`);
      await insertSnapshot('fresh-provider');
      release();

      await expect(first).resolves.toMatchObject({ existing: ['stale-provider'] });
      await expect(caller.admin.customLlm.listProviderSlugs()).resolves.toMatchObject({
        existing: ['fresh-provider'],
      });
      expect(selectSpy).toHaveBeenCalledTimes(4);
    });
  });

  describe('upsert', () => {
    it.each<[string, string, CustomLlmDefinition]>([
      [
        'public',
        'acme/model',
        {
          ...publicDefinition,
          public: { inference_providers: ['acme', 'synthetic'], description: 'A public model' },
        },
      ],
      [
        'partner',
        'openai/gpt-4o',
        {
          ...publicDefinition,
          public: undefined,
          partner: { inference_provider: 'synthetic' },
          pricing: [{ start_context_length: 0, input: 1, output: 2 }],
        },
      ],
    ])(
      'rejects a %s custom LLM under a BYOK-only provider',
      async (_kind, public_id, definition) => {
        const caller = await createSessionCallerForUser(admin.id);
        await expect(
          caller.admin.customLlm.upsert({
            public_id,
            definition,
            credentials: { type: 'api_key', api_key: 'sk-test' },
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringMatching(/BYOK-only provider.*: synthetic$/),
        });
      }
    );

    it('creates a new custom LLM with encrypted API key and clean definition', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-1';

      const result = await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-test-secret-key-123' },
      });

      expect(result.public_id).toBe(publicId);
      expect(result.definition.display_name).toBe('Custom GPT-4');
      expect(result.definition.group_ids).toEqual(validDefinition.group_ids);
      expect((result.definition as Record<string, unknown>).api_key).toBeUndefined();
      expect((result as Record<string, unknown>).encrypted_api_key).toBeUndefined();

      // Verify row in DB has encrypted key and clean definition
      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));

      expect(row).toBeDefined();
      expect(row.encrypted_api_key).toBeDefined();
      expect((row.definition as Record<string, unknown>).api_key).toBeUndefined();
      const decrypted = decryptStoredCredentials(row.encrypted_api_key!);
      expect(decrypted.api_key).toBe('sk-test-secret-key-123');
      await expect(decryptCustomLlmCredentials(row.encrypted_api_key!)).resolves.toEqual({
        type: 'api_key',
        api_key: 'sk-test-secret-key-123',
      });
    });

    it('binds the stored credentials to the Kilo organization in the KMS context', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-kms-context';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-test-secret-key-123' },
      });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row.encrypted_api_key?.key_id).toEqual(expect.any(String));
      const dataKeyRequests = kms.requests.filter(request => request.path === '/data-key');
      expect(dataKeyRequests).toHaveLength(1);
      expect(dataKeyRequests[0].body).toMatchObject({
        key_id: row.encrypted_api_key?.key_id,
        owner_type: 'organization',
        owner_id: KILO_ORGANIZATION_ID,
        provider_id: 'custom-llm',
        actor_user_id: admin.id,
      });
    });

    it.each([false, true])(
      'creates a custom LLM without an internal ID and with disable_url_suffix=%s',
      async disableUrlSuffix => {
        const caller = await createSessionCallerForUser(admin.id);
        const publicId = 'kilo-internal/test-model-no-internal-id';
        const definition: CustomLlmDefinition = {
          ...validDefinition,
          base_url: 'https://api.example.com/custom/messages',
          disable_url_suffix: disableUrlSuffix,
        };
        delete definition.internal_id;

        const result = await caller.admin.customLlm.upsert({
          public_id: publicId,
          definition,
          credentials: { type: 'api_key', api_key: 'sk-test-secret' },
        });

        expect(result.definition).toEqual(definition);
        expect(result.definition).not.toHaveProperty('internal_id');

        const [row] = await db
          .select()
          .from(custom_llm2)
          .where(eq(custom_llm2.public_id, publicId));
        expect(row?.definition).toEqual(definition);
        expect(row?.definition).not.toHaveProperty('internal_id');

        const listResult = await caller.admin.customLlm.list();
        expect(listResult.items.find(item => item.public_id === publicId)?.definition).toEqual(
          definition
        );
      }
    );

    it('creates a new custom LLM with Google Service Account credentials', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-gsa';

      const gsa = {
        type: 'service_account' as const,
        project_id: 'test-project',
        private_key_id: 'pkid',
        private_key: 'pk-secret',
        client_email: 'svc@test-project.iam.gserviceaccount.com',
        client_id: '123',
        auth_uri: 'https://accounts.google.com/o/oauth2/auth',
        token_uri: 'https://oauth2.googleapis.com/token',
        auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
        client_x509_cert_url: 'https://www.googleapis.com/robot/v1/metadata/x509/svc',
      };

      const result = await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: gsa,
      });

      expect(result.public_id).toBe(publicId);

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row).toBeDefined();
      expect(row.encrypted_api_key).toBeDefined();
      const decrypted = decryptStoredCredentials(row.encrypted_api_key!);
      expect(decrypted.type).toBe('service_account');
      expect(decrypted.project_id).toBe('test-project');
      expect(decrypted.private_key).toBe('pk-secret');
    });

    it('creates a new custom LLM with Amazon Bedrock IAM credentials', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-bedrock';
      const credentials = {
        type: 'aws_bedrock' as const,
        region: 'us-east-1',
        access_key_id: 'AKIDEXAMPLE',
        secret_access_key: 'bedrock-secret',
      };

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: {
          ...validDefinition,
          base_url: 'https://bedrock-runtime.us-east-1.amazonaws.com/openai/v1',
        },
        credentials,
      });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row?.encrypted_api_key).toBeDefined();
      expect(JSON.stringify(row?.definition)).not.toContain('bedrock-secret');
      expect(decryptStoredCredentials(row.encrypted_api_key!)).toEqual(credentials);
    });

    it('rejects creating new custom LLM when credentials are completely missing', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-no-key';

      await expect(
        caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: validDefinition,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('Credentials are required'),
      });
    });

    it('updates existing custom LLM preserving existing encrypted key when credentials are omitted', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-update-preserve';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-initial-secret' },
      });

      const updated = await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: {
          ...validDefinition,
          display_name: 'Updated Name',
        },
      });

      expect(updated.definition.display_name).toBe('Updated Name');

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      const decrypted = decryptStoredCredentials(row.encrypted_api_key!);
      expect(decrypted.api_key).toBe('sk-initial-secret');
    });

    it.each([
      ['host', 'https://attacker.example.com/v1'],
      ['subdomain', 'https://sub.api.openai.com/v1'],
      ['port', 'https://api.openai.com:8443/v1'],
      ['scheme', 'http://api.openai.com/v1'],
    ])('rejects an omitted credential when base_url changes %s', async (_change, base_url) => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-origin-change';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'origin-change-test-key' },
      });
      const [originalRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, publicId));

      await expect(
        caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: { ...validDefinition, base_url },
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('base_url origin'),
      });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row?.definition).toEqual(originalRow?.definition);
      expect(row?.encrypted_api_key).toEqual(originalRow?.encrypted_api_key);
    });

    it('keeps existing credentials when base_url changes only path, host case, or default port', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-same-origin';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'same-origin-test-key' },
      });
      const [originalRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, publicId));

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: { ...validDefinition, base_url: 'https://API.OPENAI.COM:443/v2' },
      });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row?.definition.base_url).toBe('https://API.OPENAI.COM:443/v2');
      expect(row?.encrypted_api_key).toEqual(originalRow?.encrypted_api_key);
      const decrypted = decryptStoredCredentials(row.encrypted_api_key!);
      expect(decrypted.api_key).toBe('same-origin-test-key');
    });

    it.each(['data:text/plain,hello', 'not a url'])(
      'fails closed when the stored base_url is %s',
      async storedBaseUrl => {
        const caller = await createSessionCallerForUser(admin.id);
        const publicId = 'kilo-internal/test-model-unparseable-origin';

        await caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: validDefinition,
          credentials: { type: 'api_key', api_key: 'unparseable-origin-test-key' },
        });
        await db
          .update(custom_llm2)
          .set({
            definition: {
              ...validDefinition,
              base_url: storedBaseUrl,
            } as CustomLlmDefinition,
          })
          .where(eq(custom_llm2.public_id, publicId));

        await expect(
          caller.admin.customLlm.upsert({
            public_id: publicId,
            definition: validDefinition,
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('base_url origin'),
        });
      }
    );

    it('allows a cross-origin base_url update when new credentials are provided', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-origin-rotate';
      const base_url = 'https://attacker.example.com/v1';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'origin-rotate-test-key' },
      });

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: { ...validDefinition, base_url },
        credentials: { type: 'api_key', api_key: 'new-host-test-key' },
      });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row?.definition.base_url).toBe(base_url);
      const decrypted = decryptStoredCredentials(row.encrypted_api_key!);
      expect(decrypted.api_key).toBe('new-host-test-key');
    });

    it('clears an omitted internal ID on update while preserving the suffix flag and credentials', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-update-no-internal-id';
      const definition: CustomLlmDefinition = {
        ...validDefinition,
        disable_url_suffix: true,
      };

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition,
        credentials: { type: 'api_key', api_key: 'sk-test-secret' },
      });
      const [originalRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, publicId));

      delete definition.internal_id;
      const updated = await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition,
      });

      expect(updated.definition).toEqual(definition);
      expect(updated.definition).not.toHaveProperty('internal_id');

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row?.definition).toEqual(definition);
      expect(row?.definition).not.toHaveProperty('internal_id');
      expect(row?.encrypted_api_key).toEqual(originalRow?.encrypted_api_key);
    });

    it('updates existing custom LLM rotating encrypted key when new credentials are provided', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-update-rotate';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-initial-secret' },
      });

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-rotated-secret' },
      });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      const decrypted = decryptStoredCredentials(row.encrypted_api_key!);
      expect(decrypted.api_key).toBe('sk-rotated-secret');
    });
  });

  describe('pricing', () => {
    const credentials = { type: 'api_key', api_key: 'sk-pricing-secret' } as const;
    const pricingTiers: ModelPricing = [
      {
        start_context_length: 0,
        input: 2,
        output: 8,
        cache_read: 0.5,
      },
      {
        start_context_length: 128_000,
        input: 4,
        output: 16,
      },
    ];

    it('stores a custom LLM with valid pricing tiers', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-priced';

      const result = await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: { ...validDefinition, pricing: pricingTiers },
        credentials,
      });

      expect(result.definition.pricing).toEqual(pricingTiers);

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row?.definition.pricing).toEqual(pricingTiers);
    });

    it('rejects pricing whose first tier does not start at context length 0', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-bad-pricing';

      await expect(
        caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: {
            ...validDefinition,
            pricing: [{ ...pricingTiers[0], start_context_length: 1000 }],
          },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));
      expect(row).toBeUndefined();
    });

    it.each(['stealth/test-model', 'kilo-internal/test-model-free'])(
      'rejects pricing for the free model id %s',
      async publicId => {
        const caller = await createSessionCallerForUser(admin.id);

        await expect(
          caller.admin.customLlm.upsert({
            public_id: publicId,
            definition: { ...validDefinition, pricing: pricingTiers },
            credentials,
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: expect.stringContaining('pricing must not be set'),
        });
      }
    );

    it('rejects adding pricing to an existing custom LLM with a free model id', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-free';
      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials,
      });

      await expect(
        caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: { ...validDefinition, pricing: pricingTiers },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rejects copying a priced custom LLM to a free model id', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await caller.admin.customLlm.upsert({
        public_id: 'kilo-internal/test-model-priced',
        definition: { ...validDefinition, pricing: pricingTiers },
        credentials,
      });

      await expect(
        caller.admin.customLlm.copy({
          source_public_id: 'kilo-internal/test-model-priced',
          public_id: 'kilo-internal/test-model-priced-free',
          display_name: 'Copied model',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('pricing must not be set'),
      });
    });

    it('stores may_train_on_prompts with pricing', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: 'kilo-internal/test-model-zdr',
        definition: { ...validDefinition, pricing: pricingTiers, may_train_on_prompts: false },
        credentials,
      });

      expect(result.definition.may_train_on_prompts).toBe(false);
    });

    it('rejects may_train_on_prompts without pricing', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'kilo-internal/test-model-zdr',
          definition: { ...validDefinition, may_train_on_prompts: false },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('list', () => {
    it('lists custom LLMs without exposing encrypted_api_key in payload', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-list';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-secret-never-expose' },
      });

      const listResult = await caller.admin.customLlm.list();
      const item = listResult.items.find(i => i.public_id === publicId);

      expect(item).toBeDefined();
      expect(item!.public_id).toBe(publicId);
      expect((item as Record<string, unknown>).encrypted_api_key).toBeUndefined();
    });
  });

  describe('copy', () => {
    it('rejects a copy of a custom LLM stored under a BYOK-only provider', async () => {
      await db.insert(custom_llm2).values({
        public_id: 'acme/source',
        definition: {
          ...publicDefinition,
          public: { inference_providers: ['synthetic'], description: 'A public model' },
        },
      });
      const caller = await createSessionCallerForUser(admin.id);
      await expect(
        caller.admin.customLlm.copy({
          source_public_id: 'acme/source',
          public_id: 'acme/copy',
          display_name: 'Copy',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringMatching(/BYOK-only provider.*: synthetic$/),
      });
    });

    it('copies a custom LLM with its encrypted credentials and new IDs and name', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const sourcePublicId = 'kilo-internal/test-model-copy-source';
      const copiedPublicId = 'kilo-internal/test-model-copy-target';

      await caller.admin.customLlm.upsert({
        public_id: sourcePublicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-secret-to-copy' },
      });

      const result = await caller.admin.customLlm.copy({
        source_public_id: sourcePublicId,
        public_id: copiedPublicId,
        display_name: 'Copied GPT-4',
        internal_id: 'copied-gpt-4',
      });

      expect(result).toEqual({
        public_id: copiedPublicId,
        definition: {
          ...validDefinition,
          display_name: 'Copied GPT-4',
          internal_id: 'copied-gpt-4',
        },
      });

      const [sourceRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, sourcePublicId));
      const [copiedRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, copiedPublicId));

      expect(copiedRow?.definition).toEqual({
        ...validDefinition,
        display_name: 'Copied GPT-4',
        internal_id: 'copied-gpt-4',
      });
      expect(copiedRow?.encrypted_api_key).toEqual(sourceRow?.encrypted_api_key);
      expect((result as Record<string, unknown>).encrypted_api_key).toBeUndefined();
    });

    it.each(['source-model', undefined])(
      'copies without an internal ID when the source internal ID is %s, preserving other fields',
      async sourceInternalId => {
        const caller = await createSessionCallerForUser(admin.id);
        const sourcePublicId = 'kilo-internal/test-model-copy-optional-id-source';
        const copiedPublicId = 'kilo-internal/test-model-copy-optional-id-target';
        const sourceDefinition: CustomLlmDefinition = {
          ...validDefinition,
          internal_id: sourceInternalId,
          disable_url_suffix: true,
        };

        await caller.admin.customLlm.upsert({
          public_id: sourcePublicId,
          definition: sourceDefinition,
          credentials: { type: 'api_key', api_key: 'sk-source-secret' },
        });

        const result = await caller.admin.customLlm.copy({
          source_public_id: sourcePublicId,
          public_id: copiedPublicId,
          display_name: 'Copied model without internal ID',
        });
        const copiedDefinition = {
          ...sourceDefinition,
          display_name: 'Copied model without internal ID',
        };
        delete copiedDefinition.internal_id;

        expect(result).toEqual({ public_id: copiedPublicId, definition: copiedDefinition });
        expect(result.definition).not.toHaveProperty('internal_id');

        const [sourceRow] = await db
          .select()
          .from(custom_llm2)
          .where(eq(custom_llm2.public_id, sourcePublicId));
        const [copiedRow] = await db
          .select()
          .from(custom_llm2)
          .where(eq(custom_llm2.public_id, copiedPublicId));

        expect(sourceRow?.definition).toEqual(sourceDefinition);
        expect(copiedRow?.definition).toEqual(copiedDefinition);
        expect(copiedRow?.definition).not.toHaveProperty('internal_id');
        expect(copiedRow?.encrypted_api_key).toEqual(sourceRow?.encrypted_api_key);
      }
    );

    describe('from a generate_content source', () => {
      const sourcePublicId = 'kilo-internal/test-gemini-copy-source';
      const copiedPublicId = 'kilo-internal/test-gemini-copy-target';
      const geminiDefinition: CustomLlmDefinition = {
        ...validDefinition,
        internal_id: 'gemini-source',
        base_url: 'https://generativelanguage.googleapis.com/v1beta',
        api_kinds: ['chat_completions', 'generate_content'],
      };

      beforeEach(async () => {
        const caller = await createSessionCallerForUser(admin.id);
        await caller.admin.customLlm.upsert({
          public_id: sourcePublicId,
          definition: geminiDefinition,
          credentials: { type: 'api_key', api_key: 'sk-source-secret' },
        });
      });

      it('rejects a copy without an internal ID and stores no row', async () => {
        const caller = await createSessionCallerForUser(admin.id);

        await expect(
          caller.admin.customLlm.copy({
            source_public_id: sourcePublicId,
            public_id: copiedPublicId,
            display_name: 'Copied Gemini',
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message:
            'internal_id: api_kinds with generate_content needs internal_id, the upstream model',
        });

        const rows = await db.select().from(custom_llm2);
        expect(rows.map(row => row.public_id)).toEqual([sourcePublicId]);
        expect(rows[0].definition).toEqual(geminiDefinition);
      });

      it('copies with an internal ID to a row the catalog can parse', async () => {
        const caller = await createSessionCallerForUser(admin.id);

        await caller.admin.customLlm.copy({
          source_public_id: sourcePublicId,
          public_id: copiedPublicId,
          display_name: 'Copied Gemini',
          internal_id: 'gemini-copy',
        });

        const rows = await db.select().from(custom_llm2);
        const sourceRow = rows.find(row => row.public_id === sourcePublicId);
        const copiedRow = rows.find(row => row.public_id === copiedPublicId);
        expect(copiedRow?.encrypted_api_key).toEqual(sourceRow?.encrypted_api_key);
        expect(parseCustomLlmRows(rows)).toContainEqual({
          public_id: copiedPublicId,
          definition: {
            ...geminiDefinition,
            display_name: 'Copied Gemini',
            internal_id: 'gemini-copy',
          },
          encrypted_api_key: sourceRow?.encrypted_api_key,
        });
      });
    });

    it('does not overwrite a custom LLM with the requested new ID', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const sourcePublicId = 'kilo-internal/test-model-copy-conflict-source';
      const existingPublicId = 'kilo-internal/test-model-copy-conflict-target';

      await caller.admin.customLlm.upsert({
        public_id: sourcePublicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-source-secret' },
      });
      await caller.admin.customLlm.upsert({
        public_id: existingPublicId,
        definition: { ...validDefinition, display_name: 'Existing model' },
        credentials: { type: 'api_key', api_key: 'sk-existing-secret' },
      });

      await expect(
        caller.admin.customLlm.copy({
          source_public_id: sourcePublicId,
          public_id: existingPublicId,
          display_name: 'Should not overwrite',
          internal_id: 'should-not-overwrite',
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
      });

      const [existingRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, existingPublicId));
      expect(existingRow?.definition.display_name).toBe('Existing model');
    });

    it.each(['', '   '])('rejects a copy with a blank internal ID: %j', async internalId => {
      const caller = await createSessionCallerForUser(admin.id);
      const sourcePublicId = 'kilo-internal/test-model-copy-empty-internal-id-source';
      const copiedPublicId = 'kilo-internal/test-model-copy-empty-internal-id-target';

      await caller.admin.customLlm.upsert({
        public_id: sourcePublicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-source-secret' },
      });

      await expect(
        caller.admin.customLlm.copy({
          source_public_id: sourcePublicId,
          public_id: copiedPublicId,
          display_name: 'Copied model',
          internal_id: internalId,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      const [copiedRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, copiedPublicId));
      expect(copiedRow).toBeUndefined();
    });
  });

  describe('public_id rules', () => {
    const credentials = { type: 'api_key', api_key: 'sk-secret' } as const;

    it('accepts an id without the kilo-internal/ prefix and trims it', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: '  acme/model  ',
        definition: validDefinition,
        credentials,
      });

      expect(result.public_id).toBe('acme/model');
    });

    it.each([
      ['Acme/Model', 'lowercase letters'],
      ['acme/my model', 'lowercase letters'],
      ['acme/model:free', 'must not contain ":" or "~"'],
      ['acme/model~latest', 'must not contain ":" or "~"'],
      ['kilo/model', 'must not start with'],
      ['kilo-auto/model', 'must not start with'],
      ['kilocode/model', 'must not start with'],
      ['kimi-coding/model', 'direct BYOK prefix'],
      ['private-a1b2c3d4e5/model', 'which private providers use'],
      ['openai/gpt-4o', 'OpenRouter model list'],
    ])('rejects %s', async (publicId, message) => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: validDefinition,
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining(message) });
    });

    it.each(['stealth/custom-alpha', 'acme/model-free'])(
      'accepts the free model id %s',
      async publicId => {
        const caller = await createSessionCallerForUser(admin.id);

        const result = await caller.admin.customLlm.upsert({
          public_id: publicId,
          definition: validDefinition,
          credentials,
        });

        expect(result.public_id).toBe(publicId);
      }
    );

    it('rejects an id that differs only in case from an existing custom LLM', async () => {
      await db
        .insert(custom_llm2)
        .values({ public_id: 'kilo-internal/Legacy-Model', definition: validDefinition });
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'kilo-internal/legacy-model',
          definition: validDefinition,
          credentials,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('differs only in case'),
      });
    });

    it('keeps accepting updates to an existing row with a legacy id', async () => {
      await db
        .insert(custom_llm2)
        .values({ public_id: 'kilo-internal/Legacy-Model', definition: validDefinition });
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: 'kilo-internal/Legacy-Model',
        definition: { ...validDefinition, display_name: 'Renamed' },
        credentials,
      });

      expect(result.definition.display_name).toBe('Renamed');
    });

    it('applies the same rules to the copy target', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await caller.admin.customLlm.upsert({
        public_id: 'acme/copy-source',
        definition: validDefinition,
        credentials,
      });

      await expect(
        caller.admin.customLlm.copy({
          source_public_id: 'acme/copy-source',
          public_id: 'kilo/copy',
          display_name: 'Copy',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('public definitions', () => {
    const credentials = { type: 'api_key', api_key: 'sk-secret' } as const;

    it('creates a public custom LLM', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: 'acme/public-model',
        definition: publicDefinition,
        credentials,
      });

      expect(result.definition.public).toEqual({
        inference_providers: ['acme'],
        description: 'A public custom model',
      });
    });

    it.each([
      ['organization_ids', { organization_ids: [] }],
      ['group_ids', { group_ids: ['00000000-0000-4000-8000-000000000123'] }],
      ['description', { public: { inference_providers: ['acme'], description: ' ' } }],
    ])('rejects a public definition with an invalid %s', async (_field, overrides) => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/invalid-public-model',
          definition: { ...publicDefinition, ...overrides },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    const consentPublic = {
      inference_providers: ['acme'],
      description: 'A stealth model',
      require_data_consent: true,
    };

    it('stores a free public custom LLM that requires data consent', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: 'stealth/consent-model',
        definition: { ...publicDefinition, public: consentPublic },
        credentials,
      });

      expect(result.definition.public?.require_data_consent).toBe(true);
    });

    it('rejects data consent on a model id that is not free', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/consent-model',
          definition: { ...publicDefinition, public: consentPublic },
          credentials,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('require_data_consent must not be set'),
      });
    });

    it('rejects data consent together with pricing', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/priced-consent-model',
          definition: {
            ...publicDefinition,
            public: consentPublic,
            pricing: [
              {
                start_context_length: 0,
                input: 1,
                output: 2,
              },
            ],
          },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('stores a private definition that nobody is granted yet', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const {
        organization_ids: _organizationIds,
        group_ids: _groupIds,
        ...definition
      } = validDefinition;

      const result = await caller.admin.customLlm.upsert({
        public_id: 'acme/unassigned-model',
        definition,
        credentials,
      });

      expect(result.definition.organization_ids).toBeUndefined();
    });

    it('rejects api_kinds without the API that clients use', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/api-kinds-model',
          definition: { ...publicDefinition, api_kinds: ['messages', 'responses'] },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/api-kinds-model',
          definition: { ...publicDefinition, api_kinds: ['chat_completions', 'messages'] },
          credentials,
        })
      ).resolves.toMatchObject({
        definition: { api_kinds: ['chat_completions', 'messages'] },
      });
    });

    it('rejects an inference provider that is not a lowercase slug', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/public-model',
          definition: {
            ...publicDefinition,
            public: { inference_providers: ['Acme AI'], description: 'A public custom model' },
          },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('base_url scheme', () => {
    const credentials = { type: 'api_key', api_key: 'sk-secret' } as const;
    const httpDefinition: CustomLlmDefinition = {
      ...validDefinition,
      base_url: 'http://upstream.example.com/v1',
    };
    const originalNodeEnv = process.env.NODE_ENV;
    const originalVercel = process.env.VERCEL;
    const originalNetworks = process.env.ADMIN_ALLOWED_NETWORKS;
    const allowedAddress = { 'x-vercel-forwarded-for': '203.0.113.7' };
    const setEnv = (
      key: 'NODE_ENV' | 'VERCEL' | 'ADMIN_ALLOWED_NETWORKS',
      value: string | undefined
    ) => {
      const env: Record<string, string | undefined> = process.env;
      if (value === undefined) delete env[key];
      else env[key] = value;
    };

    // Production mode enforces the admin network check, which refuses every
    // admin outside Vercel; these callers act as Vercel requests from an
    // allowed address.
    beforeEach(() => {
      setEnv('VERCEL', '1');
      setEnv('ADMIN_ALLOWED_NETWORKS', '203.0.113.7');
      resetAdminNetworkConfigForTest();
    });

    afterEach(() => {
      setEnv('NODE_ENV', originalNodeEnv);
      setEnv('VERCEL', originalVercel);
      setEnv('ADMIN_ALLOWED_NETWORKS', originalNetworks);
      resetAdminNetworkConfigForTest();
    });

    it('rejects a non-https base_url when the URL policy is enforced', async () => {
      setEnv('NODE_ENV', 'production');
      const caller = await createSessionCallerForUser(admin.id, { headers: allowedAddress });

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'kilo-internal/http-model',
          definition: httpDefinition,
          credentials,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('base_url must use https'),
      });
      const rows = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, 'kilo-internal/http-model'));
      expect(rows).toEqual([]);
    });

    it('rejects changing an existing definition to a non-https base_url when enforced', async () => {
      const caller = await createSessionCallerForUser(admin.id, { headers: allowedAddress });
      const publicId = 'kilo-internal/http-update-model';
      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials,
      });

      setEnv('NODE_ENV', 'production');

      await expect(
        caller.admin.customLlm.upsert({ public_id: publicId, definition: httpDefinition })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('base_url must use https'),
      });
    });

    it('accepts an https base_url when the URL policy is enforced', async () => {
      setEnv('NODE_ENV', 'production');
      const caller = await createSessionCallerForUser(admin.id, { headers: allowedAddress });

      const result = await caller.admin.customLlm.upsert({
        public_id: 'kilo-internal/https-model',
        definition: validDefinition,
        credentials,
      });

      expect(result.definition.base_url).toBe(validDefinition.base_url);
    });

    it('accepts a non-https base_url in the test environment', async () => {
      setEnv('NODE_ENV', 'test');
      const caller = await createSessionCallerForUser(admin.id, { headers: allowedAddress });

      const result = await caller.admin.customLlm.upsert({
        public_id: 'kilo-internal/http-model-test-env',
        definition: httpDefinition,
        credentials,
      });

      expect(result.definition.base_url).toBe(httpDefinition.base_url);
    });
  });

  describe('partner definitions', () => {
    const credentials = { type: 'api_key', api_key: 'sk-partner-secret' } as const;
    const catalogPublicId = 'openai/gpt-4o';
    const pricing: ModelPricing = [
      {
        start_context_length: 0,
        input: 1,
        output: 2,
      },
    ];
    const partnerDefinition: CustomLlmDefinition = {
      internal_id: 'partner-gpt-4o',
      display_name: 'Partner GPT-4o',
      context_length: 128000,
      max_completion_tokens: 4096,
      base_url: 'https://partner.example.com/v1',
      partner: { inference_provider: 'acme-ai' },
      pricing,
    };

    it('creates a partner for a model in the OpenRouter model list', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: catalogPublicId,
        definition: partnerDefinition,
        credentials,
      });

      expect(result.definition.partner).toEqual({ inference_provider: 'acme-ai' });
      const [row] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, catalogPublicId));
      expect(row?.definition).toEqual(partnerDefinition);
      expect(row?.encrypted_api_key).toBeDefined();
    });

    it('keeps accepting updates to an existing partner', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await caller.admin.customLlm.upsert({
        public_id: catalogPublicId,
        definition: partnerDefinition,
        credentials,
      });

      const result = await caller.admin.customLlm.upsert({
        public_id: catalogPublicId,
        definition: { ...partnerDefinition, display_name: 'Renamed partner' },
      });

      expect(result.definition.display_name).toBe('Renamed partner');
    });

    it('keeps an existing partner editable after its model leaves the OpenRouter model list', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await caller.admin.customLlm.upsert({
        public_id: catalogPublicId,
        definition: partnerDefinition,
        credentials,
      });
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue({});

      const result = await caller.admin.customLlm.upsert({
        public_id: catalogPublicId,
        definition: { ...partnerDefinition, display_name: 'Renamed partner' },
      });

      expect(result.definition.display_name).toBe('Renamed partner');
    });

    it('rejects a partner whose id differs only in case from an existing custom LLM', async () => {
      await db
        .insert(custom_llm2)
        .values({ public_id: 'OpenAI/GPT-4o', definition: validDefinition });
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: catalogPublicId,
          definition: partnerDefinition,
          credentials,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('differs only in case'),
      });
    });

    it('rejects a partner whose id the public id schema reserves', async () => {
      jest
        .mocked(getOpenRouterModelsMetadataFromDatabase)
        .mockResolvedValue({ '~openai/gpt-latest': {} as GatewayModelWithEndpoints });
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: '~openai/gpt-latest',
          definition: partnerDefinition,
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('~') });
    });

    it('rejects a partner whose id is not in the OpenRouter model list', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: 'acme/not-a-catalog-model',
          definition: partnerDefinition,
          credentials,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('must exist in the OpenRouter model list'),
      });

      const rows = await db.select().from(custom_llm2);
      expect(rows).toEqual([]);
    });

    it('rejects a partner without pricing', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: catalogPublicId,
          definition: { ...partnerDefinition, pricing: undefined },
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    it('rejects a partner that is also public or granted to an organization', async () => {
      const caller = await createSessionCallerForUser(admin.id);

      for (const overrides of [
        { public: publicDefinition.public },
        { organization_ids: ['00000000-0000-4000-8000-000000000100'] },
      ]) {
        await expect(
          caller.admin.customLlm.upsert({
            public_id: catalogPublicId,
            definition: { ...partnerDefinition, ...overrides },
            credentials,
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      }
    });

    it('does not let removing partner turn a catalog model id into a custom LLM', async () => {
      await db.insert(custom_llm2).values({
        public_id: catalogPublicId,
        definition: partnerDefinition,
      });
      const caller = await createSessionCallerForUser(admin.id);

      await expect(
        caller.admin.customLlm.upsert({
          public_id: catalogPublicId,
          definition: { ...validDefinition, pricing },
          credentials,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: expect.stringContaining('already exists in the OpenRouter model list'),
      });

      const [row] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, catalogPublicId));
      expect(row?.definition.partner).toEqual({ inference_provider: 'acme-ai' });
    });

    it('lets a former partner become a custom LLM once its id is claimable', async () => {
      await db.insert(custom_llm2).values({
        public_id: 'acme/former-partner',
        definition: partnerDefinition,
      });
      const caller = await createSessionCallerForUser(admin.id);

      const result = await caller.admin.customLlm.upsert({
        public_id: 'acme/former-partner',
        definition: validDefinition,
        credentials,
      });

      expect(result.definition.partner).toBeUndefined();
      const [row] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, 'acme/former-partner'));
      expect(row?.definition.partner).toBeUndefined();
    });

    it('rejects copying a partner', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await caller.admin.customLlm.upsert({
        public_id: catalogPublicId,
        definition: partnerDefinition,
        credentials,
      });

      await expect(
        caller.admin.customLlm.copy({
          source_public_id: catalogPublicId,
          public_id: 'acme/partner-copy',
          display_name: 'Partner copy',
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'A partner custom LLM cannot be copied',
      });

      const [copiedRow] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, 'acme/partner-copy'));
      expect(copiedRow).toBeUndefined();
    });
  });

  describe('delete', () => {
    it('deletes a custom LLM by public_id', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-delete';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-secret' },
      });

      const result = await caller.admin.customLlm.delete({ public_id: publicId });
      expect(result.success).toBe(true);

      const [row] = await db.select().from(custom_llm2).where(eq(custom_llm2.public_id, publicId));

      expect(row).toBeUndefined();
    });
  });

  describe('setEnabled', () => {
    it('sets is_enabled in the definition without touching the rest or the credentials', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      const publicId = 'kilo-internal/test-model-toggle';

      await caller.admin.customLlm.upsert({
        public_id: publicId,
        definition: validDefinition,
        credentials: { type: 'api_key', api_key: 'sk-secret' },
      });
      const [before] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, publicId));

      const disabled = await caller.admin.customLlm.setEnabled({
        public_id: publicId,
        is_enabled: false,
      });
      expect(disabled).toEqual({
        public_id: publicId,
        definition: { ...validDefinition, is_enabled: false },
      });
      const listResult = await caller.admin.customLlm.list();
      expect(
        listResult.items.find(item => item.public_id === publicId)?.definition.is_enabled
      ).toBe(false);

      const enabled = await caller.admin.customLlm.setEnabled({
        public_id: publicId,
        is_enabled: true,
      });
      expect(enabled.definition).toEqual({ ...validDefinition, is_enabled: true });
      const [after] = await db
        .select()
        .from(custom_llm2)
        .where(eq(custom_llm2.public_id, publicId));
      expect(after?.encrypted_api_key).toEqual(before?.encrypted_api_key);
    });

    it('rejects an unknown public_id', async () => {
      const caller = await createSessionCallerForUser(admin.id);
      await expect(
        caller.admin.customLlm.setEnabled({ public_id: 'kilo-internal/missing', is_enabled: false })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });
});
