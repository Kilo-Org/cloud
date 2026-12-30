import { afterEach, describe, expect, test } from '@jest/globals';
import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { organization_guardrails, organizations } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';
import { getNamedPolicyV2MemberSnapshot } from '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server';

jest.mock('@kilocode/web-shared/lib/ai-gateway/providers/openrouter', () => ({
  getEnhancedOpenRouterModels: jest.fn(async () => ({ data: [] })),
}));

jest.mock(
  '@kilocode/web-shared/lib/ai-gateway/providers/openrouter/models-by-provider-index.server',
  () => ({
    getModelIdToProviderSlugsIndex: jest.fn(async () => new Map()),
    getProviderSlugsForModel: jest.fn(async () => new Set()),
    getProviderSlugsForModels: jest.fn(async () => new Map()),
  })
);

jest.mock(
  '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server',
  () => {
    const actual = jest.requireActual<Record<string, unknown>>(
      '@kilocode/web-shared/lib/organizations/group-policies/permission-policy/named-policy.server'
    );
    return {
      ...actual,
      getNamedPolicyV2MemberSnapshot: jest.fn(
        actual.getNamedPolicyV2MemberSnapshot as (...args: unknown[]) => Promise<unknown>
      ),
    };
  }
);

const mockedGetNamedPolicyV2MemberSnapshot = jest.mocked(getNamedPolicyV2MemberSnapshot);

describe('organizations.effectivePolicies router', () => {
  afterEach(async () => {
    mockedGetNamedPolicyV2MemberSnapshot.mockClear();
    await cleanupDbForTest();
  });

  test('getBrowserPolicy returns the effective policy and rejects non-members', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization('Browser policy', owner.id, 0, {
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });

    const outsiderCaller = await createCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('getGuardrails returns the member-scoped effective guardrails policy', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Guardrails policy', owner.id, 0, {
      kilo_encrypt: true,
      guardrails: {
        mcp: { enforcement: 'enforce' },
        skill: { enabled: true, scan_before_use: false },
      },
      enkrypt: { input_guardrail: { enabled: true } },
    });
    await db.insert(organization_guardrails).values({
      organization_id: organization.id,
      type: 'mcp',
      identity_key: 'npm:@acme/server',
      name: 'Acme',
      status: 'enabled',
      config: {
        kind: 'package',
        ecosystem: 'npm',
        identifier: '@acme/server',
        version_spec: '>=1.2.0',
        min_version: '1.2.0',
      },
      source: { registry: 'custom', id: null },
    });

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.effectivePolicies.getGuardrails({
        organizationId: organization.id,
      })
    ).resolves.toEqual({
      inputScan: { enabled: true, scanToolResults: true },
      outputScan: { enabled: false, buffersResponses: false },
      mcp: {
        enforcement: 'enforce',
        allowedServers: [
          {
            identityKey: 'npm:@acme/server',
            name: 'Acme',
            description: null,
            config: {
              kind: 'package',
              ecosystem: 'npm',
              identifier: '@acme/server',
              version_spec: '>=1.2.0',
              min_version: '1.2.0',
            },
          },
        ],
      },
      skill: { enabled: true, scanBeforeUse: false },
    });
  });

  test('getDefaults resolves the global defaults for a non-enterprise organization', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Defaults policy', owner.id, 0, {}, true);

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.effectivePolicies.getDefaults({ organizationId: organization.id })
    ).resolves.toEqual({
      defaultModel: PRIMARY_DEFAULT_MODEL,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });

  test('getDefaults reports CONFLICT when organization policy blocks all models', async () => {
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
    ).rejects.toMatchObject({
      code: 'CONFLICT',
      message:
        "No valid models are available — all models are blocked by this organization's policy.",
    });
  });

  test('getPermissionPolicy forwards the execution OS to the member snapshot', async () => {
    const owner = await insertTestUser();
    const organization = await createTestOrganization('Permission policy', owner.id, 0);
    const snapshot = { policy: { version: 2 }, revision: 3 };
    mockedGetNamedPolicyV2MemberSnapshot.mockResolvedValueOnce(snapshot as never);

    const caller = await createCallerForUser(owner.id);
    await expect(
      caller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
        executionOs: 'windows',
      })
    ).resolves.toEqual(snapshot);
    expect(mockedGetNamedPolicyV2MemberSnapshot).toHaveBeenCalledWith({
      organizationId: organization.id,
      kiloUserId: owner.id,
      executionOs: 'windows',
      membershipAccess: 'effective',
    });
  });

  test('getPermissionPolicy defaults execution OS and rejects non-members', async () => {
    const owner = await insertTestUser();
    const member = await insertTestUser();
    const outsider = await insertTestUser();
    const organization = await createTestOrganization('Permission membership', owner.id, 0);
    await addUserToOrganization(organization.id, member.id, 'member');

    const memberCaller = await createCallerForUser(member.id);
    await expect(
      memberCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).resolves.toBeDefined();
    expect(mockedGetNamedPolicyV2MemberSnapshot).toHaveBeenCalledWith({
      organizationId: organization.id,
      kiloUserId: member.id,
      executionOs: undefined,
      membershipAccess: 'effective',
    });

    const outsiderCaller = await createCallerForUser(outsider.id);
    await expect(
      outsiderCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: organization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  test('getPermissionPolicy resolves inherited parent-organization members', async () => {
    const parentOwner = await insertTestUser();
    const childOwner = await insertTestUser();
    const parent = await createTestOrganization('Parent permission policy', parentOwner.id, 0);
    const child = await createTestOrganization('Child permission policy', childOwner.id, 0);
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));

    const caller = await createCallerForUser(parentOwner.id);
    await expect(
      caller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: child.id,
      })
    ).resolves.toMatchObject({ organization_id: child.id });
    expect(mockedGetNamedPolicyV2MemberSnapshot).toHaveBeenCalledWith({
      organizationId: child.id,
      kiloUserId: parentOwner.id,
      executionOs: undefined,
      membershipAccess: 'effective',
    });
  });
});
