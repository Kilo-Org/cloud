import { createSessionCallerForUser } from '@/routers/test-utils';
import { admin_action_audit_logs, credit_transactions, organizations } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, sql } from 'drizzle-orm';

jest.mock('@/lib/organizations/local-session-sync-policy', () => ({
  isLocalSessionSyncPolicyAvailable: () => true,
}));

async function waitForBlockedWriter(blocker: number, write: Promise<unknown>): Promise<number> {
  const finishedBeforeLock = write.then(() => {
    throw new Error(`Writer finished without queuing behind backend ${blocker}`);
  });
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const { rows } = await Promise.race([
      finishedBeforeLock,
      db.execute<{ pid: number }>(sql`
        SELECT pid FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'
          AND ${blocker} = ANY(pg_blocking_pids(pid))
      `),
    ]);
    if (rows[0]) return rows[0].pid;
    await new Promise(resolve => setTimeout(resolve, 10));
  }
  throw new Error(`No writer queued behind backend ${blocker}`);
}

// Hold the row until every mutation has reached its conflicting statement. A
// writer that reads before locking will have already taken a stale snapshot.
async function queueOrganizationWrites(organizationId: string, writes: (() => Promise<unknown>)[]) {
  const pending: Promise<unknown>[] = [];
  let results: PromiseSettledResult<unknown>[];
  try {
    await db.transaction(async tx => {
      const [holder] = await tx
        .select({ pid: sql<number>`pg_backend_pid()` })
        .from(organizations)
        .where(eq(organizations.id, organizationId))
        .for('update');
      let blocker = holder.pid;
      for (const write of writes) {
        const request = write();
        pending.push(request);
        blocker = await waitForBlockedWriter(blocker, request);
      }
    });
  } finally {
    // Release the row lock before draining the writes. Preserve any error from queuing them.
    results = await Promise.allSettled(pending);
  }
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

describe('admin organization settings writers', () => {
  let admin: Awaited<ReturnType<typeof createSessionCallerForUser>>;
  let owner: typeof admin;
  let ownerId: string;
  let organizationId: string;

  beforeAll(async () => {
    const staff = await insertTestUser({
      is_admin: true,
      can_manage_credits: true,
      google_user_email: 'settings-writers@admin.example.com',
    });
    ownerId = (await insertTestUser()).id;
    admin = await createSessionCallerForUser(staff.id);
    owner = await createSessionCallerForUser(ownerId);
  });

  beforeEach(async () => {
    const organization = await createTestOrganization(
      'Concurrent admin settings',
      ownerId,
      0,
      { data_collection: 'deny', suppress_trial_messaging: false },
      true
    );
    organizationId = organization.id;
  });

  afterEach(async () => {
    await db
      .delete(credit_transactions)
      .where(eq(credit_transactions.organization_id, organizationId));
    await db.delete(organizations).where(eq(organizations.id, organizationId));
  });

  function denySync() {
    return owner.organizations.settings.updateLocalSessionSync({
      organizationId,
      localSessionSync: 'deny',
    });
  }

  function adminAuditRows() {
    return db
      .select()
      .from(admin_action_audit_logs)
      .where(eq(admin_action_audit_logs.target_id, organizationId));
  }

  it('drains queued writes and preserves a later writer’s error before it reaches the lock', async () => {
    const earlyError = new Error('Rejected before acquiring the lock');
    let firstWriteFinished = false;
    await expect(
      queueOrganizationWrites(organizationId, [
        async () => {
          await denySync();
          firstWriteFinished = true;
          throw new Error('Rejected after releasing the lock');
        },
        () => Promise.reject(earlyError),
      ])
    ).rejects.toBe(earlyError);
    expect(firstWriteFinished).toBe(true);
  });

  it('keeps a concurrent sync denial when changing trial messaging and audits the actual prior value', async () => {
    const setMessaging = (suppress_trial_messaging: boolean) =>
      admin.organizations.admin.updateSuppressTrialMessaging({
        organizationId,
        suppress_trial_messaging,
      });

    // Queue at most two writers per barrier: after the first writer updates the MVCC
    // tuple, Postgres wakes any additional followers together so they would race for
    // the new row lock.
    await queueOrganizationWrites(organizationId, [denySync, () => setMessaging(true)]);

    const afterSync = await db.query.organizations.findFirst({
      where: eq(organizations.id, organizationId),
    });
    expect(afterSync?.settings).toEqual({
      data_collection: 'deny',
      localSessionSync: 'deny',
      suppress_trial_messaging: true,
    });
    const firstAudits = await adminAuditRows();
    expect(firstAudits.map(row => row.metadata)).toEqual([
      { previousSuppressTrialMessaging: false, suppressTrialMessaging: true },
    ]);

    await queueOrganizationWrites(organizationId, [
      () => setMessaging(false),
      () => setMessaging(true),
    ]);

    const saved = await db.query.organizations.findFirst({
      where: eq(organizations.id, organizationId),
    });
    expect(saved?.settings).toEqual({
      data_collection: 'deny',
      localSessionSync: 'deny',
      suppress_trial_messaging: true,
    });
    const secondAudits = (await adminAuditRows()).filter(row => row.id !== firstAudits[0]?.id);
    expect(secondAudits).toHaveLength(2);
    expect(secondAudits.map(row => row.metadata)).toEqual(
      expect.arrayContaining([
        { previousSuppressTrialMessaging: true, suppressTrialMessaging: false },
        { previousSuppressTrialMessaging: false, suppressTrialMessaging: true },
      ])
    );
  }, 30_000);

  it('keeps a concurrent sync denial when enrolling an existing organization and grants credits only once', async () => {
    const enroll = () =>
      admin.admin.ossSponsorship.addExistingOrgToOss({
        organizationId,
        tier: 2,
        monthlyTopUpDollars: 10,
        addInitialGrant: true,
      });
    // Both concurrent enroll() writers wake together after denySync updates the MVCC tuple,
    // so Postgres may grant the row lock to either waiter first; verify exactly one succeeds
    // and the other rejects with BAD_REQUEST.
    const enrollOutcomes: Array<{ ok: true } | { ok: false; error: unknown }> = [];
    const attemptEnroll = () =>
      enroll().then(
        () => {
          enrollOutcomes.push({ ok: true });
        },
        error => {
          enrollOutcomes.push({ ok: false, error });
        }
      );
    await queueOrganizationWrites(organizationId, [denySync, attemptEnroll, attemptEnroll]);

    expect(enrollOutcomes.filter(outcome => outcome.ok)).toHaveLength(1);
    const rejected = enrollOutcomes.filter(
      (outcome): outcome is { ok: false; error: unknown } => !outcome.ok
    );
    expect(rejected).toHaveLength(1);
    expect(rejected[0]?.error).toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Organization is already in the OSS program',
    });

    const saved = await db.query.organizations.findFirst({
      where: eq(organizations.id, organizationId),
    });
    expect(saved).toMatchObject({
      plan: 'enterprise',
      require_seats: false,
      total_microdollars_acquired: 10_000_000,
      settings: {
        data_collection: 'deny',
        localSessionSync: 'deny',
        suppress_trial_messaging: true,
        oss_sponsorship_tier: 2,
        oss_monthly_credit_amount_microdollars: 10_000_000,
        oss_credits_last_reset_at: expect.any(String),
      },
    });
    const grants = await db
      .select()
      .from(credit_transactions)
      .where(eq(credit_transactions.organization_id, organizationId));
    expect(grants).toEqual([
      expect.objectContaining({
        credit_category: 'oss-sponsorship',
        amount_microdollars: 10_000_000,
      }),
    ]);
    const audits = await adminAuditRows();
    expect(audits.filter(row => row.outcome === 'success')).toEqual([
      expect.objectContaining({
        action: 'oss_sponsorship.enroll',
        metadata: expect.objectContaining({
          previousPlan: 'teams',
          previousRequireSeats: true,
          initialCreditsUsd: 10,
        }),
      }),
    ]);
  }, 30_000);
});
