import { afterEach, beforeEach, describe, expect, test } from '@jest/globals';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { cleanupDbForTest } from '@kilocode/web-shared/lib/drizzle';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { getEnhancedOpenRouterModels } from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter';
import {
  getModelIdToProviderSlugsIndex,
  getProviderSlugsForModels,
} from '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server';
import type * as ModelAccessServer from '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server';
import type * as NamedPolicyServer from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import type * as TrpcServer from '@trpc/server';

let mockForceMissingMembership = false;
let mockBlockFreeModel = false;

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter');
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server',
  () => {
    const actual = jest.requireActual<typeof ModelAccessServer>(
      '@kilocode/web-shared/lib/organizations/group-policies/model-access/model-access.server'
    );
    return {
      ...actual,
      getEffectiveModelDecision: async (
        ...args: Parameters<typeof actual.getEffectiveModelDecision>
      ) => {
        if (mockBlockFreeModel && args[1] === KILO_AUTO_FREE_MODEL.id) {
          return { allowed: false, denialSource: 'organization_model' as const };
        }
        return actual.getEffectiveModelDecision(...args);
      },
    };
  }
);
jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server',
  () => {
    const actual = jest.requireActual<typeof NamedPolicyServer>(
      '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server'
    );
    const { TRPCError } = jest.requireActual<typeof TrpcServer>('@trpc/server');
    return {
      ...actual,
      getNamedPolicyV2MemberSnapshot: async (
        ...args: Parameters<typeof actual.getNamedPolicyV2MemberSnapshot>
      ) => {
        if (mockForceMissingMembership) {
          mockForceMissingMembership = false;
          throw new TRPCError({
            code: 'UNAUTHORIZED',
            message: 'Direct organization membership is required.',
          });
        }
        return actual.getNamedPolicyV2MemberSnapshot(...args);
      },
    };
  }
);
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getModelIdToProviderSlugsIndex: jest.fn(),
    getProviderSlugsForModel: jest.fn(),
    getProviderSlugsForModels: jest.fn(),
  })
);

const mockedGetEnhancedOpenRouterModels = jest.mocked(getEnhancedOpenRouterModels);
const mockedGetModelIdToProviderSlugsIndex = jest.mocked(getModelIdToProviderSlugsIndex);
const mockedGetProviderSlugsForModels = jest.mocked(getProviderSlugsForModels);

describe('organizations.effectivePolicies router', () => {
  beforeEach(() => {
    mockForceMissingMembership = false;
    mockBlockFreeModel = false;
    mockedGetEnhancedOpenRouterModels.mockReset();
    mockedGetModelIdToProviderSlugsIndex.mockReset();
    mockedGetProviderSlugsForModels.mockReset();
    mockedGetEnhancedOpenRouterModels.mockResolvedValue({ data: [] });
    mockedGetModelIdToProviderSlugsIndex.mockResolvedValue(new Map());
    mockedGetProviderSlugsForModels.mockResolvedValue(new Map());
  });

  afterEach(cleanupDbForTest);

  test('getBrowserPolicy returns the stored policy to a member and denies non-members', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective browser policy org',
      owner.id,
      0,
      {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com'],
      },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });

    const outsiderCaller = await createSessionCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('getGuardrails returns the effective member guardrails policy', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective guardrails org',
      owner.id,
      0,
      {
        kilo_encrypt: true,
        guardrails: {
          mcp: { enforcement: 'enforce' },
          skill: { enabled: true, scan_before_use: false },
        },
      },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getGuardrails({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({
      mcp: { enforcement: 'enforce', allowedServers: [] },
      skill: { enabled: true, scanBeforeUse: false },
      outputScan: { enabled: false, buffersResponses: false },
    });
  });

  test('getDefaults reports the free model as null when policy blocks it', async () => {
    mockBlockFreeModel = true;
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective defaults org',
      owner.id,
      0,
      {
        default_model: PRIMARY_DEFAULT_MODEL,
      },
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getDefaults({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      defaultModel: PRIMARY_DEFAULT_MODEL,
      defaultFreeModel: null,
    });
  });

  test('getDefaults throws CONFLICT when every model is blocked by policy', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective defaults blocked org',
      owner.id,
      0,
      { provider_allow_list: [] },
      false
    );

    const ownerCaller = await createSessionCallerForUser(owner.id);
    await expect(
      ownerCaller.organizations.effectivePolicies.getDefaults({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('getPermissionPolicy returns a member snapshot and maps missing direct membership to FORBIDDEN', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective permission policy org',
      owner.id,
      0,
      {},
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createSessionCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).resolves.toMatchObject({
      organization_id: organization.id,
      managed: false,
      policy: {},
    });

    mockForceMissingMembership = true;
    await expect(
      memberCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const outsiderCaller = await createSessionCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
