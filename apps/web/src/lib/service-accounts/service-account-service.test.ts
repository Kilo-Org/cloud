import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  organizations,
  uts_account_import_outbox,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { markOrganizationAsDeleted } from '@kilocode/web-shared/lib/organizations/organizations';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq } from 'drizzle-orm';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  isServiceAccountUserId,
  SERVICE_ACCOUNT_DELETED_REASON,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  serviceAccountEmail,
  serviceAccountUserId,
  setOrganizationServiceAccountStatus,
  updateOrganizationServiceAccount,
} from './service-account-service';

it('creates a service account with both email fields populated before backfill', async () => {
  const owner = await insertTestUser();
  const org = await createTestOrganization('Service accounts', owner.id, 0);
  const account = await createOrganizationServiceAccount({
    organizationId: org.id,
    name: 'Test service account',
    createdByUserId: owner.id,
  });

  const [user] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.kilo_user_id));
  expect(user).toMatchObject({
    normalized_email: serviceAccountEmail(account.id),
    email_domain: SERVICE_ACCOUNT_EMAIL_DOMAIN,
  });
});

it('keeps the backing user display name projected from the canonical service account name', async () => {
  const owner = await insertTestUser();
  const org = await createTestOrganization('SA display names', owner.id, 0);
  const account = await createOrganizationServiceAccount({
    organizationId: org.id,
    name: 'Initial name',
    createdByUserId: owner.id,
  });

  const [createdUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.kilo_user_id));
  expect(createdUser?.google_user_name).toBe('Initial name');

  const updated = await updateOrganizationServiceAccount({
    organizationId: org.id,
    serviceAccountId: account.id,
    name: 'Renamed account',
  });
  expect(updated.name).toBe('Renamed account');

  const [storedAccount] = await db
    .select()
    .from(organization_service_accounts)
    .where(eq(organization_service_accounts.id, account.id));
  const [storedUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.kilo_user_id));
  expect(storedAccount?.name).toBe('Renamed account');
  expect(storedUser?.google_user_name).toBe(storedAccount?.name);
});

it('tears down service accounts when the organization is soft-deleted', async () => {
  const prevHold = process.env.UTS_WEB_AUTHORITY_HOLD;
  process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
  const owner = await insertTestUser();
  const org = await createTestOrganization('SA org soft-delete', owner.id, 0);
  const account = await createOrganizationServiceAccount({
    organizationId: org.id,
    name: 'Org delete SA',
    createdByUserId: owner.id,
  });
  const [beforeUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.kilo_user_id));
  try {
    const affectedUserIds = await markOrganizationAsDeleted(org.id);
    expect(affectedUserIds).toEqual(expect.arrayContaining([owner.id, account.kilo_user_id]));

    const [storedAccount] = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.id, account.id));
    expect(storedAccount?.status).toBe('suspended');
    expect(storedAccount?.deleted_at).not.toBeNull();

    const [storedUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, account.kilo_user_id));
    expect(storedUser?.blocked_at).not.toBeNull();
    expect(storedUser?.blocked_reason).toBe(SERVICE_ACCOUNT_DELETED_REASON);
    expect(storedUser?.api_token_pepper).not.toBe(beforeUser?.api_token_pepper);

    const serviceAccountMemberships = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, org.id),
          eq(organization_memberships.kilo_user_id, account.kilo_user_id)
        )
      );
    expect(serviceAccountMemberships).toEqual([]);

    const ownerMemberships = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, org.id),
          eq(organization_memberships.kilo_user_id, owner.id)
        )
      );
    expect(ownerMemberships).toHaveLength(1);
    const [ownerUser] = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, owner.id));
    expect(ownerUser?.blocked_at).toBeNull();

    const events = await db
      .select()
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
    expect(events).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: 'revoke',
          body: expect.objectContaining({ reason: 'access_block' }),
        }),
        expect.objectContaining({
          kind: 'membership-removed',
          body: expect.objectContaining({ org_id: org.id, change: 'removed' }),
        }),
      ])
    );

    const [storedOrg] = await db.select().from(organizations).where(eq(organizations.id, org.id));
    expect(storedOrg?.deleted_at).not.toBeNull();
  } finally {
    if (prevHold === undefined) delete process.env.UTS_WEB_AUTHORITY_HOLD;
    else process.env.UTS_WEB_AUTHORITY_HOLD = prevHold;
    await db
      .delete(uts_account_import_outbox)
      .where(eq(uts_account_import_outbox.user_id, account.kilo_user_id));
    await db
      .delete(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
    await db
      .delete(uts_web_authority_versions)
      .where(eq(uts_web_authority_versions.subject, account.kilo_user_id));
  }
});

describe('service-account-service identity helpers', () => {
  const sampleId = '0196e3a2-7b40-7c1a-9f11-4c28f091f2a1';

  it('formats service account user ids and synthetic emails with distinct prefixes', () => {
    const userId = serviceAccountUserId(sampleId);
    expect(userId).toBe(`${SERVICE_ACCOUNT_USER_ID_PREFIX}${sampleId}`);
    expect(isServiceAccountUserId(userId)).toBe(true);
    expect(serviceAccountEmail(sampleId)).toBe(`sa-${sampleId}@${SERVICE_ACCOUNT_EMAIL_DOMAIN}`);
  });

  it('distinguishes service accounts from Kilo special platform and product bots', () => {
    expect(isServiceAccountUserId('bot-internal-ci-kilo-bench-eval')).toBe(false);
    expect(isServiceAccountUserId('bot-code-review-0196e3a2-7b40-7c1a-9f11-4c28f091f2a1')).toBe(
      false
    );
    expect(isServiceAccountUserId('bot-security-scan-0196e3a2-7b40-7c1a-9f11-4c28f091f2a1')).toBe(
      false
    );
    expect(isServiceAccountUserId('oauth/google-12345')).toBe(false);
  });

  it('enqueues revoke and membership-removed authority events on deletion without copy markers, and enqueues nothing on suspension', async () => {
    const prevHold = process.env.UTS_WEB_AUTHORITY_HOLD;
    process.env.UTS_WEB_AUTHORITY_HOLD = 'on';
    const owner = await insertTestUser();
    const org = await createTestOrganization('SA lifecycle', owner.id, 0);
    const account = await createOrganizationServiceAccount({
      organizationId: org.id,
      name: 'Lifecycle SA',
      createdByUserId: owner.id,
    });
    try {
      await setOrganizationServiceAccountStatus({
        organizationId: org.id,
        serviceAccountId: account.id,
        status: 'suspended',
      });
      expect(
        await db
          .select()
          .from(uts_web_authority_outbox)
          .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id))
      ).toEqual([]);

      await deleteOrganizationServiceAccount({
        organizationId: org.id,
        serviceAccountId: account.id,
      });
      const events = await db
        .select()
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
      expect(events).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            kind: 'revoke',
            body: expect.objectContaining({ reason: 'access_block' }),
          }),
          expect.objectContaining({
            kind: 'membership-removed',
            body: expect.objectContaining({ org_id: org.id, change: 'removed' }),
          }),
        ])
      );
      expect(
        await db
          .select()
          .from(uts_account_import_outbox)
          .where(eq(uts_account_import_outbox.user_id, account.kilo_user_id))
      ).toEqual([]);
    } finally {
      if (prevHold === undefined) delete process.env.UTS_WEB_AUTHORITY_HOLD;
      else process.env.UTS_WEB_AUTHORITY_HOLD = prevHold;
      await db
        .delete(uts_account_import_outbox)
        .where(eq(uts_account_import_outbox.user_id, account.kilo_user_id));
      await db
        .delete(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
      await db
        .delete(uts_web_authority_versions)
        .where(eq(uts_web_authority_versions.subject, account.kilo_user_id));
    }
  });
});
