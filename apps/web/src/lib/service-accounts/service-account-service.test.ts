import { randomUUID } from 'node:crypto';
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
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq } from 'drizzle-orm';
import { markOrganizationAsDeleted } from '@kilocode/web-shared/lib/organizations/organizations';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  isServiceAccountUserId,
  listOrganizationServiceAccounts,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  serviceAccountEmail,
  serviceAccountUserId,
  ServiceAccountLimitReachedError,
  ServiceAccountNotFoundError,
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

it('keeps the service account name and backing user display name synchronized on create and update', async () => {
  const owner = await insertTestUser();
  const org = await createTestOrganization('Service account names', owner.id, 0);
  const created = await createOrganizationServiceAccount({
    organizationId: org.id,
    name: 'Initial Name',
    createdByUserId: owner.id,
  });

  const [createdUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, created.kilo_user_id));
  expect(createdUser?.google_user_name).toBe('Initial Name');

  const updated = await updateOrganizationServiceAccount({
    organizationId: org.id,
    serviceAccountId: created.id,
    name: '  Renamed Name  ',
  });
  const [updatedUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, created.kilo_user_id));

  expect(updated.name).toBe('Renamed Name');
  expect(updatedUser?.google_user_name).toBe('Renamed Name');
});

it('tears down live service accounts and rejects later operations after organization soft-delete', async () => {
  const owner = await insertTestUser();
  const org = await createTestOrganization('Service account org delete', owner.id, 0);
  const account = await createOrganizationServiceAccount({
    organizationId: org.id,
    name: 'Org Delete Bot',
    createdByUserId: owner.id,
  });
  const [beforeUser] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.kilo_user_id));

  await markOrganizationAsDeleted(org.id);

  const [accountRow] = await db
    .select()
    .from(organization_service_accounts)
    .where(eq(organization_service_accounts.id, account.id));
  expect(accountRow?.deleted_at).not.toBeNull();
  expect(accountRow?.status).toBe('suspended');

  const [user] = await db
    .select()
    .from(kilocode_users)
    .where(eq(kilocode_users.id, account.kilo_user_id));
  expect(user?.api_token_pepper).not.toBe(beforeUser?.api_token_pepper);
  expect(user?.blocked_at).not.toBeNull();
  expect(user?.blocked_reason).toBe('service-account-deleted');

  const memberships = await db
    .select()
    .from(organization_memberships)
    .where(
      and(
        eq(organization_memberships.organization_id, org.id),
        eq(organization_memberships.kilo_user_id, account.kilo_user_id)
      )
    );
  expect(memberships).toEqual([]);

  await expect(listOrganizationServiceAccounts(org.id)).resolves.toEqual([]);
  await expect(
    updateOrganizationServiceAccount({
      organizationId: org.id,
      serviceAccountId: account.id,
      name: 'After Delete',
    })
  ).rejects.toBeInstanceOf(ServiceAccountNotFoundError);
  await expect(
    setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'active',
    })
  ).rejects.toBeInstanceOf(ServiceAccountNotFoundError);
  await expect(
    deleteOrganizationServiceAccount({
      organizationId: org.id,
      serviceAccountId: account.id,
    })
  ).rejects.toBeInstanceOf(ServiceAccountNotFoundError);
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

it('does not list or mutate service accounts for an organization soft-deleted outside teardown', async () => {
  const owner = await insertTestUser();
  const org = await createTestOrganization('Service account deleted org', owner.id, 0);
  const account = await createOrganizationServiceAccount({
    organizationId: org.id,
    name: 'Live Org Bot',
    createdByUserId: owner.id,
  });
  await db
    .update(organizations)
    .set({ deleted_at: new Date().toISOString() })
    .where(eq(organizations.id, org.id));

  await expect(listOrganizationServiceAccounts(org.id)).resolves.toEqual([]);
  await expect(
    updateOrganizationServiceAccount({
      organizationId: org.id,
      serviceAccountId: account.id,
      name: 'Renamed',
    })
  ).rejects.toBeInstanceOf(ServiceAccountNotFoundError);
  await expect(
    setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'suspended',
    })
  ).rejects.toBeInstanceOf(ServiceAccountNotFoundError);
});

describe('service-account creation idempotency', () => {
  it('replays the deterministic account before enforcing quota and scopes keys to the organization', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('SA idempotency', owner.id, 0);
    const otherOrg = await createTestOrganization('SA idempotency other', owner.id, 0);
    const idempotencyKey = `sa-create.v1.${randomUUID()}`;
    const input = {
      organizationId: org.id,
      name: 'Retry Bot',
      createdByUserId: owner.id,
      maxAccountsPerOrg: 1,
      idempotencyKey,
    };

    const concurrent = await Promise.all([
      createOrganizationServiceAccount(input),
      createOrganizationServiceAccount(input),
      createOrganizationServiceAccount(input),
    ]);
    const first = concurrent[0]!;
    expect(concurrent.map(account => account.id)).toEqual([first.id, first.id, first.id]);
    expect(first.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );

    const replayed = await createOrganizationServiceAccount({
      ...input,
      organizationId: org.id.toUpperCase(),
    });
    expect(replayed.id).toBe(first.id);
    expect(
      await db
        .select()
        .from(organization_service_accounts)
        .where(eq(organization_service_accounts.organization_id, org.id))
    ).toHaveLength(1);

    const other = await createOrganizationServiceAccount({
      ...input,
      organizationId: otherOrg.id,
    });
    expect(other.id).not.toBe(first.id);

    await expect(
      createOrganizationServiceAccount({
        ...input,
        idempotencyKey: `sa-create.v1.${randomUUID()}`,
      })
    ).rejects.toBeInstanceOf(ServiceAccountLimitReachedError);
    expect(
      await db
        .select()
        .from(organization_service_accounts)
        .where(eq(organization_service_accounts.organization_id, org.id))
    ).toHaveLength(1);
  });

  it('refuses to resurrect a soft-deleted account for a replayed key', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('SA deleted replay', owner.id, 0);
    const idempotencyKey = `sa-create.v1.${randomUUID()}`;
    const input = {
      organizationId: org.id,
      name: 'Deleted Bot',
      createdByUserId: owner.id,
      idempotencyKey,
    };
    const created = await createOrganizationServiceAccount(input);

    await db
      .update(organization_service_accounts)
      .set({ deleted_at: new Date().toISOString(), status: 'suspended' })
      .where(eq(organization_service_accounts.id, created.id));

    await expect(createOrganizationServiceAccount(input)).rejects.toBeInstanceOf(
      ServiceAccountNotFoundError
    );
    const rows = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, org.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.deleted_at).not.toBeNull();
  });

  it('refuses to replay a suspended account for a replayed key', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('SA suspended replay', owner.id, 0);
    const idempotencyKey = `sa-create.v1.${randomUUID()}`;
    const input = {
      organizationId: org.id,
      name: 'Suspended Bot',
      createdByUserId: owner.id,
      idempotencyKey,
    };
    const created = await createOrganizationServiceAccount(input);

    await db
      .update(organization_service_accounts)
      .set({ status: 'suspended' })
      .where(eq(organization_service_accounts.id, created.id));

    await expect(createOrganizationServiceAccount(input)).rejects.toBeInstanceOf(
      ServiceAccountNotFoundError
    );
    const rows = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, org.id));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe('suspended');
  });
});
