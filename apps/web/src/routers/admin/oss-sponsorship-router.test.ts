import { randomUUID } from 'node:crypto';
import { createSessionCallerForUser } from '@/routers/test-utils';
import { credit_transactions, organization_invitations, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray } from 'drizzle-orm';

jest.mock('@kilocode/web-shared/lib/email', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/email'),
  sendOssInviteNewUserEmail: jest.fn(),
}));

const repoName = `oss-${randomUUID()}`;
const csvRow = {
  githubUrl: `https://github.com/example/${repoName}`,
  email: `${repoName}@example.com`,
  creditsDollars: 100,
  tier: 2 as const,
};

async function createStaffCaller(canManageCredits: boolean) {
  const staff = await insertTestUser({ is_admin: true, can_manage_credits: canManageCredits });
  return (await createSessionCallerForUser(staff.id)).admin.ossSponsorship;
}

function existingOrgInput(organizationId: string) {
  return { organizationId, tier: 2 as const, monthlyTopUpDollars: 100, addInitialGrant: true };
}

describe('OSS sponsorship router', () => {
  it('denies both enrollment mutations to staff without credit management access', async () => {
    const caller = await createStaffCaller(false);

    await expect(caller.processOssCsv([csvRow])).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(caller.addExistingOrgToOss(existingOrgInput(randomUUID()))).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('rejects amounts above $10,000 before attempting either enrollment', async () => {
    const caller = await createStaffCaller(true);

    await expect(
      caller.processOssCsv([{ ...csvRow, creditsDollars: 10_001 }])
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    await expect(
      caller.addExistingOrgToOss({ ...existingOrgInput(randomUUID()), monthlyTopUpDollars: 10_001 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('enrolls and grants credits through both mutations for a credit manager', async () => {
    const caller = await createStaffCaller(true);
    const owner = await insertTestUser();
    const existingOrg = await createTestOrganization('Existing OSS candidate', owner.id, 0);

    try {
      const [imported] = await caller.processOssCsv([csvRow]);
      expect(imported).toMatchObject({ success: true, orgId: expect.any(String) });
      if (!imported.orgId) throw new Error(imported.error);
      await expect(
        caller.addExistingOrgToOss(existingOrgInput(existingOrg.id))
      ).resolves.toMatchObject({ success: true, organizationId: existingOrg.id });

      const organizationIds = [imported.orgId, existingOrg.id];
      const grants = await db
        .select()
        .from(credit_transactions)
        .where(inArray(credit_transactions.organization_id, organizationIds));
      expect(grants).toHaveLength(2);
      for (const organizationId of organizationIds) {
        expect(grants).toContainEqual(
          expect.objectContaining({
            organization_id: organizationId,
            credit_category: 'oss-sponsorship',
            amount_microdollars: 100_000_000,
          })
        );
      }
    } finally {
      const importedOrgs = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.name, repoName));
      const organizationIds = [existingOrg.id, ...importedOrgs.map(org => org.id)];
      await db
        .delete(credit_transactions)
        .where(inArray(credit_transactions.organization_id, organizationIds));
      await db
        .delete(organization_invitations)
        .where(inArray(organization_invitations.organization_id, organizationIds));
      await db.delete(organizations).where(inArray(organizations.id, organizationIds));
    }
  });
});
