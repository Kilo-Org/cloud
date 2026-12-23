import {
  kilocode_users,
  uts_account_import_outbox,
  uts_web_authority_outbox,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import {
  createOrganizationServiceAccount,
  deleteOrganizationServiceAccount,
  isServiceAccountUserId,
  SERVICE_ACCOUNT_EMAIL_DOMAIN,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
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
    const prevBrowser = process.env.UTS_BROWSER_SESSIONS;
    const prevHold = process.env.UTS_WEB_AUTHORITY_HOLD;
    process.env.UTS_BROWSER_SESSIONS = 'on';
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
      if (prevBrowser === undefined) delete process.env.UTS_BROWSER_SESSIONS;
      else process.env.UTS_BROWSER_SESSIONS = prevBrowser;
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
