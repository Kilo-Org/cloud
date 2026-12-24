import { afterEach, describe, expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { ai_gateway_config } from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import {
  createNamedOrganizationPolicy,
  setNamedOrganizationPolicyLink,
} from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => {
  const actual = jest.requireActual<Record<string, unknown>>(
    '@kilocode/web-shared/lib/ai-gateway/providers/openrouter'
  );
  return {
    ...actual,
    getEnhancedOpenRouterModels: jest.fn(async () => ({ data: [] })),
  };
});
jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => {
    const actual = jest.requireActual<Record<string, unknown>>(
      '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server'
    );
    return {
      ...actual,
      getModelIdToProviderSlugsIndex: jest.fn(async () => new Map()),
      getProviderSlugsForModel: jest.fn(async () => new Set(['openai'])),
      getProviderSlugsForModels: jest.fn(async () => new Map()),
    };
  }
);

const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const agentDoc = {
  tools: { browser_open: 'ask' },
  by_os: { windows: { tools: { browser_open: 'deny' } } },
};

async function enablePermissionPolicy(organizationId: string) {
  const config = { organization_features: { org_permission_policy: [organizationId] } };
  await db
    .insert(ai_gateway_config)
    .values({ config })
    .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config } });
}

afterEach(async () => {
  await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
  await cleanupDbForTest();
});

describe('organizations.effectivePolicies', () => {
  test('getBrowserPolicy returns the stored policy to a member and rejects other tenants', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization('Effective browser policy', owner.id, 0, {
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });
    await addUserToOrganization(organization.id, member.id, 'member');

    const caller = await createCallerForUser(member.id);
    await expect(
      caller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });

    const signedForOther = await createUtsBearerCallerForUser(member.id, {
      signedOrganizationId: OTHER_ORGANIZATION_ID,
    });
    await expect(
      signedForOther.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const outsiderCaller = await createCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('getDefaults resolves the configured default model and free model', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective defaults',
      owner.id,
      0,
      { default_model: 'openai/gpt-4o' },
      true
    );

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.effectivePolicies.getDefaults({ organizationId: organization.id })
    ).resolves.toEqual({
      defaultModel: 'openai/gpt-4o',
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });

  test('getDefaults resolves enterprise defaults when the UUID is spelled in uppercase', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      'Enterprise uppercase defaults',
      owner.id,
      0,
      { default_model: 'openai/gpt-4o' },
      false
    );

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.effectivePolicies.getDefaults({
        organizationId: organization.id.toUpperCase(),
      })
    ).resolves.toEqual({
      defaultModel: 'openai/gpt-4o',
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });

  test('getDefaults throws CONFLICT when all models are blocked', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization(
      'Blocked defaults',
      owner.id,
      0,
      { provider_allow_list: [] },
      false
    );

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.effectivePolicies.getDefaults({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  test('getGuardrails returns the member-effective guardrails policy', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization('Effective guardrails', owner.id, 0, {
      kilo_encrypt: true,
      guardrails: {
        mcp: { enforcement: 'enforce' },
        skill: { enabled: true, scan_before_use: false },
      },
    });
    await addUserToOrganization(organization.id, member.id, 'member');

    const caller = await createCallerForUser(member.id);
    await expect(
      caller.organizations.effectivePolicies.getGuardrails({ organizationId: organization.id })
    ).resolves.toMatchObject({
      mcp: { enforcement: 'enforce', allowedServers: [] },
      skill: { enabled: true, scanBeforeUse: false },
    });
  });

  test('getPermissionPolicy applies the selected execution OS layer', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const organization = await createTestOrganization(
      'Effective permission policy',
      owner.id,
      0,
      {},
      false
    );
    await addUserToOrganization(organization.id, member.id, 'member');
    await enablePermissionPolicy(organization.id);

    const access = {
      organizationId: organization.id,
      actor: { id: owner.id, isBrowserSession: true },
    };
    const { result: policy } = await createNamedOrganizationPolicy(access, {
      kind: 'agent_permissions',
      name: 'Browser',
      document: agentDoc,
    });
    await setNamedOrganizationPolicyLink(access, {
      scope: { type: 'default' },
      kind: 'agent_permissions',
      policyId: policy.id,
    });

    const caller = await createCallerForUser(member.id);
    const windows = await caller.organizations.effectivePolicies.getPermissionPolicy({
      organizationId: organization.id,
      executionOs: 'windows',
    });
    expect(windows).toMatchObject({
      organization_id: organization.id,
      managed: true,
      policy: {
        agent_permissions: {
          layers: [
            { schema_version: 2, tools: { browser_open: 'ask' } },
            { schema_version: 2, tools: { browser_open: 'deny' } },
          ],
        },
      },
    });

    const generic = await caller.organizations.effectivePolicies.getPermissionPolicy({
      organizationId: organization.id,
    });
    expect(generic).toMatchObject({
      policy: {
        agent_permissions: {
          layers: [{ schema_version: 2, tools: { browser_open: 'ask' } }],
        },
      },
    });

    await expect(
      caller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
        executionOs: 'solaris' as never,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});
