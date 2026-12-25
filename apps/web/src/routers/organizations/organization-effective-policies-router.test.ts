import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import type { Organization, User } from '@kilocode/db/schema';
import { PRIMARY_DEFAULT_MODEL } from '@kilocode/web-shared/lib/ai-gateway/models';
import { KILO_AUTO_FREE_MODEL } from '@kilocode/web-shared/lib/ai-gateway/auto-model';

let owner: User;
let member: User;
let outsider: User;
let policiesOrganization: Organization;
let defaultsOrganization: Organization;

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
    const caller = await createCallerForUser(member.id);

    await expect(
      caller.organizations.effectivePolicies.getPermissionPolicy({
        organizationId: policiesOrganization.id,
        executionOs: 'windows',
      })
    ).resolves.toMatchObject({
      schema_version: 1,
      organization_id: policiesOrganization.id,
      managed: false,
      policy: {},
    });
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
