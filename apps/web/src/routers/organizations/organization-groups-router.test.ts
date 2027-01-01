import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { eq } from 'drizzle-orm';
import {
  organization_group_policy_settings,
  organization_groups,
  type Organization,
  type User,
} from '@kilocode/db/schema';

async function captureQueries<T>(run: () => Promise<T>): Promise<{ result: T; queries: string[] }> {
  const queries: string[] = [];
  const original = Client.prototype.query as unknown as (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) => unknown;
  const spy = jest.spyOn(Client.prototype, 'query').mockImplementation(function (
    this: InstanceType<typeof Client>,
    ...args: unknown[]
  ) {
    const [config] = args;
    if (typeof config === 'string') queries.push(config);
    else if (config && typeof config === 'object' && 'text' in config) {
      const { text } = config as { text: unknown };
      if (typeof text === 'string') queries.push(text);
    }
    return original.apply(this, args);
  } as unknown as typeof Client.prototype.query);
  try {
    return { result: await run(), queries };
  } finally {
    spy.mockRestore();
  }
}

/**
 * The list procedure hands out the manager shape to exactly the roles the group
 * writes admit. An admin creates, updates and deletes a group, so it has to see
 * and open the same groups an owner does; a billing manager reads them without
 * editing; a plain member keeps the member shape.
 */
describe('organization groups tRPC router', () => {
  let owner: User;
  let admin: User;
  let billingManager: User;
  let member: User;
  let organization: Organization;
  let groupId: string;

  beforeAll(async () => {
    owner = await insertTestUser({
      google_user_email: 'owner-groups@example.com',
      google_user_name: 'Owner Groups User',
      is_admin: false,
    });
    admin = await insertTestUser({
      google_user_email: 'admin-groups@example.com',
      google_user_name: 'Admin Groups User',
      is_admin: false,
    });
    billingManager = await insertTestUser({
      google_user_email: 'billing-groups@example.com',
      google_user_name: 'Billing Groups User',
      is_admin: false,
    });
    member = await insertTestUser({
      google_user_email: 'member-groups@example.com',
      google_user_name: 'Member Groups User',
      is_admin: false,
    });

    organization = await createTestOrganization('Groups Router Org', owner.id, 0, {}, false);
    await addUserToOrganization(organization.id, admin.id, 'admin');
    await addUserToOrganization(organization.id, billingManager.id, 'billing_manager');
    await addUserToOrganization(organization.id, member.id, 'member');

    const [group] = await db
      .insert(organization_groups)
      .values({
        organization_id: organization.id,
        name: 'Design',
        description: 'Designers',
        policies: [],
        created_by_kilo_user_id: owner.id,
      })
      .returning();
    groupId = group.id;
  });

  describe('list', () => {
    it('gives an owner the manager shape with edit', async () => {
      const caller = await createCallerForUser(owner.id);

      const result = await caller.organizations.groups.list({
        organizationId: organization.id,
      });

      expect(result.access).toBe('manager');
      expect(result.canEdit).toBe(true);
      expect(result.groups.map(group => group.id)).toContain(groupId);
    });

    it('gives an admin the manager shape, so it can open a group it may change', async () => {
      const caller = await createCallerForUser(admin.id);

      const result = await caller.organizations.groups.list({
        organizationId: organization.id,
      });

      expect(result.access).toBe('manager');
      expect(result.canEdit).toBe(true);
      expect(result.groups.map(group => group.id)).toContain(groupId);
    });

    it('gives a billing manager the manager shape without edit', async () => {
      const caller = await createCallerForUser(billingManager.id);

      const result = await caller.organizations.groups.list({
        organizationId: organization.id,
      });

      expect(result.access).toBe('manager');
      expect(result.canEdit).toBe(false);
    });

    it('keeps a plain member on the member shape', async () => {
      const caller = await createCallerForUser(member.id);

      const result = await caller.organizations.groups.list({
        organizationId: organization.id,
      });

      expect(result.access).toBe('member');
      expect(result.canEdit).toBe(false);
    });

    it('uses the access resolved by the procedure middleware instead of querying again', async () => {
      const caller = await createCallerForUser(owner.id);

      const { result, queries } = await captureQueries(() =>
        caller.organizations.groups.list({ organizationId: organization.id })
      );

      expect(result.access).toBe('manager');
      const membershipQueries = queries.filter(query => /\borganization_memberships\b/.test(query));
      expect(membershipQueries).toHaveLength(1);
    });
  });

  describe('get', () => {
    it('loads only the requested group with a bounded lookup', async () => {
      const caller = await createCallerForUser(owner.id);

      const { result, queries } = await captureQueries(() =>
        caller.organizations.groups.get({ organizationId: organization.id, groupId })
      );

      expect(result.group.id).toBe(groupId);
      const groupQueries = queries.filter(query =>
        /from\s+"?organization_groups"?(?:\s|$)/i.test(query)
      );
      expect(groupQueries).toHaveLength(1);
      expect(groupQueries[0]).toMatch(/limit/i);
    });

    it('returns NOT_FOUND when the group does not exist', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.groups.get({
          organizationId: organization.id,
          groupId: '00000000-0000-4000-8000-000000000000',
        })
      ).rejects.toMatchObject({ code: 'NOT_FOUND' });
    });

    it('returns the policy revision and reads group, settings, and members in one statement', async () => {
      const caller = await createCallerForUser(owner.id);
      const [settings] = await db
        .select({ policyRevision: organization_group_policy_settings.policy_revision })
        .from(organization_group_policy_settings)
        .where(eq(organization_group_policy_settings.organization_id, organization.id));
      const expectedRevision = settings?.policyRevision ?? 0;

      const { result, queries } = await captureQueries(() =>
        caller.organizations.groups.get({ organizationId: organization.id, groupId })
      );

      expect(result.policyRevision).toBe(expectedRevision);
      expect(result.group).not.toHaveProperty('policyRevision');
      const groupQueries = queries.filter(query =>
        /from\s+"?organization_groups"?(?:\s|$)/i.test(query)
      );
      expect(groupQueries).toHaveLength(1);
      expect(groupQueries[0]).toMatch(/organization_group_policy_settings/i);
      expect(groupQueries[0]).toMatch(/organization_group_memberships/i);
      expect(groupQueries[0]).toMatch(/limit/i);
    });
  });

  describe('admin group access', () => {
    it('lets an admin open and rename a group the list showed it', async () => {
      const caller = await createCallerForUser(admin.id);

      const { group } = await caller.organizations.groups.get({
        organizationId: organization.id,
        groupId,
      });
      expect(group.id).toBe(groupId);

      const { result } = await caller.organizations.groups.updateMetadata({
        organizationId: organization.id,
        groupId,
        name: 'Design renamed',
      });
      expect(result.name).toBe('Design renamed');
    });

    it('accepts expectedPolicyRevision and refuses a stale details save with CONFLICT', async () => {
      const caller = await createCallerForUser(admin.id);
      const before = await caller.organizations.groups.get({
        organizationId: organization.id,
        groupId,
      });
      expect(before.policyRevision).toBeDefined();

      const saved = await caller.organizations.groups.updateDetails({
        organizationId: organization.id,
        groupId,
        name: 'Design details',
        userIds: [admin.id],
        expectedPolicyRevision: before.policyRevision,
      });
      expect(saved.result.name).toBe('Design details');
      expect(saved.result.memberIds).toEqual([admin.id]);

      await expect(
        caller.organizations.groups.updateDetails({
          organizationId: organization.id,
          groupId,
          name: 'Stale rename',
          userIds: [],
          expectedPolicyRevision: before.policyRevision,
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      const after = await caller.organizations.groups.get({
        organizationId: organization.id,
        groupId,
      });
      expect(after.group.name).toBe('Design details');
      expect(after.group.memberIds).toEqual([admin.id]);
      expect(after.policyRevision).toBe((before.policyRevision ?? 0) + 1);
    });

    it('still accepts updateDetails without expectedPolicyRevision', async () => {
      const caller = await createCallerForUser(admin.id);

      const { result } = await caller.organizations.groups.updateDetails({
        organizationId: organization.id,
        groupId,
        name: 'Design compatible',
        userIds: [],
      });

      expect(result.name).toBe('Design compatible');
    });

    // A name of zero-width spaces draws nothing, so the procedure refuses it as
    // a bad request rather than storing a group the list cannot name.
    it('refuses a create whose name draws nothing', async () => {
      const caller = await createCallerForUser(owner.id);

      await expect(
        caller.organizations.groups.create({
          organizationId: organization.id,
          name: '\u200B\u200B',
          policies: [],
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    });
  });
});
