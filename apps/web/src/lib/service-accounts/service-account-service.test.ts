import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
} from '@kilocode/db/schema';
import { deriveOrganizationServiceAccountId } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq } from 'drizzle-orm';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  isServiceAccountUserId,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  ServiceAccountIdempotencyConflictError,
  serviceAccountEmail,
  serviceAccountUserId,
  setOrganizationServiceAccountStatus,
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

describe('service-account-service idempotency', () => {
  it('replays one account for the same organization and key without consuming quota', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Idempotent service accounts', owner.id, 0);
    const input = {
      organizationId: org.id,
      name: 'Seed Automation Bot',
      createdByUserId: owner.id,
      idempotencyKey: 'seed-service-account-1',
      maxAccountsPerOrg: 1,
    };

    const first = await createOrganizationServiceAccount(input);
    const replay = await createOrganizationServiceAccount(input);

    expect(replay.id).toBe(first.id);
    expect(first.id).toBe(deriveOrganizationServiceAccountId(org.id, 'seed-service-account-1'));
    const accounts = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, org.id));
    expect(accounts).toHaveLength(1);
    const users = await db
      .select()
      .from(kilocode_users)
      .where(eq(kilocode_users.id, first.kilo_user_id));
    expect(users).toHaveLength(1);
    const memberships = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, org.id),
          eq(organization_memberships.kilo_user_id, first.kilo_user_id)
        )
      );
    expect(memberships).toHaveLength(1);
  });

  it('fails closed on a different payload or inactive account for the same key', async () => {
    const owner = await insertTestUser();
    const other = await insertTestUser();
    const org = await createTestOrganization('Conflicting keys', owner.id, 0);
    const input = {
      organizationId: org.id,
      name: 'Seed Automation Bot',
      createdByUserId: owner.id,
      idempotencyKey: 'seed-service-account-conflict',
    };
    const created = await createOrganizationServiceAccount(input);

    await expect(
      createOrganizationServiceAccount({ ...input, name: 'Different Bot' })
    ).rejects.toBeInstanceOf(ServiceAccountIdempotencyConflictError);
    await expect(
      createOrganizationServiceAccount({ ...input, createdByUserId: other.id })
    ).rejects.toBeInstanceOf(ServiceAccountIdempotencyConflictError);

    await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: created.id,
      status: 'suspended',
    });
    await expect(createOrganizationServiceAccount(input)).rejects.toBeInstanceOf(
      ServiceAccountIdempotencyConflictError
    );

    await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: created.id,
      status: 'active',
    });
    await deleteOrganizationServiceAccount({
      organizationId: org.id,
      serviceAccountId: created.id,
    });
    await expect(createOrganizationServiceAccount(input)).rejects.toBeInstanceOf(
      ServiceAccountIdempotencyConflictError
    );
  });

  it('rejects a malformed idempotency key before opening a transaction', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Invalid keys', owner.id, 0);
    await expect(
      createOrganizationServiceAccount({
        organizationId: org.id,
        name: 'Seed Automation Bot',
        createdByUserId: owner.id,
        idempotencyKey: 'bad key',
      })
    ).rejects.toBeInstanceOf(ServiceAccountIdempotencyConflictError);
  });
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
});
