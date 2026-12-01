import { eq, inArray, sql } from 'drizzle-orm';
import {
  kilocode_users,
  user_auth_provider,
  uts_account_import_outbox as outbox,
  uts_account_import_checkpoint as checkpoints,
  uts_account_import_drain_state as drainState,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { drainUtsAccounts, type SendUtsImport } from './account-import-drain';
import { scanUtsAccounts } from './account-import-scan';
import {
  acquireUtsImportDrain,
  claimUtsImport,
  enqueueUtsAccountImport,
  settleUtsImport,
} from './account-import-outbox';

const all = { mode: 'all' } as const;
const deadline = () => AbortSignal.timeout(10_000);
const fixtureUsers = new Set<string>();

async function seedAccounts(ids: string[], verified = true) {
  for (const id of ids) fixtureUsers.add(id);
  const rows = ids.map(id => defineTestUserInsert({ id, google_user_email: `${id}@example.test` }));
  await db.insert(kilocode_users).values(rows);
  if (verified) {
    await db.insert(user_auth_provider).values(
      rows.map(row => ({
        kilo_user_id: row.id,
        provider: 'email' as const,
        provider_account_id: row.google_user_email,
        email: row.google_user_email,
        avatar_url: '',
      }))
    );
  }
}

afterEach(async () => {
  await db
    .delete(checkpoints)
    .where(inArray(checkpoints.scan, ['fixture', 'new-pass', 'canary-fixture']));
  await db.delete(drainState).where(eq(drainState.singleton, true));
  const ids = [...fixtureUsers, 'claim-fixture', 'deleted-fixture'];
  await db.delete(outbox).where(inArray(outbox.user_id, ids));
  await db
    .delete(user_auth_provider)
    .where(inArray(user_auth_provider.kilo_user_id, [...fixtureUsers]));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, [...fixtureUsers]));
  fixtureUsers.clear();
});

it('advances independent bounded dry and real scans, and resumes using the committed keyset', async () => {
  const ids = Array.from({ length: 102 }, (_, index) => `scan-${String(index).padStart(3, '0')}`);
  await seedAccounts(ids);
  await seedAccounts(['scan-999-unproved'], false);
  const dry = { mode: 'dry-run', scan: 'fixture' } as const;
  const real = { ...all, scan: 'fixture' };
  const parallel = await Promise.all([
    scanUtsAccounts(dry, deadline()),
    scanUtsAccounts(dry, deadline()),
  ]);
  expect(parallel.map(page => page.candidates).sort((a, b) => a - b)).toEqual([0, 100]);
  expect(parallel.every(page => page.queued === 0)).toBe(true);
  expect(await db.select().from(outbox)).toHaveLength(0);
  await seedAccounts(['behind-cursor']);
  expect(await scanUtsAccounts(dry, deadline())).toMatchObject({
    state: 'finished',
    candidates: 3,
    eligible: 2,
    queued: 0,
    refusals: { unverified_primary_email: 1 },
  });
  expect(await scanUtsAccounts(dry, deadline())).toMatchObject({
    candidates: 0,
    state: 'finished',
  });

  expect(await scanUtsAccounts(real, deadline())).toMatchObject({
    candidates: 100,
    eligible: 100,
    queued: 100,
  });
  expect(await scanUtsAccounts(real, deadline())).toMatchObject({
    candidates: 4,
    eligible: 3,
    queued: 3,
    state: 'finished',
  });
  expect(await db.select().from(outbox)).toHaveLength(103);
  const totals = await db.select().from(checkpoints).where(eq(checkpoints.scan, 'fixture'));
  expect(totals).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        mode: 'dry-run',
        candidate_count: 103,
        eligible_count: 102,
        queued_count: 0,
        refusal_counts: { unverified_primary_email: 1 },
      }),
      expect.objectContaining({
        mode: 'all',
        candidate_count: 104,
        eligible_count: 103,
        queued_count: 103,
        refusal_counts: { unverified_primary_email: 1 },
      }),
    ])
  );
  expect(await scanUtsAccounts({ ...real, scan: 'new-pass' }, deadline())).toMatchObject({
    candidates: 100,
    queued: 0,
  });
});

it('keeps dry-run totals when a committed page is never logged and the scan resumes', async () => {
  const ids = Array.from(
    { length: 101 },
    (_, index) => `no-proof-${String(index).padStart(3, '0')}`
  );
  await seedAccounts(ids, false);
  const scan = { mode: 'dry-run', scan: 'fixture' } as const;
  // The scan commits before the route logs its returned delta. Discard that delta like a crash.
  await scanUtsAccounts(scan, deadline());
  const resumed = await scanUtsAccounts(scan, deadline());
  expect(resumed).toMatchObject({
    candidates: 1,
    eligible: 0,
    queued: 0,
    refusals: { unverified_primary_email: 1 },
  });
  expect(await db.select().from(checkpoints)).toEqual([
    expect.objectContaining({
      finished: true,
      candidate_count: 101,
      eligible_count: 0,
      queued_count: 0,
      refusal_counts: { unverified_primary_email: 101 },
    }),
  ]);
});

it('rolls back the cursor if page admission fails', async () => {
  await seedAccounts(['admission-fixture']);
  const scan = { ...all, scan: 'fixture' };
  await db.execute(
    sql`ALTER TABLE ${outbox} ADD CONSTRAINT reject_fixture_admission CHECK (user_id <> 'admission-fixture')`
  );
  try {
    await expect(scanUtsAccounts(scan, deadline())).rejects.toThrow();
    expect(await db.select().from(checkpoints)).toEqual([
      expect.objectContaining({
        cursor: null,
        finished: false,
        candidate_count: 0,
        eligible_count: 0,
        queued_count: 0,
        refusal_counts: {},
      }),
    ]);
    expect(await db.select().from(outbox)).toHaveLength(0);
  } finally {
    await db.execute(sql`ALTER TABLE ${outbox} DROP CONSTRAINT reject_fixture_admission`);
  }
  expect(await scanUtsAccounts(scan, deadline())).toMatchObject({ state: 'finished', queued: 1 });
});

it.each(['fresh signal', 'new scan'] as const)(
  'reopens a settled eligibility refusal on a %s',
  async signal => {
    const id = 'readmit-fixture';
    await seedAccounts([id]);
    await enqueueUtsAccountImport(id);
    const lease = await acquireUtsImportDrain();
    if (!lease) throw new Error('missing lease');
    const first = await claimUtsImport(lease, all);
    if (!first) throw new Error('missing claim');
    expect(
      await settleUtsImport(
        lease,
        first,
        { status: 'refused', reason: 'unverified_primary_email' },
        0
      )
    ).toBe('refused');
    if (signal === 'fresh signal') await enqueueUtsAccountImport(id);
    else
      expect(await scanUtsAccounts({ ...all, scan: 'new-pass' }, deadline())).toMatchObject({
        queued: 1,
      });
    expect(await claimUtsImport(lease, all)).toMatchObject({ userId: id, attempts: 1 });
  }
);

it('keeps a fresh signal behind a refused in-flight claim and never revives final outcomes', async () => {
  await enqueueUtsAccountImport('claim-fixture');
  const winners = await Promise.all([acquireUtsImportDrain(), acquireUtsImportDrain()]);
  const lease = winners.find(result => result !== null);
  if (!lease) throw new Error('missing winning lease');
  expect(winners.filter(Boolean)).toHaveLength(1);
  const claim = await claimUtsImport(lease, all);
  if (!claim) throw new Error('missing claim');
  await enqueueUtsAccountImport('claim-fixture');
  expect(await claimUtsImport(lease, all)).toBeNull();
  expect(
    await settleUtsImport(
      lease,
      claim,
      { status: 'refused', reason: 'unverified_primary_email' },
      0
    )
  ).toBe('pending');
  const next = await claimUtsImport(lease, all);
  if (!next) throw new Error('missing replacement claim');
  expect(next.claimId).not.toBe(claim.claimId);
  expect(
    await settleUtsImport(lease, claim, { status: 'completed', reason: 'imported' }, 0)
  ).toBeNull();
  await enqueueUtsAccountImport('claim-fixture');
  expect(await settleUtsImport(lease, next, { status: 'completed', reason: 'imported' }, 0)).toBe(
    'completed'
  );
  await enqueueUtsAccountImport('claim-fixture');
  expect(await claimUtsImport(lease, all)).toBeNull();
  expect(await db.select({ status: outbox.status }).from(outbox)).toEqual([
    { status: 'completed' },
  ]);
});

it('reclaims expired leases and prevents an old claim from settling a recovered tombstone', async () => {
  await enqueueUtsAccountImport('deleted-fixture');
  const oldLease = await acquireUtsImportDrain();
  if (!oldLease) throw new Error('missing claim lease');
  const oldClaim = await claimUtsImport(oldLease, all);
  if (!oldClaim) throw new Error('missing original claim');
  await db
    .update(drainState)
    .set({ lease_expires_at: sql`now() - interval '1 second'` })
    .where(eq(drainState.lease_id, oldLease));
  await db
    .update(outbox)
    .set({ available_at: sql`now() - interval '1 second'` })
    .where(eq(outbox.user_id, oldClaim.userId));
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing replacement lease');
  const claim = await claimUtsImport(lease, all);
  if (!claim) throw new Error('missing replacement claim');
  expect(claim.attempts).toBe(2);
  expect(
    await settleUtsImport(oldLease, oldClaim, { status: 'completed', reason: 'imported' }, 0)
  ).toBeNull();
  expect(
    await settleUtsImport(lease, claim, { status: 'deleted', reason: 'account_missing' }, 0)
  ).toBe('deleted');
  await enqueueUtsAccountImport('deleted-fixture');
  expect(await claimUtsImport(lease, all)).toBeNull();
  expect(await db.select({ status: outbox.status }).from(outbox)).toEqual([{ status: 'deleted' }]);
});

it('stops the shared drainer on a throttled reply and honors the database-wide cooldown', async () => {
  await seedAccounts(['throttle-a', 'throttle-b']);
  await enqueueUtsAccountImport('throttle-a');
  await enqueueUtsAccountImport('throttle-b');
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'unavailable' },
    status: 429,
    retryAfterMs: 120_000,
  });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: 1,
    retry_count: 1,
    throttled_count: 1,
    sender_failure_count: 0,
  });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ claimed_count: 0 });
  expect(send).toHaveBeenCalledTimes(1);
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  const [row] = await db.select().from(outbox).where(eq(outbox.user_id, 'throttle-a'));
  expect(row.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
});

it('drains only the pinned account even when other outbox rows are due', async () => {
  await seedAccounts(['canary-a', 'canary-b']);
  await enqueueUtsAccountImport('canary-a');
  const canary = { mode: 'canary', userId: 'canary-b' } as const;
  expect(await scanUtsAccounts({ ...canary, scan: 'canary-fixture' }, deadline())).toMatchObject({
    candidates: 1,
    eligible: 1,
    queued: 1,
  });
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  expect(await drainUtsAccounts(canary, send, deadline())).toMatchObject({
    claimed_count: 1,
    completed_count: 1,
  });
  expect(send.mock.calls.map(([body]) => body.app_user_id)).toEqual(['canary-b']);
  const [other] = await db.select().from(outbox).where(eq(outbox.user_id, 'canary-a'));
  expect(other.status).toBe('pending');
});
