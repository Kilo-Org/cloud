import { eq, inArray, sql } from 'drizzle-orm';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  kilocode_users,
  user_auth_provider,
  uts_account_import_outbox as outbox,
  uts_account_import_checkpoint as checkpoints,
  uts_account_import_drain_state as drainState,
  uts_web_authority_versions,
} from '@kilocode/db/schema';
import { db, type DrizzleConnection } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { keyUtsImportSubjects } from './account-import-key';
import { utsAccountOperator } from './account-operator';
import {
  drainUtsAccounts,
  UTS_IMPORT_BATCH_CONCURRENCY,
  type SendUtsImport,
} from './account-import-drain';
import { scanUtsAccountPages, scanUtsAccounts } from './account-import-scan';
import { loadUtsAccountSnapshot } from './account-snapshot';
import type * as accountImportOutboxModule from './account-import-outbox';
import {
  acquireUtsImportDrain,
  claimUtsImportBatch,
  enqueueUtsAccountImport,
  pauseUtsImportDrain,
  releaseUtsImportDrain,
  renewUtsImportDrain,
  scrubUtsAccountImport,
  settleUtsImport,
  type UtsImportStatus,
  UTS_IMPORT_LEASE_MS,
  UTS_IMPORT_SPACING_MS,
} from './account-import-outbox';
import {
  advanceUserAuthorityVersion,
  enqueueUserAuthority,
  withWebAuthorityWriter,
} from './web-authority-outbox';

// The real renewal runs underneath, so only the deadline-abort test can replace one call.
jest.mock('./account-import-outbox', () => {
  const actual = jest.requireActual<typeof accountImportOutboxModule>('./account-import-outbox');
  return { ...actual, renewUtsImportDrain: jest.fn(actual.renewUtsImportDrain) };
});

const all = { mode: 'all' } as const;
const deadline = () => AbortSignal.timeout(10_000);
/** Fake only `Date` and `setTimeout`, so faked timers move while the database driver stays real. */
const fakeOnlyDateAndTimeouts = {
  doNotFake: [
    'hrtime',
    'nextTick',
    'performance',
    'queueMicrotask',
    'setImmediate',
    'clearImmediate',
    'setInterval',
    'clearInterval',
  ] as const,
};
const fixtureUsers = new Set<string>();
const originalScrub = process.env.UTS_ACCOUNT_IMPORT_SCRUB;
const originalMirror = process.env.UTS_WEB_ACCOUNT_COPY;
const originalBrowser = process.env.UTS_BROWSER_SESSIONS;

beforeEach(() => {
  process.env.UTS_ACCOUNT_IMPORT_SCRUB = 'on';
  process.env.UTS_BROWSER_SESSIONS = 'off';
});

afterEach(() => {
  if (originalScrub === undefined) delete process.env.UTS_ACCOUNT_IMPORT_SCRUB;
  else process.env.UTS_ACCOUNT_IMPORT_SCRUB = originalScrub;
  if (originalMirror === undefined) delete process.env.UTS_WEB_ACCOUNT_COPY;
  else process.env.UTS_WEB_ACCOUNT_COPY = originalMirror;
  if (originalBrowser === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = originalBrowser;
});

it('does not admit an authenticated enqueue before deletion scrubbing is enabled', async () => {
  const id = 'scrub-off-enqueue';
  await seedAccounts([id]);
  delete process.env.UTS_ACCOUNT_IMPORT_SCRUB;
  await enqueueUtsAccountImport(id);
  expect(await db.select().from(outbox).where(eq(outbox.user_id, id))).toHaveLength(0);
});

async function seedAccounts(ids: string[], verified = true, database: DrizzleConnection = db) {
  for (const id of ids) fixtureUsers.add(id);
  const rows = ids.map(id => defineTestUserInsert({ id, google_user_email: `${id}@example.test` }));
  await database.insert(kilocode_users).values(rows);
  if (verified) {
    await database.insert(user_auth_provider).values(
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

const continuityLegacy = {
  issuer: 'https://auth.openai.com',
  clientId: 'fixture-web',
  teamId: null,
} as const;
const continuityPair = {
  sourceEnvironment: 'production',
  basis: 'public_oidc_subject',
  legacy: continuityLegacy,
  uts: { ...continuityLegacy, clientId: 'fixture-uts' },
  evidence: 'fixture',
  utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
} as const;
const continuityUnavailable = { status: 'unavailable', retryAfterMs: 120_000 } as const;
const continuityQualified = {
  status: 'read',
  registrations: { openai: { status: 'attested', pair: continuityPair } },
} as const;

/** Give these accounts an approved OpenAI proof, so their snapshot needs a continuity read. */
async function seedContinuityProofs(ids: string[]) {
  await db.insert(user_auth_provider).values(
    ids.map(id => ({
      kilo_user_id: id,
      provider: 'openai' as const,
      provider_account_id: `${continuityLegacy.issuer}#${id}`,
      email: `${id}@example.test`,
      avatar_url: '',
      uts_import_proof: {
        provider: 'openai',
        providerAccountId: `${continuityLegacy.issuer}#${id}`,
        subject: id,
        issuer: continuityLegacy.issuer,
        clientId: continuityLegacy.clientId,
        verifiedEmail: null,
        observedAt: new Date().toISOString(),
        sourceEnvironment: 'production',
      },
    }))
  );
}

/** Point the snapshot reader at the OpenAI registration; returns the environment restore. */
function stageContinuityEnvironment(): () => void {
  const settings = {
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
    OPENAI_CLIENT_ID: continuityLegacy.clientId,
  };
  const saved = Object.keys(settings).map(name => [name, process.env[name]] as const);
  Object.assign(process.env, settings);
  return () => {
    for (const [name, value] of saved) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else Reflect.set(process.env, name, value);
    }
  };
}

/** Order the claimed rows deterministically: the first id is the oldest due row. */
async function makeDueInOrder(ids: string[]) {
  for (const [index, id] of ids.entries())
    await db
      .update(outbox)
      .set({ available_at: sql`now() - (${ids.length - index} * interval '1 second')` })
      .where(eq(outbox.user_id, id));
}

afterEach(async () => {
  jest.useRealTimers();
  await db
    .delete(checkpoints)
    .where(inArray(checkpoints.scan, ['fixture', 'new-pass', 'canary-fixture', 'mirror:fixture']));
  await db.delete(drainState).where(eq(drainState.singleton, true));
  const subjects = await keyUtsImportSubjects([...fixtureUsers]);
  await db.delete(outbox).where(
    inArray(
      outbox.subject_key,
      subjects.map(row => row.subject_key)
    )
  );
  await db
    .delete(user_auth_provider)
    .where(inArray(user_auth_provider.kilo_user_id, [...fixtureUsers]));
  await db
    .delete(uts_web_authority_versions)
    .where(inArray(uts_web_authority_versions.subject, [...fixtureUsers]));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, [...fixtureUsers]));
  fixtureUsers.clear();
});

async function makeDue(id: string) {
  await db
    .update(drainState)
    .set({ next_dispatch_at: sql`now() - interval '1 second'` })
    .where(eq(drainState.singleton, true));
  await db
    .update(outbox)
    .set({ available_at: sql`now() - interval '1 second'` })
    .where(eq(outbox.user_id, id));
}

it('keeps the initial copy high-water fixed and captures a later signup outside it', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  await seedAccounts(Array.from({ length: 101 }, (_, index) => `mirror-scan-${index}`));
  const scan = { ...all, scan: 'fixture' };
  expect(await scanUtsAccounts(scan, deadline())).toMatchObject({
    state: 'advanced',
    candidates: 100,
    queued: 100,
  });
  const [before] = await db
    .select()
    .from(checkpoints)
    .where(eq(checkpoints.scan, 'mirror:fixture'));
  await withWebAuthorityWriter(async tx => {
    await seedAccounts(['mirror-late'], true, tx);
    await advanceUserAuthorityVersion(tx, 'mirror-late');
  });
  expect(await scanUtsAccounts(scan, deadline())).toMatchObject({
    state: 'finished',
    candidates: 1,
    queued: 1,
  });
  const [after] = await db.select().from(checkpoints).where(eq(checkpoints.scan, 'mirror:fixture'));
  expect(after).toMatchObject({
    high_water: before.high_water,
    candidate_count: 101,
    queued_count: 101,
  });
  const [late] = await db.select().from(outbox).where(eq(outbox.user_id, 'mirror-late'));
  expect(late.status).toBe('pending');
  expect(late.source_version).toBeGreaterThan(0);
});

it('does not settle a versioned copy from a mismatched success receipt', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const userId = 'mirror-receipt';
  await withWebAuthorityWriter(async tx => {
    await seedAccounts([userId], true, tx);
    await advanceUserAuthorityVersion(tx, userId);
  });
  const scope = { mode: 'canary', userId } as const;
  const send: SendUtsImport = async snapshot => ({
    result: { outcome: 'already_imported', source_version: snapshot.source_version - 1 },
    retryAfterMs: 0,
    status: 200,
  });
  expect(await drainUtsAccounts(scope, send, deadline())).toMatchObject({
    claimed_count: 1,
    completed_count: 0,
    invariant_failure_count: 1,
  });
  const [record] = await db.select().from(outbox).where(eq(outbox.user_id, userId));
  expect(record).toMatchObject({ status: 'pending', last_outcome: 'unexpected_reply' });
});

it('advances independent bounded dry and real scans, and resumes using the committed keyset', async () => {
  const ids = Array.from({ length: 102 }, (_, index) => `scan-${String(index).padStart(3, '0')}`);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const behind = db.transaction(async tx => {
    await seedAccounts(['behind-cursor'], true, tx);
    ready.resolve();
    await release.promise;
  });
  const dry = { mode: 'dry-run', scan: 'fixture' } as const;
  const real = { ...all, scan: 'fixture' };
  try {
    await Promise.race([ready.promise, behind]);
    await seedAccounts(ids);
    await seedAccounts(['scan-999-unproved'], false);
    const parallel = await Promise.all([
      scanUtsAccounts(dry, deadline()),
      scanUtsAccounts(dry, deadline()),
    ]);
    expect(parallel.map(page => page.candidates).sort((a, b) => a - b)).toEqual([0, 100]);
    expect(parallel.every(page => page.queued === 0)).toBe(true);
    expect(await db.select().from(outbox)).toHaveLength(0);
  } finally {
    release.resolve();
    await behind;
  }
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

  expect(await scanUtsAccountPages(real, deadline())).toMatchObject({
    pages: 2,
    candidates: 104,
    eligible: 103,
    queued: 103,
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

it('does not skip a page or settle an import when live registration is temporarily unavailable', async () => {
  const ids = ['ordinary-mailbox', 'scoped-one', 'scoped-two'];
  await seedAccounts(ids);
  await seedContinuityProofs(ids.slice(1));
  const restoreEnvironment = stageContinuityEnvironment();
  const unavailable = continuityUnavailable;
  const qualified = continuityQualified;
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockResolvedValue(unavailable);
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  try {
    expect(await loadUtsAccountSnapshot('ordinary-mailbox', 'bulk')).toMatchObject({
      outcome: 'snapshot',
    });
    expect(read).not.toHaveBeenCalled();
    const scan = { ...all, scan: 'fixture' };
    const signal = deadline();
    expect(await scanUtsAccountPages(scan, signal)).toMatchObject({
      state: 'registration_unavailable',
      queued: 0,
      refusals: { uts_registration_unavailable: 1 },
    });
    expect(read).toHaveBeenCalledWith(signal);
    expect(read).toHaveBeenCalledTimes(1);
    expect(await db.select().from(checkpoints)).toEqual([
      expect.objectContaining({
        cursor: null,
        finished: false,
        queued_count: 0,
        candidate_count: 0,
      }),
    ]);
    expect(await db.select().from(outbox)).toHaveLength(0);

    read.mockResolvedValue(qualified);
    expect(await scanUtsAccountPages(scan, deadline())).toMatchObject({
      state: 'finished',
      candidates: 3,
      eligible: 3,
      queued: 3,
    });
    expect(read).toHaveBeenCalledTimes(2);
    expect(await scanUtsAccountPages(scan, deadline())).toMatchObject({
      state: 'finished',
      queued: 0,
    });
    expect(read).toHaveBeenCalledTimes(2);

    const userId = 'scoped-one';
    const canary = { mode: 'canary', userId } as const;
    read.mockResolvedValue(unavailable);
    expect(await drainUtsAccounts(canary, send, deadline())).toMatchObject({
      retry_count: 1,
      conflict_count: 0,
      refusals: { uts_registration_unavailable: 1 },
    });
    expect(send).not.toHaveBeenCalled();
    expect((await db.select().from(outbox).where(eq(outbox.user_id, userId)))[0]).toMatchObject({
      status: 'pending',
      attempts: 1,
      last_outcome: 'uts_registration_unavailable',
    });

    read.mockResolvedValue(qualified);
    await makeDue(userId);
    expect(await drainUtsAccounts(canary, send, deadline())).toMatchObject({ completed_count: 1 });
    expect(send).toHaveBeenCalledTimes(1);
    expect((await db.select().from(outbox).where(eq(outbox.user_id, userId)))[0]).toMatchObject({
      status: 'completed',
    });
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it.each(['fresh signal', 'new scan'] as const)(
  'reopens a settled eligibility refusal on a %s',
  async signal => {
    const id = 'readmit-fixture';
    await seedAccounts([id]);
    await enqueueUtsAccountImport(id);
    const lease = await acquireUtsImportDrain();
    if (!lease) throw new Error('missing lease');
    const [first] = await claimUtsImportBatch(lease, all, 1);
    if (!first) throw new Error('missing claim');
    expect(
      await settleUtsImport(
        lease,
        first,
        { status: 'refused', reason: 'mailbox_proof_refresh_required' },
        0
      )
    ).toBe('refused');
    if (signal === 'fresh signal') await enqueueUtsAccountImport(id);
    else
      expect(await scanUtsAccounts({ ...all, scan: 'new-pass' }, deadline())).toMatchObject({
        queued: 1,
      });
    expect(await claimUtsImportBatch(lease, all, 1)).toMatchObject([{ userId: id, attempts: 1 }]);
  }
);

it('keeps a fresh signal behind a refused in-flight claim and never revives final outcomes', async () => {
  await seedAccounts(['claim-fixture']);
  await enqueueUtsAccountImport('claim-fixture');
  const winners = await Promise.all([acquireUtsImportDrain(), acquireUtsImportDrain()]);
  const lease = winners.find(result => result !== null);
  if (!lease) throw new Error('missing winning lease');
  expect(winners.filter(Boolean)).toHaveLength(1);
  const [claim] = await claimUtsImportBatch(lease, all, 1);
  if (!claim) throw new Error('missing claim');
  await enqueueUtsAccountImport('claim-fixture');
  expect(await claimUtsImportBatch(lease, all, 1)).toEqual([]);
  expect(
    await settleUtsImport(
      lease,
      claim,
      { status: 'refused', reason: 'unverified_primary_email' },
      0
    )
  ).toBe('pending');
  const [next] = await claimUtsImportBatch(lease, all, 1);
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
  expect(await claimUtsImportBatch(lease, all, 1)).toEqual([]);
  expect(await db.select({ status: outbox.status }).from(outbox)).toEqual([
    { status: 'completed' },
  ]);
});

it('reclaims expired leases and prevents an old claim from settling a recovered tombstone', async () => {
  await seedAccounts(['deleted-fixture']);
  await enqueueUtsAccountImport('deleted-fixture');
  const oldLease = await acquireUtsImportDrain();
  if (!oldLease) throw new Error('missing claim lease');
  const [oldClaim] = await claimUtsImportBatch(oldLease, all, 1);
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
  const [claim] = await claimUtsImportBatch(lease, all, 1);
  if (!claim) throw new Error('missing replacement claim');
  expect(claim.attempts).toBe(2);
  expect(
    await settleUtsImport(oldLease, oldClaim, { status: 'completed', reason: 'imported' }, 0)
  ).toBeNull();
  expect(
    await settleUtsImport(lease, claim, { status: 'deleted', reason: 'account_missing' }, 0)
  ).toBe('deleted');
  await enqueueUtsAccountImport('deleted-fixture');
  expect(await claimUtsImportBatch(lease, all, 1)).toEqual([]);
  expect(await db.select({ status: outbox.status }).from(outbox)).toEqual([{ status: 'deleted' }]);
});

it('records a verified rescan on another connection before the stale refusal settles', async () => {
  const id = 'concurrent-proof';
  await seedAccounts([id], false);
  await enqueueUtsAccountImport(id);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  const [claim] = await claimUtsImportBatch(lease, all, 1);
  if (!claim) throw new Error('missing claim');
  await db.transaction(
    async older => {
      const methods = () =>
        older.select().from(user_auth_provider).where(eq(user_auth_provider.kilo_user_id, id));
      expect(await methods()).toHaveLength(0);
      await db.insert(user_auth_provider).values({
        kilo_user_id: id,
        provider: 'email',
        provider_account_id: `${id}@example.test`,
        email: `${id}@example.test`,
        avatar_url: '',
      });
      expect(await scanUtsAccounts({ ...all, scan: 'new-pass' }, deadline())).toMatchObject({
        eligible: 1,
        queued: 0,
      });
      expect(await methods()).toHaveLength(0);
    },
    { isolationLevel: 'repeatable read', accessMode: 'read only' }
  );
  expect(
    await settleUtsImport(
      lease,
      claim,
      { status: 'refused', reason: 'unverified_primary_email' },
      0
    )
  ).toBe('pending');
  expect(await claimUtsImportBatch(lease, all, 1)).toMatchObject([{ userId: id, attempts: 1 }]);
});

it('queues a live deletion request during the scan and imports after it expires without a rescan', async () => {
  const id = 'unconfirmed-deletion';
  await seedAccounts([id]);
  await db
    .update(kilocode_users)
    .set({ account_deletion_requested_at: new Date().toISOString() })
    .where(eq(kilocode_users.id, id));
  const scan = { ...all, scan: 'fixture' };
  expect(await scanUtsAccounts({ ...scan, mode: 'dry-run' }, deadline())).toMatchObject({
    state: 'finished',
    eligible: 0,
    queued: 0,
    refusals: { account_deletion_requested: 1 },
  });
  expect(await scanUtsAccounts(scan, deadline())).toMatchObject({
    state: 'finished',
    eligible: 0,
    queued: 1,
    refusals: { account_deletion_requested: 1 },
  });
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockResolvedValue({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    retry_count: 1,
    refusals: { account_deletion_requested: 1 },
  });
  expect(send).not.toHaveBeenCalled();
  const requestedDaysAgo = (days: number) =>
    db
      .update(kilocode_users)
      .set({
        account_deletion_requested_at: new Date(Date.now() - days * 86_400_000).toISOString(),
      })
      .where(eq(kilocode_users.id, id));
  // Support can still act on the request.
  await requestedDaysAgo(13);
  await makeDue(id);
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ retry_count: 1 });
  expect(send).not.toHaveBeenCalled();
  await requestedDaysAgo(15);
  await makeDue(id);
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ completed_count: 1 });
  expect(send).toHaveBeenCalledTimes(1);
  expect(await scanUtsAccounts(scan, deadline())).toMatchObject({
    state: 'finished',
    candidates: 0,
  });
});

it('reloads current source versions after a delayed stale result', async () => {
  const id = 'stale-refresh';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockResolvedValueOnce({
      result: { outcome: 'refused', error: 'stale' },
      status: 409,
      retryAfterMs: 0,
    })
    .mockResolvedValueOnce({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ retry_count: 1 });
  const version = Date.now() + 5_000;
  await db
    .update(kilocode_users)
    .set({ updated_at: new Date(version).toISOString() })
    .where(eq(kilocode_users.id, id));
  const [delayed] = await db.select().from(outbox).where(eq(outbox.user_id, id));
  expect(delayed.available_at.getTime()).toBeGreaterThan(Date.now() + 20_000);
  await makeDue(id);
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ completed_count: 1 });
  expect(send.mock.calls[1][0].source_version).toBe(version);
});

it('does not send confirmed source deletions and keeps destination conflicts terminal', async () => {
  const ids = ['confirmed-deletion', 'identity-conflict'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await db
    .update(kilocode_users)
    .set({ blocked_reason: createSoftDeletedBlockedReason() })
    .where(eq(kilocode_users.id, ids[0]));
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'refused', error: 'identity_taken' },
    status: 409,
    retryAfterMs: 0,
  });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    conflict_count: 1,
    refusals: { account_deleted: 1, identity_taken: 1 },
  });
  expect(send.mock.calls.map(([snapshot]) => snapshot.app_user_id)).toEqual([ids[1]]);
  for (const id of ids) await enqueueUtsAccountImport(id);
  expect(await db.select({ status: outbox.status, userId: outbox.user_id }).from(outbox)).toEqual(
    expect.arrayContaining([
      { status: 'deleted', userId: null },
      { status: 'conflict', userId: ids[1] },
    ])
  );
});

it('recovers a lost acknowledgement by replaying the same source ID', async () => {
  const id = 'ack-replay';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const accepted = new Set<string>();
  const send: SendUtsImport = async snapshot => {
    if (accepted.has(snapshot.app_user_id))
      return { result: { outcome: 'already_imported' }, status: 200, retryAfterMs: 0 };
    accepted.add(snapshot.app_user_id);
    throw new Error('fixture lost acknowledgement');
  };
  await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow(
    'fixture lost acknowledgement'
  );
  await makeDue(id);
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ completed_count: 1 });
  expect(accepted).toEqual(new Set([id]));
  expect(
    await db.select({ status: outbox.status, result: outbox.last_outcome }).from(outbox)
  ).toEqual([{ status: 'completed', result: 'already_imported' }]);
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
  // Both due rows travel in one wave; both are settled before the drain stops.
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: 2,
    retry_count: 2,
    throttled_count: 2,
    sender_failure_count: 0,
  });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ claimed_count: 0 });
  expect(send).toHaveBeenCalledTimes(2);
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  for (const id of ['throttle-a', 'throttle-b']) {
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
    expect(row.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  }
});

it('preserves a receiver cooldown when deletion clears the in-flight claim', async () => {
  const first = 'throttle-deleted';
  const second = 'throttle-next';
  await seedAccounts([first, second]);
  await enqueueUtsAccountImport(first);
  await enqueueUtsAccountImport(second);
  // Keep the second row out of this wave so the deleted claim is the only one settled.
  await db
    .update(outbox)
    .set({ available_at: sql`now() + interval '1 hour'` })
    .where(eq(outbox.user_id, second));
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) => {
      expect(app_user_id).toBe(first);
      await db.transaction(tx => scrubUtsAccountImport(tx, app_user_id));
      return { result: { outcome: 'unavailable' }, status: 429, retryAfterMs: 120_000 };
    });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: 1,
    throttled_count: 1,
  });
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  await sleep(120);
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ claimed_count: 0 });
  expect(send).toHaveBeenCalledTimes(1);
  expect(
    await db
      .select({ userId: outbox.user_id, status: outbox.status, attempts: outbox.attempts })
      .from(outbox)
  ).toEqual(
    expect.arrayContaining([
      { userId: null, status: 'deleted', attempts: 1 },
      { userId: second, status: 'pending', attempts: 0 },
    ])
  );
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

it('claims a bounded, distinct batch of due accounts under one lease', async () => {
  const ids = ['batch-a', 'batch-b', 'batch-c', 'batch-d'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  const foreignLease = '00000000-0000-4000-8000-000000000000';
  expect(await claimUtsImportBatch(foreignLease, all, 8)).toEqual([]);

  const first = await claimUtsImportBatch(lease, all, 3);
  expect(first).toHaveLength(3);
  expect(new Set(first.map(claim => claim.subjectKey)).size).toBe(3);
  expect(new Set(first.map(claim => claim.userId)).size).toBe(3);
  expect(new Set(first.map(claim => claim.claimId)).size).toBe(1);
  expect(first.every(claim => claim.attempts === 1)).toBe(true);

  const rest = await claimUtsImportBatch(lease, all, 3);
  expect(rest).toHaveLength(1);
  expect(ids).toEqual(expect.arrayContaining([...first, ...rest].map(claim => claim.userId)));
  expect(await claimUtsImportBatch(lease, all, 3)).toEqual([]);
});

it('keeps a claimed batch clear of an account with an unsettled authority effect', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const blocked = 'batch-effect';
  const clear = 'batch-clear';
  await withWebAuthorityWriter(async tx => {
    await seedAccounts([blocked, clear], true, tx);
    await advanceUserAuthorityVersion(tx, blocked);
    await enqueueUserAuthority(tx, blocked, {
      kind: 'end-browser-sessions',
      body: { actor: `user:${blocked}`, reason: 'sign_out' },
    });
  });
  for (const id of [blocked, clear]) await enqueueUtsAccountImport(id);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  expect((await claimUtsImportBatch(lease, all, 8)).map(claim => claim.userId)).toEqual([clear]);
});

it('delivers a claimed wave concurrently and settles every row', async () => {
  const ids = ['wave-a', 'wave-b', 'wave-c'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const arrived = Promise.withResolvers<void>();
  let inFlight = 0;
  let peak = 0;
  const send: SendUtsImport = async () => {
    inFlight++;
    peak = Math.max(peak, inFlight);
    if (inFlight === ids.length) arrived.resolve();
    await Promise.race([arrived.promise, sleep(2_000)]);
    inFlight--;
    return { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 };
  };
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: 3,
    completed_count: 3,
    retry_count: 0,
    invariant_failure_count: 0,
  });
  expect(peak).toBe(ids.length);
  expect(await db.select({ status: outbox.status }).from(outbox)).toEqual([
    { status: 'completed' },
    { status: 'completed' },
    { status: 'completed' },
  ]);
});

it.each([
  { label: 'throttle', status: 429, retryAfterMs: 120_000, throttled: 1, senderFailures: 0 },
  { label: 'sender failure', status: 500, retryAfterMs: 45_000, throttled: 0, senderFailures: 1 },
] as const)(
  'settles the wave and claims nothing more after one $label',
  async ({ status, retryAfterMs, throttled, senderFailures }) => {
    const ids = Array.from(
      { length: UTS_IMPORT_BATCH_CONCURRENCY + 2 },
      (_, index) => `halt-${status}-${index}`
    );
    await seedAccounts(ids);
    for (const id of ids) await enqueueUtsAccountImport(id);
    const send = jest
      .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
      .mockImplementation(async ({ app_user_id }) =>
        app_user_id === ids[0]
          ? { result: { outcome: 'unavailable' }, status, retryAfterMs }
          : { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 }
      );
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: UTS_IMPORT_BATCH_CONCURRENCY,
      completed_count: UTS_IMPORT_BATCH_CONCURRENCY - 1,
      retry_count: 1,
      throttled_count: throttled,
      sender_failure_count: senderFailures,
    });
    expect(send).toHaveBeenCalledTimes(UTS_IMPORT_BATCH_CONCURRENCY);
    // The two rows left over stay due, and the recorded cooldown stops a second wave.
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ claimed_count: 0 });
    expect(send).toHaveBeenCalledTimes(UTS_IMPORT_BATCH_CONCURRENCY);
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(retryAfterMs - 5_000);
  }
);

it('settles the active wave and claims nothing more once the deadline aborts', async () => {
  const ids = Array.from(
    { length: UTS_IMPORT_BATCH_CONCURRENCY + 1 },
    (_, index) => `deadline-${index}`
  );
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const controller = new AbortController();
  const send: SendUtsImport = async () => {
    controller.abort();
    await sleep(5);
    return { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 };
  };
  // The deadline cancelled the wave; every claimed row settles as work budget, none stays claimed.
  expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
    claimed_count: UTS_IMPORT_BATCH_CONCURRENCY,
    completed_count: 0,
    retry_count: 0,
  });
  // The row whose request already started keeps its claim fenced; every row that never started
  // releases as work budget.
  const rows = await db
    .select({ userId: outbox.user_id, claimId: outbox.claim_id, status: outbox.status })
    .from(outbox);
  expect(rows.filter(row => row.claimId !== null)).toHaveLength(1);
  expect(rows.filter(row => row.status === 'pending')).toHaveLength(
    UTS_IMPORT_BATCH_CONCURRENCY + 1
  );
});

it('does not deliver a wave when one snapshot read reports a receiver pause', async () => {
  const ids = ['paused-wave-a', 'paused-wave-b'];
  await seedAccounts(ids);
  await seedContinuityProofs([ids[0]]);
  const restoreEnvironment = stageContinuityEnvironment();
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockResolvedValue(continuityUnavailable);
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  try {
    for (const id of ids) await enqueueUtsAccountImport(id);
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: 2,
      completed_count: 0,
      retry_count: 1,
      sender_failure_count: 1,
      throttled_count: 0,
    });
    expect(send).not.toHaveBeenCalled();
    expect(
      await db
        .select({ userId: outbox.user_id, status: outbox.status, last: outbox.last_outcome })
        .from(outbox)
    ).toEqual(
      expect.arrayContaining([
        { userId: ids[0], status: 'pending', last: 'uts_registration_unavailable' },
        { userId: ids[1], status: 'pending', last: 'work_budget' },
      ])
    );
    const [released] = await db.select().from(outbox).where(eq(outbox.user_id, ids[1]));
    expect(released.claim_id).toBeNull();
    expect(released.available_at.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('settles the rest of a wave when one snapshot read rejects, then rethrows', async () => {
  const ids = ['read-fail-a', 'read-fail-b'];
  await seedAccounts(ids);
  await seedContinuityProofs([ids[0]]);
  const restoreEnvironment = stageContinuityEnvironment();
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockRejectedValue(new Error('continuity read failed'));
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  try {
    for (const id of ids) await enqueueUtsAccountImport(id);
    await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow('continuity read failed');
    // The unaffected row still settles.
    expect((await db.select().from(outbox).where(eq(outbox.user_id, ids[1])))[0]).toMatchObject({
      status: 'completed',
    });
    // The failed read releases its claim instead of stranding it for the 75 s window.
    const [released] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
    expect(released).toMatchObject({ status: 'pending', claim_id: null });
    expect(released.available_at.getTime()).toBeLessThanOrEqual(Date.now() + 1_000);
    await sleep(UTS_IMPORT_SPACING_MS + 20);
    const lease = await acquireUtsImportDrain();
    if (!lease) throw new Error('missing lease');
    try {
      expect(await claimUtsImportBatch(lease, all, 8)).toMatchObject([{ userId: ids[0] }]);
    } finally {
      await releaseUtsImportDrain(lease);
    }
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('does not start snapshot reads after the deadline, and releases their rows', async () => {
  const ids = ['skip-read-0', 'skip-read-1', 'skip-read-2', 'skip-read-3'];
  await seedAccounts(ids);
  await seedContinuityProofs(ids);
  const restoreEnvironment = stageContinuityEnvironment();
  const controller = new AbortController();
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockImplementation(async () => {
      controller.abort();
      return continuityUnavailable;
    });
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  try {
    for (const id of ids) await enqueueUtsAccountImport(id);
    expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
      claimed_count: 4,
      completed_count: 0,
      retry_count: 2,
      sender_failure_count: 2,
    });
    expect(send).not.toHaveBeenCalled();
    // Only the first read pair ran; the other two rows released without a read. Every row needs
    // continuity, so a started read always reports the pause.
    const rows = await db.select({ last: outbox.last_outcome }).from(outbox);
    expect(rows.filter(row => row.last === 'uts_registration_unavailable')).toHaveLength(2);
    expect(rows.filter(row => row.last === 'work_budget')).toHaveLength(2);
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('keeps the claim when a cancelled delivery reports budget_exhausted', async () => {
  const ids = ['cancel-a', 'cancel-b'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const controller = new AbortController();
  const send: SendUtsImport = async () => {
    controller.abort();
    return { result: { outcome: 'budget_exhausted' }, status: null, retryAfterMs: 0 };
  };
  expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
    claimed_count: 2,
    completed_count: 0,
    retry_count: 0,
    sender_failure_count: 0,
    throttled_count: 0,
    invariant_failure_count: 0,
  });
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeLessThan(1_500);
  // The first request was already sent and reported as cancelled, so its claim stays fenced; the
  // second row never started and releases as work budget.
  const rows = await db.select({ status: outbox.status, claimId: outbox.claim_id }).from(outbox);
  expect(rows).toHaveLength(2);
  expect(rows.filter(row => row.claimId !== null)).toHaveLength(1);
  expect(rows.every(row => row.status === 'pending')).toBe(true);
});

it('keeps the claim when an aborting transport reports budget_exhausted', async () => {
  const id = 'cancel-reported';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const tick = new AbortController();
  const started = Promise.withResolvers<void>();
  const send: SendUtsImport = async (_snapshot, signal) => {
    started.resolve();
    // The transport abandons its in-flight request with the wave and reports it before the drain's
    // fallback timer can win the race.
    const aborted = Promise.withResolvers<void>();
    signal.addEventListener('abort', () => aborted.resolve(), { once: true });
    await aborted.promise;
    return { result: { outcome: 'budget_exhausted' }, status: null, retryAfterMs: 0 };
  };
  const draining = drainUtsAccounts(all, send, tick.signal);
  await started.promise;
  tick.abort();
  expect(await draining).toMatchObject({
    claimed_count: 1,
    completed_count: 0,
    retry_count: 0,
    invariant_failure_count: 0,
  });
  // The request may already be at UTS, so its claim stays fenced for the claim window.
  const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
  expect(row).toMatchObject({ status: 'pending', claim_id: expect.any(String) });
  expect(row.last_outcome).toBeNull();
});

it('releases rows whose continuity readback the deadline cancelled', async () => {
  const ids = ['budget-continuity-a', 'budget-continuity-b'];
  await seedAccounts(ids);
  await seedContinuityProofs(ids);
  const restoreEnvironment = stageContinuityEnvironment();
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockResolvedValue({ status: 'budget_exhausted' });
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  try {
    for (const id of ids) await enqueueUtsAccountImport(id);
    // Canary scopes keep this independent of any other due row in the shared queue.
    for (const id of ids) {
      await makeDue(id);
      expect(
        await drainUtsAccounts({ mode: 'canary', userId: id }, send, deadline())
      ).toMatchObject({
        claimed_count: 1,
        completed_count: 0,
        retry_count: 0,
        sender_failure_count: 0,
        throttled_count: 0,
      });
    }
    expect(send).not.toHaveBeenCalled();
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeLessThan(1_500);
    expect(
      await db
        .select({ last: outbox.last_outcome })
        .from(outbox)
        .where(inArray(outbox.user_id, ids))
    ).toEqual([{ last: 'work_budget' }, { last: 'work_budget' }]);
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it.each([
  { status: 200, invariant: 1, senderFailures: 1 },
  { status: null, invariant: 0, senderFailures: 1 },
] as const)(
  'keeps a genuine failure that settles before a slow sibling hits the deadline ($status)',
  async ({ status, invariant, senderFailures }) => {
    const [failed, slow] = ['genuine-fail', 'slow-sibling'];
    await seedAccounts([failed, slow]);
    for (const id of [failed, slow]) await enqueueUtsAccountImport(id);
    const controller = new AbortController();
    const send: SendUtsImport = async ({ app_user_id }) => {
      if (app_user_id === failed)
        return { result: { outcome: 'unavailable' }, status, retryAfterMs: 0 };
      await sleep(30);
      controller.abort();
      return { result: { outcome: 'budget_exhausted' }, status: null, retryAfterMs: 0 };
    };
    expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
      claimed_count: 2,
      completed_count: 0,
      retry_count: 1,
      invariant_failure_count: invariant,
      sender_failure_count: senderFailures,
    });
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(25_000);
  }
);

it('settles immediately when a sender aborts the deadline before returning', async () => {
  const ids = ['sync-abort-a', 'sync-abort-b'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const controller = new AbortController();
  const send: SendUtsImport = () => {
    controller.abort();
    return new Promise<never>(() => {});
  };
  expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
    claimed_count: 2,
    completed_count: 0,
    retry_count: 0,
    sender_failure_count: 0,
    throttled_count: 0,
  });
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeLessThan(1_500);
  // Only the first request started before the sender aborted; its claim stays fenced and the
  // second row releases without ever reaching the sender.
  const aborted = await db.select({ status: outbox.status, claimId: outbox.claim_id }).from(outbox);
  expect(aborted).toHaveLength(2);
  expect(aborted.filter(row => row.claimId !== null)).toHaveLength(1);
  expect(aborted.every(row => row.status === 'pending')).toBe(true);
});

it('still settles the wave when the upfront cooldown write fails', async () => {
  const [paused, accepted] = ['pause-write-fails', 'pause-write-accepted'];
  await seedAccounts([paused, accepted]);
  for (const id of [paused, accepted]) await enqueueUtsAccountImport(id);
  await db.execute(sql`CREATE SEQUENCE fixture_pause_failure_seq`);
  await db.execute(sql`
    CREATE FUNCTION fixture_pause_failure() RETURNS trigger AS $$
    BEGIN
      IF NEW.next_dispatch_at > OLD.next_dispatch_at + interval '60 seconds' THEN
        IF nextval('fixture_pause_failure_seq') = 1 THEN
          RAISE EXCEPTION 'fixture pause failure';
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await db.execute(
    sql`CREATE TRIGGER fixture_pause_failure BEFORE UPDATE ON ${drainState} FOR EACH ROW EXECUTE FUNCTION fixture_pause_failure()`
  );
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) =>
      app_user_id === paused
        ? { result: { outcome: 'unavailable' }, status: 429, retryAfterMs: 120_000 }
        : { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 }
    );
  try {
    const failure = await drainUtsAccounts(all, send, deadline()).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.cause).toMatchObject({
      message: expect.stringContaining('fixture pause failure'),
    });
    expect((await db.select().from(outbox).where(eq(outbox.user_id, accepted)))[0]).toMatchObject({
      status: 'completed',
    });
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS fixture_pause_failure ON ${drainState}`);
    await db.execute(sql`DROP FUNCTION IF EXISTS fixture_pause_failure()`);
    await db.execute(sql`DROP SEQUENCE IF EXISTS fixture_pause_failure_seq`);
  }
});

it('preserves a rejection reason that is undefined', async () => {
  const ids = ['undefined-reject-a', 'undefined-reject-b'];
  await seedAccounts(ids);
  await seedContinuityProofs([ids[0]]);
  const restoreEnvironment = stageContinuityEnvironment();
  const read = jest.spyOn(utsAccountOperator, 'readImportContinuity').mockRejectedValue(undefined);
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  try {
    for (const id of ids) await enqueueUtsAccountImport(id);
    const outcome = await drainUtsAccounts(all, send, deadline()).then(
      () => 'resolved',
      reason => reason
    );
    expect(outcome).toBeUndefined();
    expect((await db.select().from(outbox).where(eq(outbox.user_id, ids[1])))[0]).toMatchObject({
      status: 'completed',
    });
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('keeps the upfront longest cooldown when the long row fails to settle', async () => {
  const [long, short] = ['cooldown-long', 'cooldown-short'];
  await seedAccounts([long, short]);
  for (const id of [long, short]) await enqueueUtsAccountImport(id);
  await db.execute(
    sql`ALTER TABLE ${outbox} ADD CONSTRAINT reject_fixture_long CHECK (NOT (user_id = 'cooldown-long' AND last_outcome IS NOT NULL))`
  );
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) => ({
      result: { outcome: 'unavailable' },
      status: 429,
      retryAfterMs: app_user_id === long ? 120_000 : 40_000,
    }));
  try {
    await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow();
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
    const [shortRow] = await db.select().from(outbox).where(eq(outbox.user_id, short));
    expect(shortRow.available_at.getTime() - Date.now()).toBeGreaterThan(35_000);
  } finally {
    await db.execute(sql`ALTER TABLE ${outbox} DROP CONSTRAINT reject_fixture_long`);
  }
});

it.each([
  { status: 429, throttled: 2, senderFailures: 0 },
  { status: 503, throttled: 0, senderFailures: 2 },
] as const)(
  'still honors a real $status reply that arrives after the deadline',
  async ({ status, throttled, senderFailures }) => {
    const ids = ['late-reply-a', 'late-reply-b'];
    await seedAccounts(ids);
    for (const id of ids) await enqueueUtsAccountImport(id);
    const controller = new AbortController();
    const send: SendUtsImport = async () => {
      // Both sends start before either aborts, so each row carries its own real reply.
      await Promise.resolve();
      controller.abort();
      return { result: { outcome: 'unavailable' }, status, retryAfterMs: 120_000 };
    };
    expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
      claimed_count: 2,
      completed_count: 0,
      retry_count: 2,
      throttled_count: throttled,
      sender_failure_count: senderFailures,
    });
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  }
);

it.each([
  [40_000, 120_000],
  [120_000, 40_000],
] as const)('keeps the longest pause of a wave (%i then %i)', async (firstMs, secondMs) => {
  const ids = Array.from(
    { length: UTS_IMPORT_BATCH_CONCURRENCY + 2 },
    (_, index) => `longest-pause-${index}`
  );
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  const delays = new Map([
    [ids[0], firstMs],
    [ids[1], secondMs],
  ]);
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) => {
      const retryAfterMs = delays.get(app_user_id);
      return retryAfterMs === undefined
        ? { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 }
        : { result: { outcome: 'unavailable' }, status: 429, retryAfterMs };
    });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: UTS_IMPORT_BATCH_CONCURRENCY,
    completed_count: UTS_IMPORT_BATCH_CONCURRENCY - 2,
    throttled_count: 2,
  });
  // Two rows stay due, and the longer pause blocks the next wave.
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({ claimed_count: 0 });
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  for (const [id, retryAfterMs] of delays) {
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
    expect(row.available_at.getTime() - Date.now()).toBeGreaterThan(retryAfterMs - 5_000);
  }
});

it('does not count a refusal whose claim was scrubbed before settlement', async () => {
  const id = 'scrubbed-refusal';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const send: SendUtsImport = async ({ app_user_id }) => {
    await db.transaction(tx => scrubUtsAccountImport(tx, app_user_id));
    return {
      result: { outcome: 'refused', error: 'identity_taken' },
      status: 409,
      retryAfterMs: 0,
    };
  };
  const result = await drainUtsAccounts(all, send, deadline());
  expect(result).toMatchObject({ claimed_count: 1, conflict_count: 0, invariant_failure_count: 1 });
  expect(result.refusals).toEqual({});
  expect(await db.select().from(outbox)).toEqual([
    expect.objectContaining({ user_id: null, status: 'deleted' }),
  ]);
});

it('claims around a due row another connection holds', async () => {
  const ids = ['locked-a', 'locked-b', 'locked-c'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  try {
    await db.transaction(async tx => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await tx
        .select({ key: outbox.subject_key })
        .from(outbox)
        .where(eq(outbox.user_id, ids[0]))
        .for('update');
      // A blocked claim means SKIP LOCKED is missing; bound it so the test fails instead of
      // holding the row lock until Jest's teardown timeout.
      const claim = claimUtsImportBatch(lease, all, 8);
      claim.catch(() => {});
      const claimed = await Promise.race([claim, sleep(1_000).then(() => 'blocked' as const)]);
      if (claimed === 'blocked') throw new Error('claim waited on the held row');
      expect(claimed.map(entry => entry.userId).sort()).toEqual([ids[1], ids[2]].sort());
    });
    const rest = await claimUtsImportBatch(lease, all, 8);
    expect(rest.map(entry => entry.userId).sort()).toEqual([ids[0]]);
  } finally {
    await releaseUtsImportDrain(lease);
  }
});

it('does not wait past the deadline for a stalled delivery', async () => {
  const ids = ['stall-a', 'stall-b'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const send: SendUtsImport = () => {
    started.resolve();
    return new Promise<never>(() => {});
  };
  const drain = drainUtsAccounts(all, send, controller.signal);
  await started.promise;
  controller.abort();
  expect(await drain).toMatchObject({
    claimed_count: 2,
    completed_count: 0,
    retry_count: 0,
    sender_failure_count: 0,
    throttled_count: 0,
  });
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeLessThan(1_500);
  // Both requests were already sent when the tick aborted, so both claims stay fenced.
  const stalled = await db.select({ status: outbox.status, claimId: outbox.claim_id }).from(outbox);
  expect(stalled).toHaveLength(2);
  expect(stalled.filter(row => row.claimId !== null)).toHaveLength(2);
});

it('keeps settling the wave when the first settlement fails', async () => {
  const ids = ['settle-first-a', 'settle-first-b', 'settle-first-c'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>().mockResolvedValue({
    result: { outcome: 'imported' },
    status: 200,
    retryAfterMs: 0,
  });
  // Sequences survive a rollback, so only the first settlement attempt fails.
  await db.execute(sql`CREATE SEQUENCE fixture_settle_failure_seq`);
  await db.execute(sql`
    CREATE FUNCTION fixture_settle_failure() RETURNS trigger AS $$
    BEGIN
      IF OLD.claim_id IS NOT NULL
        AND OLD.user_id IN ('settle-first-a', 'settle-first-b', 'settle-first-c') THEN
        IF nextval('fixture_settle_failure_seq') = 1 THEN
          RAISE EXCEPTION 'fixture first settlement failure';
        END IF;
      END IF;
      RETURN NEW;
    END;
    $$ LANGUAGE plpgsql
  `);
  await db.execute(
    sql`CREATE TRIGGER fixture_settle_failure BEFORE UPDATE ON ${outbox} FOR EACH ROW EXECUTE FUNCTION fixture_settle_failure()`
  );
  try {
    const failure = await drainUtsAccounts(all, send, deadline()).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.cause).toMatchObject({
      message: expect.stringContaining('fixture first settlement failure'),
    });
    expect(
      await db.select({ status: outbox.status }).from(outbox).where(inArray(outbox.user_id, ids))
    ).toEqual(
      expect.arrayContaining([
        { status: 'completed' },
        { status: 'completed' },
        { status: 'pending' },
      ])
    );
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS fixture_settle_failure ON ${outbox}`);
    await db.execute(sql`DROP FUNCTION IF EXISTS fixture_settle_failure()`);
    await db.execute(sql`DROP SEQUENCE IF EXISTS fixture_settle_failure_seq`);
  }
});

it('keeps a receiver cooldown when the paused row fails to settle', async () => {
  const [paused, accepted] = ['settle-paused', 'settle-accepted'];
  await seedAccounts([paused, accepted]);
  for (const id of [paused, accepted]) await enqueueUtsAccountImport(id);
  await db.execute(
    sql`ALTER TABLE ${outbox} ADD CONSTRAINT reject_fixture_settlement CHECK (NOT (user_id = 'settle-paused' AND last_outcome IS NOT NULL))`
  );
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) =>
      app_user_id === paused
        ? { result: { outcome: 'unavailable' }, status: 429, retryAfterMs: 120_000 }
        : { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 }
    );
  try {
    await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow();
    expect((await db.select().from(outbox).where(eq(outbox.user_id, accepted)))[0]).toMatchObject({
      status: 'completed',
    });
    // The receiver cooldown commits before the rows settle, so its own failed settlement keeps it.
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
    const [failed] = await db.select().from(outbox).where(eq(outbox.user_id, paused));
    expect(failed).toMatchObject({ status: 'pending' });
    expect(failed.claim_id).not.toBeNull();
  } finally {
    await db.execute(sql`ALTER TABLE ${outbox} DROP CONSTRAINT reject_fixture_settlement`);
  }
});

it('delivers the healthy accounts of a wave when one account cannot be built', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const [broken, healthy] = ['mirror-build-broken', 'mirror-build-healthy'];
  await seedAccounts([broken, healthy]);
  // A timestamp JavaScript cannot represent fails the account's own build, not the wave read.
  await db
    .update(user_auth_provider)
    .set({ created_at: 'infinity' })
    .where(eq(user_auth_provider.kilo_user_id, broken));
  for (const id of [healthy, broken]) await enqueueUtsAccountImport(id);
  await makeDueInOrder([healthy, broken]);
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async snapshot => ({
      result: { outcome: 'imported', source_version: snapshot.source_version },
      status: 200,
      retryAfterMs: 0,
    }));
  await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow();
  expect(send).toHaveBeenCalledTimes(1);
  expect(send.mock.calls[0][0].app_user_id).toBe(healthy);
  expect((await db.select().from(outbox).where(eq(outbox.user_id, healthy)))[0]).toMatchObject({
    status: 'completed',
  });
  expect((await db.select().from(outbox).where(eq(outbox.user_id, broken)))[0]).toMatchObject({
    status: 'pending',
    claim_id: null,
    last_outcome: 'work_budget',
  });
});

it('delivers qualified accounts when the continuity readback throws', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const [qualifying, plain] = ['mirror-readback-throws', 'mirror-readback-plain'];
  await seedAccounts([qualifying, plain]);
  await seedContinuityProofs([qualifying]);
  const restoreEnvironment = stageContinuityEnvironment();
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockRejectedValue(new Error('fixture readback failure'));
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async snapshot => ({
      result: { outcome: 'imported', source_version: snapshot.source_version },
      status: 200,
      retryAfterMs: 0,
    }));
  try {
    for (const id of [plain, qualifying]) await enqueueUtsAccountImport(id);
    await makeDueInOrder([plain, qualifying]);
    await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow(
      'fixture readback failure'
    );
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0].app_user_id).toBe(plain);
    expect((await db.select().from(outbox).where(eq(outbox.user_id, plain)))[0]).toMatchObject({
      status: 'completed',
    });
    expect((await db.select().from(outbox).where(eq(outbox.user_id, qualifying)))[0]).toMatchObject(
      { status: 'pending', claim_id: null, last_outcome: 'work_budget' }
    );
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('delivers qualified accounts when the qualifying re-read transaction rejects', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const [qualifying, plain] = ['mirror-reread-rejects', 'mirror-reread-plain'];
  await seedAccounts([qualifying, plain]);
  await seedContinuityProofs([qualifying]);
  const restoreEnvironment = stageContinuityEnvironment();
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async snapshot => ({
      result: { outcome: 'imported', source_version: snapshot.source_version },
      status: 200,
      retryAfterMs: 0,
    }));
  try {
    for (const id of [plain, qualifying]) await enqueueUtsAccountImport(id);
    await makeDueInOrder([plain, qualifying]);
    const read = jest
      .spyOn(utsAccountOperator, 'readImportContinuity')
      .mockResolvedValue(continuityQualified);
    // The first read-only transaction is the wave's initial snapshot read; the second is the
    // qualifying re-read, which fails as a whole.
    const transaction = db.transaction;
    const alternate = jest
      .spyOn(db, 'transaction')
      .mockImplementationOnce(transaction)
      .mockImplementationOnce(() => Promise.reject(new Error('fixture re-read failure')));
    try {
      await expect(drainUtsAccounts(all, send, deadline())).rejects.toThrow(
        'fixture re-read failure'
      );
      expect(send).toHaveBeenCalledTimes(1);
      expect(send.mock.calls[0][0].app_user_id).toBe(plain);
      expect((await db.select().from(outbox).where(eq(outbox.user_id, plain)))[0]).toMatchObject({
        status: 'completed',
      });
      expect(
        (await db.select().from(outbox).where(eq(outbox.user_id, qualifying)))[0]
      ).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'work_budget' });
    } finally {
      alternate.mockRestore();
      read.mockRestore();
    }
  } finally {
    restoreEnvironment();
  }
});

/** Peak number of database transactions open together while `run` executes. */
async function peakConcurrentTransactions(run: () => Promise<unknown>): Promise<number> {
  const original = db.transaction;
  let inFlight = 0;
  let peak = 0;
  const transactions = jest.spyOn(db, 'transaction').mockImplementation(((
    work: (connection: unknown) => Promise<unknown>,
    config?: unknown
  ) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    return Reflect.apply(original, db, [work, config]).finally(() => {
      inFlight -= 1;
    });
  }) as never);
  try {
    await run();
  } finally {
    transactions.mockRestore();
  }
  return peak;
}

it('settles a wave four rows at a time', async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `settle-width-${index}`);
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockResolvedValue({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
  const peak = await peakConcurrentTransactions(async () => {
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: ids.length,
      completed_count: ids.length,
      invariant_failure_count: 0,
    });
  });
  // Two chunks of four: the wave never opens more settle transactions than the pool headroom.
  expect(peak).toBe(4);
});

it('writes the drain cooldown only when a settlement carries one', async () => {
  const ids = ['cooldown-zero', 'cooldown-paused'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  const [first] = await claimUtsImportBatch(lease, all, 1);
  if (!first) throw new Error('missing claim');
  await db
    .update(drainState)
    .set({ next_dispatch_at: new Date(0) })
    .where(eq(drainState.singleton, true));
  expect(await settleUtsImport(lease, first, { status: 'completed', reason: 'imported' }, 0)).toBe(
    'completed'
  );
  // No cooldown: the singleton row keeps its value, so concurrent settles never queue on it.
  const [zero] = await db.select().from(drainState);
  expect(zero.next_dispatch_at.getTime()).toBe(0);

  const [second] = await claimUtsImportBatch(lease, all, 1);
  if (!second) throw new Error('missing paused claim');
  expect(
    await settleUtsImport(
      lease,
      second,
      { status: 'pending', reason: 'throttled', retryMs: 5_000 },
      30_000
    )
  ).toBe('pending');
  const [paused] = await db.select().from(drainState);
  expect(paused.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(25_000);
});

it('claims a row for longer than one tick can run', async () => {
  const id = 'claim-window';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  if ((await claimUtsImportBatch(lease, all, 1)).length === 0) throw new Error('missing claim');
  const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
  // A tick may run for 240 s, so its claim must outlast that whole budget.
  const remainingMs = row.available_at.getTime() - Date.now();
  expect(remainingMs).toBeGreaterThan(290_000);
  expect(remainingMs).toBeLessThan(310_000);
});

it('settles a valid claim when the fallback cooldown lost the lease', async () => {
  const id = 'fallback-cooldown';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  const [claim] = await claimUtsImportBatch(lease, all, 1);
  if (!claim) throw new Error('missing claim');
  await db
    .update(drainState)
    .set({ lease_expires_at: new Date(0), next_dispatch_at: new Date(0) })
    .where(eq(drainState.singleton, true));
  // The best-effort cooldown write cannot take an expired lease, but the row's own claim fence
  // still settles it instead of leaving the claim for the full claim window.
  expect(
    await settleUtsImport(
      lease,
      claim,
      { status: 'pending', reason: 'throttled', retryMs: 120_000 },
      120_000
    )
  ).toBe('pending');
  const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
  expect(row).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'throttled' });
  expect(row.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime()).toBe(0);
});

it('settles a row without waiting on the drain state lock', async () => {
  const id = 'settle-unlocked';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('missing lease');
  const [claim] = await claimUtsImportBatch(lease, all, 1);
  if (!claim) throw new Error('missing claim');
  const held = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const holder = db.transaction(async tx => {
    await tx
      .select({ singleton: drainState.singleton })
      .from(drainState)
      .where(eq(drainState.singleton, true))
      .for('update');
    held.resolve();
    await release.promise;
  });
  // A holder setup failure rejects the wait instead of hanging it.
  holder.catch(error => held.reject(error));
  let outcome: unknown = 'blocked';
  let settlement: Promise<UtsImportStatus | null> | undefined;
  try {
    // The holder must own the row lock before the settlement starts competing with it.
    await held.promise;
    settlement = settleUtsImport(lease, claim, { status: 'completed', reason: 'imported' }, 0);
    outcome = await Promise.race([settlement, sleep(1_000).then(() => 'blocked' as const)]);
  } finally {
    // Never leave the row lock for afterEach to wait on, even when the settlement rejects early.
    release.resolve();
    await holder.catch(() => undefined);
    await settlement?.catch(() => undefined);
  }
  expect(outcome).toBe('completed');
});

it('renews its lease at every wave so a tick outlives one lease window', async () => {
  const ids = Array.from(
    { length: UTS_IMPORT_BATCH_CONCURRENCY + 1 },
    (_, index) => `renew-${index}`
  );
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  let expired = false;
  const send: SendUtsImport = async () => {
    if (!expired) {
      expired = true;
      // The first wave outlives the whole 75 s lease window before its rows settle.
      await db
        .update(drainState)
        .set({ lease_expires_at: sql`clock_timestamp() - interval '1 second'` })
        .where(eq(drainState.singleton, true));
    }
    return { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 };
  };
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: ids.length,
    completed_count: ids.length,
    invariant_failure_count: 0,
  });
  const rows = await db.select({ status: outbox.status }).from(outbox);
  expect(rows).toEqual(ids.map(() => ({ status: 'completed' })));
});

it('does not claim a wave after the deadline aborts its renewal', async () => {
  const id = 'renew-aborted';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const controller = new AbortController();
  const actual = jest.requireActual<typeof accountImportOutboxModule>('./account-import-outbox');
  const renew = jest.mocked(renewUtsImportDrain);
  let first = true;
  renew.mockImplementation(async leaseId => {
    if (first) {
      first = false;
      controller.abort();
      return true;
    }
    return actual.renewUtsImportDrain(leaseId);
  });
  try {
    const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>();
    expect(await drainUtsAccounts(all, send, controller.signal)).toMatchObject({
      claimed_count: 0,
    });
    expect(send).not.toHaveBeenCalled();
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
    // The aborted tick must not spend an attempt on a claim it cannot use.
    expect(row.attempts).toBe(0);
    expect(row.claim_id).toBeNull();
  } finally {
    renew.mockImplementation(actual.renewUtsImportDrain);
  }
});

it('does not dispatch when the renewal returns after the wave cutoff', async () => {
  const id = 'renew-late';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const actual = jest.requireActual<typeof accountImportOutboxModule>('./account-import-outbox');
  const renew = jest.mocked(renewUtsImportDrain);
  let calls = 0;
  let elapsed = 0;
  let committedLate = false;
  let successor: { id: string; expiresAt: number } | undefined;
  // The monotonic clock is what bounds the window, so make the renewal outlive it.
  const monotonic = jest.spyOn(performance, 'now').mockImplementation(() => elapsed);
  renew.mockImplementation(async (leaseId, options) => {
    calls += 1;
    if (calls !== 2) return actual.renewUtsImportDrain(leaseId, options);
    // The renewal commits while this tick still owns the lease, then a successor takes over and
    // this caller only returns after the measured dispatch window has already closed.
    committedLate = await actual.renewUtsImportDrain(leaseId, options);
    await db
      .update(drainState)
      .set({ lease_expires_at: new Date(0) })
      .where(eq(drainState.singleton, true));
    const lease = await acquireUtsImportDrain();
    if (!lease) throw new Error('missing successor lease');
    const [row] = await db.select().from(drainState);
    successor = { id: lease, expiresAt: row.lease_expires_at.getTime() };
    elapsed = UTS_IMPORT_LEASE_MS;
    return committedLate;
  });
  try {
    const send = jest
      .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
      .mockResolvedValue({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: 1,
      completed_count: 0,
      retry_count: 0,
      invariant_failure_count: 0,
    });
    expect(committedLate).toBe(true);
    expect(send).not.toHaveBeenCalled();
    if (!successor) throw new Error('missing successor');
    const [state] = await db.select().from(drainState);
    expect(state.lease_id).toBe(successor.id);
    expect(state.lease_expires_at.getTime()).toBe(successor.expiresAt);
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
    expect(row).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'work_budget' });
  } finally {
    renew.mockImplementation(actual.renewUtsImportDrain);
    monotonic.mockRestore();
  }
});

it('ends the wave at the dispatch cutoff while the tick stays live', async () => {
  const id = 'wave-cutoff';
  await seedAccounts([id]);
  await enqueueUtsAccountImport(id);
  const tick = new AbortController();
  const started = Promise.withResolvers<void>();
  const send = jest.fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>(() => {
    started.resolve();
    return new Promise<never>(() => {});
  });
  jest.useFakeTimers({ doNotFake: [...fakeOnlyDateAndTimeouts.doNotFake] });
  try {
    const drain = drainUtsAccounts(all, send, tick.signal);
    await started.promise;
    jest.advanceTimersByTime(UTS_IMPORT_LEASE_MS);
    expect(await drain).toMatchObject({
      claimed_count: 1,
      completed_count: 0,
      retry_count: 0,
      invariant_failure_count: 0,
    });
    // Only the wave timer fired: the request was already sent, so its claim stays fenced.
    expect(send).toHaveBeenCalledTimes(1);
    expect(tick.signal.aborted).toBe(false);
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, id));
    expect(row).toMatchObject({ status: 'pending', claim_id: expect.any(String) });
    expect(row.last_outcome).toBeNull();
  } finally {
    jest.useRealTimers();
  }
});

it('stops before dispatch when a snapshot load loses the lease', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const qualified = 'fence-qualified';
  await seedAccounts([qualified]);
  await seedContinuityProofs([qualified]);
  const restoreEnvironment = stageContinuityEnvironment();
  let successor: string | undefined;
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockImplementation(async () => {
      // A newer tick takes the lease while this wave is still reading its snapshot.
      await db
        .update(drainState)
        .set({ lease_expires_at: new Date(0) })
        .where(eq(drainState.singleton, true));
      const lease = await acquireUtsImportDrain();
      if (!lease) throw new Error('missing successor lease');
      successor = lease;
      return continuityQualified;
    });
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockResolvedValue({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
  try {
    await enqueueUtsAccountImport(qualified);
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: 1,
      completed_count: 0,
      retry_count: 0,
      invariant_failure_count: 0,
    });
    // The renewal before dispatch failed, so no UTS call goes out beside the new lease owner.
    expect(send).not.toHaveBeenCalled();
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, qualified));
    expect(row).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'work_budget' });
    if (!successor) throw new Error('missing successor');
    const [state] = await db.select().from(drainState);
    expect(state.lease_id).toBe(successor);
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('stops a claimed wave when a receiver cooldown lands during its snapshot load', async () => {
  process.env.UTS_WEB_ACCOUNT_COPY = 'on';
  const qualified = 'cooldown-during-load';
  await seedAccounts([qualified]);
  await seedContinuityProofs([qualified]);
  const restoreEnvironment = stageContinuityEnvironment();
  const read = jest
    .spyOn(utsAccountOperator, 'readImportContinuity')
    .mockImplementation(async () => {
      // Another tick records a 429 pause while this wave is still reading its snapshot.
      expect(await pauseUtsImportDrain(120_000)).toBe(true);
      return continuityQualified;
    });
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockResolvedValue({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
  try {
    await enqueueUtsAccountImport(qualified);
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: 1,
      completed_count: 0,
      retry_count: 0,
      invariant_failure_count: 0,
    });
    // The cooldown gate on the dispatch renewal stops the claimed row before any UTS call.
    expect(send).not.toHaveBeenCalled();
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, qualified));
    expect(row).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'work_budget' });
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  } finally {
    read.mockRestore();
    restoreEnvironment();
  }
});

it('stops at the next wave when another tick takes the lease', async () => {
  const ids = Array.from(
    { length: UTS_IMPORT_BATCH_CONCURRENCY + 1 },
    (_, index) => `takeover-${index}`
  );
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  let successor: { id: string; expiresAt: number } | undefined;
  let stolen = false;
  const send: SendUtsImport = async () => {
    if (!stolen) {
      stolen = true;
      // A newer tick frees this lease and acquires it through the same API the cron uses.
      await db
        .update(drainState)
        .set({ lease_expires_at: new Date(0) })
        .where(eq(drainState.singleton, true));
      const lease = await acquireUtsImportDrain();
      if (!lease) throw new Error('missing successor lease');
      const [row] = await db.select().from(drainState);
      successor = { id: lease, expiresAt: row.lease_expires_at.getTime() };
    }
    return { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 };
  };
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: UTS_IMPORT_BATCH_CONCURRENCY,
    completed_count: UTS_IMPORT_BATCH_CONCURRENCY,
    invariant_failure_count: 0,
  });
  if (!successor) throw new Error('missing successor');
  // The old tick stops without throwing; its stale renewal and release leave the successor's exact
  // lease intact.
  const [state] = await db.select().from(drainState);
  expect(state.lease_id).toBe(successor.id);
  expect(state.lease_expires_at.getTime()).toBe(successor.expiresAt);
  const rows = await db.select({ status: outbox.status }).from(outbox);
  expect(rows.filter(row => row.status === 'pending')).toHaveLength(1);
  expect(rows.filter(row => row.status === 'completed')).toHaveLength(UTS_IMPORT_BATCH_CONCURRENCY);
});

it('records a receiver cooldown after another tick takes the lease', async () => {
  const ids = ['pause-taken-a', 'pause-taken-b'];
  const late = 'pause-taken-c';
  await seedAccounts([...ids, late]);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  let successor: { id: string; expiresAt: number } | undefined;
  let stolen = false;
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) => {
      if (!stolen) {
        stolen = true;
        // The takeover lands after dispatch started, so the old tick no longer owns the lease.
        await db
          .update(drainState)
          .set({ lease_expires_at: new Date(0) })
          .where(eq(drainState.singleton, true));
        const lease = await acquireUtsImportDrain();
        if (!lease) throw new Error('missing successor lease');
        const [row] = await db.select().from(drainState);
        successor = { id: lease, expiresAt: row.lease_expires_at.getTime() };
        // A row that arrives after this wave claimed stays due for the successor.
        await enqueueUtsAccountImport(late);
      }
      return app_user_id === ids[0]
        ? { result: { outcome: 'unavailable' }, status: 429, retryAfterMs: 120_000 }
        : { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 };
    });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: 2,
    completed_count: 1,
    retry_count: 1,
    throttled_count: 1,
    invariant_failure_count: 0,
  });
  if (!successor) throw new Error('missing successor');
  const [state] = await db.select().from(drainState);
  // The receiver pause is a fact every tick honors; it advances without touching the lease.
  expect(state.lease_id).toBe(successor.id);
  expect(state.lease_expires_at.getTime()).toBe(successor.expiresAt);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  // The successor's claim gate honors that cooldown, then claims once it is cleared.
  expect(await claimUtsImportBatch(successor.id, all, 1)).toEqual([]);
  await db
    .update(drainState)
    .set({ next_dispatch_at: new Date(0) })
    .where(eq(drainState.singleton, true));
  expect((await claimUtsImportBatch(successor.id, all, 1)).map(claim => claim.userId)).toEqual([
    late,
  ]);
  const [throttled] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
  expect(throttled).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'throttled' });
  expect(throttled.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  const [completed] = await db.select().from(outbox).where(eq(outbox.user_id, ids[1]));
  expect(completed.status).toBe('completed');
});

it('records the receiver cooldown when the lease expired before the pause', async () => {
  const ids = ['pause-expired-a', 'pause-expired-b'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) => {
      if (app_user_id === ids[0]) {
        // The lease expires while the wave is still delivering, without a successor taking it.
        await db
          .update(drainState)
          .set({ lease_expires_at: new Date(0) })
          .where(eq(drainState.singleton, true));
        return { result: { outcome: 'unavailable' }, status: 429, retryAfterMs: 120_000 };
      }
      return { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 };
    });
  expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
    claimed_count: 2,
    completed_count: 1,
    retry_count: 1,
    throttled_count: 1,
    invariant_failure_count: 0,
  });
  // The pause write does not require the lease, so the receiver cooldown is still recorded.
  const [state] = await db.select().from(drainState);
  expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  const [throttled] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
  expect(throttled).toMatchObject({ status: 'pending', claim_id: null, last_outcome: 'throttled' });
  expect(throttled.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
});

it('keeps settling when the lease expires right after the wave pause', async () => {
  const ids = ['pause-expiry-a', 'pause-expiry-b'];
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  // Expire the lease the moment the wave records its receiver pause, before the settlements run.
  await db.execute(
    sql`CREATE OR REPLACE FUNCTION expire_fixture_lease() RETURNS trigger AS $$
        BEGIN
          IF NEW.next_dispatch_at > OLD.next_dispatch_at THEN
            NEW.lease_expires_at := clock_timestamp() - interval '1 second';
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`
  );
  await db.execute(
    sql`CREATE TRIGGER expire_fixture_lease BEFORE UPDATE ON ${drainState}
        FOR EACH ROW EXECUTE FUNCTION expire_fixture_lease()`
  );
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockImplementation(async ({ app_user_id }) =>
      app_user_id === ids[0]
        ? { result: { outcome: 'unavailable' }, status: 429, retryAfterMs: 120_000 }
        : { result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 }
    );
  try {
    expect(await drainUtsAccounts(all, send, deadline())).toMatchObject({
      claimed_count: 2,
      completed_count: 1,
      retry_count: 1,
      throttled_count: 1,
      invariant_failure_count: 0,
    });
    // The committed pause already owns the cooldown, so the expired lease cannot strand the claim.
    const [throttled] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
    expect(throttled).toMatchObject({
      status: 'pending',
      claim_id: null,
      last_outcome: 'throttled',
    });
    expect(throttled.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
    const [completed] = await db.select().from(outbox).where(eq(outbox.user_id, ids[1]));
    expect(completed.status).toBe('completed');
    const [state] = await db.select().from(drainState);
    expect(state.next_dispatch_at.getTime() - Date.now()).toBeGreaterThan(115_000);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS expire_fixture_lease ON ${drainState}`);
    await db.execute(sql`DROP FUNCTION IF EXISTS expire_fixture_lease()`);
  }
});

it('settles later chunks when a settlement in the first chunk fails', async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `chunk-${index}`);
  await seedAccounts(ids);
  for (const id of ids) await enqueueUtsAccountImport(id);
  await makeDueInOrder(ids);
  // Fail whichever settlement runs first, independent of the claimed rows' order: claims set a
  // claim, while settlements clear it, so only the first settlement hits the sequence.
  await db.execute(sql`CREATE SEQUENCE fixture_settle_hit`);
  await db.execute(
    sql`CREATE OR REPLACE FUNCTION fail_first_settlement() RETURNS trigger AS $$
        BEGIN
          IF NEW.claim_id IS NULL AND OLD.claim_id IS NOT NULL THEN
            IF nextval('fixture_settle_hit') = 1 THEN
              RAISE EXCEPTION 'fixture first settlement';
            END IF;
          END IF;
          RETURN NEW;
        END $$ LANGUAGE plpgsql`
  );
  await db.execute(
    sql`CREATE TRIGGER fail_first_settlement BEFORE UPDATE ON ${outbox}
        FOR EACH ROW EXECUTE FUNCTION fail_first_settlement()`
  );
  const send = jest
    .fn<ReturnType<SendUtsImport>, Parameters<SendUtsImport>>()
    .mockResolvedValue({ result: { outcome: 'imported' }, status: 200, retryAfterMs: 0 });
  try {
    let failure: unknown = undefined;
    const peak = await peakConcurrentTransactions(async () => {
      await drainUtsAccounts(all, send, deadline()).catch(error => {
        failure = error;
      });
    });
    expect(failure).toBeInstanceOf(Error);
    expect(peak).toBe(4);
    const settled = await db
      .select({ status: outbox.status, claimId: outbox.claim_id })
      .from(outbox)
      .where(inArray(outbox.user_id, ids));
    // One row of the first chunk keeps its claim; every sibling, including the whole second chunk,
    // settles before the drain rejects.
    expect(settled.filter(row => row.status === 'completed')).toHaveLength(7);
    expect(settled.filter(row => row.status === 'pending' && row.claimId !== null)).toHaveLength(1);
  } finally {
    await db.execute(sql`DROP TRIGGER IF EXISTS fail_first_settlement ON ${outbox}`);
    await db.execute(sql`DROP FUNCTION IF EXISTS fail_first_settlement()`);
    await db.execute(sql`DROP SEQUENCE IF EXISTS fixture_settle_hit`);
  }
});
