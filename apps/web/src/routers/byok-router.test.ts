import { describe, test, expect, beforeAll, beforeEach, afterAll, afterEach } from '@jest/globals';
import { setImmediate } from 'node:timers/promises';
import { installServerSecretRead } from '@kilocode/web-shared/lib/server-secret';
import { sealedInventoryColumns } from '@/tests/helpers/coding-plan-inventory.helper';
import { randomBytes } from 'crypto';
// Catalog-mode code reads the catalog snapshot through a process-wide cache. Stubbing those reads
// keeps the cache unfilled for the listSupportedModels test, which stores its own metadata.
// `jest` stays global rather than imported from @jest/globals, so this mock is hoisted.
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache', () => {
  const actual = jest.requireActual<typeof GatewayModelsCache>(
    '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
  );
  const emptyMetadata = {};
  const emptyModelIds = new Set<string>();
  return {
    ...actual,
    isValidOpenRouterModelId: jest.fn(async () => true),
    getOpenRouterModelsMetadataFromDatabase: jest.fn(async () => emptyMetadata),
    getVercelModelsMetadataFromDatabase: jest.fn(async () => emptyMetadata),
    getVercelLanguageModelIdsFromDatabase: jest.fn(async () => emptyModelIds),
  };
});

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/ai-gateway-config-row', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/providers/ai-gateway-config-row'),
  readVercelModelIdOverridesConfig: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models', () => ({
  getKiloEmbeddingModelCatalogFromDatabase: jest.fn(async () => null),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/byok/data-key-cache', () => ({
  ...jest.requireActual<typeof ByokDataKeyCache>(
    '@kilocode/web-shared/lib/ai-gateway/byok/data-key-cache'
  ),
}));

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/ai-gateway/providers/openrouter'),
  getOpenRouterTranscriptionModels: jest.fn(async () => ({ data: [] })),
}));

import {
  createCallerForRouter,
  createSessionCallerForRouter,
  type CallerForRouterOptions,
  type SessionCallerForRouterOptions,
} from '@/routers/router-test-caller';
import { BYOK_KEY_TEST_TIMEOUT_MS, byokRouter } from '@/routers/byok-router';
import type * as ByokDataKeyCache from '@kilocode/web-shared/lib/ai-gateway/byok/data-key-cache';
import type * as GatewayModelsCache from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import {
  getOpenRouterModelsMetadataFromDatabase,
  getVercelLanguageModelIdsFromDatabase,
  getVercelModelsMetadataFromDatabase,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache';
import { getKiloEmbeddingModelCatalogFromDatabase } from '@kilocode/web-shared/lib/ai-gateway/embeddings/openrouter-embedding-models';
import { getOpenRouterTranscriptionModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import { OPENROUTER } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/openrouter';
import { VERCEL_AI_GATEWAY } from '@kilocode/web-shared/lib/ai-gateway/providers/definitions/vercel';
import {
  gatewayModelEndpointsUrl,
  openRouterGatewayModelsSource,
  vercelGatewayModelsSource,
} from '@kilocode/web-shared/lib/ai-gateway/providers/gateway-model-metadata';
import type { Provider } from '@kilocode/web-shared/lib/ai-gateway/providers/types';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  customLlmDefinition,
  deleteCustomLlmForTest,
  insertCustomLlmForTest,
} from '@kilocode/web-shared/tests/helpers/custom-llm.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { MANAGED_KEY_PROVIDER_OCCUPIED_MESSAGE } from '@kilocode/app-shared/byok-errors';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory, createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import {
  ai_gateway_metadata_cache,
  byok_api_keys,
  coding_plan_key_inventory,
  coding_plan_subscriptions,
  direct_byok_model_lists,
  organization_audit_logs,
  organization_sso_domains,
} from '@kilocode/db/schema';
import { eq, and, inArray, sql } from 'drizzle-orm';
import type { User, Organization } from '@kilocode/db/schema';
import type { BYOKApiKeyEnvelope } from '@kilocode/db/schema-types';
import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import {
  byokOwner,
  decryptByokRow,
  getByokKeyStates,
} from '@kilocode/web-shared/lib/ai-gateway/byok';
import {
  isFakeByokKmsRequest,
  TEST_BYOK_DATA_KEY,
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';

const testRouter = createTRPCRouter({ byok: byokRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);
const createSessionCallerForUser = (userId: string, opts?: SessionCallerForRouterOptions) =>
  createSessionCallerForRouter(testRouter, userId, opts);

type Caller = Awaited<ReturnType<typeof createCallerForUser>>;

function decryptStoredKey(row: { encrypted_api_key_envelope: BYOKApiKeyEnvelope | null }): string {
  if (!row.encrypted_api_key_envelope) throw new Error('row has no envelope');
  return decryptApiKey(row.encrypted_api_key_envelope.encrypted_data, TEST_BYOK_DATA_KEY);
}

const VERTEX_CREDENTIALS = JSON.stringify({
  project: 'example-project',
  location: 'us-east5',
  googleCredentials: {
    privateKey: '-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----\n',
    clientEmail: 'gateway@example-project.iam.gserviceaccount.com',
  },
});

const AZURE_CREDENTIALS = JSON.stringify({
  apiKey: 'azure-api-key',
  resourceName: 'example-resource',
});

const BEDROCK_IAM_CREDENTIALS = {
  accessKeyId: 'AKIAEXAMPLE',
  secretAccessKey: 'bedrock-test-secret',
  region: 'us-east-1',
};

const BEDROCK_API_KEY_CREDENTIALS = {
  apiKey: 'bedrock-test-api-key',
  region: 'us-west-2',
};

describe('BYOK Router', () => {
  const byokKms = useFakeByokKms();

  let ownerUser: User;
  let memberUser: User;
  let otherOrgOwner: User;
  let organizationA: Organization;
  let organizationB: Organization;

  beforeAll(async () => {
    ownerUser = await insertTestUser({
      google_user_email: 'byok-owner@example.com',
      google_user_name: 'BYOK Owner',
    });

    memberUser = await insertTestUser({
      google_user_email: 'byok-member@example.com',
      google_user_name: 'BYOK Member',
    });

    otherOrgOwner = await insertTestUser({
      google_user_email: 'byok-other-owner@example.com',
      google_user_name: 'Other Org Owner',
    });

    organizationA = await createTestOrganization('BYOK Test Org A', ownerUser.id, 100000);
    organizationB = await createTestOrganization('BYOK Test Org B', otherOrgOwner.id, 100000);

    await addUserToOrganization(organizationA.id, memberUser.id, 'member');
  });

  afterEach(async () => {
    await db
      .delete(coding_plan_subscriptions)
      .where(eq(coding_plan_subscriptions.user_id, ownerUser.id));
    await db
      .delete(coding_plan_key_inventory)
      .where(eq(coding_plan_key_inventory.assigned_to_user_id, ownerUser.id));
    await db.delete(byok_api_keys).where(eq(byok_api_keys.organization_id, organizationA.id));
    await db.delete(byok_api_keys).where(eq(byok_api_keys.organization_id, organizationB.id));
    await db.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, ownerUser.id));
  });

  /** A verified UTS user bearer, with the tenant facts its token signed. */
  function utsCaller(extra: {
    signedOrganizationId?: string;
    utsInteractiveSso?: { amr: readonly string[] | undefined };
  }) {
    return createCallerFactory(testRouter)({
      user: ownerUser,
      authViaToken: true,
      credential: 'human_bearer',
      userBearerFamily: 'uts' as const,
      ...extra,
    });
  }

  describe('listProviders', () => {
    test('offers every addable provider', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const providers = await caller.byok.listProviders({});
      const ids = providers.map(provider => provider.id);

      expect(ids).toContain('anthropic');
      expect(ids).toContain('openrouter');
      expect(providers.every(provider => provider.name.length > 0)).toBe(true);
    });
  });

  describe('list', () => {
    test('should return empty array when organization has no keys', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const result = await caller.byok.list({ organizationId: organizationA.id });

      expect(result).toEqual([]);
    });

    test('should return keys for organization', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'test-api-key-123',
      });

      const result = await caller.byok.list({ organizationId: organizationA.id });

      expect(result).toHaveLength(1);
      expect(result[0].id).toBe(created.id);
      expect(result[0].provider_id).toBe('anthropic');
      // The response carries the name every client shows, so a picker and a key
      // list do not each resolve the same id through their own table.
      expect(result[0].provider_name).toBe('Anthropic');
      expect(result[0].created_by).toBe(ownerUser.id);
    });

    test('should allow members to list keys', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);

      await ownerCaller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'openai',
        api_key: 'test-openai-key',
      });

      const result = await memberCaller.byok.list({ organizationId: organizationA.id });

      expect(result).toHaveLength(1);
      expect(result[0].provider_id).toBe('openai');
    });

    test('should only return keys for specified organization', async () => {
      const callerA = await createCallerForUser(ownerUser.id);
      const callerB = await createCallerForUser(otherOrgOwner.id);

      await callerA.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'key-org-a',
      });

      await callerB.byok.create({
        organizationId: organizationB.id,
        provider_id: 'openai',
        api_key: 'key-org-b',
      });

      const resultA = await callerA.byok.list({ organizationId: organizationA.id });
      expect(resultA).toHaveLength(1);
      expect(resultA[0].provider_id).toBe('anthropic');

      const resultB = await callerB.byok.list({ organizationId: organizationB.id });
      expect(resultB).toHaveLength(1);
      expect(resultB[0].provider_id).toBe('openai');
    });

    test('should throw UNAUTHORIZED when user is not a member', async () => {
      const caller = await createCallerForUser(otherOrgOwner.id);

      await expect(caller.byok.list({ organizationId: organizationA.id })).rejects.toThrow(
        'You do not have access to this organization'
      );
    });
  });

  describe('reorder', () => {
    let adminUser: User;
    let billingManagerUser: User;

    beforeAll(async () => {
      adminUser = await insertTestUser({ google_user_email: 'byok-reorder-admin@example.com' });
      billingManagerUser = await insertTestUser({
        google_user_email: 'byok-reorder-billing-manager@example.com',
      });
      await addUserToOrganization(organizationA.id, adminUser.id, 'admin');
      await addUserToOrganization(organizationA.id, billingManagerUser.id, 'billing_manager');
    });

    async function createKeys(
      userId: string,
      providers: Parameters<Caller['byok']['create']>[0]['provider_id'][],
      organizationId?: string
    ) {
      const caller = await createCallerForUser(userId);
      const ids: string[] = [];
      for (const provider_id of providers) {
        const key = await caller.byok.create({
          organizationId,
          provider_id,
          api_key: `key-${provider_id}`,
        });
        ids.push(key.id);
      }
      return { caller, ids };
    }

    test('lists personal keys oldest first until the owner reorders them', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, [
        'anthropic',
        'mistral',
        'openrouter',
      ]);
      expect((await caller.byok.list({})).map(key => key.id)).toEqual(ids);

      const reordered = [ids[2], ids[0], ids[1]];
      const result = await caller.byok.reorder({ keyIds: reordered });

      expect(result.map(key => key.id)).toEqual(reordered);
      expect((await caller.byok.list({})).map(key => key.id)).toEqual(reordered);
      const rows = await db
        .select({ id: byok_api_keys.id, settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.kilo_user_id, ownerUser.id));
      expect(Object.fromEntries(rows.map(row => [row.id, row.settings]))).toEqual({
        [ids[2]]: { priority: 0 },
        [ids[0]]: { priority: 1 },
        [ids[1]]: { priority: 2 },
      });
    });

    test('keeps other settings and lists keys added later after the prioritized ones', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, ['anthropic', 'mistral']);
      await db
        .update(byok_api_keys)
        .set({ settings: { serve_catalog_models: true } })
        .where(eq(byok_api_keys.id, ids[0]));

      await caller.byok.reorder({ keyIds: [ids[1], ids[0]] });
      const added = await caller.byok.create({ provider_id: 'openai', api_key: 'key-openai' });

      expect((await caller.byok.list({})).map(key => key.id)).toEqual([ids[1], ids[0], added.id]);
      const [catalogKey] = await db
        .select({ settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, ids[0]));
      expect(catalogKey?.settings).toEqual({ serve_catalog_models: true, priority: 1 });
    });

    test('lists keys that were never reordered in the default route order', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, [
        'openrouter',
        'anthropic',
        'vercel-ai-gateway',
      ]);

      expect((await caller.byok.list({})).map(key => key.id)).toEqual([ids[1], ids[2], ids[0]]);
      const rows = await db
        .select({ settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.kilo_user_id, ownerUser.id));
      expect(rows.map(row => row.settings)).toEqual([{}, {}, {}]);
    });

    test('lists direct keys that were never reordered in the order routing considers them', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      // Providers no catalog-mode test uses, since their model lists are cached per process.
      const [later, earlier] = await db
        .insert(byok_api_keys)
        .values(
          (['ollama-cloud', 'chutes-byok'] as const).map((provider_id, index) => ({
            kilo_user_id: ownerUser.id,
            provider_id,
            encrypted_api_key_envelope: testByokEnvelope(`key-${provider_id}`),
            created_by: ownerUser.id,
            created_at: new Date(Date.UTC(2026, 0, index + 1)).toISOString(),
            settings: { serve_catalog_models: true },
          }))
        )
        .returning({ id: byok_api_keys.id });

      expect((await caller.byok.list({})).map(key => key.id)).toEqual([earlier.id, later.id]);
    });

    test('adds a new provider key above the gateway keys once the owner reordered', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, ['anthropic', 'openrouter']);
      await caller.byok.reorder({ keyIds: ids });

      const provider = await caller.byok.create({ provider_id: 'mistral', api_key: 'key-mistral' });
      const gateway = await caller.byok.create({
        provider_id: 'vercel-ai-gateway',
        api_key: 'key-vercel',
      });

      expect((await caller.byok.list({})).map(key => key.id)).toEqual([
        ids[0],
        provider.id,
        gateway.id,
        ids[1],
      ]);
    });

    test('ranks a key inserted outside byok.create, as coding plans do, by its default rank', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, ['anthropic', 'openrouter']);
      await caller.byok.reorder({ keyIds: [ids[1], ids[0]] });
      const [planKey] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: ownerUser.id,
          provider_id: 'minimax',
          encrypted_api_key_envelope: testByokEnvelope('plan-key'),
          created_by: ownerUser.id,
        })
        .returning({ id: byok_api_keys.id });

      expect((await caller.byok.list({})).map(key => key.id)).toEqual([ids[1], ids[0], planKey.id]);
    });

    test('rejects an order that leaves out one of the caller keys', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, ['anthropic', 'mistral']);

      await expect(caller.byok.reorder({ keyIds: [ids[1]] })).rejects.toThrow(
        'Your API keys changed'
      );
      expect((await caller.byok.list({})).map(key => key.id)).toEqual(ids);
    });

    test('rejects another user key without changing it', async () => {
      const { ids: ownerIds } = await createKeys(ownerUser.id, ['anthropic']);
      const { caller: memberCaller, ids: memberIds } = await createKeys(memberUser.id, ['mistral']);
      try {
        await expect(
          memberCaller.byok.reorder({ keyIds: [ownerIds[0], memberIds[0]] })
        ).rejects.toThrow('Your API keys changed');
        await expect(memberCaller.byok.reorder({ keyIds: [ownerIds[0]] })).rejects.toThrow(
          'Your API keys changed'
        );
        const [ownerKey] = await db
          .select({ settings: byok_api_keys.settings })
          .from(byok_api_keys)
          .where(eq(byok_api_keys.id, ownerIds[0]));
        expect(ownerKey?.settings).toEqual({});
      } finally {
        await db.delete(byok_api_keys).where(eq(byok_api_keys.kilo_user_id, memberUser.id));
      }
    });

    test('rejects organization keys when reordering personal keys', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const orgKey = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'org-key',
      });

      await expect(caller.byok.reorder({ keyIds: [orgKey.id] })).rejects.toThrow(
        'Your API keys changed'
      );
    });

    test('ignores the ChatGPT connection row, which is not a listed key', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, ['anthropic', 'mistral']);
      await db.insert(byok_api_keys).values({
        kilo_user_id: ownerUser.id,
        provider_id: 'openai-chatgpt',
        encrypted_api_key_envelope: testByokEnvelope('chatgpt-state'),
        created_by: ownerUser.id,
      });

      await caller.byok.reorder({ keyIds: [ids[1], ids[0]] });

      const [chatGpt] = await db
        .select({ settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.kilo_user_id, ownerUser.id),
            eq(byok_api_keys.provider_id, 'openai-chatgpt')
          )
        );
      expect(chatGpt?.settings).toEqual({});
    });

    test('rejects duplicate ids', async () => {
      const { caller, ids } = await createKeys(ownerUser.id, ['anthropic']);

      await expect(caller.byok.reorder({ keyIds: [ids[0], ids[0]] })).rejects.toThrow(
        'Key ids must be unique'
      );
    });

    test.each(['owner', 'admin'] as const)(
      'allows an organization %s to persist priorities and audits the change',
      async role => {
        const actor = role === 'owner' ? ownerUser : adminUser;
        const { caller, ids } = await createKeys(
          actor.id,
          ['anthropic', 'mistral', 'openrouter'],
          organizationA.id
        );
        await db
          .update(byok_api_keys)
          .set({ settings: { serve_catalog_models: true }, is_enabled: false })
          .where(eq(byok_api_keys.id, ids[0]));
        const { ids: personalIds } = await createKeys(ownerUser.id, ['anthropic']);
        const { ids: otherOrgIds } = await createKeys(
          otherOrgOwner.id,
          ['mistral'],
          organizationB.id
        );
        const logsBefore = await db
          .select({ id: organization_audit_logs.id })
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, organizationA.id));
        const reordered = [ids[2], ids[0], ids[1]];

        const result = await caller.byok.reorder({
          organizationId: organizationA.id,
          keyIds: reordered,
        });

        expect(result.map(key => key.id)).toEqual(reordered);
        expect(result[1]).toMatchObject({
          serve_catalog_models: true,
          can_change_catalog_mode: true,
          is_enabled: false,
        });
        expect(
          (await caller.byok.list({ organizationId: organizationA.id })).map(key => key.id)
        ).toEqual(reordered);
        await expect(getByokKeyStates(db, byokOwner(actor.id, organizationA.id))).resolves.toEqual([
          { providerId: 'openrouter', priority: 0, serveCatalogModels: false, isEnabled: true },
          { providerId: 'anthropic', priority: 1, serveCatalogModels: true, isEnabled: false },
          { providerId: 'mistral', priority: 2, serveCatalogModels: false, isEnabled: true },
        ]);
        const outsideKeys = await db
          .select({ settings: byok_api_keys.settings })
          .from(byok_api_keys)
          .where(inArray(byok_api_keys.id, [...personalIds, ...otherOrgIds]));
        expect(outsideKeys.map(key => key.settings)).toEqual([{}, {}]);
        const logsAfter = await db
          .select()
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, organizationA.id));
        expect(logsAfter.filter(log => !logsBefore.some(before => before.id === log.id))).toEqual([
          expect.objectContaining({
            action: 'organization.settings.change',
            message: 'Updated BYOK key priorities',
            actor_id: actor.id,
            actor_email: actor.google_user_email,
            actor_name: actor.google_user_name,
            organization_id: organizationA.id,
          }),
        ]);
      }
    );

    test.each(['member', 'billing_manager', 'nonmember'] as const)(
      'denies organization reorder by a %s without changing keys or audit logs',
      async role => {
        const { ids } = await createKeys(ownerUser.id, ['anthropic', 'mistral'], organizationA.id);
        const user =
          role === 'member'
            ? memberUser
            : role === 'billing_manager'
              ? billingManagerUser
              : otherOrgOwner;
        const caller = await createCallerForUser(user.id);
        const logsBefore = await db
          .select({ id: organization_audit_logs.id })
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, organizationA.id));

        await expect(
          caller.byok.reorder({ organizationId: organizationA.id, keyIds: ids.toReversed() })
        ).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message:
            role === 'nonmember'
              ? 'You do not have access to this organization'
              : 'You do not have the required organizational role to access this feature',
        });

        const keys = await db
          .select({ settings: byok_api_keys.settings })
          .from(byok_api_keys)
          .where(eq(byok_api_keys.organization_id, organizationA.id));
        expect(keys.map(key => key.settings)).toEqual([{}, {}]);
        const logsAfter = await db
          .select({ id: organization_audit_logs.id })
          .from(organization_audit_logs)
          .where(eq(organization_audit_logs.organization_id, organizationA.id));
        expect(logsAfter).toEqual(logsBefore);
      }
    );

    test.each(['organization', 'personal', 'foreign'] as const)(
      'rejects a %s key outside the organization scope without partial writes',
      async scope => {
        const { caller, ids } = await createKeys(
          ownerUser.id,
          ['anthropic', 'mistral'],
          organizationA.id
        );
        const { ids: outsideIds } = await createKeys(
          scope === 'personal' ? ownerUser.id : otherOrgOwner.id,
          ['openai'],
          scope === 'organization' ? organizationB.id : undefined
        );

        try {
          for (const keyIds of [
            [ids[1], outsideIds[0]],
            [...ids.toReversed(), outsideIds[0]],
          ]) {
            await expect(
              caller.byok.reorder({ organizationId: organizationA.id, keyIds })
            ).rejects.toMatchObject({
              code: 'CONFLICT',
              message: expect.stringContaining('Your API keys changed'),
            });
          }
          const keys = await db
            .select({ settings: byok_api_keys.settings })
            .from(byok_api_keys)
            .where(inArray(byok_api_keys.id, [...ids, ...outsideIds]));
          expect(keys.map(key => key.settings)).toEqual([{}, {}, {}]);
        } finally {
          await db.delete(byok_api_keys).where(inArray(byok_api_keys.id, outsideIds));
        }
      }
    );

    test('rejects an omitted organization key without changing persisted priorities or auditing', async () => {
      const { caller, ids } = await createKeys(
        ownerUser.id,
        ['anthropic', 'mistral'],
        organizationA.id
      );
      await caller.byok.reorder({ organizationId: organizationA.id, keyIds: ids });
      const keysBefore = await db
        .select({ id: byok_api_keys.id, settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id))
        .orderBy(byok_api_keys.id);
      const logsBefore = await db
        .select({ id: organization_audit_logs.id })
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id));

      await expect(
        caller.byok.reorder({ organizationId: organizationA.id, keyIds: [ids[1]] })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: expect.stringContaining('Your API keys changed'),
      });

      const keysAfter = await db
        .select({ id: byok_api_keys.id, settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id))
        .orderBy(byok_api_keys.id);
      expect(keysAfter).toEqual(keysBefore);
      const logsAfter = await db
        .select({ id: organization_audit_logs.id })
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id));
      expect(logsAfter).toEqual(logsBefore);
    });

    test('excludes the organization ChatGPT connection from priorities and rejects its id', async () => {
      const { caller, ids } = await createKeys(
        ownerUser.id,
        ['anthropic', 'mistral'],
        organizationA.id
      );
      const [chatGpt] = await db
        .insert(byok_api_keys)
        .values({
          organization_id: organizationA.id,
          provider_id: 'openai-chatgpt',
          encrypted_api_key_envelope: testByokEnvelope('chatgpt-state'),
          created_by: ownerUser.id,
        })
        .returning({ id: byok_api_keys.id });

      await expect(
        caller.byok.reorder({ organizationId: organizationA.id, keyIds: [...ids, chatGpt.id] })
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await caller.byok.reorder({ organizationId: organizationA.id, keyIds: ids.toReversed() });

      const [stored] = await db
        .select({ settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, chatGpt.id));
      expect(stored.settings).toEqual({});
    });
  });

  describe('create', () => {
    test('should create a new BYOK key', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const result = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'sk-ant-test-key-123',
      });

      expect(result.id).toBeDefined();
      expect(result.provider_id).toBe('anthropic');
      expect(result.provider_name).toBe('Anthropic');
      expect(result.created_by).toBe(ownerUser.id);
      expect(result.created_at).toBeDefined();
      expect(result.updated_at).toBeDefined();

      const [dbKey] = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, result.id));

      expect(dbKey.encrypted_api_key_envelope).toMatchObject({
        encrypted_data: {
          iv: expect.any(String),
          data: expect.any(String),
          authTag: expect.any(String),
        },
        algorithm: 'aes-256-gcm',
        envelope_version: 1,
      });
      expect(JSON.stringify(dbKey.encrypted_api_key_envelope)).not.toContain('sk-ant-test-key-123');
    });

    test('refuses a create for an organization the UTS bearer does not sign', async () => {
      // The bearer signs org A; naming org B is refused by the credential binding, before any
      // membership read could admit the caller there.
      const caller = utsCaller({ signedOrganizationId: organizationA.id });

      await expect(
        caller.byok.create({
          organizationId: organizationB.id,
          provider_id: 'anthropic',
          api_key: 'sk-ant-test-key-123',
        })
      ).rejects.toThrow('Organization does not match the credential');
      expect(
        await db
          .select()
          .from(byok_api_keys)
          .where(eq(byok_api_keys.organization_id, organizationB.id))
      ).toHaveLength(0);
    });

    test('admits a signed organization spelled in another case', async () => {
      const caller = utsCaller({ signedOrganizationId: organizationA.id });

      const result = await caller.byok.create({
        organizationId: organizationA.id.toUpperCase(),
        provider_id: 'anthropic',
        api_key: 'sk-ant-test-key-123',
      });

      expect(result.provider_id).toBe('anthropic');
    });

    test('refuses a personal bearer on an SSO-required organization', async () => {
      await db.insert(organization_sso_domains).values({
        organization_id: organizationA.id,
        domain: `byok-sso-${crypto.randomUUID()}.example.test`,
      });
      try {
        const caller = utsCaller({ utsInteractiveSso: { amr: undefined } });

        await expect(
          caller.byok.create({
            organizationId: organizationA.id,
            provider_id: 'anthropic',
            api_key: 'sk-ant-test-key-123',
          })
        ).rejects.toThrow('This organization requires SSO sign-in');
        expect(
          await db
            .select()
            .from(byok_api_keys)
            .where(eq(byok_api_keys.organization_id, organizationA.id))
        ).toHaveLength(0);
      } finally {
        await db
          .delete(organization_sso_domains)
          .where(eq(organization_sso_domains.organization_id, organizationA.id));
      }
    });

    test('admits a personal bearer to an organization without an SSO policy', async () => {
      // A personal PAT keeps working for a non-SSO organization: the policy admits it rather
      // than demanding an SSO sign-in record.
      const caller = utsCaller({ utsInteractiveSso: { amr: undefined } });

      const result = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'sk-ant-test-key-123',
      });

      expect(result.provider_id).toBe('anthropic');
    });

    test('should create a Vertex BYOK credential', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const result = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'vertex',
        api_key: VERTEX_CREDENTIALS,
      });

      expect(result.provider_id).toBe('vertex');
    });

    test('should create an Azure BYOK credential', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const result = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'azure',
        api_key: AZURE_CREDENTIALS,
      });

      expect(result.provider_id).toBe('azure');
    });

    test('should reject malformed Azure credentials', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'azure',
          api_key: '{"apiKey":"secret"}',
        })
      ).rejects.toThrow('Invalid credentials for provider: azure');
    });

    test('should reject malformed Vertex credentials', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'vertex',
          api_key: '{"privateKey":"secret"}',
        })
      ).rejects.toThrow('Invalid credentials for provider: vertex');
    });

    test('should create audit log entry', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'openai',
        api_key: 'sk-test-key',
      });

      const logs = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organizationA.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        );

      const relevantLog = logs.find(log =>
        log.message.includes('Added BYOK key for provider: openai')
      );
      expect(relevantLog).toBeDefined();
      expect(relevantLog?.actor_id).toBe(ownerUser.id);
      expect(relevantLog?.actor_email).toBe(ownerUser.google_user_email);
    });

    test('should throw UNAUTHORIZED when user is not an owner', async () => {
      const caller = await createCallerForUser(memberUser.id);

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'anthropic',
          api_key: 'test-key',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    test('should throw UNAUTHORIZED when user is not a member of organization', async () => {
      const caller = await createCallerForUser(otherOrgOwner.id);

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'anthropic',
          api_key: 'test-key',
        })
      ).rejects.toThrow('You do not have access to this organization');
    });

    test('should allow multiple keys for different providers', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const key1 = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'anthropic-key',
      });

      const key2 = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'openai',
        api_key: 'openai-key',
      });

      expect(key1.provider_id).toBe('anthropic');
      expect(key2.provider_id).toBe('openai');

      const keys = await caller.byok.list({ organizationId: organizationA.id });
      expect(keys).toHaveLength(2);
    });

    test('create rejects a second key for the same provider with a clean conflict', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      // The caller throws the TRPCError itself, so this reads the code and
      // message the client receives: no driver text, SQL or envelope may leak.
      async function expectCleanConflict(call: () => Promise<unknown>) {
        const error = await call().then(
          () => {
            throw new Error('expected the duplicate key create to be rejected');
          },
          (thrown: unknown) => thrown
        );
        if (
          typeof error !== 'object' ||
          error === null ||
          !('code' in error) ||
          !('message' in error) ||
          typeof error.message !== 'string'
        ) {
          throw new Error('expected the duplicate key create to reject with a code and message');
        }
        expect(error.code).toBe('CONFLICT');
        expect(error.message).toBe(
          'A key for this provider already exists. Remove it before you add another.'
        );
        for (const leak of ['Failed query', 'insert into', 'iv', 'wrapped_dek', 'arn:']) {
          expect(error.message).not.toContain(leak);
        }
      }

      const personal = await caller.byok.create({
        provider_id: 'anthropic',
        api_key: 'personal-anthropic-first',
      });
      const [personalBefore] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, personal.id));

      await expectCleanConflict(() =>
        caller.byok.create({ provider_id: 'anthropic', api_key: 'personal-anthropic-second' })
      );

      const personalRows = await db
        .select()
        .from(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.kilo_user_id, ownerUser.id),
            eq(byok_api_keys.provider_id, 'anthropic')
          )
        );
      expect(personalRows).toEqual([personalBefore]);
      expect(decryptStoredKey(personalRows[0])).toBe('personal-anthropic-first');

      // A user key and an organization key have different owners, so the
      // personal conflict does not block the organization key for the provider.
      const organization = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'organization-anthropic-first',
      });
      const [organizationBefore] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, organization.id));
      const logsBefore = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id))
        .orderBy(organization_audit_logs.id);

      await expectCleanConflict(() =>
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'anthropic',
          api_key: 'organization-anthropic-second',
        })
      );

      const organizationRows = await db
        .select()
        .from(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.organization_id, organizationA.id),
            eq(byok_api_keys.provider_id, 'anthropic')
          )
        );
      expect(organizationRows).toEqual([organizationBefore]);
      expect(decryptStoredKey(organizationRows[0])).toBe('organization-anthropic-first');
      const logsAfter = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id))
        .orderBy(organization_audit_logs.id);
      expect(logsAfter).toEqual(logsBefore);
    });

    test('create refuses a provider whose key the coding plan manages', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      // The installed key is a coding-plan row, so the owner cannot remove it to
      // make room: the refusal must name the plan, not ask for a removal.
      const [managed] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: ownerUser.id,
          provider_id: 'anthropic',
          encrypted_api_key_envelope: testByokEnvelope('coding-plan-anthropic-key'),
          management_source: 'coding_plan',
          created_by: ownerUser.id,
        })
        .returning();

      await expect(
        caller.byok.create({ provider_id: 'anthropic', api_key: 'personal-anthropic-key' })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: MANAGED_KEY_PROVIDER_OCCUPIED_MESSAGE,
      });

      const personalRows = await db
        .select()
        .from(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.kilo_user_id, ownerUser.id),
            eq(byok_api_keys.provider_id, 'anthropic')
          )
        );
      expect(personalRows).toEqual([managed]);

      const [managedOrganization] = await db
        .insert(byok_api_keys)
        .values({
          organization_id: organizationA.id,
          provider_id: 'anthropic',
          encrypted_api_key_envelope: testByokEnvelope('coding-plan-organization-key'),
          management_source: 'coding_plan',
          created_by: ownerUser.id,
        })
        .returning();
      const logsBefore = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id))
        .orderBy(organization_audit_logs.id);

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'anthropic',
          api_key: 'organization-anthropic-key',
        })
      ).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: MANAGED_KEY_PROVIDER_OCCUPIED_MESSAGE,
      });

      const organizationRows = await db
        .select()
        .from(byok_api_keys)
        .where(
          and(
            eq(byok_api_keys.organization_id, organizationA.id),
            eq(byok_api_keys.provider_id, 'anthropic')
          )
        );
      expect(organizationRows).toEqual([managedOrganization]);
      const logsAfter = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id))
        .orderBy(organization_audit_logs.id);
      expect(logsAfter).toEqual(logsBefore);
    });
  });

  describe('KMS envelope encryption', () => {
    const originalFetch = global.fetch;
    const originalUrl = process.env.BYOK_KMS_SERVICE_URL;
    const originalToken = process.env.BYOK_KMS_SERVICE_TOKEN;

    afterEach(() => {
      global.fetch = originalFetch;
      if (originalUrl === undefined) delete process.env.BYOK_KMS_SERVICE_URL;
      else process.env.BYOK_KMS_SERVICE_URL = originalUrl;
      if (originalToken === undefined) delete process.env.BYOK_KMS_SERVICE_TOKEN;
      else process.env.BYOK_KMS_SERVICE_TOKEN = originalToken;
    });

    function configureKms(response: () => Response) {
      process.env.BYOK_KMS_SERVICE_URL = 'http://kms.test';
      process.env.BYOK_KMS_SERVICE_TOKEN = 'token';
      const fetchMock = jest.fn(async () => response());
      global.fetch = fetchMock as unknown as typeof fetch;
      return fetchMock;
    }

    const issuedDataKeys: string[] = [];
    const dataKeyResponse = () => {
      const data_key = randomBytes(32).toString('base64');
      issuedDataKeys.push(data_key);
      return Response.json({
        data_key,
        wrapped_dek: 'wrapped',
        kms_key_id: 'alias/test',
        kms_key_version: '1',
      });
    };

    beforeEach(() => {
      issuedDataKeys.length = 0;
    });

    test('refuses to store a key when the service is not configured', async () => {
      delete process.env.BYOK_KMS_SERVICE_URL;
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'anthropic',
          api_key: 'sk-ant-no-kms',
        })
      ).rejects.toThrow('BYOK_KMS_SERVICE_URL is required');

      const keys = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id));
      expect(keys).toEqual([]);
    });

    test('writes the envelope on create and update', async () => {
      const fetchMock = configureKms(dataKeyResponse);
      const caller = await createCallerForUser(ownerUser.id);

      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'sk-ant-kms',
      });

      const [createdKey] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(createdKey.encrypted_api_key_envelope).toMatchObject({
        wrapped_dek: 'wrapped',
        kms_key_id: 'alias/test',
      });
      expect(
        decryptApiKey(createdKey.encrypted_api_key_envelope!.encrypted_data, issuedDataKeys[0])
      ).toBe('sk-ant-kms');

      await caller.byok.update({
        organizationId: organizationA.id,
        id: created.id,
        api_key: 'sk-ant-kms-2',
      });

      const [updatedKey] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(
        decryptApiKey(updatedKey.encrypted_api_key_envelope!.encrypted_data, issuedDataKeys[1])
      ).toBe('sk-ant-kms-2');
      expect(fetchMock).toHaveBeenCalledTimes(2);
      const sent = fetchMock.mock.calls.map(call => {
        const [, init] = call as unknown as [string, RequestInit];
        return JSON.parse(String(init.body));
      });
      for (const body of sent) {
        expect(body).toEqual({
          key_id: created.id,
          actor_user_id: ownerUser.id,
          owner_type: 'organization',
          owner_id: organizationA.id,
          provider_id: 'anthropic',
        });
      }
    });

    test('testApiKey reports a failure instead of throwing when the KMS call fails', async () => {
      configureKms(dataKeyResponse);
      const caller = await createCallerForUser(ownerUser.id);
      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'sk-ant-kms',
      });
      configureKms(() => new Response('{}', { status: 503 }));

      await expect(
        caller.byok.testApiKey({ organizationId: organizationA.id, id: created.id })
      ).resolves.toEqual({
        outcome: 'unreadable-key',
        success: false,
        message: 'API key test failed: the stored key could not be read. Try again later.',
      });
    });

    test('fails create and update without writing when the KMS call fails', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'sk-ant-before',
      });
      configureKms(() => new Response('{}', { status: 503 }));

      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'openai',
          api_key: 'sk-openai-kms-fail',
        })
      ).rejects.toThrow();
      await expect(
        caller.byok.update({
          organizationId: organizationA.id,
          id: created.id,
          api_key: 'sk-ant-after',
        })
      ).rejects.toThrow();

      const keys = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id));
      expect(keys.map(key => key.provider_id)).toEqual(['anthropic']);
      expect(decryptStoredKey(keys[0])).toBe('sk-ant-before');
    });
  });

  /**
   * A credential bound to one organization never acts in another, and the tenant decides before
   * the resolver reads or writes the credential. Personal and matching-tenant calls keep working.
   */
  describe('credential-bound organization mutations', () => {
    async function createOrgAKey() {
      const caller = await createCallerForUser(ownerUser.id);
      return caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'sk-ant-before',
      });
    }

    test('update refuses a bearer signed for another organization without changing the key', async () => {
      const created = await createOrgAKey();
      const caller = utsCaller({ signedOrganizationId: organizationA.id });

      await expect(
        caller.byok.update({
          organizationId: organizationB.id,
          id: created.id,
          api_key: 'sk-ant-after',
        })
      ).rejects.toThrow('Organization does not match the credential');

      const [stored] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(decryptStoredKey(stored)).toBe('sk-ant-before');
    });

    test('setEnabled refuses a bearer signed for another organization without toggling the key', async () => {
      const created = await createOrgAKey();
      const caller = utsCaller({ signedOrganizationId: organizationA.id });

      await expect(
        caller.byok.setEnabled({
          organizationId: organizationB.id,
          id: created.id,
          is_enabled: false,
        })
      ).rejects.toThrow('Organization does not match the credential');

      const [stored] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(stored.is_enabled).toBe(true);
    });

    test('a matching-tenant bearer still updates the key', async () => {
      const created = await createOrgAKey();
      const caller = utsCaller({ signedOrganizationId: organizationA.id });

      await expect(
        caller.byok.update({
          organizationId: organizationA.id,
          id: created.id,
          api_key: 'sk-ant-after',
        })
      ).resolves.toMatchObject({ id: created.id });
    });

    test('an unbound personal credential still toggles the key', async () => {
      const created = await createOrgAKey();
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.byok.setEnabled({
          organizationId: organizationA.id,
          id: created.id,
          is_enabled: false,
        })
      ).resolves.toMatchObject({ is_enabled: false });
    });

    test('a tenant-bound credential never falls through to the personal namespace', async () => {
      const personal = await createCallerForUser(ownerUser.id);
      const personalKey = await personal.byok.create({
        provider_id: 'anthropic',
        api_key: 'sk-ant-personal',
      });
      const caller = utsCaller({ signedOrganizationId: organizationA.id });
      const refusal = 'Organization does not match the credential';

      // Every personal read and write refuses before it touches the personal key.
      await expect(caller.byok.list({})).rejects.toThrow(refusal);
      await expect(
        caller.byok.setEnabled({ id: personalKey.id, is_enabled: false })
      ).rejects.toThrow(refusal);
      await expect(caller.byok.delete({ id: personalKey.id })).rejects.toThrow(refusal);
      await expect(
        caller.byok.create({ provider_id: 'openai', api_key: 'sk-openai-personal' })
      ).rejects.toThrow(refusal);

      const stored = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.kilo_user_id, ownerUser.id));
      expect(stored.map(key => key.id)).toEqual([personalKey.id]);
      expect(stored[0].is_enabled).toBe(true);

      // The organization its credential signs keeps the ordinary reads and writes.
      await expect(caller.byok.list({ organizationId: organizationA.id })).resolves.toEqual([]);
      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          provider_id: 'openai',
          api_key: 'sk-openai-org',
        })
      ).resolves.toMatchObject({ provider_id: 'openai' });
    });
  });

  describe('update', () => {
    test('should update an existing BYOK key', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'old-key',
      });

      const updated = await caller.byok.update({
        organizationId: organizationA.id,
        id: created.id,
        api_key: 'new-key',
      });

      expect(updated.id).toBe(created.id);
      expect(updated.provider_id).toBe('anthropic');
      expect(updated.updated_at).not.toBe(created.updated_at);

      const [dbKey] = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, created.id));

      expect(decryptStoredKey(dbKey)).toBe('new-key');
    });

    test('should reject malformed Vertex credentials on update', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'vertex',
        api_key: VERTEX_CREDENTIALS,
      });

      await expect(
        caller.byok.update({
          organizationId: organizationA.id,
          id: created.id,
          api_key: '{}',
        })
      ).rejects.toThrow('Invalid credentials for provider: vertex');
    });

    test('should create audit log entry for update', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'openai',
        api_key: 'original-key',
      });

      await caller.byok.update({
        organizationId: organizationA.id,
        id: created.id,
        api_key: 'updated-key',
      });

      const logs = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organizationA.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        );

      const updateLog = logs.find(log =>
        log.message.includes('Updated BYOK key for provider: openai')
      );
      expect(updateLog).toBeDefined();
    });

    test('should throw NOT_FOUND when key does not exist', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const nonExistentId = '00000000-0000-0000-0000-000000000000';

      await expect(
        caller.byok.update({
          organizationId: organizationA.id,
          id: nonExistentId,
          api_key: 'new-key',
        })
      ).rejects.toThrow('BYOK key not found');
    });

    test('should throw UNAUTHORIZED when user is not an owner', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);

      const created = await ownerCaller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'test-key',
      });

      await expect(
        memberCaller.byok.update({
          organizationId: organizationA.id,
          id: created.id,
          api_key: 'new-key',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    test('should prevent updating key from different organization', async () => {
      const callerA = await createCallerForUser(ownerUser.id);
      const callerB = await createCallerForUser(otherOrgOwner.id);

      const keyA = await callerA.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'org-a-key',
      });

      // Try to update org A's key from org B (should fail authorization check)
      await expect(
        callerB.byok.update({
          organizationId: organizationB.id,
          id: keyA.id,
          api_key: 'malicious-key',
        })
      ).rejects.toThrow('BYOK key not found');

      // Verify key was not updated
      const [dbKey] = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, keyA.id));

      expect(dbKey.organization_id).toBe(organizationA.id);
    });
  });

  describe('delete', () => {
    test('should delete a BYOK key', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'test-key',
      });

      const result = await caller.byok.delete({
        organizationId: organizationA.id,
        id: created.id,
      });

      expect(result.success).toBe(true);

      // Verify key is deleted
      const keys = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, created.id));

      expect(keys).toHaveLength(0);
    });

    test('should create audit log entry for deletion', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const created = await caller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'openai',
        api_key: 'test-key',
      });

      await caller.byok.delete({
        organizationId: organizationA.id,
        id: created.id,
      });

      const logs = await db
        .select()
        .from(organization_audit_logs)
        .where(
          and(
            eq(organization_audit_logs.organization_id, organizationA.id),
            eq(organization_audit_logs.action, 'organization.settings.change')
          )
        );

      const deleteLog = logs.find(log =>
        log.message.includes('Deleted BYOK key for provider: openai')
      );
      expect(deleteLog).toBeDefined();
    });

    test('should throw NOT_FOUND when key does not exist', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const nonExistentId = '00000000-0000-0000-0000-000000000000';

      await expect(
        caller.byok.delete({
          organizationId: organizationA.id,
          id: nonExistentId,
        })
      ).rejects.toThrow('BYOK key not found');
    });

    test('should throw UNAUTHORIZED when user is not an owner', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);

      const created = await ownerCaller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'test-key',
      });

      await expect(
        memberCaller.byok.delete({
          organizationId: organizationA.id,
          id: created.id,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    test('should prevent deleting key from different organization', async () => {
      const callerA = await createCallerForUser(ownerUser.id);
      const callerB = await createCallerForUser(otherOrgOwner.id);

      const keyA = await callerA.byok.create({
        organizationId: organizationA.id,
        provider_id: 'anthropic',
        api_key: 'org-a-key',
      });

      await expect(
        callerB.byok.delete({
          organizationId: organizationB.id,
          id: keyA.id,
        })
      ).rejects.toThrow('BYOK key not found');

      // Verify key still exists
      const keys = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, keyA.id));

      expect(keys).toHaveLength(1);
    });
  });

  describe('Bedrock credentials', () => {
    test.each(['user', 'organization'] as const)(
      'encrypts a %s API key credential and returns only metadata from create and list',
      async owner => {
        const caller = await createCallerForUser(ownerUser.id);
        const scope = owner === 'organization' ? { organizationId: organizationA.id } : {};
        const credential = JSON.stringify(BEDROCK_API_KEY_CREDENTIALS);

        const created = await caller.byok.create({
          ...scope,
          provider_id: 'bedrock',
          api_key: credential,
        });

        expect(created).toEqual({
          id: expect.any(String),
          provider_id: 'bedrock',
          provider_name: 'AWS Bedrock',
          management_source: 'user',
          is_enabled: true,
          serve_catalog_models: false,
          supports_catalog_mode: false,
          can_change_catalog_mode: false,
          created_by: ownerUser.id,
          created_at: expect.any(String),
          updated_at: expect.any(String),
          private_provider: null,
        });
        await expect(caller.byok.list(scope)).resolves.toEqual([created]);

        const [stored] = await db
          .select()
          .from(byok_api_keys)
          .where(eq(byok_api_keys.id, created.id));
        expect(stored.organization_id).toBe(owner === 'organization' ? organizationA.id : null);
        expect(stored.kilo_user_id).toBe(owner === 'user' ? ownerUser.id : null);
        expect(stored.encrypted_api_key_envelope?.encrypted_data).toEqual({
          iv: expect.any(String),
          data: expect.any(String),
          authTag: expect.any(String),
        });
        expect(JSON.stringify(stored.encrypted_api_key_envelope)).not.toContain(
          BEDROCK_API_KEY_CREDENTIALS.apiKey
        );
        expect(decryptStoredKey(stored)).toBe(credential);
      }
    );

    test.each([
      {
        owner: 'user',
        from: 'IAM',
        to: 'API key',
        initial: BEDROCK_IAM_CREDENTIALS,
        replacement: BEDROCK_API_KEY_CREDENTIALS,
      },
      {
        owner: 'organization',
        from: 'API key',
        to: 'IAM',
        initial: BEDROCK_API_KEY_CREDENTIALS,
        replacement: BEDROCK_IAM_CREDENTIALS,
      },
    ])(
      'replaces a $owner credential from $from to $to',
      async ({ owner, initial, replacement }) => {
        const caller = await createCallerForUser(ownerUser.id);
        const scope = owner === 'organization' ? { organizationId: organizationA.id } : {};
        const created = await caller.byok.create({
          ...scope,
          provider_id: 'bedrock',
          api_key: JSON.stringify(initial),
        });
        const [before] = await db
          .select()
          .from(byok_api_keys)
          .where(eq(byok_api_keys.id, created.id));
        expect(decryptStoredKey(before)).toBe(JSON.stringify(initial));

        const updated = await caller.byok.update({
          ...scope,
          id: created.id,
          api_key: JSON.stringify(replacement),
        });

        expect(updated).toEqual({ ...created, updated_at: expect.any(String) });
        await expect(caller.byok.list(scope)).resolves.toEqual([updated]);
        const [after] = await db
          .select()
          .from(byok_api_keys)
          .where(eq(byok_api_keys.id, created.id));
        expect(after.organization_id).toBe(before.organization_id);
        expect(after.kilo_user_id).toBe(before.kilo_user_id);
        expect(after.encrypted_api_key_envelope).not.toEqual(before.encrypted_api_key_envelope);
        expect(decryptStoredKey(after)).toBe(JSON.stringify(replacement));
      }
    );

    test.each([
      { name: 'missing API key', credentials: { region: 'us-east-1' } },
      { name: 'empty API key', credentials: { apiKey: '', region: 'us-east-1' } },
      { name: 'missing region', credentials: { apiKey: 'bedrock-test-api-key' } },
      { name: 'empty region', credentials: { apiKey: 'bedrock-test-api-key', region: '' } },
      {
        name: 'mixed IAM and API key',
        credentials: { ...BEDROCK_IAM_CREDENTIALS, apiKey: 'bedrock-test-api-key' },
      },
    ])('rejects $name credentials before create or update writes', async ({ credentials }) => {
      const caller = await createCallerForUser(ownerUser.id);
      const scope = { organizationId: organizationA.id };
      const created = await caller.byok.create({
        ...scope,
        provider_id: 'bedrock',
        api_key: JSON.stringify(BEDROCK_IAM_CREDENTIALS),
      });
      const keysBefore = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id));
      const logsBefore = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id))
        .orderBy(organization_audit_logs.id);
      const api_key = JSON.stringify(credentials);

      await expect(
        caller.byok.create({ ...scope, provider_id: 'bedrock', api_key })
      ).rejects.toMatchObject({
        code: 'UNPROCESSABLE_CONTENT',
        message: 'Invalid credentials for provider: bedrock',
      });
      const keysAfterCreate = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id));
      expect(keysAfterCreate).toEqual(keysBefore);

      await expect(caller.byok.update({ ...scope, id: created.id, api_key })).rejects.toMatchObject(
        {
          code: 'UNPROCESSABLE_CONTENT',
          message: 'Invalid credentials for provider: bedrock',
        }
      );
      const keysAfterUpdate = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationA.id));
      expect(keysAfterUpdate).toEqual(keysBefore);
      const logsAfter = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id))
        .orderBy(organization_audit_logs.id);
      expect(logsAfter).toEqual(logsBefore);
    });
  });

  describe('catalog mode', () => {
    let billingManagerUser: User;

    beforeAll(async () => {
      billingManagerUser = await insertTestUser({
        google_user_email: 'byok-billing-manager@example.com',
        google_user_name: 'BYOK Billing Manager',
      });
      await addUserToOrganization(organizationA.id, billingManagerUser.id, 'billing_manager');
      // Provider model lists are cached per process, so these rows must exist before the first
      // lookup of each provider, which no earlier test performs.
      const synced_at = new Date().toISOString();
      await db
        .insert(direct_byok_model_lists)
        .values([
          {
            provider_id: 'zai-coding',
            models: [
              {
                id: 'glm-5.2',
                name: 'GLM-5.2',
                context_length: 200000,
                max_completion_tokens: 32000,
                catalog_model_id: 'z-ai/glm-5.2',
                pricing: [{ start_context_length: 0, input: 1, output: 2 }],
              },
              {
                id: 'glm-4.7',
                name: 'GLM-4.7',
                context_length: 200000,
                max_completion_tokens: 32000,
                catalog_model_id: 'z-ai/glm-4.7',
              },
            ],
            synced_at,
          },
          {
            provider_id: 'morph-byok',
            models: [
              {
                id: 'morph-v3-fast',
                name: 'Morph v3 Fast',
                context_length: 200000,
                max_completion_tokens: 32000,
              },
            ],
            synced_at,
          },
        ])
        .onConflictDoUpdate({
          target: direct_byok_model_lists.provider_id,
          set: { models: sql`excluded.models` },
        });
    });

    afterAll(async () => {
      await db
        .delete(direct_byok_model_lists)
        .where(inArray(direct_byok_model_lists.provider_id, ['zai-coding', 'morph-byok']));
    });

    test('starts new keys outside catalog mode and offers it only with mapped models', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const zai = await caller.byok.create({ provider_id: 'zai-coding', api_key: 'zai-key' });
      const morph = await caller.byok.create({ provider_id: 'morph-byok', api_key: 'morph-key' });
      const kimi = await caller.byok.create({ provider_id: 'kimi-coding', api_key: 'kimi-key' });
      const vercel = await caller.byok.create({ provider_id: 'openai', api_key: 'sk-test-key' });

      expect(zai).toMatchObject({
        serve_catalog_models: false,
        supports_catalog_mode: true,
        can_change_catalog_mode: true,
      });
      for (const key of [morph, kimi, vercel]) {
        expect(key).toMatchObject({
          serve_catalog_models: false,
          supports_catalog_mode: false,
          can_change_catalog_mode: false,
        });
      }
      await expect(
        caller.byok.setCatalogMode({ id: morph.id, serve_catalog_models: true })
      ).rejects.toThrow('Provider morph-byok does not support Kilo catalog model IDs.');
      await expect(
        caller.byok.setCatalogMode({ id: vercel.id, serve_catalog_models: true })
      ).rejects.toThrow('Provider openai does not support Kilo catalog model IDs.');
    });

    test('creates a key in catalog mode only for providers with mapped models', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const zai = await caller.byok.create({
        provider_id: 'zai-coding',
        api_key: 'zai-key',
        serve_catalog_models: true,
      });
      expect(zai.serve_catalog_models).toBe(true);
      await expect(
        caller.byok.create({
          provider_id: 'morph-byok',
          api_key: 'morph-key',
          serve_catalog_models: true,
        })
      ).rejects.toThrow('Provider morph-byok does not support Kilo catalog model IDs.');
      await expect(caller.byok.list({})).resolves.toEqual([
        expect.objectContaining({ id: zai.id, serve_catalog_models: true }),
      ]);
    });

    test('does not let organization billing managers create a key in catalog mode', async () => {
      const caller = await createCallerForUser(billingManagerUser.id);
      const scope = { organizationId: organizationA.id };

      await expect(
        caller.byok.create({
          ...scope,
          provider_id: 'zai-coding',
          api_key: 'zai-key',
          serve_catalog_models: true,
        })
      ).rejects.toThrow('Only organization owners and admins can change');
      await expect(caller.byok.list(scope)).resolves.toEqual([]);
    });

    test('lists the catalog ids each provider serves in catalog mode, sorted', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValueOnce({});

      const result = await caller.byok.listCatalogModeSupportedModels();

      expect(result['zai-coding']).toEqual(['GLM-4.7 (z-ai/glm-4.7)', 'GLM-5.2 (z-ai/glm-5.2)']);
      expect(result).not.toHaveProperty('morph-byok');
      expect(result).not.toHaveProperty('kimi-coding');

      const details = await caller.byok.listModelDetails({ catalogMode: true });
      expect(details['zai-coding']).toEqual([
        { id: 'z-ai/glm-4.7', name: 'GLM-4.7', costTracking: false, keyTest: 'supported' },
        { id: 'z-ai/glm-5.2', name: 'GLM-5.2', costTracking: false, keyTest: 'default' },
      ]);
    });

    test('tests a key with the upstream model that serves the chosen catalog id', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({
        provider_id: 'zai-coding',
        api_key: 'zai-key',
        serve_catalog_models: true,
      });
      const fakeKms = globalThis.fetch;
      const models: unknown[] = [];
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (isFakeByokKmsRequest(input)) return fakeKms(input, init);
        if (String(input).startsWith('https://')) models.push(JSON.parse(String(init?.body)).model);
        return new Response('{}', { status: 400 });
      });
      try {
        for (const modelId of ['z-ai/glm-4.7', 'zai-coding/glm-4.7', undefined]) {
          await caller.byok.testApiKey({ id: key.id, modelId });
        }
        await expect(
          caller.byok.testApiKey({ id: key.id, modelId: 'z-ai/glm-unmapped' })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      } finally {
        fetchSpy.mockRestore();
      }
      expect(models).toEqual(['glm-4.7', 'glm-4.7', 'glm-5.2']);
    });

    test('stores catalog mode in the key settings', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const created = await caller.byok.create({ provider_id: 'zai-coding', api_key: 'zai-key' });
      await db
        .update(byok_api_keys)
        .set({ settings: sql`'{"future_setting": 1}'::jsonb` })
        .where(eq(byok_api_keys.id, created.id));

      const enabled = await caller.byok.setCatalogMode({
        id: created.id,
        serve_catalog_models: true,
      });

      expect(enabled.serve_catalog_models).toBe(true);
      const [stored] = await db
        .select({ settings: byok_api_keys.settings })
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(stored.settings).toEqual({ future_setting: 1, serve_catalog_models: true });
      await expect(caller.byok.list({})).resolves.toEqual([
        expect.objectContaining({ id: created.id, serve_catalog_models: true }),
      ]);
    });

    test('keeps an enabled key changeable after its provider loses catalog mappings', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const created = await caller.byok.create({ provider_id: 'morph-byok', api_key: 'morph-key' });
      await db
        .update(byok_api_keys)
        .set({ settings: { serve_catalog_models: true } })
        .where(eq(byok_api_keys.id, created.id));

      await expect(caller.byok.list({})).resolves.toEqual([
        expect.objectContaining({
          serve_catalog_models: true,
          supports_catalog_mode: false,
          can_change_catalog_mode: true,
        }),
      ]);
      const disabled = await caller.byok.setCatalogMode({
        id: created.id,
        serve_catalog_models: false,
      });
      expect(disabled.serve_catalog_models).toBe(false);
    });

    test('lets organization billing managers create keys but not change catalog mode', async () => {
      const billingCaller = await createCallerForUser(billingManagerUser.id);
      const created = await billingCaller.byok.create({
        organizationId: organizationA.id,
        provider_id: 'zai-coding',
        api_key: 'zai-key',
      });

      expect(created).toMatchObject({
        serve_catalog_models: false,
        can_change_catalog_mode: false,
      });
      await expect(
        billingCaller.byok.setCatalogMode({
          organizationId: organizationA.id,
          id: created.id,
          serve_catalog_models: true,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');

      const ownerCaller = await createCallerForUser(ownerUser.id);
      await expect(ownerCaller.byok.list({ organizationId: organizationA.id })).resolves.toEqual([
        expect.objectContaining({ id: created.id, can_change_catalog_mode: true }),
      ]);
      const updated = await ownerCaller.byok.setCatalogMode({
        organizationId: organizationA.id,
        id: created.id,
        serve_catalog_models: true,
      });
      expect(updated.serve_catalog_models).toBe(true);

      const logs = await db
        .select({ message: organization_audit_logs.message })
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organizationA.id));
      expect(logs.map(log => log.message)).toContain(
        'Enabled Kilo catalog model IDs for BYOK key for provider: zai-coding'
      );
    });

    describe('previewRouting', () => {
      // Routing reads the Vercel catalog through process-wide caches, which must stay unfilled for
      // the listSupportedModels test.
      beforeEach(() => {
        jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({});
        jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set());
      });

      afterEach(() => {
        jest.mocked(getVercelModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
        jest.mocked(getVercelLanguageModelIdsFromDatabase).mockReset().mockResolvedValue(new Set());
      });

      async function createCatalogKey(
        caller: Awaited<ReturnType<typeof createCallerForUser>>,
        organizationId?: string
      ) {
        const created = await caller.byok.create({
          ...(organizationId && { organizationId }),
          provider_id: 'zai-coding',
          api_key: 'zai-key',
        });
        await caller.byok.setCatalogMode({
          ...(organizationId && { organizationId }),
          id: created.id,
          serve_catalog_models: true,
        });
        // A preview that decrypted this key would fail.
        await db
          .update(byok_api_keys)
          .set({ encrypted_api_key_envelope: null })
          .where(eq(byok_api_keys.id, created.id));
        return created;
      }

      test('uses a catalog-mode key that serves the API kind, without decrypting it', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        await createCatalogKey(caller);

        const preview = await caller.byok.previewRouting({ modelId: 'Z-AI/GLM-5.2' });

        expect(preview.kind).toBe('routes');
        if (preview.kind !== 'routes') return;
        expect(preview.steps[0]).toEqual({
          route: 'direct-byok',
          providerId: 'zai-coding',
          outcome: 'used',
          reason: 'serves',
          supportedApiKinds: ['chat_completions'],
        });
        // The setting is off, so Kilo's route never takes a request a configured key cannot serve.
        expect(preview.steps.at(-1)).toMatchObject({
          route: 'kilo',
          outcome: 'skipped',
          byokFallback: 'refused',
        });
      });

      test('fails a request the catalog-mode keys cannot serve over the API kind', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        await createCatalogKey(caller);

        const preview = await caller.byok.previewRouting({
          modelId: 'z-ai/glm-5.2',
          apiKind: 'responses',
        });

        if (preview.kind !== 'routes') throw new Error(`unexpected ${preview.kind} preview`);
        expect(preview.steps).toEqual([
          expect.objectContaining({
            route: 'direct-byok',
            outcome: 'skipped',
            reason: 'unsupported-api-kind',
          }),
          expect.objectContaining({ route: 'unsupported-api-kind', outcome: 'used' }),
          expect.objectContaining({ route: 'kilo', outcome: 'skipped', byokFallback: 'refused' }),
        ]);
      });

      test('continues on Kilo credits when the owner allowed the fallback', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        await createCatalogKey(caller);
        await caller.byok.setKiloCreditsFallback({ enabled: true });

        try {
          const preview = await caller.byok.previewRouting({
            modelId: 'z-ai/glm-5.2',
            apiKind: 'responses',
          });

          if (preview.kind !== 'routes') throw new Error(`unexpected ${preview.kind} preview`);
          expect(preview.steps).toEqual([
            expect.objectContaining({ route: 'direct-byok', outcome: 'skipped' }),
            expect.objectContaining({ route: 'unsupported-api-kind', outcome: 'skipped' }),
            expect.objectContaining({ route: 'kilo', outcome: 'used', byokFallback: 'allowed' }),
          ]);
        } finally {
          await caller.byok.setKiloCreditsFallback({ enabled: false });
        }
      });

      test('previews an organization with its own fallback setting', async () => {
        const ownerCaller = await createCallerForUser(ownerUser.id);
        await createCatalogKey(ownerCaller, organizationA.id);
        // The key serves chat completions only, so a Responses request is one it cannot serve.
        const preview = () =>
          createCallerForUser(memberUser.id).then(caller =>
            caller.byok.previewRouting({
              organizationId: organizationA.id,
              modelId: 'z-ai/glm-5.2',
              apiKind: 'responses',
            })
          );

        try {
          const refused = await preview();
          await ownerCaller.byok.setKiloCreditsFallback({
            organizationId: organizationA.id,
            enabled: true,
          });
          const allowed = await preview();

          expect(refused.kind === 'routes' && refused.steps.at(-1)).toMatchObject({
            route: 'kilo',
            outcome: 'skipped',
            byokFallback: 'refused',
          });
          expect(allowed.kind === 'routes' && allowed.steps.at(-1)).toMatchObject({
            route: 'kilo',
            outcome: 'used',
            byokFallback: 'allowed',
          });
        } finally {
          await ownerCaller.byok.setKiloCreditsFallback({
            organizationId: organizationA.id,
            enabled: false,
          });
        }
      });

      test('skips disabled keys and keys outside catalog mode', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const created = await createCatalogKey(caller);

        await caller.byok.setEnabled({ id: created.id, is_enabled: false });
        const disabled = await caller.byok.previewRouting({ modelId: 'z-ai/glm-5.2' });
        await caller.byok.setEnabled({ id: created.id, is_enabled: true });
        await caller.byok.setCatalogMode({ id: created.id, serve_catalog_models: false });
        const providerIds = await caller.byok.previewRouting({ modelId: 'z-ai/glm-5.2' });

        // Neither a turned-off key nor one outside catalog mode is BYOK configuration for the model,
        // so Kilo's route is the ordinary one even with the fallback off.
        for (const [preview, reason] of [
          [disabled, 'disabled'],
          [providerIds, 'not-catalog-mode'],
        ] as const) {
          if (preview.kind !== 'routes') throw new Error(`unexpected ${preview.kind} preview`);
          expect(preview.steps[0]).toMatchObject({
            route: 'direct-byok',
            outcome: 'skipped',
            reason,
          });
          expect(preview.steps.at(-1)).toMatchObject({
            route: 'kilo',
            outcome: 'used',
            byokFallback: 'none',
          });
        }
      });

      test('reports provider model IDs as outside the catalog', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        await expect(
          caller.byok.previewRouting({ modelId: 'zai-coding/glm-5.2' })
        ).resolves.toEqual({ kind: 'not-catalog-model' });
      });

      test('reveals a private custom LLM only to the organization that may use it', async () => {
        const modelId = 'acme/preview-private-model';
        await insertCustomLlmForTest(
          modelId,
          customLlmDefinition({ organization_ids: [organizationA.id] })
        );
        try {
          const member = await createCallerForUser(memberUser.id);
          await expect(
            member.byok.previewRouting({ organizationId: organizationA.id, modelId })
          ).resolves.toEqual({ kind: 'custom-llm' });

          const unknown = await member.byok.previewRouting({ modelId: 'acme/no-such-model' });
          await expect(member.byok.previewRouting({ modelId })).resolves.toEqual(unknown);
          const outsider = await createCallerForUser(otherOrgOwner.id);
          await expect(outsider.byok.previewRouting({ modelId })).resolves.toEqual(unknown);
        } finally {
          await deleteCustomLlmForTest(modelId);
        }
      });

      test('hides a custom LLM only from a caller in a country on its deny list', async () => {
        const modelId = 'acme/preview-country-model';
        await insertCustomLlmForTest(
          modelId,
          customLlmDefinition({
            organization_ids: [organizationA.id],
            country_deny_list: ['CU'],
          })
        );
        try {
          const previewFrom = async (headers: Record<string, string>, id: string) => {
            const caller = await createCallerForUser(memberUser.id, { headers });
            return caller.byok.previewRouting({ organizationId: organizationA.id, modelId: id });
          };
          const denied = { 'x-vercel-ip-country': 'CU' };
          const unknown = await previewFrom(denied, 'acme/no-such-model');

          expect(await previewFrom(denied, modelId)).toEqual(unknown);
          expect(await previewFrom({ 'x-vercel-ip-country': 'US' }, modelId)).toEqual({
            kind: 'custom-llm',
          });
          // The model lists show it without a known country, so the preview does too.
          expect(await previewFrom({}, modelId)).toEqual({ kind: 'custom-llm' });
        } finally {
          await deleteCustomLlmForTest(modelId);
        }
      });

      test('previews organization keys for members only', async () => {
        await createCatalogKey(await createCallerForUser(ownerUser.id), organizationA.id);

        const memberCaller = await createCallerForUser(memberUser.id);
        const preview = await memberCaller.byok.previewRouting({
          organizationId: organizationA.id,
          modelId: 'z-ai/glm-5.2',
        });
        expect(preview.kind === 'routes' && preview.steps[0]).toMatchObject({
          route: 'direct-byok',
          outcome: 'used',
        });

        const outsiderCaller = await createCallerForUser(otherOrgOwner.id);
        await expect(
          outsiderCaller.byok.previewRouting({
            organizationId: organizationA.id,
            modelId: 'z-ai/glm-5.2',
          })
        ).rejects.toThrow('You do not have access to this organization');
      });
    });

    test('rejects catalog mode changes for keys of others', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const zai = await caller.byok.create({ provider_id: 'zai-coding', api_key: 'zai-key' });

      const otherCaller = await createCallerForUser(otherOrgOwner.id);
      await expect(
        otherCaller.byok.setCatalogMode({ id: zai.id, serve_catalog_models: true })
      ).rejects.toThrow('BYOK key not found');
    });
  });

  describe('gateway keys', () => {
    type Metadata = Awaited<ReturnType<typeof getOpenRouterModelsMetadataFromDatabase>>;
    const text = { output_modalities: ['text'] };
    const endpoint = (provider_name: string, price: string) => ({
      provider_name,
      pricing: { prompt: price, completion: price },
    });

    beforeEach(() => {
      const openRouterMetadata: Metadata = {
        'openai/gpt-5.4-nano': {
          id: 'openai/gpt-5.4-nano',
          name: 'GPT-5.4 Nano',
          architecture: text,
          endpoints: [endpoint('OpenAI', '0.1')],
        },
        'z-ai/glm-fixture': {
          id: 'z-ai/glm-fixture',
          name: 'GLM Fixture',
          architecture: text,
          endpoints: [endpoint('Z.AI', '0.5')],
        },
        'minimax/minimax-fixture': {
          id: 'minimax/minimax-fixture',
          name: 'MiniMax Fixture',
          architecture: text,
          endpoints: [endpoint('Minimax', '0.5')],
        },
        'acme/image-fixture': {
          id: 'acme/image-fixture',
          name: 'Image Fixture',
          architecture: { output_modalities: ['image'] },
          endpoints: [endpoint('Acme', '0.01')],
        },
      };
      const vercelMetadata: Metadata = {
        'openai/gpt-5.4-nano': {
          id: 'openai/gpt-5.4-nano',
          name: 'GPT-5.4 Nano',
          type: 'language',
          endpoints: [endpoint('openai', '0.1')],
        },
        'zai/glm-fixture': {
          id: 'zai/glm-fixture',
          name: 'GLM Fixture',
          type: 'language',
          endpoints: [endpoint('zai', '0.5'), endpoint('fireworks', '0.4')],
        },
        'minimax/minimax-fixture': {
          id: 'minimax/minimax-fixture',
          name: 'MiniMax Fixture',
          type: 'language',
          endpoints: [endpoint('minimax', '0.5')],
        },
      };
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue(openRouterMetadata);
      jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue(vercelMetadata);
      jest
        .mocked(getVercelLanguageModelIdsFromDatabase)
        .mockResolvedValue(new Set(Object.keys(vercelMetadata)));
    });

    afterEach(() => {
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
      jest.mocked(getVercelModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
      jest.mocked(getVercelLanguageModelIdsFromDatabase).mockReset().mockResolvedValue(new Set());
    });

    function chatCompletionResponse(finishReason = 'stop') {
      return new Response(
        JSON.stringify({
          id: 'gen-1',
          object: 'chat.completion',
          created: 0,
          model: 'openai/gpt-5.4-nano',
          choices: [
            {
              index: 0,
              message: { role: 'assistant', content: 'hi' },
              finish_reason: finishReason,
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } }
      );
    }

    test.each(['empty', 'rejected', 'malformed'] as const)(
      'does not fetch from Gateway when the selected platform key read is %s',
      async failure => {
        const caller = await createCallerForUser(ownerUser.id);
        const [key] = await db
          .insert(byok_api_keys)
          .values({
            kilo_user_id: ownerUser.id,
            provider_id: 'minimax',
            encrypted_api_key_envelope: testByokEnvelope('synthetic-minimax-key'),
            created_by: ownerUser.id,
          })
          .returning({ id: byok_api_keys.id });
        const name = 'AI_GATEWAY_PROVIDER_API_KEY';
        const previousReader = globalThis.__kilocodeServerSecretRead;
        const read = jest.fn(async (keyName: string, fallback: string) => {
          if (keyName !== name) return fallback;
          if (failure === 'rejected') throw new Error('synthetic-private-reader-error');
          if (failure === 'malformed') return 'prefix\nsynthetic-byok-header-marker';
          return '';
        });
        // Keep cache traffic off the fetch spy without bypassing KMS decryption.
        const dataKeyCache = jest.requireMock<typeof ByokDataKeyCache>(
          '@kilocode/web-shared/lib/ai-gateway/byok/data-key-cache'
        );
        const cacheRead = jest.spyOn(dataKeyCache, 'getCachedByokDataKey').mockResolvedValue(null);
        const cacheWrite = jest
          .spyOn(dataKeyCache, 'cacheByokDataKey')
          .mockResolvedValue(undefined);
        const fakeKms = globalThis.fetch;
        const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
          if (isFakeByokKmsRequest(input)) return fakeKms(input, init);
          throw new Error('unexpected upstream fetch');
        });
        installServerSecretRead(Object.assign(read, { fromSts: (key: string) => key === name }));
        try {
          await expect(caller.byok.testApiKey({ id: key.id })).resolves.toMatchObject({
            outcome: 'failed',
            success: false,
            detail: 'Gateway platform credential is unavailable',
          });
          expect(read).toHaveBeenCalledWith(name, '');
          expect(fetchSpy.mock.calls.filter(([input]) => !isFakeByokKmsRequest(input))).toEqual([]);
        } finally {
          globalThis.__kilocodeServerSecretRead = previousReader;
          fetchSpy.mockRestore();
          cacheWrite.mockRestore();
          cacheRead.mockRestore();
        }
      }
    );

    test.each([
      { owner: 'user', providerId: 'openrouter' },
      { owner: 'organization', providerId: 'vercel-ai-gateway' },
    ] as const)('stores a $owner $providerId key', async ({ owner, providerId }) => {
      const caller = await createCallerForUser(ownerUser.id);
      const scope = owner === 'organization' ? { organizationId: organizationA.id } : {};

      const created = await caller.byok.create({
        ...scope,
        provider_id: providerId,
        api_key: 'gateway-secret',
      });

      expect(created).toMatchObject({ provider_id: providerId, is_enabled: true });
      const [stored] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(decryptStoredKey(stored)).toBe('gateway-secret');
    });

    test('tests an OpenRouter key against OpenRouter with the stored key', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({
        provider_id: 'openrouter',
        api_key: 'user-openrouter-key',
      });
      const fakeKms = globalThis.fetch;
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (input, init) =>
          isFakeByokKmsRequest(input) ? fakeKms(input, init) : chatCompletionResponse()
        );

      try {
        await expect(caller.byok.testApiKey({ id: key.id })).resolves.toEqual({
          outcome: 'ok',
          provider: 'openrouter',
          model: 'openai/gpt-5.4-nano',
          success: true,
          message: 'API key test success. Provider: openrouter. Model: openai/gpt-5.4-nano.',
        });

        const upstreamCalls = fetchSpy.mock.calls.filter(([input]) =>
          String(input).startsWith('https://')
        );
        expect(upstreamCalls).toHaveLength(1);
        const [url, init] = upstreamCalls[0];
        expect(String(url)).toBe('https://openrouter.ai/api/v1/chat/completions');
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer user-openrouter-key');
        expect(JSON.parse(String(init?.body))).toMatchObject({ model: 'openai/gpt-5.4-nano' });
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('tests an unsaved OpenRouter key without storing it', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => chatCompletionResponse());

      try {
        await expect(
          caller.byok.testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'unsaved-key' })
        ).resolves.toMatchObject({ outcome: 'ok', provider: 'openrouter' });

        const upstreamCalls = fetchSpy.mock.calls.filter(([input]) =>
          String(input).startsWith('https://')
        );
        expect(upstreamCalls).toHaveLength(1);
        expect(new Headers(upstreamCalls[0][1]?.headers).get('authorization')).toBe(
          'Bearer unsaved-key'
        );
      } finally {
        fetchSpy.mockRestore();
      }
      await expect(caller.byok.list({})).resolves.toEqual([]);
    });

    /** Fails fast when work ignores the request signal instead of waiting for the test timeout. */
    async function settlesPromptly<T>(promise: Promise<T>): Promise<T> {
      let settled: { ok: true; value: T } | { ok: false; error: unknown } | undefined;
      promise.then(
        value => {
          settled = { ok: true, value };
        },
        error => {
          settled = { ok: false, error };
        }
      );
      await setImmediate();
      if (!settled) {
        throw new Error('the key test did not stop when its request signal aborted');
      }
      if (!settled.ok) throw settled.error;
      return settled.value;
    }

    /** Runs `test` with every upstream answering `respond`, and returns the upstream requests. */
    async function upstreamCallsOf(
      test: () => Promise<unknown>,
      respond: () => Response = chatCompletionResponse
    ) {
      const fakeKms = globalThis.fetch;
      const fetchSpy = jest
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async (input, init) =>
          isFakeByokKmsRequest(input) ? fakeKms(input, init) : respond()
        );
      try {
        await test();
        return fetchSpy.mock.calls.filter(
          ([input]) => !isFakeByokKmsRequest(input) && String(input).startsWith('https://')
        );
      } finally {
        fetchSpy.mockRestore();
      }
    }

    test('tests an OpenRouter key with the chosen model under its OpenRouter id', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({ provider_id: 'openrouter', api_key: 'or-key' });

      const calls = await upstreamCallsOf(() =>
        expect(
          caller.byok.testApiKey({ id: key.id, modelId: 'z-ai/glm-fixture' })
        ).resolves.toMatchObject({ outcome: 'ok' })
      );

      expect(calls).toHaveLength(1);
      expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({ model: 'z-ai/glm-fixture' });
    });

    test.each([
      ['zai', 'z-ai/glm-fixture', 'zai/glm-fixture'],
      ['zai', undefined, 'zai/glm-fixture'],
      ['vercel-ai-gateway', 'z-ai/glm-fixture', 'zai/glm-fixture'],
      ['vercel-ai-gateway', undefined, 'openai/gpt-5.4-nano'],
    ] as const)(
      'tests a %s key through Vercel with model %s under its Vercel id',
      async (provider_id, modelId, vercelModelId) => {
        const caller = await createCallerForUser(ownerUser.id);
        const previousReader = globalThis.__kilocodeServerSecretRead;
        installServerSecretRead(async (name, fallback) =>
          name === 'AI_GATEWAY_PROVIDER_API_KEY' ? 'platform-key' : fallback
        );
        try {
          const calls = await upstreamCallsOf(
            () => caller.byok.testUnsavedApiKey({ provider_id, api_key: 'key', modelId }),
            () => Response.json({ balance: '1', total_used: '0' })
          );
          const modelIds = calls.flatMap(
            ([, init]) => new Headers(init?.headers).get('ai-language-model-id') ?? []
          );
          expect(new Set(modelIds)).toEqual(new Set([vercelModelId]));
        } finally {
          globalThis.__kilocodeServerSecretRead = previousReader;
        }
      }
    );

    test('tests a direct provider key with the upstream id of the chosen model', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const calls = await upstreamCallsOf(() =>
        expect(
          caller.byok.testUnsavedApiKey({
            provider_id: 'byteplus-coding',
            api_key: 'byteplus-key',
            modelId: 'byteplus-coding/glm-5.2',
          })
        ).resolves.toMatchObject({ outcome: 'ok', provider: 'byteplus-coding' })
      );
      expect(calls).toHaveLength(1);
      expect(String(calls[0][0])).toContain('bytepluses.com');
      expect(JSON.parse(String(calls[0][1]?.body))).toMatchObject({ model: 'glm-5.2' });
    });

    test.each([
      ['openrouter', 'acme/unknown'],
      ['openrouter', 'acme/image-fixture'],
      ['zai', 'minimax/minimax-fixture'],
      ['zai', 'zai/glm-fixture'],
      ['byteplus-coding', 'glm-5.2'],
      ['byteplus-coding', 'z-ai/glm-fixture'],
    ] as const)(
      'rejects a %s key test with %s without calling the provider',
      async (provider_id, modelId) => {
        const caller = await createCallerForUser(ownerUser.id);
        const key = await caller.byok.create({ provider_id, api_key: 'stored-key' });
        const calls = await upstreamCallsOf(async () => {
          await expect(caller.byok.testApiKey({ id: key.id, modelId })).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: expect.stringContaining(`cannot be tested with ${modelId}`),
          });
          await expect(
            caller.byok.testUnsavedApiKey({ provider_id, api_key: 'unsaved-key', modelId })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        });
        expect(calls).toEqual([]);
      }
    );

    test('tells apart a provider without models from models that do not load', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const calls = await upstreamCallsOf(async () => {
        await expect(
          caller.byok.testUnsavedApiKey({ provider_id: 'cohere', api_key: 'key' })
        ).resolves.toMatchObject({
          outcome: 'failed',
          detail: 'no model is available to test keys of this provider.',
        });
        jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue({});
        await expect(
          caller.byok.testUnsavedApiKey({ provider_id: 'cohere', api_key: 'key' })
        ).resolves.toMatchObject({
          outcome: 'failed',
          detail: 'the models of this provider could not be loaded. Try again later.',
        });
      });
      expect(calls).toEqual([]);
    });

    test('accepts a key when the model runs out of output tokens', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await upstreamCallsOf(
        () =>
          expect(
            caller.byok.testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'key' })
          ).resolves.toMatchObject({ outcome: 'ok' }),
        () => chatCompletionResponse('length')
      );
    });

    test('tests an unsaved organization key only for roles that manage keys', async () => {
      const caller = await createCallerForUser(memberUser.id);
      const fetchSpy = jest.spyOn(globalThis, 'fetch');

      try {
        await expect(
          caller.byok.testUnsavedApiKey({
            organizationId: organizationA.id,
            provider_id: 'openrouter',
            api_key: 'unsaved-key',
          })
        ).rejects.toThrow('You do not have the required organizational role');
        expect(
          fetchSpy.mock.calls.filter(([input]) => String(input).includes('openrouter.ai'))
        ).toEqual([]);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('reports a rejected Vercel AI Gateway key without SDK setup instructions', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({
        provider_id: 'vercel-ai-gateway',
        api_key: 'revoked-vercel-key',
      });
      const fakeKms = globalThis.fetch;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
        isFakeByokKmsRequest(input)
          ? fakeKms(input, init)
          : new Response(
              JSON.stringify({
                error: { message: 'Invalid API key', type: 'authentication_error' },
              }),
              { status: 401, headers: { 'content-type': 'application/json' } }
            )
      );

      try {
        await expect(caller.byok.testApiKey({ id: key.id })).resolves.toEqual({
          outcome: 'rejected',
          success: false,
          message:
            'API key test failed: Vercel AI Gateway rejected this API key. Check that the key is correct and has not been revoked.',
        });
        const [url, init] = fetchSpy.mock.calls.find(([input]) =>
          String(input).startsWith('https://')
        )!;
        expect(String(url)).toMatch(/^https:\/\/ai-gateway\.vercel\.sh\//);
        expect(new Headers(init?.headers).get('authorization')).toBe('Bearer revoked-vercel-key');
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('a client that reads only the legacy pair still gets the old sentence', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({
        provider_id: 'vercel-ai-gateway',
        api_key: 'revoked-legacy-vercel-key',
      });
      const fakeKms = globalThis.fetch;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
        isFakeByokKmsRequest(input)
          ? fakeKms(input, init)
          : new Response(
              JSON.stringify({
                error: { message: 'Invalid API key', type: 'authentication_error' },
              }),
              { status: 401, headers: { 'content-type': 'application/json' } }
            )
      );

      try {
        const result = await caller.byok.testApiKey({ id: key.id });

        expect(result.outcome).toBe('rejected');
        expect(result.success).toBe(false);
        expect(result.message).toBe(
          'API key test failed: Vercel AI Gateway rejected this API key. Check that the key is correct and has not been revoked.'
        );
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('sends a live abort signal to OpenRouter for stored and unsaved key tests', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({
        provider_id: 'openrouter',
        api_key: 'stored-openrouter-key',
      });
      const origFetch = globalThis.fetch;
      const signals: Array<AbortSignal | null | undefined> = [];
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        signals.push(init?.signal);
        return chatCompletionResponse();
      });

      try {
        await expect(caller.byok.testApiKey({ id: key.id })).resolves.toMatchObject({
          outcome: 'ok',
        });
        await expect(
          caller.byok.testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'unsaved-key' })
        ).resolves.toMatchObject({ outcome: 'ok' });
      } finally {
        fetchSpy.mockRestore();
      }

      expect(signals).toHaveLength(2);
      for (const signal of signals) {
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
      }
    });

    test('sends a live abort signal to a direct provider key test', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const calls = await upstreamCallsOf(() =>
        expect(
          caller.byok.testUnsavedApiKey({
            provider_id: 'byteplus-coding',
            api_key: 'byteplus-key',
            modelId: 'byteplus-coding/glm-5.2',
          })
        ).resolves.toMatchObject({ outcome: 'ok' })
      );

      expect(calls).toHaveLength(1);
      const signal = calls[0][1]?.signal;
      expect(signal).toBeInstanceOf(AbortSignal);
      expect(signal?.aborted).toBe(false);
    });

    test('sends a live abort signal to the Vercel AI Gateway credits lookup', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await caller.byok.create({
        provider_id: 'vercel-ai-gateway',
        api_key: 'revoked-vercel-key',
      });
      const origFetch = globalThis.fetch;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) =>
        isFakeByokKmsRequest(input) || !String(input).startsWith('https://')
          ? origFetch(input, init)
          : new Response(
              JSON.stringify({
                error: { message: 'Invalid API key', type: 'authentication_error' },
              }),
              { status: 401, headers: { 'content-type': 'application/json' } }
            )
      );

      try {
        await expect(caller.byok.testApiKey({ id: key.id })).resolves.toMatchObject({
          outcome: 'rejected',
        });
        const upstreamCalls = fetchSpy.mock.calls.filter(
          ([input]) => !isFakeByokKmsRequest(input) && String(input).startsWith('https://')
        );
        expect(upstreamCalls).toHaveLength(1);
        const signal = upstreamCalls[0][1]?.signal;
        expect(signal).toBeInstanceOf(AbortSignal);
        expect(signal?.aborted).toBe(false);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('does not retry a failed key test request', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const origFetch = globalThis.fetch;
      let upstreamCalls = 0;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        upstreamCalls++;
        return new Response(JSON.stringify({ error: { message: 'unavailable' } }), {
          status: 503,
          headers: { 'content-type': 'application/json' },
        });
      });

      try {
        await expect(
          caller.byok.testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'unsaved-key' })
        ).resolves.toMatchObject({ outcome: 'failed', success: false });
        expect(upstreamCalls).toBe(1);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('fails a key test that stalls until the timeout instead of waiting for the provider', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const controller = new AbortController();
      const timeoutSpy = jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
      const origFetch = globalThis.fetch;
      let upstreamSignal: AbortSignal | undefined;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        const signal = init?.signal;
        if (!(signal instanceof AbortSignal)) {
          // Pre-fix requests carry no signal; answer without retrying so the assertion fails fast.
          return Promise.resolve(
            new Response(JSON.stringify({ error: { message: 'missing abort signal' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        upstreamSignal = signal;
        const response = Promise.withResolvers<Response>();
        signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
        controller.abort(
          Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
        );
        return response.promise;
      });

      try {
        await expect(
          caller.byok.testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'slow-key' })
        ).resolves.toEqual({
          outcome: 'failed',
          success: false,
          detail: 'the provider did not respond in time. Try again.',
          message: 'API key test failed: the provider did not respond in time. Try again.',
        });
        expect(timeoutSpy).toHaveBeenCalledWith(BYOK_KEY_TEST_TIMEOUT_MS);
        expect(upstreamSignal).toBeInstanceOf(AbortSignal);
      } finally {
        fetchSpy.mockRestore();
        timeoutSpy.mockRestore();
      }
    });

    test('propagates a caller abort to the upstream request', async () => {
      const controller = new AbortController();
      const caller = await createCallerForUser(ownerUser.id, { signal: controller.signal });
      const origFetch = globalThis.fetch;
      let upstreamSignal: AbortSignal | undefined;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        const signal = init?.signal;
        if (!(signal instanceof AbortSignal)) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { message: 'missing abort signal' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        upstreamSignal = signal;
        const response = Promise.withResolvers<Response>();
        const abort = Object.assign(new Error('Request cancelled by the caller'), {
          name: 'AbortError',
        });
        signal.addEventListener('abort', () => response.reject(abort), { once: true });
        controller.abort(abort);
        return response.promise;
      });

      try {
        const rejection = await caller.byok
          .testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'slow-key' })
          .catch(error => error);
        expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
        expect(upstreamSignal).toBeInstanceOf(AbortSignal);
        expect(upstreamSignal?.aborted).toBe(true);
      } finally {
        fetchSpy.mockRestore();
      }
    });

    test('fails a key test whose model resolution stalls until the timeout', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const timeoutController = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timeoutController.signal);
      const started = Promise.withResolvers<void>();
      const models = Promise.withResolvers<Metadata>();
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockImplementation(() => {
        started.resolve();
        return models.promise;
      });

      try {
        const pending = caller.byok.testUnsavedApiKey({
          provider_id: 'openrouter',
          api_key: 'slow-key',
        });
        await started.promise;
        timeoutController.abort(
          Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
        );

        await expect(settlesPromptly(pending)).resolves.toEqual({
          outcome: 'failed',
          success: false,
          detail: 'the provider did not respond in time. Try again.',
          message: 'API key test failed: the provider did not respond in time. Try again.',
        });
        expect(timeoutSpy).toHaveBeenCalledWith(BYOK_KEY_TEST_TIMEOUT_MS);
      } finally {
        models.reject(new Error('metadata lookup failed'));
        timeoutSpy.mockRestore();
      }
    });

    test('propagates a caller abort during model resolution', async () => {
      const controller = new AbortController();
      const caller = await createCallerForUser(ownerUser.id, { signal: controller.signal });
      const started = Promise.withResolvers<void>();
      const models = Promise.withResolvers<Metadata>();
      jest.mocked(getVercelModelsMetadataFromDatabase).mockImplementation(() => {
        started.resolve();
        return models.promise;
      });

      try {
        const pending = caller.byok
          .testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'slow-key' })
          .catch(error => error);
        await started.promise;
        const abort = Object.assign(new Error('Request cancelled by the caller'), {
          name: 'AbortError',
        });
        controller.abort(abort);

        await expect(settlesPromptly(pending)).resolves.toMatchObject({
          code: 'CLIENT_CLOSED_REQUEST',
        });
      } finally {
        models.reject(new Error('metadata lookup failed'));
      }
    });

    test('fails a key test whose gateway platform key resolution stalls until the timeout', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const timeoutController = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timeoutController.signal);
      const started = Promise.withResolvers<void>();
      const secret = Promise.withResolvers<string>();
      const name = 'AI_GATEWAY_PROVIDER_API_KEY';
      const previousReader = globalThis.__kilocodeServerSecretRead;
      const reference = Object.assign(
        jest.fn((keyName: string, fallback: string) => {
          if (keyName !== name) return Promise.resolve(fallback);
          started.resolve();
          return secret.promise;
        }),
        { fromSts: (keyName: string) => keyName === name }
      );
      installServerSecretRead(reference);
      const origFetch = globalThis.fetch;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        return new Response(JSON.stringify({ error: { message: 'stalled' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      });

      try {
        const pending = caller.byok.testUnsavedApiKey({
          provider_id: 'zai',
          api_key: 'zai-key',
          modelId: 'z-ai/glm-fixture',
        });
        await started.promise;
        timeoutController.abort(
          Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
        );

        await expect(settlesPromptly(pending)).resolves.toEqual({
          outcome: 'failed',
          success: false,
          detail: 'the provider did not respond in time. Try again.',
          message: 'API key test failed: the provider did not respond in time. Try again.',
        });
        expect(timeoutSpy).toHaveBeenCalledWith(BYOK_KEY_TEST_TIMEOUT_MS);
      } finally {
        secret.resolve('platform-key');
        globalThis.__kilocodeServerSecretRead = previousReader;
        fetchSpy.mockRestore();
        timeoutSpy.mockRestore();
      }
    });

    test('propagates a caller abort while the gateway platform key resolves', async () => {
      const controller = new AbortController();
      const caller = await createCallerForUser(ownerUser.id, { signal: controller.signal });
      const started = Promise.withResolvers<void>();
      const secret = Promise.withResolvers<string>();
      const name = 'AI_GATEWAY_PROVIDER_API_KEY';
      const previousReader = globalThis.__kilocodeServerSecretRead;
      const reference = Object.assign(
        jest.fn((keyName: string, fallback: string) => {
          if (keyName !== name) return Promise.resolve(fallback);
          started.resolve();
          return secret.promise;
        }),
        { fromSts: (keyName: string) => keyName === name }
      );
      installServerSecretRead(reference);
      const origFetch = globalThis.fetch;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        return new Response(JSON.stringify({ error: { message: 'aborted' } }), {
          status: 400,
          headers: { 'content-type': 'application/json' },
        });
      });

      try {
        const pending = caller.byok
          .testUnsavedApiKey({
            provider_id: 'zai',
            api_key: 'zai-key',
            modelId: 'z-ai/glm-fixture',
          })
          .catch(error => error);
        await started.promise;
        const abort = Object.assign(new Error('Request cancelled by the caller'), {
          name: 'AbortError',
        });
        controller.abort(abort);

        await expect(settlesPromptly(pending)).resolves.toMatchObject({
          code: 'CLIENT_CLOSED_REQUEST',
        });
      } finally {
        secret.resolve('platform-key');
        globalThis.__kilocodeServerSecretRead = previousReader;
        fetchSpy.mockRestore();
      }
    });

    test('prioritizes a caller abort when model resolution times out as well', async () => {
      const callerController = new AbortController();
      const timeoutController = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timeoutController.signal);
      const caller = await createCallerForUser(ownerUser.id, { signal: callerController.signal });
      const started = Promise.withResolvers<void>();
      const models = Promise.withResolvers<Metadata>();
      jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockImplementation(() => {
        started.resolve();
        return models.promise;
      });

      try {
        const pending = caller.byok
          .testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'slow-key' })
          .catch(error => error);
        await started.promise;
        callerController.abort(
          Object.assign(new Error('Request cancelled by the caller'), { name: 'AbortError' })
        );
        timeoutController.abort(
          Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
        );

        await expect(settlesPromptly(pending)).resolves.toMatchObject({
          code: 'CLIENT_CLOSED_REQUEST',
        });
      } finally {
        models.reject(new Error('metadata lookup failed'));
        timeoutSpy.mockRestore();
      }
    });

    test('prioritizes a caller abort when the upstream request times out as well', async () => {
      const callerController = new AbortController();
      const timeoutController = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timeoutController.signal);
      const caller = await createCallerForUser(ownerUser.id, { signal: callerController.signal });
      const origFetch = globalThis.fetch;
      const fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        if (isFakeByokKmsRequest(input) || !String(input).startsWith('https://')) {
          return origFetch(input, init);
        }
        const signal = init?.signal;
        if (!(signal instanceof AbortSignal)) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { message: 'missing abort signal' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        const response = Promise.withResolvers<Response>();
        signal.addEventListener('abort', () => response.reject(signal.reason), { once: true });
        callerController.abort(
          Object.assign(new Error('Request cancelled by the caller'), { name: 'AbortError' })
        );
        timeoutController.abort(
          Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
        );
        if (!signal.aborted) {
          return Promise.resolve(
            new Response(JSON.stringify({ error: { message: 'signal did not abort' } }), {
              status: 400,
              headers: { 'content-type': 'application/json' },
            })
          );
        }
        return response.promise;
      });

      try {
        const rejection = await caller.byok
          .testUnsavedApiKey({ provider_id: 'openrouter', api_key: 'slow-key' })
          .catch(error => error);
        expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
      } finally {
        fetchSpy.mockRestore();
        timeoutSpy.mockRestore();
      }
    });
  });

  describe('listSupportedModels', () => {
    test('lists models as "name (id)" per provider', async () => {
      const fillerModels = Array.from({ length: 100 }, (_, index) => ({
        id: `filler/model-${index}`,
        name: `Filler ${index}`,
      }));
      const fillerEndpointsRows = (gateway: Provider) =>
        fillerModels.map(model => ({
          url: gatewayModelEndpointsUrl(gateway, model.id),
          data: { data: { endpoints: [] } },
        }));
      const rows = [
        {
          url: openRouterGatewayModelsSource.url,
          data: {
            data: [{ id: 'anthropic/claude-fixture', name: 'Claude Fixture' }, ...fillerModels],
          },
        },
        {
          url: gatewayModelEndpointsUrl(OPENROUTER, 'anthropic/claude-fixture'),
          data: { data: { endpoints: [] } },
        },
        ...fillerEndpointsRows(OPENROUTER),
        {
          url: vercelGatewayModelsSource.url,
          data: {
            data: [
              { id: 'anthropic/claude-fixture', name: 'Claude Fixture', type: 'language' },
              {
                id: 'acme/vercel-only-fixture',
                name: 'Vercel Only Fixture',
                type: 'language',
                context_window: 128_000,
                modalities: { input: ['text'], output: ['text'] },
                pricing: { input: '0.000001', output: '0.000002' },
              },
              ...fillerModels,
            ],
          },
        },
        {
          url: gatewayModelEndpointsUrl(VERCEL_AI_GATEWAY, 'acme/vercel-only-fixture'),
          data: { data: { endpoints: [{ provider_name: 'bedrock' }] } },
        },
        {
          url: gatewayModelEndpointsUrl(VERCEL_AI_GATEWAY, 'anthropic/claude-fixture'),
          data: {
            data: { endpoints: [{ provider_name: 'anthropic' }, { provider_name: 'bedrock' }] },
          },
        },
        ...fillerEndpointsRows(VERCEL_AI_GATEWAY),
      ];
      await db.insert(ai_gateway_metadata_cache).values(rows);

      try {
        const actual = jest.requireActual<typeof GatewayModelsCache>(
          '@kilocode/web-shared/lib/ai-gateway/providers/gateway-models-cache'
        );
        jest
          .mocked(getOpenRouterModelsMetadataFromDatabase)
          .mockImplementation(actual.getOpenRouterModelsMetadataFromDatabase);
        jest
          .mocked(getVercelModelsMetadataFromDatabase)
          .mockImplementation(actual.getVercelModelsMetadataFromDatabase);
        jest
          .mocked(getVercelLanguageModelIdsFromDatabase)
          .mockImplementation(actual.getVercelLanguageModelIdsFromDatabase);
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.byok.listSupportedModels();

        expect(result.anthropic).toEqual(['Claude Fixture (anthropic/claude-fixture)']);
        expect(result.bedrock).toEqual([
          'Claude Fixture (anthropic/claude-fixture)',
          'Vercel Only Fixture (acme/vercel-only-fixture)',
        ]);
        expect(result['vercel-ai-gateway']).toContain(
          'Vercel Only Fixture (acme/vercel-only-fixture)'
        );
        expect(result['byteplus-coding']).toContain(
          'Dola-Seed-2.0-Lite (byteplus-coding/dola-seed-2.0-lite)'
        );
        const details = await caller.byok.listModelDetails({ catalogMode: false });
        expect(details.anthropic).toEqual([
          {
            id: 'anthropic/claude-fixture',
            name: 'Claude Fixture',
            costTracking: true,
            keyTest: 'default',
          },
        ]);
        expect(details['byteplus-coding']).toContainEqual({
          id: 'byteplus-coding/dola-seed-2.0-lite',
          name: 'Dola-Seed-2.0-Lite',
          costTracking: false,
          keyTest: 'supported',
        });
      } finally {
        await db.delete(ai_gateway_metadata_cache).where(
          inArray(
            ai_gateway_metadata_cache.url,
            rows.map(row => row.url)
          )
        );
        jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
        jest.mocked(getVercelModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
        jest.mocked(getVercelLanguageModelIdsFromDatabase).mockReset().mockResolvedValue(new Set());
      }
    });

    describe('System One, embedding and transcription models', () => {
      type Metadata = Awaited<ReturnType<typeof getOpenRouterModelsMetadataFromDatabase>>;
      const decisions = { output_modalities: ['decisions'] };
      const systemOne = { id: 'acme/system-one-fixture', name: 'System One Fixture' };
      const systemOneOpen = { id: 'acme/system-one-open', name: 'System One Open' };
      const embedding = { id: 'acme/embedding-fixture', name: 'Embedding Fixture' };
      const transcription = { id: 'acme/transcription-fixture', name: 'Transcription Fixture' };
      const systemOneEntry = 'System One Fixture, System One (acme/system-one-fixture)';
      const systemOneOpenEntry = 'System One Open, System One (acme/system-one-open)';
      const embeddingEntry = 'Embedding Fixture, embeddings (acme/embedding-fixture)';
      const transcriptionEntry =
        'Transcription Fixture, transcription (acme/transcription-fixture)';

      // The catalog metadata is read through process-wide caches, so the metadata is stubbed to keep
      // them unfilled for the test above.
      beforeEach(() => {
        const openRouterMetadata: Metadata = {
          [systemOne.id]: { ...systemOne, architecture: decisions, endpoints: [] },
          [systemOneOpen.id]: { ...systemOneOpen, architecture: decisions, endpoints: [] },
          '~acme/system-one-alias': {
            id: '~acme/system-one-alias',
            name: 'System One Alias',
            architecture: decisions,
            endpoints: [],
          },
          'acme/system-one-free:free': {
            id: 'acme/system-one-free:free',
            name: 'System One Free',
            architecture: decisions,
            endpoints: [],
          },
        };
        const vercelMetadata: Metadata = {
          [systemOne.id]: {
            ...systemOne,
            type: 'evaluation',
            endpoints: [{ provider_name: 'bedrock' }],
          },
          // Vercel serves this model as a language model, not as an evaluation model.
          [systemOneOpen.id]: { ...systemOneOpen, type: 'language', endpoints: [] },
          [embedding.id]: {
            ...embedding,
            type: 'embedding',
            endpoints: [{ provider_name: 'openai' }],
          },
          [transcription.id]: { ...transcription, type: 'transcription', endpoints: [] },
        };
        jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockResolvedValue(openRouterMetadata);
        jest.mocked(getVercelModelsMetadataFromDatabase).mockResolvedValue(vercelMetadata);
        jest.mocked(getVercelLanguageModelIdsFromDatabase).mockResolvedValue(new Set());
        jest.mocked(getKiloEmbeddingModelCatalogFromDatabase).mockResolvedValue({
          defaultModel: embedding.id,
          models: [embedding, { id: 'acme/embedding-free:free', name: 'Embedding Free' }],
          aliases: {},
        } as Awaited<ReturnType<typeof getKiloEmbeddingModelCatalogFromDatabase>>);
        jest.mocked(getOpenRouterTranscriptionModels).mockResolvedValue({
          data: [transcription, { id: 'acme/transcription-free:free', name: 'Transcription Free' }],
        } as Awaited<ReturnType<typeof getOpenRouterTranscriptionModels>>);
      });

      afterEach(() => {
        jest.mocked(getOpenRouterModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
        jest.mocked(getVercelModelsMetadataFromDatabase).mockReset().mockResolvedValue({});
        jest.mocked(getVercelLanguageModelIdsFromDatabase).mockReset().mockResolvedValue(new Set());
        jest.mocked(getKiloEmbeddingModelCatalogFromDatabase).mockResolvedValue(null);
        jest.mocked(getOpenRouterTranscriptionModels).mockResolvedValue({ data: [] });
      });

      test('labels them by endpoint and lists them under the OpenRouter key', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.byok.listSupportedModels();

        expect(result.openrouter).toEqual(
          expect.arrayContaining([
            systemOneEntry,
            systemOneOpenEntry,
            embeddingEntry,
            transcriptionEntry,
          ])
        );
      });

      test('lists them under Vercel keys only when Vercel serves the matching model type', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.byok.listSupportedModels();

        expect(result['vercel-ai-gateway']).toEqual(
          expect.arrayContaining([systemOneEntry, embeddingEntry])
        );
        expect(result['vercel-ai-gateway']).not.toContain(systemOneOpenEntry);
        expect(result['vercel-ai-gateway']).not.toContain(transcriptionEntry);
        expect(result.bedrock).toContain(systemOneEntry);
        expect(result.bedrock).not.toContain(embeddingEntry);
        expect(result.openai).toContain(embeddingEntry);
        expect(result.openai).not.toContain(systemOneEntry);
        expect(result.openai).not.toContain(transcriptionEntry);
      });

      test('does not offer them for key tests', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const details = await caller.byok.listModelDetails({ catalogMode: false });

        const testable = [...details.openrouter, ...details['vercel-ai-gateway']].filter(
          model => model.keyTest
        );
        for (const { id } of [systemOne, systemOneOpen, embedding, transcription]) {
          expect(testable.map(model => model.id)).not.toContain(id);
        }
      });

      test('skips free models and aliases', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.byok.listSupportedModels();

        const entries = Object.values(result).flat();
        expect(entries.filter(entry => entry.includes('System One Alias, System One'))).toEqual([]);
        expect(entries.filter(entry => entry.includes('System One Free, System One'))).toEqual([]);
        expect(entries.filter(entry => entry.includes('Embedding Free'))).toEqual([]);
        expect(entries.filter(entry => entry.includes('Transcription Free'))).toEqual([]);
      });

      test('lists the other models when the transcription models cannot be read', async () => {
        jest
          .mocked(getOpenRouterTranscriptionModels)
          .mockRejectedValue(new Error('OpenRouter is down'));

        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.byok.listSupportedModels();

        expect(result.openrouter).toEqual(expect.arrayContaining([systemOneEntry, embeddingEntry]));
        expect(result.openrouter).not.toContain(transcriptionEntry);
      });
    });
  });

  test('rejects keys for the removed direct Bedrock and Vertex AI providers', async () => {
    const caller = await createCallerForUser(ownerUser.id);

    for (const provider_id of ['bedrock-byok', 'vertex-byok']) {
      await expect(
        caller.byok.create({
          organizationId: organizationA.id,
          // Installed clients may still send the removed ids.
          provider_id: provider_id as never,
          api_key: JSON.stringify(BEDROCK_IAM_CREDENTIALS),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
  });

  describe('stored key of a provider that is no longer supported', () => {
    async function insertRetiredProviderKey() {
      const [row] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: ownerUser.id,
          provider_id: 'retired-provider',
          encrypted_api_key_envelope: testByokEnvelope('stored-secret'),
          created_by: ownerUser.id,
        })
        .returning({ id: byok_api_keys.id });
      return row;
    }

    test('lists the key under its raw provider id', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await insertRetiredProviderKey();

      const listed = await caller.byok.list({});

      expect(listed).toEqual([
        expect.objectContaining({
          id: key.id,
          provider_id: 'retired-provider',
          provider_name: 'retired-provider',
        }),
      ]);
    });

    test('declines to test the key as no longer supported', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const key = await insertRetiredProviderKey();

      await expect(caller.byok.testApiKey({ id: key.id })).resolves.toEqual({
        outcome: 'unsupported-provider',
        success: false,
        message: 'Provider retired-provider is no longer supported.',
      });
    });
  });

  describe('removed gmicloud provider', () => {
    async function insertGmiCloudKey() {
      const [row] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: ownerUser.id,
          provider_id: 'gmicloud',
          encrypted_api_key_envelope: testByokEnvelope('gmicloud-secret'),
          created_by: ownerUser.id,
        })
        .returning({ id: byok_api_keys.id });
      return row.id;
    }

    test('is no longer offered and cannot be added', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      const providers = await caller.byok.listProviders({});
      expect(providers.map(provider => provider.id)).not.toContain('gmicloud');
      await expect(
        caller.byok.create({
          // @ts-expect-error gmicloud is no longer a BYOK provider
          provider_id: 'gmicloud',
          api_key: 'new-secret',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    test('lists a stored key with its name and lets it be disabled and deleted', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const id = await insertGmiCloudKey();
      await caller.byok.create({ provider_id: 'anthropic', api_key: 'anthropic-secret' });

      const listed = await caller.byok.list({});
      expect(listed.find(key => key.id === id)).toMatchObject({
        provider_id: 'gmicloud',
        provider_name: 'GMI Cloud (no longer supported)',
        supports_catalog_mode: false,
      });
      await expect(caller.byok.setEnabled({ id, is_enabled: false })).resolves.toMatchObject({
        id,
        is_enabled: false,
      });
      await expect(caller.byok.delete({ id })).resolves.toEqual({ success: true });
      expect(await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, id))).toEqual([]);
    });

    test('reports a stored key as unsupported instead of testing it', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const id = await insertGmiCloudKey();

      await expect(caller.byok.testApiKey({ id })).resolves.toEqual({
        outcome: 'unsupported-provider',
        success: false,
        message: 'Provider gmicloud is no longer supported.',
      });
    });

    test('rejects a new credential for a stored key', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const id = await insertGmiCloudKey();

      await expect(caller.byok.update({ id, api_key: 'replacement' })).rejects.toThrow(
        'Provider gmicloud is no longer supported. Delete this key instead.'
      );
      const [row] = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, id));
      expect(decryptStoredKey(row)).toBe('gmicloud-secret');
    });

    test('leaves a stored key out of routing', async () => {
      await insertGmiCloudKey();
      const caller = await createCallerForUser(ownerUser.id);
      await caller.byok.create({ provider_id: 'anthropic', api_key: 'anthropic-secret' });

      const states = await getByokKeyStates(db, byokOwner(ownerUser.id, undefined));
      expect(states.map(state => state.providerId)).toEqual(['anthropic']);
    });
  });

  describe('Coding Plan-installed credentials', () => {
    test('rejects removed dedicated provider identity in manual creation requests', async () => {
      const caller = await createCallerForUser(ownerUser.id);

      await expect(
        caller.byok.create({
          provider_id: 'minimax-token-plan-plus-managed' as never,
          api_key: 'not-supported',
        })
      ).rejects.toThrow();
    });

    async function createInstalledMiniMaxKey() {
      const [inventory] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          upstream_plan_id: 'minimax-installed-plan',
          ...sealedInventoryColumns('installed-minimax-key'),
          credential_fingerprint: crypto.randomUUID(),
          status: 'assigned',
          assigned_to_user_id: ownerUser.id,
        })
        .returning();
      const [key] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: ownerUser.id,
          provider_id: 'minimax',
          encrypted_api_key_envelope: testByokEnvelope('installed-minimax-key'),
          management_source: 'coding_plan',
          created_by: ownerUser.id,
        })
        .returning();
      const now = new Date().toISOString();
      const [subscription] = await db
        .insert(coding_plan_subscriptions)
        .values({
          user_id: ownerUser.id,
          plan_id: 'minimax-token-plan-plus',
          provider_id: 'minimax',
          key_inventory_id: inventory.id,
          installed_byok_key_id: key.id,
          status: 'active',
          cost_microdollars: 20_000_000,
          billing_period_days: 30,
          current_period_start: now,
          current_period_end: now,
          credit_renewal_at: now,
        })
        .returning();
      return { key, subscription };
    }

    async function createInstalledBytePlusKey() {
      const [inventory] = await db
        .insert(coding_plan_key_inventory)
        .values({
          plan_id: 'byteplus-coding-plan-team-lite',
          provider_id: 'byteplus-coding',
          upstream_plan_id: 'byteplus-installed-plan',
          ...sealedInventoryColumns('installed-byteplus-key'),
          credential_fingerprint: crypto.randomUUID(),
          status: 'assigned',
          assigned_to_user_id: ownerUser.id,
        })
        .returning();
      const [key] = await db
        .insert(byok_api_keys)
        .values({
          kilo_user_id: ownerUser.id,
          provider_id: 'byteplus-coding',
          encrypted_api_key_envelope: testByokEnvelope('installed-byteplus-key'),
          management_source: 'coding_plan',
          created_by: ownerUser.id,
        })
        .returning();
      const now = new Date().toISOString();
      const [subscription] = await db
        .insert(coding_plan_subscriptions)
        .values({
          user_id: ownerUser.id,
          plan_id: 'byteplus-coding-plan-team-lite',
          provider_id: 'byteplus-coding',
          key_inventory_id: inventory.id,
          installed_byok_key_id: key.id,
          status: 'active',
          cost_microdollars: 20_000_000,
          billing_period_days: 30,
          current_period_start: now,
          current_period_end: now,
          credit_renewal_at: now,
        })
        .returning();
      return { key, subscription };
    }

    test('identifies installed origin and blocks changing enabled state', async () => {
      const { key } = await createInstalledMiniMaxKey();
      const caller = await createCallerForUser(ownerUser.id);
      const listed = await caller.byok.list({});

      expect(listed[0].provider_id).toBe('minimax');
      expect(listed[0].management_source).toBe('coding_plan');
      await expect(caller.byok.setEnabled({ id: key.id, is_enabled: false })).rejects.toThrow(
        /read-only/i
      );

      const [unchangedKey] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, key.id));
      expect(unchangedKey.is_enabled).toBe(true);
      expect(unchangedKey.management_source).toBe('coding_plan');
    });

    test('blocks replacing an installed MiniMax credential', async () => {
      const { key, subscription } = await createInstalledMiniMaxKey();
      const caller = await createCallerForUser(ownerUser.id);

      await expect(caller.byok.update({ id: key.id, api_key: 'replacement-key' })).rejects.toThrow(
        /read-only/i
      );

      const [unchangedKey] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, key.id));
      const [updatedSubscription] = await db
        .select()
        .from(coding_plan_subscriptions)
        .where(eq(coding_plan_subscriptions.id, subscription.id));

      expect(unchangedKey.encrypted_api_key_envelope).toStrictEqual(key.encrypted_api_key_envelope);
      expect(unchangedKey.management_source).toBe('coding_plan');
      expect(updatedSubscription.status).toBe('active');
      expect(updatedSubscription.installed_byok_key_id).toBe(key.id);
    });

    test('blocks deleting an installed coding-plan MiniMax key', async () => {
      const { key, subscription } = await createInstalledMiniMaxKey();
      const caller = await createCallerForUser(ownerUser.id);

      await expect(caller.byok.delete({ id: key.id })).rejects.toThrow(/read-only/i);

      const remainingKeys = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, key.id));
      expect(remainingKeys).toHaveLength(1);

      const [updatedSubscription] = await db
        .select()
        .from(coding_plan_subscriptions)
        .where(eq(coding_plan_subscriptions.id, subscription.id));

      expect(updatedSubscription.status).toBe('active');
      expect(updatedSubscription.installed_byok_key_id).toBe(key.id);
    });

    test('blocks mutations to an installed BytePlus key while allowing it to remain listed', async () => {
      const { key } = await createInstalledBytePlusKey();
      const caller = await createCallerForUser(ownerUser.id);

      await expect(caller.byok.setEnabled({ id: key.id, is_enabled: false })).rejects.toThrow(
        /read-only/i
      );
      await expect(caller.byok.update({ id: key.id, api_key: 'replacement-key' })).rejects.toThrow(
        /read-only/i
      );
      await expect(caller.byok.delete({ id: key.id })).rejects.toThrow(/read-only/i);
      await expect(caller.byok.list({})).resolves.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            id: key.id,
            provider_id: 'byteplus-coding',
            management_source: 'coding_plan',
          }),
        ])
      );
    });

    test('still deletes a user-owned key', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const created = await caller.byok.create({ provider_id: 'anthropic', api_key: 'user-key' });

      await expect(caller.byok.delete({ id: created.id })).resolves.toEqual({ success: true });

      const remainingKeys = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      expect(remainingKeys).toHaveLength(0);
    });
  });

  describe('cross-organization security', () => {
    test('should not allow user from org A to access keys from org B', async () => {
      const callerA = await createCallerForUser(ownerUser.id);
      const callerB = await createCallerForUser(otherOrgOwner.id);

      // Create key in org B
      await callerB.byok.create({
        organizationId: organizationB.id,
        provider_id: 'anthropic',
        api_key: 'org-b-secret-key',
      });

      // User from org A should not see org B's keys
      await expect(callerA.byok.list({ organizationId: organizationB.id })).rejects.toThrow(
        'You do not have access to this organization'
      );
    });

    test('should not allow user from org A to update keys from org B', async () => {
      const callerA = await createCallerForUser(ownerUser.id);
      const callerB = await createCallerForUser(otherOrgOwner.id);

      // Create key in org B
      const keyB = await callerB.byok.create({
        organizationId: organizationB.id,
        provider_id: 'openai',
        api_key: 'org-b-key',
      });

      // User from org A tries to update org B's key
      await expect(
        callerA.byok.update({
          organizationId: organizationA.id,
          id: keyB.id,
          api_key: 'malicious-update',
        })
      ).rejects.toThrow('BYOK key not found');
    });

    test('should not allow user from org A to delete keys from org B', async () => {
      const callerA = await createCallerForUser(ownerUser.id);
      const callerB = await createCallerForUser(otherOrgOwner.id);

      // Create key in org B
      const keyB = await callerB.byok.create({
        organizationId: organizationB.id,
        provider_id: 'anthropic',
        api_key: 'org-b-key',
      });

      // User from org A tries to delete org B's key (using wrong org ID)
      await expect(
        callerA.byok.delete({
          organizationId: organizationB.id,
          id: keyB.id,
        })
      ).rejects.toThrow('You do not have access to this organization');

      // Verify key still exists
      const keys = await callerB.byok.list({ organizationId: organizationB.id });
      expect(keys).toHaveLength(1);
    });
  });

  // Storing, replacing and removing an organization key need a real owner or
  // billing-manager membership; a platform admin without a membership or grant
  // is refused.
  describe('organization key writes by a platform admin without a membership', () => {
    let staffUser: User;

    beforeAll(async () => {
      staffUser = await insertTestUser({ is_admin: true });
    });

    test('refuses create, update and delete and keeps the owner key and flow', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const staffCaller = await createSessionCallerForUser(staffUser.id);
      const organizationId = organizationA.id;
      const ownerKey = await ownerCaller.byok.create({
        organizationId,
        provider_id: 'anthropic',
        api_key: 'owner-key',
      });

      const nonMember = { code: 'UNAUTHORIZED' };

      await expect(staffCaller.byok.list({ organizationId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(
        staffCaller.byok.create({ organizationId, provider_id: 'openai', api_key: 'staff-key' })
      ).rejects.toMatchObject(nonMember);

      await expect(
        staffCaller.byok.update({ organizationId, id: ownerKey.id, api_key: 'staff-key' })
      ).rejects.toMatchObject(nonMember);
      await expect(
        staffCaller.byok.delete({ organizationId, id: ownerKey.id })
      ).rejects.toMatchObject(nonMember);

      const rows = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organizationId));
      expect(rows.map(row => row.id)).toEqual([ownerKey.id]);
      expect(decryptStoredKey(rows[0])).toBe('owner-key');

      await expect(ownerCaller.byok.delete({ organizationId, id: ownerKey.id })).resolves.toEqual({
        success: true,
      });
    });
  });

  // An organization UUID may arrive in either case. It is the KMS owner binding and is compared
  // against the row's PostgreSQL-canonical spelling, so both spellings must name one owner.
  describe('organization UUID canonicalization', () => {
    test('creates, reads, updates and decrypts a key named in upper case', async () => {
      const signed = utsCaller({ signedOrganizationId: organizationA.id });

      const created = await signed.byok.create({
        organizationId: organizationA.id.toUpperCase(),
        provider_id: 'anthropic',
        api_key: 'upper-case-key',
      });

      const [row] = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, created.id));
      expect(row.organization_id).toBe(organizationA.id);
      // The data key is bound to the canonical owner, not to the caller's spelling.
      expect(byokKms.requests.find(request => request.path === '/data-key')?.body).toMatchObject({
        owner_type: 'organization',
        owner_id: organizationA.id,
      });
      await expect(decryptByokRow(row)).resolves.toMatchObject({
        decryptedAPIKey: 'upper-case-key',
      });

      // Both spellings read the same key.
      for (const organizationId of [organizationA.id, organizationA.id.toUpperCase()]) {
        const listed = await signed.byok.list({ organizationId });
        expect(listed.map(key => key.id)).toEqual([created.id]);
      }

      // Both spellings replace the same key; an upper-case owner used to find no row.
      for (const [organizationId, apiKey] of [
        [organizationA.id, 'lower-case-update'],
        [organizationA.id.toUpperCase(), 'upper-case-update'],
      ] as const) {
        await expect(
          signed.byok.update({ organizationId, id: created.id, api_key: apiKey })
        ).resolves.toMatchObject({ id: created.id });
      }

      const [updated] = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.id, created.id));
      await expect(decryptByokRow(updated)).resolves.toMatchObject({
        decryptedAPIKey: 'upper-case-update',
      });

      // Every KMS binding of create, update and decrypt names the canonical owner.
      for (const request of byokKms.requests) {
        expect(request.body.owner_id).toBe(organizationA.id);
      }
    });
  });
});
