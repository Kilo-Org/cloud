import { afterEach, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  ai_gateway_config,
  organization_default_policy_links,
  organization_group_memberships,
  organization_groups,
  organization_named_policies,
  organizations,
} from '@kilocode/db/schema';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import {
  addUserToOrganization,
  mutateOrganizationSettings,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import type { createCallerForUser as CreateCallerForUser } from '@/routers/test-utils';
import type { createUtsBearerCallerForUser as CreateUtsBearerCallerForUser } from '@/routers/test-utils';
import type { resolveEffectiveOrganizationDefaults as ResolveEffectiveOrganizationDefaults } from '@/lib/organizations/effective-defaults';

const mockResolveEffectiveOrganizationDefaults =
  jest.fn<
    (
      ...args: Parameters<typeof ResolveEffectiveOrganizationDefaults>
    ) => ReturnType<typeof ResolveEffectiveOrganizationDefaults>
  >();

jest.mock('@/lib/organizations/effective-defaults', () => ({
  resolveEffectiveOrganizationDefaults: (
    ...args: Parameters<typeof ResolveEffectiveOrganizationDefaults>
  ) => mockResolveEffectiveOrganizationDefaults(...args),
}));

let createCallerForUser: typeof CreateCallerForUser;
let createUtsBearerCallerForUser: typeof CreateUtsBearerCallerForUser;

beforeAll(async () => {
  ({ createCallerForUser, createUtsBearerCallerForUser } = await import('@/routers/test-utils'));
});

const agentDoc = {
  tools: { browser_open: 'ask' },
  by_os: { windows: { tools: { browser_open: 'deny' } } },
} as const;

describe('organization policies router', () => {
  afterEach(async () => {
    mockResolveEffectiveOrganizationDefaults.mockReset();
    await cleanupDbForTest();
  });

  describe('getBrowserPolicy', () => {
    it('returns the resolved effective browser policy to a member', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createTestOrganization('Browser policy', owner.id, 0, {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com', 'https://app.example.test'],
      });
      await addUserToOrganization(organization.id, member.id, 'member');
      const caller = await createCallerForUser(member.id);

      await expect(
        caller.organizations.policies.getBrowserPolicy({ organizationId: organization.id })
      ).resolves.toEqual({
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com', 'https://app.example.test'],
      });
    });

    it('enforces signed-organization tenant binding', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Tenant bound', owner.id, 0, {});
      const otherOrganization = await createTestOrganization('Other tenant', owner.id, 0, {});
      const caller = await createUtsBearerCallerForUser(owner.id, {
        signedOrganizationId: otherOrganization.id,
      });

      await expect(
        caller.organizations.policies.getBrowserPolicy({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Organization does not match the credential',
      });
    });

    it('refuses callers outside the organization', async () => {
      const owner = await insertTestUser();
      const outsider = await insertTestUser();
      const organization = await createTestOrganization('Private policy', owner.id, 0, {});
      const caller = await createCallerForUser(outsider.id);

      await expect(
        caller.organizations.policies.getBrowserPolicy({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    });
  });

  describe('getDefaults', () => {
    it('delegates to the shared effective-defaults resolver and returns its defaults', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Defaults org', owner.id, 0, {});
      mockResolveEffectiveOrganizationDefaults.mockResolvedValue({
        success: true,
        defaults: { defaultModel: 'openai/gpt-4o', defaultFreeModel: null },
      });
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.policies.getDefaults({ organizationId: organization.id })
      ).resolves.toEqual({ defaultModel: 'openai/gpt-4o', defaultFreeModel: null });
      expect(mockResolveEffectiveOrganizationDefaults).toHaveBeenCalledWith({
        organization: expect.objectContaining({ id: organization.id }),
        kiloUserId: owner.id,
        policyOrganizationId: organization.id,
      });
    });

    it('maps an unavailable default model to CONFLICT', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Conflict org', owner.id, 0, {});
      const blocked = 'All models are blocked by organization policy.';
      mockResolveEffectiveOrganizationDefaults.mockResolvedValue({
        success: false,
        error: blocked,
      });
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.policies.getDefaults({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'CONFLICT',
        message: blocked,
      });
    });
  });

  describe('getGuardrails', () => {
    it('applies the member group scope to input scanning', async () => {
      const owner = await insertTestUser();
      const inGroup = await insertTestUser();
      const outsideGroup = await insertTestUser();
      const organization = await createTestOrganization('Scoped guardrails', owner.id, 0);
      await addUserToOrganization(organization.id, inGroup.id, 'member');
      await addUserToOrganization(organization.id, outsideGroup.id, 'member');
      const [group] = await db
        .insert(organization_groups)
        .values({ organization_id: organization.id, name: 'Engineering' })
        .returning();
      await db.insert(organization_group_memberships).values({
        organization_id: organization.id,
        group_id: group.id,
        kilo_user_id: inGroup.id,
      });
      await mutateOrganizationSettings(organization.id, () => ({
        kilo_encrypt: true,
        guardrails: { skill: { enabled: true, scan_before_use: true } },
        enkrypt: { input_guardrail: { enabled: true, group_id: group.id } },
      }));

      const memberCaller = await createCallerForUser(inGroup.id);
      const outsiderCaller = await createCallerForUser(outsideGroup.id);

      await expect(
        memberCaller.organizations.policies.getGuardrails({ organizationId: organization.id })
      ).resolves.toMatchObject({
        inputScan: { enabled: true, scanToolResults: true },
        skill: { enabled: true, scanBeforeUse: true },
      });
      await expect(
        outsiderCaller.organizations.policies.getGuardrails({ organizationId: organization.id })
      ).resolves.toMatchObject({
        inputScan: { enabled: false, scanToolResults: false },
        skill: { enabled: true, scanBeforeUse: true },
      });
    });

    it('returns everything off for an organization without AI Guardrails', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('No guardrails', owner.id, 0, {
        guardrails: { mcp: { enforcement: 'enforce' }, skill: { enabled: true } },
      });
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.policies.getGuardrails({ organizationId: organization.id })
      ).resolves.toEqual({
        inputScan: { enabled: false, scanToolResults: false },
        outputScan: { enabled: false, buffersResponses: false },
        mcp: { enforcement: 'off', allowedServers: [] },
        skill: { enabled: false, scanBeforeUse: false },
      });
    });
  });

  describe('getPermissionPolicy', () => {
    async function enablePermissionPolicy(organizationId: string) {
      const config = { organization_features: { org_permission_policy: [organizationId] } };
      await db
        .insert(ai_gateway_config)
        .values({ config })
        .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config } });
    }

    it('returns the effective member snapshot with optional OS filtering', async () => {
      const owner = await insertTestUser();
      const member = await insertTestUser();
      const organization = await createTestOrganization('Permission policy', owner.id, 0);
      await addUserToOrganization(organization.id, member.id, 'member');
      await enablePermissionPolicy(organization.id);
      const [policy] = await db
        .insert(organization_named_policies)
        .values({
          organization_id: organization.id,
          kind: 'agent_permissions',
          name: 'Browser',
          document: agentDoc,
          schema_version: 2,
        })
        .returning();
      await db.insert(organization_default_policy_links).values({
        organization_id: organization.id,
        kind: 'agent_permissions',
        policy_id: policy.id,
      });
      const caller = await createCallerForUser(member.id);

      const windows = await caller.organizations.policies.getPermissionPolicy({
        organizationId: organization.id,
        executionOs: 'windows',
      });
      expect(windows).toMatchObject({
        schema_version: 2,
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

      const generic = await caller.organizations.policies.getPermissionPolicy({
        organizationId: organization.id,
      });
      expect(generic).toMatchObject({
        policy: {
          agent_permissions: {
            layers: [{ schema_version: 2, tools: { browser_open: 'ask' } }],
          },
        },
      });
    });

    it('requires organization membership and rejects unknown execution OS selectors', async () => {
      const owner = await insertTestUser();
      const outsider = await insertTestUser();
      const organization = await createTestOrganization('Membership policy', owner.id, 0);
      const outsiderCaller = await createCallerForUser(outsider.id);
      const ownerCaller = await createCallerForUser(owner.id);

      await expect(
        outsiderCaller.organizations.policies.getPermissionPolicy({
          organizationId: organization.id,
        })
      ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await expect(
        ownerCaller.organizations.policies.getPermissionPolicy({
          organizationId: organization.id,
          executionOs: 'android' as never,
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });

  describe('live organization checks', () => {
    it('refuses queries against a deleted organization', async () => {
      const owner = await insertTestUser();
      const organization = await createTestOrganization('Deleted org', owner.id, 0, {});
      await db
        .update(organizations)
        .set({ deleted_at: new Date() })
        .where(eq(organizations.id, organization.id));
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.policies.getGuardrails({ organizationId: organization.id })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });
  });
});
