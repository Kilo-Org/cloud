import { afterEach, describe, expect, test } from '@jest/globals';
import { eq } from 'drizzle-orm';
import { support_access_grants } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { createCallerForUser, createSessionCallerForUser } from '@/routers/test-utils';
import { insertUsageHourly, recordUsageHours } from '@/tests/helpers/usage-hourly.helper';

function enableSupportAccess(enabled: boolean) {
  if (enabled) process.env.SUPPORT_ACCESS_ENABLED = 'true';
  else delete process.env.SUPPORT_ACCESS_ENABLED;
}

afterEach(async () => {
  enableSupportAccess(false);
  // eslint-disable-next-line drizzle/enforce-delete-with-where
  await db.delete(support_access_grants);
});

async function adminWithGrant(
  actionClass: 'support_read' | 'support_write' = 'support_read',
  accountState: { blocked_at?: string | null } = {}
) {
  const owner = await insertTestUser({ is_admin: false });
  const organization = await createTestOrganization(
    `support-callsite-${crypto.randomUUID()}`,
    owner.id,
    0
  );
  const admin = await insertTestUser({
    is_admin: true,
    ...accountState,
  });
  const now = new Date();
  await db.insert(support_access_grants).values({
    actor_kilo_user_id: admin.id,
    organization_id: organization.id,
    action_class: actionClass,
    status: 'active',
    reason: 'investigating a customer report',
    requested_duration_seconds: 1800,
    issued_at: now.toISOString(),
    expires_at: new Date(now.getTime() + 30 * 60 * 1000).toISOString(),
  });
  return { admin, organization, owner };
}

describe('allowlisted support read call sites', () => {
  test('reads the granted organization’s usage and user labels, and checks the grant on every query', async () => {
    enableSupportAccess(true);
    const { admin, organization, owner } = await adminWithGrant();
    const other = await createTestOrganization('Unrelated', owner.id, 0);
    const { usageAnalytics } = await createSessionCallerForUser(admin.id);
    const input = {
      organizationId: organization.id,
      viewAs: 'org-wide' as const,
      startDate: '2026-11-10T10:00:00.000Z',
      endDate: '2026-11-10T11:00:00.000Z',
      granularity: 'hour' as const,
    };
    await recordUsageHours(input.startDate, input.endDate);
    await insertUsageHourly({
      hour: input.startDate,
      organizationNumericId: organization.organization_numeric_id,
      userNumericId: owner.user_numeric_id,
      requestCount: 3,
    });
    await expect(
      usageAnalytics.getCoverage({ organizationId: organization.id })
    ).resolves.toBeDefined();
    await expect(usageAnalytics.getSummary(input)).resolves.toMatchObject({ requestCount: 3 });
    await expect(usageAnalytics.getTable({ ...input, groupBy: ['user'] })).resolves.toMatchObject({
      rows: [{ dimensions: { user: owner.id }, requestCount: 3 }],
    });
    await expect(
      usageAnalytics.getBreakdown({ ...input, metric: 'requests', dimension: 'user' })
    ).resolves.toMatchObject({ breakdown: [{ key: owner.id, value: 3 }] });
    await expect(
      usageAnalytics.getTimeseries({ ...input, metric: 'requests' })
    ).resolves.toBeDefined();
    await expect(usageAnalytics.getBenchmarkCharges(input)).resolves.toBeDefined();
    const labels = { organizationIds: [organization.id], userIds: [owner.id, admin.id] };
    await expect(usageAnalytics.resolveOrgUsers(labels)).resolves.toMatchObject({
      users: [{ id: owner.id }],
    });

    await expect(
      usageAnalytics.getScopeOrganizations({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      usageAnalytics.getSummary({ ...input, organizationId: other.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      usageAnalytics.resolveOrgUsers({ ...labels, organizationIds: [organization.id, other.id] })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    await expect(
      usageAnalytics.getSummary({
        ...input,
        organizationId: undefined,
        organizationIds: [organization.id, other.id],
      })
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });

    await db
      .update(support_access_grants)
      .set({ status: 'revoked' })
      .where(eq(support_access_grants.actor_kilo_user_id, admin.id));
    for (const read of [
      () => usageAnalytics.getCoverage({ organizationId: organization.id }),
      () => usageAnalytics.getSummary(input),
      () => usageAnalytics.getTimeseries({ ...input, metric: 'requests' }),
      () => usageAnalytics.getBreakdown({ ...input, metric: 'requests', dimension: 'user' }),
      () => usageAnalytics.getTable({ ...input, groupBy: ['user'] }),
      () => usageAnalytics.getBenchmarkCharges(input),
      () => usageAnalytics.resolveOrgUsers(labels),
    ]) {
      await expect(read()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });

  test('usageStats admits an allowlisted support read when on', async () => {
    enableSupportAccess(true);
    const { admin, organization } = await adminWithGrant();
    const caller = await createSessionCallerForUser(admin.id);

    const result = await caller.organizations.usageStats({ organizationId: organization.id });

    expect(result).toMatchObject({ totalRequestCount: expect.anything() });
  });

  test('a non-allowlisted organization read still denies support when on', async () => {
    enableSupportAccess(true);
    const { admin, organization } = await adminWithGrant();
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('off leaves the same non-allowlisted read available to an admin', async () => {
    enableSupportAccess(false);
    const { admin, organization } = await adminWithGrant();
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.organizations.bitbucket.getStatus({ organizationId: organization.id })
    ).resolves.toBeDefined();
  });

  test('a support read admits only an available admin account', async () => {
    enableSupportAccess(true);
    const { admin, organization } = await adminWithGrant('support_read', {
      blocked_at: new Date().toISOString(),
    });
    const caller = await createSessionCallerForUser(admin.id);

    await expect(
      caller.organizations.usageStats({ organizationId: organization.id })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  test('a bearer staff credential never reaches the support or legacy staff branch', async () => {
    for (const enabled of [true, false]) {
      enableSupportAccess(enabled);
      const { admin, organization } = await adminWithGrant();
      const caller = await createCallerForUser(admin.id);

      await expect(
        caller.organizations.usageStats({ organizationId: organization.id })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        cause: expect.objectContaining({ code: 'BEARER_NOT_ALLOWED' }),
      });
    }
  });
});
