import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from '@jest/globals';
import { setImmediate } from 'node:timers/promises';
import { and, eq } from 'drizzle-orm';
import type * as privateProviderUpstream from '@/lib/byok/private-provider-upstream';
import type * as modelsDev from '@/lib/providers/direct-byok/models-dev';
import { getGoogleServiceAccountAccessToken } from '@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account';
import { createTRPCRouter } from '@kilocode/web-shared/lib/trpc/init';
import { createCallerForRouter, type CallerForRouterOptions } from '@/routers/router-test-caller';
import { byokRouter } from './byok-router';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { ai_gateway_config, byok_api_keys, organization_audit_logs } from '@kilocode/db/schema';
import type { Organization, User } from '@kilocode/db/schema';
import type {
  BYOKApiKeyEnvelope,
  ByokPrivateProviderConnection,
  ByokPrivateProviderCredentials,
  ByokPrivateProviderDefinition,
} from '@kilocode/db/schema-types';
import { decryptApiKey } from '@kilocode/web-shared/lib/ai-gateway/byok/encryption';
import {
  isFakeByokKmsRequest,
  TEST_BYOK_DATA_KEY,
  testByokEnvelope,
  useFakeByokKms,
} from '@kilocode/web-shared/tests/helpers/byok-kms.helper';

const testRouter = createTRPCRouter({ byok: byokRouter });
const createCallerForUser = (userId: string, opts?: CallerForRouterOptions) =>
  createCallerForRouter(testRouter, userId, opts);

const MODELS_DEV_CATALOG = {
  openrouter: { id: 'openrouter', name: 'OpenRouter', models: {} },
  anthropic: {
    id: 'anthropic',
    name: 'Anthropic',
    npm: '@ai-sdk/anthropic',
    models: {
      'claude-sonnet-5': {
        id: 'claude-sonnet-5',
        name: 'Claude Sonnet 5',
        reasoning: true,
        limit: { context: 1000000, output: 64000 },
      },
    },
  },
  empty: { id: 'empty', name: 'Empty', npm: '@ai-sdk/openai', models: {} },
};

jest.mock('@kilocode/web-shared/lib/ai-gateway/custom-llm/google-service-account', () => ({
  getGoogleServiceAccountAccessToken: jest.fn(async () => 'vertex-access-token'),
}));

jest.mock('@/lib/providers/direct-byok/models-dev', () => ({
  ...jest.requireActual<typeof modelsDev>('@/lib/providers/direct-byok/models-dev'),
  loadModelsDevCatalog: async () => MODELS_DEV_CATALOG,
}));

let afterPrivateProviderUrlCheck: (() => Promise<void>) | undefined;
const checkedPrivateProviderUrls: string[] = [];

jest.mock('@/lib/byok/private-provider-upstream', () => {
  const actual = jest.requireActual<typeof privateProviderUpstream>(
    '@/lib/byok/private-provider-upstream'
  );
  return {
    ...actual,
    findByokPrivateProviderBaseUrlViolation: async (baseUrl: string) => {
      checkedPrivateProviderUrls.push(baseUrl);
      const violation = await actual.findByokPrivateProviderBaseUrlViolation(baseUrl);
      await afterPrivateProviderUrlCheck?.();
      return violation;
    },
  };
});

function decryptStoredKey(row: { encrypted_api_key_envelope: BYOKApiKeyEnvelope | null }): string {
  if (!row.encrypted_api_key_envelope) throw new Error('row has no envelope');
  return decryptApiKey(row.encrypted_api_key_envelope.encrypted_data, TEST_BYOK_DATA_KEY);
}

type DefinitionOf<T extends ByokPrivateProviderDefinition['type']> = Extract<
  ByokPrivateProviderDefinition,
  { type: T }
>;

const DEFINITION: DefinitionOf<'standard'> = {
  type: 'standard',
  credentials_type: 'api_key',
  name: 'Internal gateway',
  base_url: 'https://llm.example.com/v1',
  api_kinds: ['chat_completions'],
  reasoning_format: 'reasoning-details',
  send_prompt_cache_key: false,
  send_max_completion_tokens: false,
  disable_url_suffix: false,
  models: [
    {
      id: 'my-model',
      internal_id: 'Org/My-Model',
      context_length: 100000,
      max_completion_tokens: 8000,
    },
  ],
};

/** The connection of `DEFINITION`, at `base_url`. */
function connectionAt(
  base_url: string,
  credentials_type: 'api_key' | 'x-api-key' = 'api_key'
): ByokPrivateProviderConnection {
  const { name: _name, models: _models, ...connection } = DEFINITION;
  return { ...connection, credentials_type, base_url };
}

const VERTEX_DEFINITION: DefinitionOf<'vertex'> = {
  type: 'vertex',
  credentials_type: 'service_account',
  name: 'Vertex',
  project: 'my-project',
  location: 'global',
  models: [
    {
      id: 'vertex-model',
      internal_id: 'claude-sonnet-4-5@20250929',
      context_length: 200000,
      max_completion_tokens: 64000,
      endpoint: 'raw-predict-messages',
    },
  ],
};

const BEDROCK: DefinitionOf<'bedrock'> = {
  type: 'bedrock',
  credentials_type: 'aws_bedrock',
  name: 'Bedrock',
  region: 'us-east-1',
  models: [
    {
      id: 'claude',
      internal_id: 'global.anthropic.claude-sonnet-5',
      context_length: 200000,
      max_completion_tokens: 64000,
      endpoint: 'runtime-messages',
    },
    {
      id: 'glm',
      internal_id: 'zai.glm-5',
      context_length: 200000,
      max_completion_tokens: 64000,
      endpoint: 'mantle-chat',
    },
  ],
};

const AWS_CREDENTIALS: ByokPrivateProviderCredentials = {
  type: 'aws_bedrock',
  access_key_id: 'AKIAEXAMPLE',
  secret_access_key: 'secret',
};

const SERVICE_ACCOUNT: ByokPrivateProviderCredentials = {
  type: 'service_account',
  project_id: 'my-project',
  private_key_id: 'key-id',
  private_key: 'private-key',
  client_email: 'gateway@my-project.iam.gserviceaccount.com',
  client_id: 'client-id',
  auth_uri: 'https://accounts.google.com/o/oauth2/auth',
  token_uri: 'https://oauth2.googleapis.com/token',
  auth_provider_x509_cert_url: 'https://www.googleapis.com/oauth2/v1/certs',
  client_x509_cert_url: 'https://www.googleapis.com/robot/v1/metadata/x509/gateway',
};

/** A definition as stored before private providers had types, which no longer parses. */
const OLD_SHAPE_DEFINITION = {
  name: 'Old gateway',
  base_url: 'https://llm.example.com/v1',
  api_kinds: ['chat_completions'],
  client_provider: 'openrouter',
  reasoning_format: 'reasoning-details',
  models: [{ id: 'my-model', internal_id: 'm', context_length: 1000, max_completion_tokens: 100 }],
};

const PRIVATE_PROVIDER_API_KEY = 'private-provider-secret';

async function enableByokPrivateProviders(organizationIds: string[]) {
  const config = { organization_features: { byok_private_providers: organizationIds } };
  await db
    .insert(ai_gateway_config)
    .values({ config })
    .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config } });
}

const API_KEY_CREDENTIALS: ByokPrivateProviderCredentials = {
  type: 'api_key',
  api_key: PRIVATE_PROVIDER_API_KEY,
};

type UpstreamCall = { url: string; init: RequestInit | undefined };

/** Answers every HTTPS fetch other than the fake KMS with `respond` and records it. */
function mockUpstream(respond: (url: string) => Response) {
  const calls: UpstreamCall[] = [];
  const fakeKms = globalThis.fetch;
  const spy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = String(input);
    // The data key cache reaches Redis over HTTP; it tolerates failures.
    if (isFakeByokKmsRequest(input) || !url.startsWith('https://')) return fakeKms(input, init);
    calls.push({ url, init });
    return respond(url);
  });
  return { calls, restore: () => spy.mockRestore() };
}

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

function headersOf(call: UpstreamCall | undefined) {
  return new Headers(call?.init?.headers);
}

function bodyOf(call: UpstreamCall | undefined): Record<string, unknown> {
  return JSON.parse(String(call?.init?.body));
}

describe('BYOK private providers', () => {
  useFakeByokKms();

  let owner: User;
  let member: User;
  let otherOwner: User;
  let organization: Organization;
  let otherOrganization: Organization;
  let restoreFetch: (() => void) | undefined;
  const originalNodeEnv = process.env.NODE_ENV;
  /** The upstream URL policy applies outside development and tests (`isUpstreamUrlPolicyEnforced`). */
  const setNodeEnv = (value: string | undefined) => {
    const env: Record<string, string | undefined> = process.env;
    if (value === undefined) delete env.NODE_ENV;
    else env.NODE_ENV = value;
  };

  beforeAll(async () => {
    owner = await insertTestUser({ google_user_email: 'byok-private-provider-owner@example.com' });
    member = await insertTestUser({
      google_user_email: 'byok-private-provider-member@example.com',
    });
    otherOwner = await insertTestUser({
      google_user_email: 'byok-private-provider-other@example.com',
    });
    organization = await createTestOrganization('BYOK Private provider Org', owner.id, 100000);
    otherOrganization = await createTestOrganization(
      'BYOK Private provider Other',
      otherOwner.id,
      100000
    );
    await addUserToOrganization(organization.id, member.id, 'member');
  });

  beforeEach(() => enableByokPrivateProviders([organization.id, otherOrganization.id]));

  afterEach(async () => {
    restoreFetch?.();
    restoreFetch = undefined;
    afterPrivateProviderUrlCheck = undefined;
    checkedPrivateProviderUrls.length = 0;
    setNodeEnv(originalNodeEnv);
    await db.delete(byok_api_keys).where(eq(byok_api_keys.organization_id, organization.id));
    await db.delete(byok_api_keys).where(eq(byok_api_keys.organization_id, otherOrganization.id));
  });

  afterAll(async () => {
    setNodeEnv(originalNodeEnv);
    await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  });

  async function createPrivateProvider(
    definition: ByokPrivateProviderDefinition = DEFINITION,
    credentials: ByokPrivateProviderCredentials = API_KEY_CREDENTIALS
  ) {
    const caller = await createCallerForUser(owner.id);
    return caller.byok.createPrivateProvider({
      organizationId: organization.id,
      definition,
      credentials,
    });
  }

  async function storedRow(id: string) {
    const [row] = await db.select().from(byok_api_keys).where(eq(byok_api_keys.id, id));
    return row;
  }

  describe('feature toggle', () => {
    const UNAVAILABLE = 'BYOK private providers are not available yet.';

    test('reports whether the organization has the feature', async () => {
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.byok.privateProvidersEnabled({ organizationId: organization.id })
      ).resolves.toBe(true);

      await enableByokPrivateProviders([otherOrganization.id]);
      await expect(
        caller.byok.privateProvidersEnabled({ organizationId: organization.id })
      ).resolves.toBe(false);
      await expect(caller.byok.privateProvidersEnabled({})).resolves.toBe(false);
    });

    test('rejects creating, updating and importing models without the feature', async () => {
      const created = await createPrivateProvider();
      await enableByokPrivateProviders([otherOrganization.id]);
      const caller = await createCallerForUser(owner.id);

      await expect(createPrivateProvider()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: UNAVAILABLE,
      });
      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: DEFINITION,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: UNAVAILABLE });
      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: connectionAt(DEFINITION.base_url),
          credentials: API_KEY_CREDENTIALS,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: UNAVAILABLE });
    });

    test('keeps existing private providers listed, switchable, testable and deletable without the feature', async () => {
      const created = await createPrivateProvider();
      await enableByokPrivateProviders([]);
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      const keys = await caller.byok.list({ organizationId: organization.id });
      expect(keys.map(key => key.id)).toContain(created.id);
      await expect(
        caller.byok.setEnabled({
          organizationId: organization.id,
          id: created.id,
          is_enabled: false,
        })
      ).resolves.toMatchObject({ is_enabled: false });
      await expect(
        caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
      ).resolves.toMatchObject({ outcome: 'ok' });
      await expect(
        caller.byok.delete({ organizationId: organization.id, id: created.id })
      ).resolves.toEqual({ success: true });
    });
  });

  describe('createPrivateProvider', () => {
    test('stores the definition and the encrypted credentials, and lists the private provider by name', async () => {
      const created = await createPrivateProvider();

      expect(created.provider_id).toMatch(/^private-[a-z0-9]{10}$/);
      expect(created).toMatchObject({
        provider_name: 'Internal gateway',
        private_provider: DEFINITION,
        supports_catalog_mode: true,
        serve_catalog_models: false,
      });
      const row = await storedRow(created.id);
      expect(row.settings.private_provider).toEqual(DEFINITION);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(API_KEY_CREDENTIALS);

      const caller = await createCallerForUser(member.id);
      const [listed] = await caller.byok.list({ organizationId: organization.id });
      expect(listed).toMatchObject({
        id: created.id,
        provider_name: 'Internal gateway',
        private_provider: null,
      });

      const ownerCaller = await createCallerForUser(owner.id);
      const [ownerListed] = await ownerCaller.byok.list({ organizationId: organization.id });
      expect(ownerListed).toMatchObject({ id: created.id, private_provider: DEFINITION });

      const logs = await db
        .select()
        .from(organization_audit_logs)
        .where(eq(organization_audit_logs.organization_id, organization.id));
      expect(
        logs.some(
          log =>
            log.message ===
              `Added BYOK private provider Internal gateway (${created.provider_id})` &&
            log.actor_id === owner.id
        )
      ).toBe(true);
    });

    test('requires an organization', async () => {
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.byok.createPrivateProvider({
          definition: DEFINITION,
          credentials: API_KEY_CREDENTIALS,
        } as unknown as Parameters<typeof caller.byok.createPrivateProvider>[0])
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    test('requires an owner or billing manager', async () => {
      const caller = await createCallerForUser(member.id);
      await expect(
        caller.byok.createPrivateProvider({
          organizationId: organization.id,
          definition: DEFINITION,
          credentials: API_KEY_CREDENTIALS,
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');
    });

    test('rejects a model API the provider does not support', async () => {
      await expect(
        createPrivateProvider({
          ...DEFINITION,
          models: [{ ...DEFINITION.models[0], api_kinds: ['responses'] }],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    test('rejects credentials of another type than the definition says', async () => {
      await expect(
        createPrivateProvider(DEFINITION, { type: 'x-api-key', api_key: 'k' })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'The credentials must be of type api_key, as the private provider says',
      });
      await expect(createPrivateProvider(BEDROCK, API_KEY_CREDENTIALS)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });

      const created = await createPrivateProvider(BEDROCK, AWS_CREDENTIALS);
      expect(created.private_provider).toEqual(BEDROCK);
      expect(JSON.parse(decryptStoredKey(await storedRow(created.id)))).toEqual(AWS_CREDENTIALS);
    });

    test('checks the URL policy of the Bedrock endpoints the models use only', async () => {
      // Not every region has every Bedrock endpoint, so an unused one must not block saving.
      await createPrivateProvider({ ...BEDROCK, models: [BEDROCK.models[0]] }, AWS_CREDENTIALS);
      expect(checkedPrivateProviderUrls).toEqual([
        'https://bedrock-runtime.us-east-1.amazonaws.com/anthropic/v1',
      ]);
    });

    test.each([
      ['http://llm.example.com/v1', 'The private provider URL must use HTTPS.'],
      ['https://127.0.0.1/v1', 'The private provider URL must point to a public host.'],
    ])('rejects %s where the URL policy applies', async (base_url, message) => {
      setNodeEnv('production');
      await expect(createPrivateProvider({ ...DEFINITION, base_url })).rejects.toThrow(message);
    });

    test('is not accepted through the provider key procedures', async () => {
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.byok.create({
          organizationId: organization.id,
          provider_id: 'private-abcdefghij',
          api_key: 'secret',
        })
      ).rejects.toThrow('Private providers are added with createPrivateProvider.');

      const created = await createPrivateProvider();
      await expect(
        caller.byok.update({ organizationId: organization.id, id: created.id, api_key: 'raw' })
      ).rejects.toThrow('Private providers are updated with updatePrivateProvider.');
      expect(JSON.parse(decryptStoredKey(await storedRow(created.id)))).toEqual(
        API_KEY_CREDENTIALS
      );
    });
  });

  describe('updatePrivateProvider', () => {
    test('keeps the stored credentials when none are given', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      const definition = { ...DEFINITION, name: 'Renamed' };

      const updated = await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition,
      });

      expect(updated).toMatchObject({ provider_name: 'Renamed', private_provider: definition });
      const row = await storedRow(created.id);
      expect(row.settings.private_provider).toEqual(definition);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(API_KEY_CREDENTIALS);
    });

    test('keeps catalog mode and the priority', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      await caller.byok.setCatalogMode({
        organizationId: organization.id,
        id: created.id,
        serve_catalog_models: true,
      });
      await caller.byok.reorder({ organizationId: organization.id, keyIds: [created.id] });
      const definition = { ...DEFINITION, name: 'Renamed' };

      const updated = await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition,
      });

      expect(updated).toMatchObject({ serve_catalog_models: true, private_provider: definition });
      expect((await storedRow(created.id)).settings).toEqual({
        serve_catalog_models: true,
        priority: 0,
        private_provider: definition,
      });
    });

    test('replaces the credentials when given', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      const credentials: ByokPrivateProviderCredentials = {
        type: 'x-api-key',
        api_key: 'new-secret',
      };
      const definition = { ...DEFINITION, credentials_type: 'x-api-key' as const };

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: DEFINITION,
          credentials,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition,
        credentials,
      });

      const row = await storedRow(created.id);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(credentials);
      expect(row.settings.private_provider).toEqual(definition);
    });

    test('requires credentials when the provider or credentials type changes', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      const update = (definition: ByokPrivateProviderDefinition) =>
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition,
        });

      await expect(update({ ...BEDROCK, credentials_type: 'api_key' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to change the provider type',
      });
      await expect(update({ ...DEFINITION, credentials_type: 'x-api-key' })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to change the credentials type',
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(DEFINITION);
    });

    test('requires credentials when the host changes', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      const definition = { ...DEFINITION, base_url: 'https://attacker.example.com/v1' };

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to use a different host',
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(DEFINITION);

      const credentials: ByokPrivateProviderCredentials = {
        type: 'api_key',
        api_key: 'new-host-secret',
      };
      await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition,
        credentials,
      });
      const row = await storedRow(created.id);
      expect(row.settings.private_provider).toEqual(definition);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(credentials);
    });

    test('conflicts when the stored host changed after the host check', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      const changed = {
        ...DEFINITION,
        base_url: 'https://other.example.com/v1?stored=1',
      };
      afterPrivateProviderUrlCheck = async () => {
        await db
          .update(byok_api_keys)
          .set({ settings: { private_provider: changed } })
          .where(eq(byok_api_keys.id, created.id));
      };

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: { ...DEFINITION, base_url: 'https://llm.example.com/v1?next=1' },
        })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'The private provider changed; reload and try again',
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(changed);
    });

    test('keeps the stored credentials for an unchanged base URL with an encoded separator', async () => {
      const definition = {
        ...DEFINITION,
        base_url: 'https://llm.example.com/v1%2fopenai',
      };
      const created = await createPrivateProvider(definition);
      const caller = await createCallerForUser(owner.id);
      const renamed = { ...definition, name: 'Renamed' };

      await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition: renamed,
      });

      const row = await storedRow(created.id);
      expect(row.settings.private_provider).toEqual(renamed);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(API_KEY_CREDENTIALS);
    });

    test('keeps the stored credentials for a query on the same path', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);
      const definition = {
        ...DEFINITION,
        base_url: 'https://llm.example.com/v1?api-version=preview',
      };

      await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition,
      });

      const row = await storedRow(created.id);
      expect(row.settings.private_provider).toEqual(definition);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(API_KEY_CREDENTIALS);
    });

    test.each([
      ['another path', 'https://llm.example.com/v2'],
      ['a sibling path prefix', 'https://llm.example.com/v10'],
      ['the root path', 'https://llm.example.com'],
      ['a dot-segment path', 'https://llm.example.com/v1/../admin'],
      ['an encoded dot-segment path', 'https://llm.example.com/v1/%2e%2e/admin'],
      ['an encoded path separator', 'https://llm.example.com/v1%2fadmin'],
    ])('requires credentials when the base URL moves to %s', async (_case, base_url) => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: { ...DEFINITION, base_url },
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to use a different host',
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(DEFINITION);
    });

    test('requires credentials when the Vertex project changes', async () => {
      const created = await createPrivateProvider(VERTEX_DEFINITION, SERVICE_ACCOUNT);
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: { ...VERTEX_DEFINITION, project: 'other-project' },
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to use a different host',
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(VERTEX_DEFINITION);
    });

    test('lets only owners and admins set or change a model catalog mode', async () => {
      const billingManager = await insertTestUser({
        google_user_email: `byok-private-provider-billing-${crypto.randomUUID()}@example.com`,
      });
      await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
      const caller = await createCallerForUser(billingManager.id);
      const withCatalogMode = (serve_catalog_models: boolean) => ({
        ...DEFINITION,
        models: [{ ...DEFINITION.models[0], serve_catalog_models }],
      });

      await expect(
        caller.byok.createPrivateProvider({
          organizationId: organization.id,
          definition: withCatalogMode(true),
          credentials: API_KEY_CREDENTIALS,
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });

      const created = await createPrivateProvider(withCatalogMode(true));
      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: withCatalogMode(false),
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(
        withCatalogMode(true)
      );

      // Edits that keep every model's catalog mode stay open to billing managers.
      const renamed = { ...withCatalogMode(true), name: 'Renamed' };
      await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition: renamed,
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(renamed);

      const ownerCaller = await createCallerForUser(owner.id);
      await ownerCaller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition: withCatalogMode(false),
      });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(
        withCatalogMode(false)
      );
    });

    test('checks the host and path of a base URL with a query, not its query', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: {
            ...DEFINITION,
            base_url: 'https://attacker.example.com/v1?origin=https://llm.example.com',
          },
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to use a different host',
      });
      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: {
            ...DEFINITION,
            base_url: 'https://llm.example.com/openai/v1?api-version=2025-04-01',
          },
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to use a different host',
      });

      const definition = {
        ...DEFINITION,
        base_url: 'https://llm.example.com/v1?api-version=2025-04-01',
      };
      await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition,
      });
      const row = await storedRow(created.id);
      expect(row.settings.private_provider).toEqual(definition);
      expect(JSON.parse(decryptStoredKey(row))).toEqual(API_KEY_CREDENTIALS);
    });

    test('rejects a header outside the allow-list', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: { ...DEFINITION, extra_headers: { Authorization: 'Bearer sk-x' } },
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect((await storedRow(created.id)).settings.private_provider).toEqual(DEFINITION);
    });

    describe('Amazon Bedrock', () => {
      async function createBedrock() {
        return createPrivateProvider(BEDROCK, AWS_CREDENTIALS);
      }

      test('keeps the stored credentials in the same region', async () => {
        const created = await createBedrock();
        const caller = await createCallerForUser(owner.id);
        const definition = { ...BEDROCK, name: 'Renamed', models: [BEDROCK.models[1]] };

        await caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition,
        });

        const row = await storedRow(created.id);
        expect(row.settings.private_provider).toEqual(definition);
        expect(JSON.parse(decryptStoredKey(row))).toEqual(AWS_CREDENTIALS);
      });

      test('requires credentials for another region or credentials type', async () => {
        const created = await createBedrock();
        const caller = await createCallerForUser(owner.id);
        const update = (definition: ByokPrivateProviderDefinition) =>
          caller.byok.updatePrivateProvider({
            organizationId: organization.id,
            id: created.id,
            definition,
          });

        await expect(update({ ...BEDROCK, region: 'eu-west-1' })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Enter the credentials again to use a different host',
        });
        await expect(update({ ...BEDROCK, credentials_type: 'api_key' })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Enter the credentials again to change the credentials type',
        });
        expect((await storedRow(created.id)).settings.private_provider).toEqual(BEDROCK);
      });

      test('lists the models of its region with the stored AWS keys, signed for the region', async () => {
        const created = await createBedrock();
        const upstream = mockUpstream(() => Response.json({ data: [{ id: 'qwen.qwen3-32b' }] }));
        restoreFetch = upstream.restore;
        const caller = await createCallerForUser(owner.id);

        const result = await caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: { type: 'bedrock', credentials_type: 'aws_bedrock', region: 'us-east-1' },
          id: created.id,
        });

        expect(upstream.calls.map(call => call.url)).toEqual([
          'https://bedrock-mantle.us-east-1.api.aws/v1/models',
        ]);
        expect(headersOf(upstream.calls[0]).get('authorization')).toMatch(
          /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/bedrock-mantle\/aws4_request/
        );
        expect(result.models).toEqual([
          expect.objectContaining({ internal_id: 'qwen.qwen3-32b', endpoint: 'mantle-chat' }),
        ]);
      });

      test('does not send the stored AWS keys to another region', async () => {
        const created = await createBedrock();
        const upstream = mockUpstream(() => Response.json({ data: [] }));
        restoreFetch = upstream.restore;
        const caller = await createCallerForUser(owner.id);

        await expect(
          caller.byok.listModelsFromPrivateProvider({
            organizationId: organization.id,
            connection: { type: 'bedrock', credentials_type: 'aws_bedrock', region: 'eu-west-1' },
            id: created.id,
          })
        ).rejects.toMatchObject({
          code: 'BAD_REQUEST',
          message: 'Enter the credentials again to use a different host',
        });
        expect(upstream.calls).toEqual([]);
      });
    });

    test('only updates private providers of the organization', async () => {
      const created = await createPrivateProvider();
      const providerKey = await (
        await createCallerForUser(owner.id)
      ).byok.create({ organizationId: organization.id, provider_id: 'anthropic', api_key: 'k' });
      const otherCaller = await createCallerForUser(otherOwner.id);
      const ownerCaller = await createCallerForUser(owner.id);

      await expect(
        otherCaller.byok.updatePrivateProvider({
          organizationId: otherOrganization.id,
          id: created.id,
          definition: DEFINITION,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      await expect(
        ownerCaller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: providerKey.id,
          definition: DEFINITION,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });

  describe('stored definitions', () => {
    async function createOldShapeProvider() {
      const created = await createPrivateProvider();
      await db
        .update(byok_api_keys)
        .set({ settings: { priority: 3, private_provider: OLD_SHAPE_DEFINITION } as never })
        .where(eq(byok_api_keys.id, created.id));
      return created;
    }

    test('lists a private provider stored in an old shape without its definition', async () => {
      const created = await createOldShapeProvider();
      const caller = await createCallerForUser(owner.id);

      const [listed] = await caller.byok.list({ organizationId: organization.id });

      expect(listed).toMatchObject({ id: created.id, private_provider: null });
      expect(listed.provider_name).not.toBe(OLD_SHAPE_DEFINITION.name);
    });

    test('replaces a private provider stored in an old shape only together with its credentials', async () => {
      const created = await createOldShapeProvider();
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.updatePrivateProvider({
          organizationId: organization.id,
          id: created.id,
          definition: DEFINITION,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message:
          'The saved private provider configuration is no longer valid; enter the credentials again',
      });
      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: connectionAt(DEFINITION.base_url),
          id: created.id,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      const updated = await caller.byok.updatePrivateProvider({
        organizationId: organization.id,
        id: created.id,
        definition: BEDROCK,
        credentials: AWS_CREDENTIALS,
      });

      expect(updated).toMatchObject({ provider_name: 'Bedrock', private_provider: BEDROCK });
      const row = await storedRow(created.id);
      expect(row.settings).toEqual({ priority: 3, private_provider: BEDROCK });
      expect(JSON.parse(decryptStoredKey(row))).toEqual(AWS_CREDENTIALS);
    });

    test('tests and deletes a private provider stored in an old shape', async () => {
      const created = await createOldShapeProvider();
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
      ).resolves.toMatchObject({
        outcome: 'failed',
        detail: 'the stored private provider configuration is invalid.',
      });
      expect(upstream.calls).toEqual([]);
      await expect(
        caller.byok.delete({ organizationId: organization.id, id: created.id })
      ).resolves.toEqual({ success: true });
      expect(await storedRow(created.id)).toBeUndefined();
    });

    test('lists a private provider whose definition no longer parses without it', async () => {
      const created = await createPrivateProvider();
      await db
        .update(byok_api_keys)
        .set({ settings: { priority: 3, private_provider: { name: 'Broken' } } as never })
        .where(eq(byok_api_keys.id, created.id));
      const caller = await createCallerForUser(owner.id);

      const [listed] = await caller.byok.list({ organizationId: organization.id });

      expect(listed).toMatchObject({
        id: created.id,
        private_provider: null,
      });
      expect(listed.provider_name).not.toBe('Broken');
    });

    test('ignores a private provider definition in the settings of a provider key', async () => {
      const caller = await createCallerForUser(owner.id);
      const providerKey = await caller.byok.create({
        organizationId: organization.id,
        provider_id: 'anthropic',
        api_key: 'k',
      });
      await db
        .update(byok_api_keys)
        .set({ settings: { private_provider: DEFINITION } })
        .where(eq(byok_api_keys.id, providerKey.id));

      const [listed] = await caller.byok.list({ organizationId: organization.id });

      expect(listed).toMatchObject({
        id: providerKey.id,
        private_provider: null,
      });
      expect(listed.provider_name).not.toBe(DEFINITION.name);
    });
  });

  test('listPrivateProviderCatalogModelIds is limited to roles that manage keys', async () => {
    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.byok.listPrivateProviderCatalogModelIds({
        organizationId: organization.id,
        modelIds: ['my-model'],
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    const ownerCaller = await createCallerForUser(owner.id);
    await expect(
      ownerCaller.byok.listPrivateProviderCatalogModelIds({
        organizationId: organization.id,
        modelIds: [],
      })
    ).resolves.toEqual([]);
  });

  test('setCatalogMode turns catalog mode on for a private provider', async () => {
    const created = await createPrivateProvider();
    const caller = await createCallerForUser(owner.id);

    const updated = await caller.byok.setCatalogMode({
      organizationId: organization.id,
      id: created.id,
      serve_catalog_models: true,
    });

    expect(updated).toMatchObject({ serve_catalog_models: true, can_change_catalog_mode: true });
  });

  describe('models.dev import', () => {
    const UNAVAILABLE = 'BYOK private providers are not available yet.';

    test('lists the models.dev providers with importable models', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsDevProvidersForPrivateProvider({ organizationId: organization.id })
      ).resolves.toEqual([{ id: 'anthropic', name: 'Anthropic', model_count: 1 }]);
    });

    test('proposes a private provider from a models.dev provider without storing anything', async () => {
      const caller = await createCallerForUser(owner.id);

      const proposal = await caller.byok.proposePrivateProviderFromModelsDev({
        organizationId: organization.id,
        modelsDevProviderId: 'anthropic',
      });

      expect(proposal).toEqual({
        credentials_type: 'x-api-key',
        definition: {
          type: 'standard',
          name: 'Anthropic',
          base_url: 'https://api.anthropic.com/v1',
          api_kinds: ['messages'],
          reasoning_format: 'reasoning-content',
          send_max_completion_tokens: false,
          models: [
            {
              id: 'claude-sonnet-5',
              internal_id: 'claude-sonnet-5',
              name: 'Claude Sonnet 5',
              flags: ['reasoning'],
              context_length: 1000000,
              max_completion_tokens: 64000,
            },
          ],
        },
        placeholders: [],
      });
      const rows = await db
        .select()
        .from(byok_api_keys)
        .where(eq(byok_api_keys.organization_id, organization.id));
      expect(rows).toEqual([]);
    });

    test('reports an unknown or empty models.dev provider as not found', async () => {
      const caller = await createCallerForUser(owner.id);

      for (const modelsDevProviderId of ['unknown', 'empty']) {
        await expect(
          caller.byok.proposePrivateProviderFromModelsDev({
            organizationId: organization.id,
            modelsDevProviderId,
          })
        ).rejects.toMatchObject({ code: 'NOT_FOUND' });
      }
    });

    test('rejects members and users outside the organization', async () => {
      for (const user of [member, otherOwner]) {
        const caller = await createCallerForUser(user.id);
        await expect(
          caller.byok.listModelsDevProvidersForPrivateProvider({ organizationId: organization.id })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
        await expect(
          caller.byok.proposePrivateProviderFromModelsDev({
            organizationId: organization.id,
            modelsDevProviderId: 'anthropic',
          })
        ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      }
    });

    test('rejects both procedures without the feature', async () => {
      await enableByokPrivateProviders([otherOrganization.id]);
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsDevProvidersForPrivateProvider({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: UNAVAILABLE });
      await expect(
        caller.byok.proposePrivateProviderFromModelsDev({
          organizationId: organization.id,
          modelsDevProviderId: 'anthropic',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: UNAVAILABLE });
    });
  });

  describe('listModelsFromPrivateProvider', () => {
    const MODELS_RESPONSE = {
      data: [{ id: 'Org/My-Model', name: 'My Model', context_length: 64000 }],
    };

    test('lists the models with the given credentials', async () => {
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      const result = await caller.byok.listModelsFromPrivateProvider({
        organizationId: organization.id,
        connection: connectionAt('https://llm.example.com/v1'),
        credentials: API_KEY_CREDENTIALS,
      });

      expect(result.models).toEqual([
        {
          id: 'org/my-model',
          internal_id: 'Org/My-Model',
          name: 'My Model',
          context_length: 64000,
          max_completion_tokens: 32000,
          flags: ['reasoning'],
          guessed: ['max_completion_tokens', 'vision', 'reasoning'],
        },
      ]);
      expect(upstream.calls).toHaveLength(1);
      expect(upstream.calls[0].url).toBe('https://llm.example.com/v1/models');
      expect(upstream.calls[0].init).toMatchObject({ method: 'GET', redirect: 'manual' });
      expect(headersOf(upstream.calls[0]).get('authorization')).toBe(
        'Bearer private-provider-secret'
      );
    });

    test('uses the stored credentials of a private provider', async () => {
      const created = await createPrivateProvider(
        { ...DEFINITION, credentials_type: 'x-api-key' },
        { type: 'x-api-key', api_key: 'stored' }
      );
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await caller.byok.listModelsFromPrivateProvider({
        organizationId: organization.id,
        connection: connectionAt('https://llm.example.com/v1?api-version=preview', 'x-api-key'),
        id: created.id,
      });

      const headers = headersOf(upstream.calls[0]);
      expect(upstream.calls[0].url).toBe('https://llm.example.com/v1/models?api-version=preview');
      expect(headers.get('x-api-key')).toBe('stored');
      expect(headers.get('anthropic-version')).toBe('2023-06-01');
      expect(headers.has('authorization')).toBe(false);
    });

    test('uses the stored credentials for a base URL with a query on the stored host', async () => {
      const created = await createPrivateProvider();
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await caller.byok.listModelsFromPrivateProvider({
        organizationId: organization.id,
        connection: connectionAt('https://llm.example.com/v1?api-version=preview'),
        id: created.id,
      });

      expect(upstream.calls[0].url).toBe('https://llm.example.com/v1/models?api-version=preview');
    });

    test.each([
      ['another host', 'https://attacker.example.com/v1'],
      ['another port', 'https://llm.example.com:8443/v1'],
      ['another scheme', 'http://llm.example.com/v1'],
      ['a host that only looks the same', 'https://llm.example.com.attacker.example/v1'],
      ['another path on the stored host', 'https://llm.example.com/v2'],
      ['a sibling path prefix on the stored host', 'https://llm.example.com/v10'],
      ['the root path on the stored host', 'https://llm.example.com'],
      ['a dot-segment path on the stored host', 'https://llm.example.com/v1/../admin'],
      ['an encoded dot-segment path on the stored host', 'https://llm.example.com/v1/%2e%2e/admin'],
      ['an encoded path separator on the stored host', 'https://llm.example.com/v1%2fadmin'],
      [
        'another host with the stored host in its query',
        'https://attacker.example.com/v1?h=https://llm.example.com',
      ],
    ])('does not send the stored credentials to %s', async (_case, base_url) => {
      const created = await createPrivateProvider();
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: connectionAt(base_url),
          id: created.id,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to use a different host',
      });
      expect(upstream.calls).toHaveLength(0);
    });

    test('does not use the stored credentials for another credentials type', async () => {
      const created = await createPrivateProvider();
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: connectionAt(DEFINITION.base_url, 'x-api-key'),
          id: created.id,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'Enter the credentials again to change the credentials type',
      });
      expect(upstream.calls).toHaveLength(0);
    });

    test('rejects entered credentials of another type than the connection says', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: connectionAt(DEFINITION.base_url, 'x-api-key'),
          credentials: API_KEY_CREDENTIALS,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });

    test('rejects connections without a model list before sending anything', async () => {
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: {
            type: 'vertex',
            credentials_type: 'service_account',
            project: 'my-project',
            location: 'global',
          },
          credentials: SERVICE_ACCOUNT,
        })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'This private provider cannot list its models; add them by hand.',
      });
      expect(upstream.calls).toHaveLength(0);
    });

    test('signs AWS requests with SigV4', async () => {
      const upstream = mockUpstream(() => Response.json(MODELS_RESPONSE));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await caller.byok.listModelsFromPrivateProvider({
        organizationId: organization.id,
        connection: { type: 'bedrock', credentials_type: 'aws_bedrock', region: 'us-east-1' },
        credentials: AWS_CREDENTIALS,
      });

      expect(headersOf(upstream.calls[0]).get('authorization')).toMatch(
        /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/bedrock-mantle\/aws4_request/
      );
    });

    test('does not read another organization private provider credentials', async () => {
      const created = await createPrivateProvider();
      const caller = await createCallerForUser(otherOwner.id);

      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: otherOrganization.id,
          connection: connectionAt('https://llm.example.com/v1'),
          id: created.id,
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    test.each([
      [
        'a rejected key',
        'https://llm.example.com/v1',
        () => Response.json({ error: { message: 'Invalid API key' } }, { status: 401 }),
        'The private provider could not list its models: HTTP 401: Invalid API key',
      ],
      [
        'a redirect',
        'https://llm.example.com/v1',
        () => new Response(null, { status: 307, headers: { location: 'http://10.0.0.1/' } }),
        'The private provider responded with a redirect',
      ],
    ])('reports %s', async (_case, base_url, respond, message) => {
      const upstream = mockUpstream(respond);
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.listModelsFromPrivateProvider({
          organizationId: organization.id,
          connection: connectionAt(base_url),
          credentials: API_KEY_CREDENTIALS,
        })
      ).rejects.toThrow(message);
    });
  });

  describe('testApiKey', () => {
    test('sends a Chat Completions request to the first model', async () => {
      const created = await createPrivateProvider();
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
      ).resolves.toEqual({
        outcome: 'ok',
        provider: 'Internal gateway',
        model: 'my-model',
        success: true,
        message: 'API key test success. Provider: Internal gateway. Model: my-model.',
      });
      expect(upstream.calls[0].url).toBe('https://llm.example.com/v1/chat/completions');
      expect(headersOf(upstream.calls[0]).get('authorization')).toBe(
        'Bearer private-provider-secret'
      );
      const body = bodyOf(upstream.calls[0]);
      expect(body).toMatchObject({
        model: 'Org/My-Model',
        messages: [{ role: 'user', content: 'Say hi' }],
        max_tokens: 256,
      });
      expect(upstream.calls[0].init?.signal).toBeInstanceOf(AbortSignal);
      // Transformed like a gateway request to the private provider.
      expect(body).not.toHaveProperty('user');
      expect(body).not.toHaveProperty('safety_identifier');
      expect(body).not.toHaveProperty('prompt_cache_key');
    });

    test('sends the prompt cache key when the private provider turns it on', async () => {
      const created = await createPrivateProvider({ ...DEFINITION, send_prompt_cache_key: true });
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await caller.byok.testApiKey({ organizationId: organization.id, id: created.id });

      expect(bodyOf(upstream.calls[0]).prompt_cache_key).toEqual(expect.any(String));
    });

    test.each([
      [false, 'max_tokens', 'max_completion_tokens'],
      [true, 'max_completion_tokens', 'max_tokens'],
    ] as const)(
      'with send_max_completion_tokens %s, sends the output limit as %s, as gateway requests do',
      async (send_max_completion_tokens, sent, omitted) => {
        const created = await createPrivateProvider({ ...DEFINITION, send_max_completion_tokens });
        const upstream = mockUpstream(() => Response.json({ choices: [] }));
        restoreFetch = upstream.restore;
        const caller = await createCallerForUser(owner.id);

        await expect(
          caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
        ).resolves.toMatchObject({ outcome: 'ok' });
        expect(upstream.calls).toHaveLength(1);
        expect(bodyOf(upstream.calls[0])).toMatchObject({ [sent]: 256 });
        expect(bodyOf(upstream.calls[0])).not.toHaveProperty(omitted);
      }
    );

    test.each([
      ['reasoning-content', { reasoning_effort: 'low' }],
      ['reasoning-details', { reasoning: { effort: 'low' } }],
      ['gemini-thought', { google: { thinking_config: { thinking_level: 'low' } } }],
      ['mistral-thinking', { reasoning_effort: 'low' }],
    ] as const)(
      'sends a reasoning model the first effort clients offer, in the %s format',
      async (reasoning_format, expected) => {
        const created = await createPrivateProvider({
          ...DEFINITION,
          reasoning_format,
          models: [
            {
              ...DEFINITION.models[0],
              internal_id: 'google/gemini-3-flash-preview',
              flags: ['reasoning'],
              reasoning_options: [{ type: 'effort', values: [null, 'none', 'low', 'high'] }],
            },
          ],
        });
        const upstream = mockUpstream(() => Response.json({ choices: [] }));
        restoreFetch = upstream.restore;
        const caller = await createCallerForUser(owner.id);

        await caller.byok.testApiKey({ organizationId: organization.id, id: created.id });

        const body = bodyOf(upstream.calls[0]);
        expect(body).toMatchObject(expected);
        if (reasoning_format !== 'reasoning-details') expect(body).not.toHaveProperty('reasoning');
      }
    );

    test('fails without sending anything when the stored credentials do not parse', async () => {
      const created = await createPrivateProvider();
      await db
        .update(byok_api_keys)
        .set({ encrypted_api_key_envelope: testByokEnvelope('not json') })
        .where(eq(byok_api_keys.id, created.id));
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
      ).resolves.toEqual({
        outcome: 'failed',
        detail: 'the stored private provider configuration is invalid.',
        success: false,
        message: 'API key test failed: the stored private provider configuration is invalid.',
      });
      expect(upstream.calls).toEqual([]);
    });

    test('tests a model over its first API, including native Gemini', async () => {
      const created = await createPrivateProvider({
        ...DEFINITION,
        base_url: 'https://llm.example.com/v1beta',
        api_kinds: ['chat_completions', 'generate_content'],
        models: [
          {
            ...DEFINITION.models[0],
            internal_id: 'gemini-flash',
            api_kinds: ['generate_content', 'chat_completions'],
          },
        ],
      });
      const upstream = mockUpstream(() => Response.json({ candidates: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);
      await expect(
        caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
      ).resolves.toMatchObject({ outcome: 'ok' });
      expect(upstream.calls[0].url).toBe(
        'https://llm.example.com/v1beta/models/gemini-flash:generateContent'
      );
      expect(bodyOf(upstream.calls[0])).toMatchObject({
        contents: [{ role: 'user', parts: [{ text: 'Say hi' }] }],
      });
      expect(bodyOf(upstream.calls[0])).not.toHaveProperty('model');
    });

    test('sends a Messages request to a chosen model', async () => {
      const created = await createPrivateProvider({
        ...DEFINITION,
        name: 'Anthropic gateway',
        base_url: 'https://llm.example.com/models',
        api_kinds: ['messages'],
        models: [
          ...DEFINITION.models,
          {
            id: 'claude',
            internal_id: 'claude/sonnet',
            context_length: 200000,
            max_completion_tokens: 64000,
          },
        ],
      });
      const upstream = mockUpstream(() => Response.json({ content: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.testApiKey({
          organizationId: organization.id,
          id: created.id,
          modelId: 'claude',
        })
      ).resolves.toMatchObject({ outcome: 'ok' });
      expect(upstream.calls[0].url).toBe('https://llm.example.com/models/messages');
      expect(headersOf(upstream.calls[0]).get('anthropic-version')).toBe('2023-06-01');
      const body = bodyOf(upstream.calls[0]);
      expect(body).toMatchObject({ model: 'claude/sonnet', max_tokens: 256 });
    });

    test.each([
      [
        'raw-predict-messages',
        'global',
        'claude-sonnet-4-5@20250929',
        'https://aiplatform.googleapis.com/v1/projects/my-project/locations/global/publishers/anthropic/models/claude-sonnet-4-5@20250929:rawPredict',
      ],
      [
        'raw-predict-chat',
        'us-central1',
        'mistral-medium-3',
        'https://us-central1-aiplatform.googleapis.com/v1/projects/my-project/locations/us-central1/publishers/mistralai/models/mistral-medium-3:rawPredict',
      ],
    ] as const)(
      'sends a Vertex AI %s model to its rawPredict URL',
      async (endpoint, location, internal_id, url) => {
        const created = await createPrivateProvider(
          {
            type: 'vertex',
            credentials_type: 'service_account',
            name: 'Vertex',
            project: 'my-project',
            location,
            models: [
              {
                id: 'vertex-model',
                internal_id,
                context_length: 200000,
                max_completion_tokens: 64000,
                endpoint,
              },
            ],
          },
          SERVICE_ACCOUNT
        );
        const upstream = mockUpstream(() => Response.json({ content: [], choices: [] }));
        restoreFetch = upstream.restore;
        const caller = await createCallerForUser(owner.id);

        await expect(
          caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
        ).resolves.toMatchObject({ outcome: 'ok' });
        expect(upstream.calls[0].url).toBe(url);
        expect(headersOf(upstream.calls[0]).get('authorization')).toBe(
          'Bearer vertex-access-token'
        );
        const body = bodyOf(upstream.calls[0]);
        if (endpoint === 'raw-predict-messages') {
          expect(body).not.toHaveProperty('model');
          expect(body).toMatchObject({ anthropic_version: 'vertex-2023-10-16', max_tokens: 256 });
        } else {
          expect(body).toEqual({
            model: 'mistral-medium-3',
            messages: [{ role: 'user', content: 'Say hi' }],
            max_tokens: 256,
          });
        }
      }
    );

    test('does not request thoughts for a Vertex model without reasoning', async () => {
      const created = await createPrivateProvider(
        {
          type: 'vertex',
          credentials_type: 'service_account',
          name: 'Vertex',
          project: 'my-project',
          location: 'global',
          models: [
            {
              id: 'chat',
              internal_id: 'gemini-2.5-flash-lite',
              endpoint: 'openapi-chat-and-generate-content',
              context_length: 1000,
              max_completion_tokens: 500,
            },
          ],
          extra_headers: { 'X-Deployment': 'engineering' },
        },
        SERVICE_ACCOUNT
      );
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);
      await caller.byok.testApiKey({ organizationId: organization.id, id: created.id });
      const body = bodyOf(upstream.calls[0]);
      expect(body.model).toBe('google/gemini-2.5-flash-lite');
      expect(body).not.toHaveProperty('google');
      expect(body).not.toHaveProperty('reasoning_effort');
      expect(headersOf(upstream.calls[0]).get('x-deployment')).toBe('engineering');
    });

    test('applies the request URL, headers and body options as the gateway does', async () => {
      const created = await createPrivateProvider({
        ...DEFINITION,
        base_url: 'https://acme.openai.azure.com/openai/v1?api-version=preview',
        extra_headers: { 'OpenAI-Project': 'proj-1' },
        extra_body: { temperature: 0.2 },
        remove_from_body: ['max_tokens'],
        models: [
          DEFINITION.models[0],
          {
            id: 'deployment',
            internal_id: 'gpt',
            context_length: 1000,
            max_completion_tokens: 100,
            extra_headers: { 'openai-organization': 'org-2' },
          },
        ],
      });
      const upstream = mockUpstream(() => Response.json({ choices: [] }));
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await caller.byok.testApiKey({ organizationId: organization.id, id: created.id });
      await caller.byok.testApiKey({
        organizationId: organization.id,
        id: created.id,
        modelId: 'deployment',
      });

      expect(upstream.calls.map(call => call.url)).toEqual([
        'https://acme.openai.azure.com/openai/v1/chat/completions?api-version=preview',
        'https://acme.openai.azure.com/openai/v1/chat/completions?api-version=preview',
      ]);
      const first = headersOf(upstream.calls[0]);
      expect(first.get('openai-project')).toBe('proj-1');
      expect(first.get('authorization')).toBe('Bearer private-provider-secret');
      expect(bodyOf(upstream.calls[0])).toMatchObject({ temperature: 0.2 });
      expect(bodyOf(upstream.calls[0])).not.toHaveProperty('max_tokens');
      const second = headersOf(upstream.calls[1]);
      expect(second.get('openai-organization')).toBe('org-2');
      expect(second.get('openai-project')).toBeNull();
    });

    test('reports the upstream error', async () => {
      const created = await createPrivateProvider();
      const upstream = mockUpstream(() =>
        Response.json({ error: { message: 'model not found' } }, { status: 404 })
      );
      restoreFetch = upstream.restore;
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.byok.testApiKey({ organizationId: organization.id, id: created.id })
      ).resolves.toEqual({
        outcome: 'failed',
        detail: 'HTTP 404: model not found',
        success: false,
        message: 'API key test failed: HTTP 404: model not found',
      });
    });

    test('propagates a caller abort to the private provider request', async () => {
      const created = await createPrivateProvider();
      const controller = new AbortController();
      const fakeKms = globalThis.fetch;
      let upstreamSignal: AbortSignal | undefined;
      const upstream = jest.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
        const url = String(input);
        if (isFakeByokKmsRequest(input) || !url.startsWith('https://')) {
          return fakeKms(input, init);
        }
        upstreamSignal = init?.signal ?? undefined;
        if (!upstreamSignal) {
          return Promise.resolve(
            Response.json({ error: { message: 'missing abort signal' } }, { status: 400 })
          );
        }
        const response = Promise.withResolvers<Response>();
        const abort = Object.assign(new Error('Request cancelled by the caller'), {
          name: 'AbortError',
        });
        upstreamSignal.addEventListener('abort', () => response.reject(abort), { once: true });
        controller.abort(abort);
        // Pre-fix requests do not follow the caller's signal; answer without waiting.
        if (!upstreamSignal.aborted) {
          return Promise.resolve(
            Response.json(
              { error: { message: 'signal did not follow caller abort' } },
              { status: 400 }
            )
          );
        }
        return response.promise;
      });
      restoreFetch = () => upstream.mockRestore();
      const caller = await createCallerForUser(owner.id, { signal: controller.signal });

      const rejection = await caller.byok
        .testApiKey({ organizationId: organization.id, id: created.id })
        .catch(error => error);

      expect(rejection).toMatchObject({ code: 'CLIENT_CLOSED_REQUEST' });
      expect(upstreamSignal).toBeInstanceOf(AbortSignal);
      expect(upstreamSignal?.aborted).toBe(true);
    });

    test('fails a private provider key test whose OAuth token resolution stalls until the timeout', async () => {
      const created = await createPrivateProvider(VERTEX_DEFINITION, SERVICE_ACCOUNT);
      const upstream = mockUpstream(() =>
        Response.json({ error: { message: 'aborted' } }, { status: 400 })
      );
      restoreFetch = upstream.restore;
      const timeoutController = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timeoutController.signal);
      const started = Promise.withResolvers<void>();
      const token = Promise.withResolvers<string>();
      jest.mocked(getGoogleServiceAccountAccessToken).mockImplementationOnce(() => {
        started.resolve();
        return token.promise;
      });
      const caller = await createCallerForUser(owner.id);

      try {
        const pending = caller.byok.testApiKey({
          organizationId: organization.id,
          id: created.id,
        });
        await started.promise;
        timeoutController.abort(
          Object.assign(new Error('The operation timed out.'), { name: 'TimeoutError' })
        );

        await expect(settlesPromptly(pending)).resolves.toEqual({
          outcome: 'failed',
          detail: 'The private provider did not respond within 30 seconds.',
          success: false,
          message: 'API key test failed: The private provider did not respond within 30 seconds.',
        });
        expect(timeoutSpy).toHaveBeenCalledWith(30_000);
      } finally {
        token.resolve('vertex-access-token');
        timeoutSpy.mockRestore();
      }
    });

    test('propagates a caller abort while the private provider resolves its OAuth token', async () => {
      const created = await createPrivateProvider(VERTEX_DEFINITION, SERVICE_ACCOUNT);
      const upstream = mockUpstream(() =>
        Response.json({ error: { message: 'aborted' } }, { status: 400 })
      );
      restoreFetch = upstream.restore;
      const controller = new AbortController();
      const started = Promise.withResolvers<void>();
      const token = Promise.withResolvers<string>();
      jest.mocked(getGoogleServiceAccountAccessToken).mockImplementationOnce(() => {
        started.resolve();
        return token.promise;
      });
      const caller = await createCallerForUser(owner.id, { signal: controller.signal });

      try {
        const pending = caller.byok
          .testApiKey({ organizationId: organization.id, id: created.id })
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
        token.resolve('vertex-access-token');
      }
    });

    test('prioritizes a caller abort when the OAuth token resolution also times out', async () => {
      const created = await createPrivateProvider(VERTEX_DEFINITION, SERVICE_ACCOUNT);
      const upstream = mockUpstream(() =>
        Response.json({ error: { message: 'aborted' } }, { status: 400 })
      );
      restoreFetch = upstream.restore;
      const callerController = new AbortController();
      const timeoutController = new AbortController();
      const timeoutSpy = jest
        .spyOn(AbortSignal, 'timeout')
        .mockReturnValue(timeoutController.signal);
      const started = Promise.withResolvers<void>();
      const token = Promise.withResolvers<string>();
      jest.mocked(getGoogleServiceAccountAccessToken).mockImplementationOnce(() => {
        started.resolve();
        return token.promise;
      });
      const caller = await createCallerForUser(owner.id, { signal: callerController.signal });

      try {
        const pending = caller.byok
          .testApiKey({ organizationId: organization.id, id: created.id })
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
        token.resolve('vertex-access-token');
        timeoutSpy.mockRestore();
      }
    });
  });

  test('deleting a private provider removes it', async () => {
    const created = await createPrivateProvider();
    const caller = await createCallerForUser(owner.id);

    await caller.byok.delete({ organizationId: organization.id, id: created.id });

    const rows = await db
      .select()
      .from(byok_api_keys)
      .where(and(eq(byok_api_keys.organization_id, organization.id)));
    expect(rows).toEqual([]);
  });
});
