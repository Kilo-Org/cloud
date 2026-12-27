import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import {
  kilocode_users,
  organization_memberships,
  organizations,
  type Organization,
  type User,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';

import { db } from '@kilocode/web-shared/lib/drizzle';
import { createOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';

import type * as GenerateOrgDataModule from '@/scripts/usage/generate-org-data';

type GenerateStats = { recordCount: number; totalCostMicrodollars: number };

const mockCliConfirm = jest.fn<(message: string) => Promise<boolean>>();
const mockDeleteOrgUsageFor = jest.fn<(organizationId: string) => Promise<{ deleted: number }>>();
const mockEnsureLookupsSeeded = jest.fn<() => Promise<unknown>>();
const mockGenerateAndInsertMockUsage =
  jest.fn<
    (
      scope: { kiloUserIds: string[]; organizationId: string },
      lookups: unknown
    ) => Promise<GenerateStats>
  >();

jest.mock('@/scripts/lib/cli-confirm', () => ({
  cliConfirm: (message: string) => mockCliConfirm(message),
}));
jest.mock('@/scripts/usage/lib/generate-mock-usage', () => ({
  deleteOrgUsageFor: (organizationId: string) => mockDeleteOrgUsageFor(organizationId),
  ensureLookupsSeeded: () => mockEnsureLookupsSeeded(),
  generateAndInsertMockUsage: (
    scope: { kiloUserIds: string[]; organizationId: string },
    lookups: unknown
  ) => mockGenerateAndInsertMockUsage(scope, lookups),
}));

describe('generate-org-data fixtures', () => {
  let owner: User;
  let parent: Organization;
  let childIds: string[] = [];
  const mockUserIds: string[] = [];
  let ensureMockOrganizationMembers: typeof GenerateOrgDataModule.ensureMockOrganizationMembers;
  let ensureMockSubOrganizations: typeof GenerateOrgDataModule.ensureMockSubOrganizations;
  let run: typeof GenerateOrgDataModule.run;

  beforeAll(async () => {
    ({ ensureMockOrganizationMembers, ensureMockSubOrganizations, run } =
      await import('@/scripts/usage/generate-org-data'));
    owner = await insertTestUser({
      google_user_email: `generate-org-data-${crypto.randomUUID()}@example.com`,
    });
    parent = await createOrganization('Usage fixture parent', owner.id);
  });

  afterAll(async () => {
    const organizationIds = [parent.id, ...childIds];
    await db
      .delete(organization_memberships)
      .where(inArray(organization_memberships.organization_id, organizationIds));
    if (childIds.length > 0) {
      await db.delete(organizations).where(inArray(organizations.id, childIds));
    }
    await db.delete(organizations).where(eq(organizations.id, parent.id));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [owner.id, ...mockUserIds]));
  });

  it('reuses deterministic sub-organizations and users across runs', async () => {
    const firstChildren = await ensureMockSubOrganizations(parent);
    const secondChildren = await ensureMockSubOrganizations(parent);
    childIds = firstChildren.map(child => child.id);

    expect(secondChildren.map(child => child.id)).toEqual(childIds);
    expect(new Set(childIds).size).toBe(3);

    for (const child of firstChildren) {
      const firstMembers = await ensureMockOrganizationMembers(child.id, 8, true);
      const secondMembers = await ensureMockOrganizationMembers(child.id, 8, true);
      const firstUserIds = firstMembers.members.map(member => member.userId);
      mockUserIds.push(...firstUserIds);

      expect(firstMembers.created).toHaveLength(8);
      expect(secondMembers.created).toHaveLength(0);
      expect(secondMembers.members.map(member => member.userId)).toEqual(firstUserIds);

      const roles = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(eq(organization_memberships.organization_id, child.id));
      expect(roles.filter(row => row.role === 'owner')).toHaveLength(1);
      expect(roles.filter(row => row.role === 'billing_manager')).toHaveLength(1);
      expect(roles.filter(row => row.role === 'member')).toHaveLength(6);
    }

    const directChildren = await db
      .select({ id: organizations.id })
      .from(organizations)
      .where(eq(organizations.parent_organization_id, parent.id));
    expect(directChildren).toHaveLength(3);
  });

  it('aborts --reset without deleting or generating usage when confirmation is declined', async () => {
    mockCliConfirm.mockResolvedValue(false);

    try {
      await run(parent.id, '--reset');

      const directChildren = await db
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.parent_organization_id, parent.id));
      childIds = directChildren.map(child => child.id);

      expect(mockCliConfirm).toHaveBeenCalledTimes(1);
      expect(mockCliConfirm).toHaveBeenCalledWith(expect.stringContaining('--reset will DELETE'));
      expect(mockDeleteOrgUsageFor).not.toHaveBeenCalled();
      expect(mockEnsureLookupsSeeded).not.toHaveBeenCalled();
      expect(mockGenerateAndInsertMockUsage).not.toHaveBeenCalled();
    } finally {
      mockCliConfirm.mockReset();
      mockDeleteOrgUsageFor.mockReset();
      mockEnsureLookupsSeeded.mockReset();
      mockGenerateAndInsertMockUsage.mockReset();
    }
  });
});
