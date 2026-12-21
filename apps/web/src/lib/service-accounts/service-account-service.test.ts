import '@/tests/setup/mock-device-session-realtime';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  kilocode_users,
  organization_memberships,
  organization_service_accounts,
  uts_web_authority_outbox,
} from '@kilocode/db/schema';
import { computeDatabaseUrl } from '@kilocode/db';
import { Client, db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { and, eq } from 'drizzle-orm';
import type { Client as PgClient } from 'pg';
import { scheduleDeviceSessionRealtimeClose } from '@/lib/auth/device-session-realtime';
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
} from './service-account-service';

jest.mock('@vercel/functions', () => ({
  ...jest.requireActual<object>('@vercel/functions'),
  waitUntil: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-drain', () => ({
  pushCommittedWebAuthority: jest.fn(async () => {}),
}));

const scheduleClose = jest.mocked(scheduleDeviceSessionRealtimeClose);

const BLOCKED_BY = `
  SELECT count(*)::int AS blocked
  FROM pg_stat_activity
  WHERE datname = current_database()
    AND pid <> pg_backend_pid()
    AND state = 'active'
    AND wait_event_type = 'Lock'
    AND $1::int = ANY(pg_blocking_pids(pid))
`;

async function backendPid(client: PgClient): Promise<number> {
  const { rows } = await client.query<{ pid: number }>('SELECT pg_backend_pid()::int AS pid');
  const pid = rows[0]?.pid;
  if (pid === undefined) throw new Error('expected pg_backend_pid() to return a pid');
  return pid;
}

async function waitForBlockedBy(monitor: PgClient, blockerPid: number) {
  for (let attempt = 0; attempt < 200; attempt++) {
    const { rows } = await monitor.query<{ blocked: number }>(BLOCKED_BY, [blockerPid]);
    if ((rows[0]?.blocked ?? 0) > 0) return;
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  throw new Error('expected a backend to wait on the held account row');
}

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
});

describe('organization service account lifecycle authority', () => {
  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      UTS_BROWSER_SESSIONS: 'on',
      VERCEL: undefined,
      VERCEL_ENV: 'development',
      VERCEL_TARGET_ENV: 'development',
      UTS_WEB_AUTHORITY_HOLD: undefined,
    });
    scheduleClose.mockClear();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  async function createAccount(orgName: string) {
    const owner = await insertTestUser();
    const org = await createTestOrganization(orgName, owner.id, 0);
    const account = await createOrganizationServiceAccount({
      organizationId: org.id,
      name: `${orgName} account`,
      createdByUserId: owner.id,
    });
    return { owner, org, account };
  }

  it('suspends and reactivates a service account with revoke and unblock authority events', async () => {
    const { owner, org, account } = await createAccount('Service account suspend');

    const suspended = await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'suspended',
      actorUserId: owner.id,
    });
    expect(suspended.status).toBe('suspended');

    const afterSuspend = await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id))
      .orderBy(uts_web_authority_outbox.source_version);
    expect(afterSuspend).toEqual([
      {
        kind: 'revoke',
        body: { actor: `user:${owner.id}`, reason: 'access_block' },
      },
    ]);
    expect(scheduleClose).toHaveBeenCalledWith({ kiloUserId: account.kilo_user_id });

    const [suspendedUser] = await db
      .select({ blocked_at: kilocode_users.blocked_at })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, account.kilo_user_id));
    expect(suspendedUser?.blocked_at).toBeNull();

    const reactivated = await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'active',
      actorUserId: owner.id,
    });
    expect(reactivated.status).toBe('active');

    const afterReactivate = await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id))
      .orderBy(uts_web_authority_outbox.source_version);
    expect(afterReactivate).toEqual([
      {
        kind: 'revoke',
        body: { actor: `user:${owner.id}`, reason: 'access_block' },
      },
      {
        kind: 'unblock',
        body: { actor: `user:${owner.id}`, reason: 'access_unblock' },
      },
    ]);
  });

  it('does not enqueue an unblock when reactivating a platform-blocked service account', async () => {
    const { owner, org, account } = await createAccount('Service account blocked reactivate');

    await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'suspended',
      actorUserId: owner.id,
    });

    await db
      .update(kilocode_users)
      .set({ blocked_at: new Date().toISOString() })
      .where(eq(kilocode_users.id, account.kilo_user_id));

    const reactivated = await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'active',
      actorUserId: owner.id,
    });
    expect(reactivated.status).toBe('active');

    const outbox = await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id))
      .orderBy(uts_web_authority_outbox.source_version);
    expect(outbox).toEqual([
      {
        kind: 'revoke',
        body: { actor: `user:${owner.id}`, reason: 'access_block' },
      },
    ]);
  });

  it('locks the account row before changing organization status or enqueueing authority work', async () => {
    const { owner, org, account } = await createAccount('Service account lock order');
    const blocker = new Client({ connectionString: computeDatabaseUrl() });
    const monitor = new Client({ connectionString: computeDatabaseUrl() });
    let pending: Promise<unknown> | undefined;
    try {
      await blocker.connect();
      await monitor.connect();
      await blocker.query('BEGIN');
      await blocker.query('SELECT id FROM kilocode_users WHERE id = $1 FOR UPDATE', [
        account.kilo_user_id,
      ]);

      pending = setOrganizationServiceAccountStatus({
        organizationId: org.id,
        serviceAccountId: account.id,
        status: 'suspended',
        actorUserId: owner.id,
      });
      await waitForBlockedBy(monitor, await backendPid(blocker));

      const before = await monitor.query<{ status: string }>(
        'SELECT status FROM organization_service_accounts WHERE id = $1',
        [account.id]
      );
      expect(before.rows[0]?.status).toBe('active');
      const queuedBefore = await monitor.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM web_uts_authority.uts_web_authority_outbox WHERE subject = $1',
        [account.kilo_user_id]
      );
      expect(queuedBefore.rows[0]?.count).toBe(0);

      await blocker.query('COMMIT');
      await expect(pending).resolves.toMatchObject({ status: 'suspended' });
    } finally {
      await blocker.end().catch(() => undefined);
      await monitor.end().catch(() => undefined);
      if (pending) await pending.catch(() => undefined);
    }

    const outbox = await db
      .select({ kind: uts_web_authority_outbox.kind })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
    expect(outbox).toEqual([{ kind: 'revoke' }]);
  }, 15_000);

  it('does not enqueue an unblock when reactivating a service account blocked only by reason', async () => {
    const { owner, org, account } = await createAccount(
      'Service account reason blocked reactivate'
    );

    await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'suspended',
      actorUserId: owner.id,
    });

    await db
      .update(kilocode_users)
      .set({ blocked_reason: 'manual-block' })
      .where(eq(kilocode_users.id, account.kilo_user_id));

    const reactivated = await setOrganizationServiceAccountStatus({
      organizationId: org.id,
      serviceAccountId: account.id,
      status: 'active',
      actorUserId: owner.id,
    });
    expect(reactivated.status).toBe('active');

    const outbox = await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id))
      .orderBy(uts_web_authority_outbox.source_version);
    expect(outbox).toEqual([
      {
        kind: 'revoke',
        body: { actor: `user:${owner.id}`, reason: 'access_block' },
      },
    ]);
  });

  it('deletes a service account with peppers rotated, memberships removed, and a revoke event', async () => {
    const { owner, org, account } = await createAccount('Service account delete');
    const [before] = await db
      .select({
        api_token_pepper: kilocode_users.api_token_pepper,
        web_session_pepper: kilocode_users.web_session_pepper,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, account.kilo_user_id));

    await deleteOrganizationServiceAccount({
      organizationId: org.id,
      serviceAccountId: account.id,
      actorUserId: owner.id,
    });

    const [after] = await db
      .select({
        api_token_pepper: kilocode_users.api_token_pepper,
        web_session_pepper: kilocode_users.web_session_pepper,
        blocked_at: kilocode_users.blocked_at,
        blocked_reason: kilocode_users.blocked_reason,
      })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, account.kilo_user_id));
    expect(after?.api_token_pepper).not.toBe(before?.api_token_pepper);
    expect(after?.web_session_pepper).toEqual(expect.any(String));
    expect(after?.web_session_pepper).not.toBe(before?.web_session_pepper);
    expect(after?.blocked_at).not.toBeNull();
    expect(after?.blocked_reason).toBe(SERVICE_ACCOUNT_DELETED_REASON);

    const memberships = await db
      .select()
      .from(organization_memberships)
      .where(
        and(
          eq(organization_memberships.organization_id, org.id),
          eq(organization_memberships.kilo_user_id, account.kilo_user_id)
        )
      );
    expect(memberships).toHaveLength(0);

    const [serviceAccount] = await db
      .select({
        deleted_at: organization_service_accounts.deleted_at,
        status: organization_service_accounts.status,
      })
      .from(organization_service_accounts)
      .where(eq(organization_service_accounts.id, account.id));
    expect(serviceAccount?.deleted_at).not.toBeNull();
    expect(serviceAccount?.status).toBe('suspended');

    const outbox = await db
      .select({ kind: uts_web_authority_outbox.kind, body: uts_web_authority_outbox.body })
      .from(uts_web_authority_outbox)
      .where(eq(uts_web_authority_outbox.subject, account.kilo_user_id));
    expect(outbox).toEqual([
      {
        kind: 'revoke',
        body: { actor: `user:${owner.id}`, reason: 'access_block' },
      },
    ]);
    expect(scheduleClose).toHaveBeenCalledWith({ kiloUserId: account.kilo_user_id });
  });
});
