import { randomUUID } from 'node:crypto';
import { kilocode_users, organization_service_accounts } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  createOrganizationServiceAccount,
  isServiceAccountUserId,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  ServiceAccountConflictError,
  serviceAccountEmail,
  serviceAccountUserId,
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

describe('createOrganizationServiceAccount idempotency', () => {
  it('reconciles an identical retry at the quota boundary without creating a second account', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Service account idempotency', owner.id, 0);
    const idempotencyKey = randomUUID();
    const input = {
      organizationId: org.id,
      name: 'Agency Bot',
      createdByUserId: owner.id,
      idempotencyKey,
      maxAccountsPerOrg: 1,
    };

    const first = await createOrganizationServiceAccount(input);
    const retried = await createOrganizationServiceAccount(input);

    expect(first.id).toBe(idempotencyKey);
    expect(first.kilo_user_id).toBe(serviceAccountUserId(idempotencyKey));
    expect(retried).toMatchObject({
      id: first.id,
      organization_id: first.organization_id,
      kilo_user_id: first.kilo_user_id,
      name: first.name,
      status: 'active',
      deleted_at: null,
    });
    const rows = await db
      .select()
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, org.id));
    expect(rows).toHaveLength(1);
  });

  it('rejects an idempotency key reused for a different Service Account', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Service account conflict', owner.id, 0);
    const idempotencyKey = randomUUID();
    await createOrganizationServiceAccount({
      organizationId: org.id,
      name: 'First Bot',
      createdByUserId: owner.id,
      idempotencyKey,
      maxAccountsPerOrg: 1,
    });

    await expect(
      createOrganizationServiceAccount({
        organizationId: org.id,
        name: 'Second Bot',
        createdByUserId: owner.id,
        idempotencyKey,
        maxAccountsPerOrg: 1,
      })
    ).rejects.toBeInstanceOf(ServiceAccountConflictError);

    const rows = await db
      .select({ name: organization_service_accounts.name })
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.organization_id, org.id));
    expect(rows).toEqual([{ name: 'First Bot' }]);
  });

  it('canonicalizes an uppercase idempotency key before deriving the Service Account user id', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Service account key case', owner.id, 0);
    const canonicalKey = randomUUID();

    const account = await createOrganizationServiceAccount({
      organizationId: org.id,
      name: 'Case Bot',
      createdByUserId: owner.id,
      idempotencyKey: canonicalKey.toUpperCase(),
    });

    expect(account.id).toBe(canonicalKey);
    expect(account.kilo_user_id).toBe(serviceAccountUserId(canonicalKey));
    expect(isServiceAccountUserId(account.kilo_user_id)).toBe(true);
    const [user] = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, account.kilo_user_id));
    expect(user?.id).toBe(`bot-sa-${canonicalKey}`);

    const retried = await createOrganizationServiceAccount({
      organizationId: org.id,
      name: 'Case Bot',
      createdByUserId: owner.id,
      idempotencyKey: canonicalKey,
      maxAccountsPerOrg: 1,
    });
    expect(retried.id).toBe(account.id);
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
