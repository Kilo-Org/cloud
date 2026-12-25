import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import {
  ai_gateway_config,
  organization_default_policy_links,
  organization_named_policies,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

let owner: User;
let member: User;
let outsider: User;
let policiesOrganization: Organization;
let defaultsOrganization: Organization;
let originalGatewayConfig: Record<string, unknown> | null | undefined;

async function enablePermissionPolicy(organizationId: string) {
  const existing = await db.query.ai_gateway_config.findFirst({
    where: eq(ai_gateway_config.id, 1),
    columns: { config: true },
  });
  if (originalGatewayConfig === undefined) originalGatewayConfig = existing?.config ?? null;
  const config = { organization_features: { org_permission_policy: [organizationId] } };
  await db
    .insert(ai_gateway_config)
    .values({ id: 1, config })
    .onConflictDoUpdate({ target: ai_gateway_config.id, set: { config } });
}

async function seedManagedPermissionPolicy(organizationId: string) {
  const [policy] = await db
    .insert(organization_named_policies)
    .values({
      organization_id: organizationId,
      kind: 'agent_permissions',
      name: 'Effective policies Windows override',
      document: {
        tools: { browser_open: 'ask' },
        by_os: { windows: { tools: { browser_open: 'deny' } } },
      },
      schema_version: 2,
      restrict_to_organization: false,
    })
    .returning({ id: organization_named_policies.id });
  await db.insert(organization_default_policy_links).values({
    organization_id: organizationId,
    kind: 'agent_permissions',
    policy_id: policy.id,
  });
}

describe('organization effective policies tRPC router', () => {
  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-effective-policies@example.com',
      google_user_name: 'Owner Effective Policies',
      is_admin: false,
    });
    member = await insertTestUser({
      google_user_email: 'member-effective-policies@example.com',
      google_user_name: 'Member Effective Policies',
      is_admin: false,
    });
    outsider = await insertTestUser({
      google_user_email: 'outsider-effective-policies@example.com',
      google_user_name: 'Outsider Effective Policies',
      is_admin: false,
    });

    policiesOrganization = await createTestOrganization(
      'Effective Policies Org',
      owner.id,
      0,
      {
        browserControl: 'playwright_only',
        browserAllowedOrigins: ['https://example.com'],
        kilo_encrypt: true,
      },
      false
    );
    await addUserToOrganization(policiesOrganization.id, member.id, 'member');

    defaultsOrganization = await createOrganization('Effective Policies Defaults Org', owner.id);
    await addUserToOrganization(defaultsOrganization.id, member.id, 'member');
  });

  afterEach(async () => {
    if (originalGatewayConfig === null) {
      await db.delete(ai_gateway_config).where(eq(ai_gateway_config.id, 1));
    } else if (originalGatewayConfig !== undefined) {
      await db
        .insert(ai_gateway_config)
        .values({ id: 1, config: originalGatewayConfig })
        .onConflictDoUpdate({
          target: ai_gateway_config.id,
          set: { config: originalGatewayConfig },
        });
    }
    originalGatewayConfig = undefined;
  });

  it('resolves the stored browser policy for organization members', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: policiesOrganization.id,
      })
    ).resolves.toEqual({
      browserControl: 'playwright_only',
      browserAllowedOrigins: ['https://example.com'],
    });
  });

  it('rejects non-members from reading the browser policy', async () => {
    const caller = await createCallerForUser(outsider.id);

    await expect(
      caller.organizations.effectivePolicies.getBrowserPolicy({
        organizationId: policiesOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('resolves the effective default model and free model', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.effectivePolicies.getDefaults({
        organizationId: defaultsOrganization.id,
      })
    ).resolves.toEqual({
      defaultModel: PRIMARY_DEFAULT_MODEL,
      defaultFreeModel: KILO_AUTO_FREE_MODEL.id,
    });
  });

  it('rejects non-members from reading default model resolution', async () => {
    const caller = await createCallerForUser(outsider.id);

    await expect(
      caller.organizations.effectivePolicies.getDefaults({
        organizationId: defaultsOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('resolves the effective guardrails policy for members', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.effectivePolicies.getGuardrails({
        organizationId: policiesOrganization.id,
      })
    ).resolves.toEqual({
      inputScan: { enabled: false, scanToolResults: false },
      outputScan: { enabled: false, buffersResponses: false },
      mcp: { enforcement: 'off', allowedServers: [] },
      skill: { enabled: false, scanBeforeUse: true },
    });
  });

  it('rejects non-members from reading guardrails policy', async () => {
    const caller = await createCallerForUser(outsider.id);

    await expect(
      caller.organizations.effectivePolicies.getGuardrails({
        organizationId: policiesOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('resolves the member permission policy snapshot with an execution OS selector', async () => {
    await enablePermissionPolicy(policiesOrganization.id);
    await seedManagedPermissionPolicy(policiesOrganization.id);
    const caller = await createCallerForUser(member.id);

    const windows = await caller.organizations.effectivePolicies.getPermissionPolicy({
      organizationId: policiesOrganization.id,
      executionOs: 'windows',
    });
    expect(windows).toMatchObject({
      schema_version: 2,
      organization_id: policiesOrganization.id,
      managed: true,
    });
    expect(windows.policy).toEqual({
      agent_permissions: {
        layers: [
          { schema_version: 2, tools: { browser_open: 'ask' } },
          { schema_version: 2, tools: { browser_open: 'deny' } },
        ],
      },
    });

    const linux = await caller.organizations.effectivePolicies.getPermissionPolicy({
      organizationId: policiesOrganization.id,
      executionOs: 'linux',
    });
    expect(linux.policy).toEqual({
      agent_permissions: {
        layers: [{ schema_version: 2, tools: { browser_open: 'ask' } }],
      },
    });
  });

  it('rejects an invalid execution OS selector', async () => {
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: policiesOrganization.id,
        executionOs: 'solaris' as never,
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('requires an organization-bound UTS credential for the permission policy snapshot', async () => {
    const personalCaller = await createUtsBearerCallerForUser(member.id);

    await expect(
      personalCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: policiesOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });

    const boundCaller = await createUtsBearerCallerForUser(member.id, {
      signedOrganizationId: policiesOrganization.id,
      utsSignedOrganizationId: policiesOrganization.id,
    });
    await expect(
      boundCaller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: policiesOrganization.id,
      })
    ).resolves.toMatchObject({ organization_id: policiesOrganization.id });
  });

  it('rejects non-members from reading the permission policy snapshot', async () => {
    const caller = await createCallerForUser(outsider.id);

    await expect(
      caller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: policiesOrganization.id,
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });
});
