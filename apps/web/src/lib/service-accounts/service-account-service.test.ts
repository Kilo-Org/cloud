import {
  kilocode_users,
  organization_memberships,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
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

describe('service-account removal', () => {
  it('removes the membership and enqueues its removal event when a service account is deleted', async () => {
    const owner = await insertTestUser();
    const org = await createTestOrganization('Service account removal', owner.id, 0);
    const account = await createOrganizationServiceAccount({
      organizationId: org.id,
      name: 'Remove me',
      createdByUserId: owner.id,
    });
    const previous = process.env;
    process.env = {
      ...previous,
      UTS_BROWSER_SESSIONS: 'on',
      VERCEL_ENV: 'development',
      VERCEL_TARGET_ENV: 'development',
    };
    delete process.env.VERCEL;
    delete process.env.UTS_WEB_AUTHORITY_HOLD;
    try {
      await expect(
        deleteOrganizationServiceAccount({ organizationId: org.id, serviceAccountId: account.id })
      ).resolves.toEqual({ kiloUserId: account.kilo_user_id });

      const memberships = await db
        .select({ role: organization_memberships.role })
        .from(organization_memberships)
        .where(
          and(
            eq(organization_memberships.organization_id, org.id),
            eq(organization_memberships.kilo_user_id, account.kilo_user_id)
          )
        );
      expect(memberships).toEqual([]);
      const events = await db
        .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
        .from(uts_web_authority_outbox)
        .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
      expect(events).toEqual([
        {
          kind: 'membership-removed',
          body: {
            actor: 'system:organization-membership',
            org_id: org.id,
            change: 'removed',
            notify: [owner.id],
          },
        },
      ]);
    } finally {
      process.env = previous;
    }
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
