import type {
  RuntimeAuthorization,
  RuntimeTokenDestination,
  RuntimeTokens,
} from '@kilocode/worker-utils/runtime-authorization-contract';
const mockFetchSessionMetadata = jest.fn();
const mockGetRuntimeToken = jest.fn();
jest.mock('../../../../../../services/cloud-agent-next/src/session/metadata', () => ({
  fetchSessionMetadata: (...args: unknown[]) => mockFetchSessionMetadata(...args),
}));
jest.mock('../../../../../../services/cloud-agent-next/src/sandbox-session/session-stub', () => ({
  getSandboxSessionStub: () => ({
    getRuntimeToken: (destination?: RuntimeTokenDestination) => mockGetRuntimeToken(destination),
  }),
}));
let currentHeaders = new Headers();
const mockHeaders = jest.fn(() => currentHeaders);

jest.mock('next/headers', () => ({
  headers: () => mockHeaders(),
  cookies: jest.fn(),
}));

jest.mock('@sentry/nextjs', () => ({
  ...jest.requireActual('@sentry/nextjs'),
  captureException: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/redis', () => {
  const redisClient = { get: jest.fn(async () => null) };
  return {
    redisClient,
    getRedisClient: async () => redisClient,
    getDeferredRedisClient: async () => redisClient,
  };
});
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/direct-byok', () => ({
  getDirectByokModelsForUser: jest.fn(),
  getDirectByokCatalogServing: jest.fn(async () => new Map()),
  getDirectByokCatalogServingForKeys: jest.fn(async () => new Map()),
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/byok', () => ({
  addDirectByokCatalogAvailability: jest.requireActual('@kilocode/web-shared/lib/ai-gateway/byok')
    .addDirectByokCatalogAvailability,
  addUserByokAvailability: jest.fn(),
  getEnabledByokProviders: jest.fn(),
  getUserByokProviderIds: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/organizations/organization-models', () => ({
  getAvailableModelsForOrganization: jest.fn(),
}));

import { beforeEach, describe, expect, test } from '@jest/globals';
import { NextRequest } from 'next/server';
import { POST as personalValidator } from './models/validate/route';
import { POST as organizationValidator } from './organizations/[id]/models/validate/route';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import { signModernKiloToken } from '@kilocode/worker-utils/kilo-token-policy';
import { RUNTIME_PROXY_ATTESTATION_HEADER } from '@kilocode/worker-utils/runtime-proxy-attestation';
import { db, readDb } from '@kilocode/web-shared/lib/drizzle';
import { auto_routing_custom_routers } from '@kilocode/db/schema';

// cloud-agent-next modules log through their own logger; stub it to keep test output quiet.
jest.mock('../../../../../../services/cloud-agent-next/src/logger', () => ({
  logger: {
    withFields: () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn() }),
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));
import jwt from 'jsonwebtoken';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  KILO_API_AUDIENCE,
  KILO_GATEWAY_AUDIENCE,
} from '@kilocode/worker-utils/internal-service-token-audiences';

const { getEnhancedOpenRouterModels } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
);
const { getDirectByokModelsForUser } = jest.requireMock(
  '@kilocode/web-shared/lib/ai-gateway/providers/direct-byok'
);
const { addUserByokAvailability, getEnabledByokProviders, getUserByokProviderIds } =
  jest.requireMock('@kilocode/web-shared/lib/ai-gateway/byok');
const { getAvailableModelsForOrganization } = jest.requireMock(
  '@kilocode/web-shared/lib/organizations/organization-models'
);

const publicCatalog = { data: [{ id: 'public/model' }] };
const NEXTAUTH_SECRET = getEnvVariable('NEXTAUTH_SECRET');

// Load the real Worker implementations at runtime without adding Worker ambient
// types and their transitive service graph to the web TypeScript project.
type ValidationEnv = { KILOCODE_BACKEND_BASE_URL: string; NEXTAUTH_SECRET: string };
const ISOLATED_SANDBOX_ID = `ses-${'a'.repeat(48)}`;
type TestSessionMetadata = {
  metadataSchemaVersion: 2;
  identity: { sessionId: string; userId: string };
  auth: { kilocodeToken: string };
  agent: { model: string };
  workspace: { sandboxId: string; sandboxProvider: 'cloudflare-containers' };
  lifecycle: { version: number; timestamp: number };
};
const { assertKiloModelAvailable } = jest.requireActual<{
  assertKiloModelAvailable(input: {
    env: ValidationEnv;
    submittedModel: string;
    originalToken: string;
    originalOrganizationId?: string;
    procedure: string;
  }): Promise<void>;
}>('../../../../../../services/cloud-agent-next/src/model-validation');
const { preflightExistingPromptModel } = jest.requireActual<{
  preflightExistingPromptModel(input: {
    env: ValidationEnv;
    userId: string;
    cloudAgentSessionId: string;
    procedure: string;
  }): Promise<void>;
}>('../../../../../../services/cloud-agent-next/src/session/model-preflight');
const { renewStoredRuntimeAuthorization } = jest.requireActual<{
  renewStoredRuntimeAuthorization(input: {
    metadata: TestSessionMetadata;
    getAuthorization(): Promise<RuntimeAuthorization>;
    putAuthorization(authorization: RuntimeAuthorization): Promise<void>;
    getMetadata(): Promise<TestSessionMetadata>;
    putMetadata(metadata: TestSessionMetadata): Promise<void>;
    renew(
      authorization: RuntimeAuthorization,
      audienceMode: 'combined' | 'per-destination'
    ): Promise<{ tokens: RuntimeTokens; expiresAt: string }>;
    audienceMode(): 'combined' | 'per-destination';
    destination: RuntimeTokenDestination | undefined;
  }): Promise<string | null>;
}>('../../../../../../services/cloud-agent-next/src/session/runtime-authorization-persistence');

const backend = 'https://backend.kilo.test';
const env = { KILOCODE_BACKEND_BASE_URL: backend, NEXTAUTH_SECRET };
const privateModel = 'private/byok';
let proofMode: 'valid' | 'absent' | 'bad' = 'valid';

async function runtimeToken(
  user: { id: string; api_token_pepper: string | null },
  organizationId?: string
) {
  return (
    await signModernKiloToken({
      userId: user.id,
      pepper: user.api_token_pepper,
      secret: NEXTAUTH_SECRET,
      expiresInSeconds: 3600,
      env: process.env.NODE_ENV,
      audience: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE, 'session-ingest'],
      tokenPurpose: 'delegated-workload',
      credentialExchange: false,
      extra: {
        ...(organizationId ? { organizationId } : {}),
        runtimeAuthorization: {
          id: crypto.randomUUID(),
          resourceKind: 'cloud-agent-next',
          resourceId: 'workspace_11111111-1111-4111-8111-111111111111',
        },
      },
    })
  ).token;
}

describe('cloud-agent model validation through real web authentication', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    proofMode = 'valid';
    currentHeaders = new Headers();
    getEnhancedOpenRouterModels.mockResolvedValue(publicCatalog);
    getDirectByokModelsForUser.mockResolvedValue([]);
    getEnabledByokProviders.mockResolvedValue([]);
    getUserByokProviderIds.mockResolvedValue([]);
    addUserByokAvailability.mockImplementation(async (models: unknown[]) => models);
    getAvailableModelsForOrganization.mockResolvedValue({ data: [] });
    jest.spyOn(global, 'fetch').mockImplementation(async (url, init) => {
      currentHeaders = new Headers(init?.headers);
      if (proofMode === 'absent') currentHeaders.delete(RUNTIME_PROXY_ATTESTATION_HEADER);
      if (proofMode === 'bad')
        currentHeaders.set(RUNTIME_PROXY_ATTESTATION_HEADER, 'invalid-proof');
      const request = new NextRequest(String(url), {
        ...init,
        signal: init?.signal ?? undefined,
        headers: currentHeaders,
      });
      const match = new URL(String(url)).pathname.match(
        /^\/api\/organizations\/([^/]+)\/models\/validate$/
      );
      return match
        ? organizationValidator(request, {
            params: Promise.resolve({ id: decodeURIComponent(match[1]) }),
          })
        : personalValidator(request);
    });
  });
  afterEach(() => jest.restoreAllMocks());

  test.each(['runtime_authorized_session_create', 'send'])(
    'personal private model passes %s with a signed runtime credential',
    async procedure => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      getDirectByokModelsForUser.mockImplementation(async (id: string) =>
        id === user.id ? [{ id: privateModel }] : []
      );
      await expect(
        assertKiloModelAvailable({
          env,
          submittedModel: privateModel,
          originalToken: await runtimeToken(user),
          procedure,
        })
      ).resolves.toBeUndefined();
      expect(getDirectByokModelsForUser).toHaveBeenCalledWith(user.id);
    }
  );

  test.each(['runtime_authorized_session_create', 'send'])(
    'personal custom router passes %s with a signed runtime credential',
    async procedure => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      await db.insert(auto_routing_custom_routers).values({
        owned_by_user_id: user.id,
        slug: 'efficient',
        name: 'Efficient',
        base_router: 'efficient',
        mode: 'best_accuracy',
        entries: [{ kind: 'gateway', model: 'public/model' }],
        default_entry_key: 'gateway:public/model',
      });

      await expect(
        assertKiloModelAvailable({
          env,
          submittedModel: 'kilo-auto/custom/efficient',
          originalToken: await runtimeToken(user),
          procedure,
        })
      ).resolves.toBeUndefined();
    }
  );

  test.each(['foreign', 'anonymous', 'missing'] as const)(
    '%s caller cannot select an unavailable personal custom router',
    async scenario => {
      const owner = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const foreign = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      await db.insert(auto_routing_custom_routers).values({
        owned_by_user_id: owner.id,
        slug: 'efficient',
        name: 'Efficient',
        base_router: 'efficient',
        mode: 'best_accuracy',
        entries: [{ kind: 'gateway', model: 'public/model' }],
        default_entry_key: 'gateway:public/model',
      });
      currentHeaders = new Headers();
      if (scenario !== 'anonymous') {
        const token = jwt.sign(
          {
            version: KILO_TOKEN_VERSION,
            kiloUserId: scenario === 'foreign' ? foreign.id : owner.id,
            apiTokenPepper:
              scenario === 'foreign' ? foreign.api_token_pepper : owner.api_token_pepper,
            env: process.env.NODE_ENV,
          },
          NEXTAUTH_SECRET
        );
        currentHeaders.set('authorization', `Bearer ${token}`);
      }

      const response = await personalValidator(
        new NextRequest(`${backend}/api/openrouter/models/validate`, {
          method: 'POST',
          headers: currentHeaders,
          body: JSON.stringify({
            modelId:
              scenario === 'missing' ? 'kilo-auto/custom/missing' : 'kilo-auto/custom/efficient',
          }),
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ valid: false, reason: 'unavailable' });
    }
  );

  test.each(['runtime_authorized_session_create', 'send'])(
    'organization private model passes %s with a signed runtime credential',
    async procedure => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const org = await createTestOrganization('model-validation', user.id, 0);
      getAvailableModelsForOrganization.mockImplementation(async (id: string) => ({
        data: id === org.id ? [{ id: privateModel }] : [],
      }));
      await expect(
        assertKiloModelAvailable({
          env,
          submittedModel: privateModel,
          originalToken: await runtimeToken(user, org.id),
          originalOrganizationId: org.id,
          procedure,
        })
      ).resolves.toBeUndefined();
      expect(getAvailableModelsForOrganization).toHaveBeenCalledWith(
        org.id,
        { type: 'member', kiloUserId: user.id, allowNonMember: true },
        'member',
        { countryCode: null, fromDb: readDb }
      );
    }
  );

  test.each(['active', 'revoked', 'expired'] as const)(
    'expired backing JWT preflight uses the %s delegation',
    async state => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const now = Date.now();
      const id = crypto.randomUUID();
      const extra = {
        runtimeAuthorization: {
          id,
          resourceKind: 'cloud-agent-next' as const,
          resourceId: 'workspace_11111111-1111-4111-8111-111111111111',
        },
      };
      const sign = (issuedAt: Date) =>
        signModernKiloToken({
          userId: user.id,
          pepper: user.api_token_pepper,
          secret: NEXTAUTH_SECRET,
          expiresInSeconds: 3600,
          env: process.env.NODE_ENV,
          audience: [KILO_API_AUDIENCE, KILO_GATEWAY_AUDIENCE],
          tokenPurpose: 'delegated-workload',
          credentialExchange: false,
          extra,
          now: issuedAt,
        });
      let metadata: TestSessionMetadata = {
        metadataSchemaVersion: 2,
        identity: { sessionId: 'workspace_11111111-1111-4111-8111-111111111111', userId: user.id },
        auth: { kilocodeToken: (await sign(new Date(now - 7200000))).token },
        agent: { model: privateModel },
        workspace: { sandboxId: ISOLATED_SANDBOX_ID, sandboxProvider: 'cloudflare-containers' },
        lifecycle: { version: 1, timestamp: now },
      };
      const record: RuntimeAuthorization = {
        version: 1,
        id,
        resourceKind: 'cloud-agent-next',
        resourceId: 'workspace_11111111-1111-4111-8111-111111111111',
        userId: user.id,
        authorizationUserId: user.id,
        issuedAt: new Date(now - 10800000).toISOString(),
        delegationExpiresAt: new Date(
          state === 'expired' ? now - 1000 : now + 10800000
        ).toISOString(),
        state: state === 'revoked' ? 'revoked' : 'active',
        bindings: { userPepperDigest: 'a'.repeat(64), authorizationPepperDigest: 'a'.repeat(64) },
        source: { admissionSource: 'user' },
      };
      // The production default `combined` issuance: one token for every destination.
      const renew = jest.fn(async () => {
        const { token, expiresAt } = await sign(new Date());
        return {
          tokens: { 'kilo-api': token, 'kilo-gateway': token, 'session-ingest': token },
          expiresAt,
        };
      });
      mockFetchSessionMetadata.mockImplementation(async () => metadata);
      // Exercise the same persistence/renewal function used by the owning DO's RPC.
      mockGetRuntimeToken.mockImplementation((destination: RuntimeTokenDestination | undefined) =>
        renewStoredRuntimeAuthorization({
          metadata,
          getAuthorization: async () => record,
          putAuthorization: async () => {},
          getMetadata: async () => metadata,
          putMetadata: async value => {
            metadata = value;
          },
          renew,
          audienceMode: () => 'combined',
          destination,
        })
      );
      getDirectByokModelsForUser.mockResolvedValue([{ id: privateModel }]);
      const validation = preflightExistingPromptModel({
        env,
        userId: user.id,
        cloudAgentSessionId: 'workspace_11111111-1111-4111-8111-111111111111',
        procedure: 'send',
      });
      if (state === 'active') {
        await expect(validation).resolves.toBeUndefined();
        expect(renew).toHaveBeenCalledTimes(1);
        expect(getDirectByokModelsForUser).toHaveBeenCalledWith(user.id);
      } else {
        await expect(validation).rejects.toThrow(
          state === 'revoked'
            ? 'Runtime authorization has been revoked'
            : 'Runtime authorization delegation has expired'
        );
        expect(renew).not.toHaveBeenCalled();
        expect(global.fetch).not.toHaveBeenCalled();
      }
      // A personal session's catalogue lives behind the gateway.
      expect(mockGetRuntimeToken).toHaveBeenCalledTimes(1);
      expect(mockGetRuntimeToken).toHaveBeenCalledWith('kilo-gateway');
    }
  );

  test('legacy personal and organization private catalogs remain available', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const org = await createTestOrganization('legacy-model-validation', user.id, 0);
    getDirectByokModelsForUser.mockResolvedValue([{ id: privateModel }]);
    getAvailableModelsForOrganization.mockResolvedValue({ data: [{ id: privateModel }] });
    const bearer = jwt.sign(
      {
        version: KILO_TOKEN_VERSION,
        kiloUserId: user.id,
        apiTokenPepper: user.api_token_pepper,
        env: process.env.NODE_ENV,
      },
      NEXTAUTH_SECRET
    );
    for (const organizationId of [undefined, org.id]) {
      await expect(
        assertKiloModelAvailable({
          env,
          submittedModel: privateModel,
          originalToken: bearer,
          originalOrganizationId: organizationId,
          procedure: 'start',
        })
      ).resolves.toBeUndefined();
    }
  });

  test('organization members cannot select an unavailable private model', async () => {
    const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const org = await createTestOrganization('unavailable-model-validation', user.id, 0);
    getAvailableModelsForOrganization.mockResolvedValue({
      data: [{ id: 'another/private-model' }],
    });
    await expect(
      assertKiloModelAvailable({
        env,
        submittedModel: privateModel,
        originalToken: await runtimeToken(user, org.id),
        originalOrganizationId: org.id,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('a foreign user cannot select another personal private model', async () => {
    const owner = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const foreign = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    getDirectByokModelsForUser.mockImplementation(async (id: string) =>
      id === owner.id ? [{ id: privateModel }] : []
    );
    await expect(
      assertKiloModelAvailable({
        env,
        submittedModel: privateModel,
        originalToken: await runtimeToken(foreign),
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  test('a non-member cannot validate an organization private model', async () => {
    const owner = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const foreign = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
    const org = await createTestOrganization('foreign-model-validation', owner.id, 0);
    getAvailableModelsForOrganization.mockResolvedValue({ data: [{ id: privateModel }] });
    await expect(
      assertKiloModelAvailable({
        env,
        submittedModel: privateModel,
        originalToken: await runtimeToken(foreign, org.id),
        originalOrganizationId: org.id,
        procedure: 'send',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
  });

  test.each(['absent', 'bad'] as const)(
    '%s proof cannot authenticate private catalogs',
    async mode => {
      const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
      const org = await createTestOrganization('proof-model-validation', user.id, 0);
      getDirectByokModelsForUser.mockResolvedValue([{ id: privateModel }]);
      getAvailableModelsForOrganization.mockResolvedValue({ data: [{ id: privateModel }] });
      proofMode = mode;
      await expect(
        assertKiloModelAvailable({
          env,
          submittedModel: privateModel,
          originalToken: await runtimeToken(user),
          procedure: 'start',
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      await expect(
        assertKiloModelAvailable({
          env,
          submittedModel: privateModel,
          originalToken: await runtimeToken(user, org.id),
          originalOrganizationId: org.id,
          procedure: 'send',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(getDirectByokModelsForUser).not.toHaveBeenCalled();
      expect(getAvailableModelsForOrganization).not.toHaveBeenCalled();
    }
  );
});
