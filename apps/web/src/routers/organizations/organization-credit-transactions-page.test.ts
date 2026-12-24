import { db } from '@kilocode/web-shared/lib/drizzle';
import { organizations, type Organization, type User } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  addUserToOrganization,
  createOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
import { createCallerForUser } from '@/routers/test-utils';

describe('organizations.creditTransactionsPage authorization', () => {
  let ownerUser: User;
  let adminUser: User;
  let billingManagerUser: User;
  let memberUser: User;
  let organization: Organization;

  beforeAll(async () => {
    [ownerUser, adminUser, billingManagerUser, memberUser] = await Promise.all([
      insertTestUser(),
      insertTestUser(),
      insertTestUser(),
      insertTestUser(),
    ]);
    organization = await createOrganization('Credit page auth', ownerUser.id);
    await addUserToOrganization(organization.id, adminUser.id, 'admin');
    await addUserToOrganization(organization.id, billingManagerUser.id, 'billing_manager');
    await addUserToOrganization(organization.id, memberUser.id, 'member');
  });

  afterAll(async () => {
    await db.delete(organizations).where(eq(organizations.id, organization.id));
  });

  it('rejects a non-billing member', async () => {
    const caller = await createCallerForUser(memberUser.id);

    await expect(
      caller.organizations.creditTransactionsPage({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it.each(['owner', 'admin', 'billing_manager'] as const)(
    'lets a %s read the credit ledger page',
    async role => {
      const user = {
        owner: ownerUser,
        admin: adminUser,
        billing_manager: billingManagerUser,
      }[role];
      const caller = await createCallerForUser(user.id);

      await expect(
        caller.organizations.creditTransactionsPage({ organizationId: organization.id })
      ).resolves.toMatchObject({ entries: [], hasMore: false, nextCursor: null });
    }
  );
});
