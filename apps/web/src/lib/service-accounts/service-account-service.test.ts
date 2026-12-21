import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  isServiceAccountUserId,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
  serviceAccountEmail,
  serviceAccountUserId,
} from '@kilocode/uts-contracts';
import { createOrganizationServiceAccount } from './service-account-service';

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

describe('service-account-service identity helpers', () => {
  const sampleId = '0196e3a2-7b40-7c1a-9f11-4c28f091f2a1';

  it('formats service account user ids and synthetic emails with distinct prefixes', () => {
    const userId = serviceAccountUserId(sampleId);
    expect(userId).toBe(`${SERVICE_ACCOUNT_USER_ID_PREFIX}${sampleId}`);
    expect(isServiceAccountUserId(userId)).toBe(true);
    expect(isServiceAccountUserId('bot-sa-legacy-org-account')).toBe(true);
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
