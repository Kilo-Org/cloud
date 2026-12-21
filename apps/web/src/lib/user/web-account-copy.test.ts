import { and, eq, inArray, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  kilocode_users,
  uts_account_import_outbox as copyOutbox,
  uts_web_authority_outbox as authorityOutbox,
  uts_web_authority_versions as versions,
  uts_account_import_drain_state as drainState,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  insertTestUser as seedTestUser,
  insertTestUserAndGoogleAuth,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { clearUtsCopyFixtures } from '@/tests/helpers/uts-copy-fixtures';
import { unblockBulkBlockedUsers } from '@/lib/abuse/bulkBlock';
import { UTS_ENDPOINTS, SubjectOperationRequestSchema } from '@kilocode/uts-contracts';
import { stsServiceToken } from '@kilocode/web-shared/lib/sts-service-tokens';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { drainUtsAccounts } from '@kilocode/web-shared/lib/uts-bff/account-import-drain';
import { loadWebAccountMirrors } from '@kilocode/web-shared/lib/uts-bff/account-snapshot';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';
import {
  acquireUtsImportDrain,
  claimUtsImportBatch,
  releaseUtsImportDrain,
  settleUtsImport,
  settleUtsImportBatch,
} from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import {
  advanceUserAuthorityVersion,
  enqueueUserAuthority,
  readUserAuthorityVersion,
  withWebAuthorityWriter,
} from '@kilocode/web-shared/lib/uts-bff/web-authority-outbox';
import { blockUser } from './block';
import { disableUserAccessForDeletion } from './deletion-queue/deletion-access';

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/sts-service-tokens'),
  stsServiceToken: jest.fn(async () => 'fixture-workload-token'),
}));

jest.mock('@vercel/functions', () => {
  const waitUntilPromises: Promise<unknown>[] = [];
  return {
    ...jest.requireActual<object>('@vercel/functions'),
    waitUntil: (promise: Promise<unknown>) => {
      waitUntilPromises.push(promise);
    },
    waitUntilPromises,
  };
});

const waitUntilPromises = (
  jest.requireMock('@vercel/functions') as { waitUntilPromises: Promise<unknown>[] }
).waitUntilPromises;

/** Lets every background delivery scheduled so far settle before the test reads its effects. */
async function settleBackgroundDeliveries() {
  while (waitUntilPromises.length > 0) await Promise.all(waitUntilPromises.splice(0));
}

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_BROWSER_SESSIONS: 'on',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
});

const fixtures = new Set<string>();

async function insertTestUser() {
  const user = await seedTestUser();
  fixtures.add(user.id);
  return user;
}

afterEach(async () => {
  await settleBackgroundDeliveries();
  jest.restoreAllMocks();
  await clearUtsCopyFixtures([...fixtures]);
  fixtures.clear();
});

it('rolls back the block, dirty version, and unsent revoke together', async () => {
  const user = await insertTestUser();
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  await expect(
    withWebAuthorityWriter(async tx => {
      expect(await blockUser({ kiloUserId: user.id, reason: 'fixture', dbOrTx: tx })).toBe(true);
      const marker = await tx.query.uts_account_import_outbox.findFirst({
        where: eq(copyOutbox.user_id, user.id),
      });
      expect(marker?.source_version).toBeGreaterThan(0);
      expect(await readUserAuthorityVersion(tx, user.id)).toMatchObject({
        version: marker?.source_version,
        lastInvalidatingVersion: marker?.source_version,
      });
      expect(fetch).not.toHaveBeenCalled();
      throw new Error('abort the source write');
    })
  ).rejects.toThrow('abort the source write');
  const [unblocked] = await db
    .select({ blocked: kilocode_users.blocked_at })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, user.id));
  expect(unblocked.blocked).toBeNull();
  expect(
    await db.query.uts_account_import_outbox.findFirst({ where: eq(copyOutbox.user_id, user.id) })
  ).toBeUndefined();
  expect(
    await db.query.uts_web_authority_versions.findFirst({ where: eq(versions.subject, user.id) })
  ).toBeUndefined();
  expect(
    await db.query.uts_web_authority_outbox.findFirst({
      where: eq(authorityOutbox.subject, user.id),
    })
  ).toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['production', 'access_block'],
  ['production', 'account_deleted'],
] as const)(
  'sends %s %s during a browser rollback and retries the same operation',
  async (environment, reason) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: 'production',
      VERCEL_TARGET_ENV: environment,
      UTS_BROWSER_SESSIONS: 'off',
    });
    jest.mocked(stsServiceToken).mockClear();
    const user = await insertTestUser();
    const [{ subject_key }] = await keyUtsImportSubjects([user.id]);
    const calls: {
      path: string;
      operation: string;
      reason: string;
      blocked: boolean;
      status?: string;
    }[] = [];
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin !== UTS_ENDPOINTS[environment].issuer)
        throw new Error('Unexpected origin');
      const payload = SubjectOperationRequestSchema.parse(await request.json());
      const [source] = await db
        .select({ blocked: kilocode_users.blocked_at })
        .from(kilocode_users)
        .where(eq(kilocode_users.id, payload.subject));
      const marker = await db.query.uts_account_import_outbox.findFirst({
        where: eq(copyOutbox.subject_key, subject_key),
      });
      calls.push({
        path: new URL(request.url).pathname,
        operation: payload.operation_id,
        reason: payload.reason,
        blocked: Boolean(source.blocked),
        status: marker?.status,
      });
      return calls.length === 1
        ? new Response(null, { status: 503 })
        : Response.json({ outcome: 'applied', operation_id: payload.operation_id });
    });

    if (reason === 'access_block') {
      await expect(blockUser({ kiloUserId: user.id, reason: 'fixture' })).resolves.toBe(true);
    } else {
      await withWebAuthorityWriter(tx =>
        disableUserAccessForDeletion(tx, {
          userId: user.id,
          requestedByKiloUserId: null,
          nowIso: new Date().toISOString(),
        })
      );
    }
    await settleBackgroundDeliveries();
    expect(calls).toEqual([
      {
        path: '/internal/subjects/revoke',
        operation: expect.any(String),
        reason,
        blocked: true,
        status: reason === 'access_block' ? 'pending' : 'deleted',
      },
    ]);
    const [{ operation_id, attempts }] = await db
      .select()
      .from(authorityOutbox)
      .where(and(eq(authorityOutbox.stream, 'user'), eq(authorityOutbox.subject, user.id)));
    expect({ operation_id, attempts }).toEqual({ operation_id: calls[0].operation, attempts: 1 });
    await db
      .update(authorityOutbox)
      .set({ due_at: sql`now()` })
      .where(eq(authorityOutbox.operation_id, operation_id));
    await expect(drainWebAuthority()).resolves.toMatchObject({
      done: 1,
    });
    expect(stsServiceToken).toHaveBeenCalledWith(environment, {
      audience: 'uts',
      scope: 'uts:subjects.revoke',
    });
    expect(calls).toEqual([calls[0], calls[0]]);
    expect(
      await db.query.uts_web_authority_outbox.findFirst({
        where: eq(authorityOutbox.operation_id, operation_id),
      })
    ).toBeUndefined();
  }
);

it('keeps the invalidation floor when a later positive mutation reopens the copy', async () => {
  const user = await insertTestUser();
  const { id } = user;
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  await withWebAuthorityWriter(tx =>
    enqueueUserAuthority(tx, id, {
      kind: 'end-browser-sessions',
      body: { actor: `user:${id}`, reason: 'sign_out' },
    })
  );
  await settleBackgroundDeliveries();
  const [old] = await db
    .update(copyOutbox)
    .set({ status: 'completed' })
    .where(eq(copyOutbox.user_id, id))
    .returning({ version: copyOutbox.source_version });
  await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, id));
  const current = await db.query.uts_account_import_outbox.findFirst({
    where: eq(copyOutbox.user_id, id),
  });
  expect(current).toMatchObject({ status: 'pending', attempts: 0 });
  expect(current?.source_version).toBeGreaterThan(old.version ?? 0);
  await db.transaction(async tx => {
    expect(await readUserAuthorityVersion(tx, id)).toMatchObject({
      version: current?.source_version,
      lastInvalidatingVersion: old.version,
    });
  });
});

it('does not let completion of a claimed copy erase a newer committed marker', async () => {
  const { id } = await insertTestUser();
  await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, id));
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('Expected to own the import lease');
  try {
    const [claim] = await claimUtsImportBatch(lease, { mode: 'canary', userId: id }, 1);
    if (!claim) throw new Error('Expected to claim the initial marker');
    await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, id));
    await expect(
      settleUtsImport(lease, claim, { status: 'completed', reason: 'imported' }, 0)
    ).resolves.toBe('pending');
    const [next] = await claimUtsImportBatch(lease, { mode: 'canary', userId: id }, 1);
    expect(next?.sourceVersion).toBeGreaterThan(claim.sourceVersion ?? 0);
    if (!next) throw new Error('Expected to claim the newer marker');
    await expect(
      settleUtsImport(lease, next, { status: 'completed', reason: 'imported' }, 0)
    ).resolves.toBe('completed');
  } finally {
    await releaseUtsImportDrain(lease);
    await db.delete(drainState).where(eq(drainState.singleton, true));
  }
});

it('claims a pending copy despite a dead blocking effect but waits for a live one', async () => {
  const { id } = await insertTestUser();
  await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, id));
  const [effect] = await db
    .insert(authorityOutbox)
    .values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: id,
      source_version: 999_999,
      kind: 'revoke',
      body: { actor: 'system:fixture', reason: 'access_block' },
    })
    .returning({ operation_id: authorityOutbox.operation_id });
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('Expected to own the import lease');
  try {
    await expect(claimUtsImportBatch(lease, { mode: 'canary', userId: id }, 1)).resolves.toEqual(
      []
    );
    await db
      .update(authorityOutbox)
      .set({ dead_reason: 'invalid_event' })
      .where(eq(authorityOutbox.operation_id, effect.operation_id));
    const [claim] = await claimUtsImportBatch(lease, { mode: 'canary', userId: id }, 1);
    expect(claim).toMatchObject({ userId: id });
  } finally {
    await releaseUtsImportDrain(lease);
    await db.delete(drainState).where(eq(drainState.singleton, true));
  }
});

it('leaves bulk unblock behind an unsettled block and keeps the invalidation floor', async () => {
  const { id } = await insertTestUser();
  const send = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(new Response(null, { status: 503 }));
  const reason = `fixture:${id}`;
  await expect(blockUser({ kiloUserId: id, reason })).resolves.toBe(true);
  await settleBackgroundDeliveries();
  const [blocked] = await db
    .select({ day: sql<string>`DATE(${kilocode_users.blocked_at})::text` })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, id));
  const floor = await db.transaction(tx => readUserAuthorityVersion(tx, id));
  await expect(unblockBulkBlockedUsers(reason, blocked.day, null)).resolves.toMatchObject({
    unblockedUserIds: [id],
  });
  await settleBackgroundDeliveries();
  expect(send).toHaveBeenCalledTimes(1);
  const unblocked = await db.transaction(tx => readUserAuthorityVersion(tx, id));
  expect(unblocked?.version).toBeGreaterThan(floor?.version ?? 0);
  expect(unblocked?.lastInvalidatingVersion).toBe(floor?.lastInvalidatingVersion);
  const effects = await db
    .select({ kind: authorityOutbox.kind, source_version: authorityOutbox.source_version })
    .from(authorityOutbox)
    .where(eq(authorityOutbox.subject, id))
    .orderBy(authorityOutbox.source_version);
  expect(effects.map(row => row.kind)).toEqual(['revoke', 'unblock']);
  // The explicit `unblock` subject operation lands strictly before the blocked-to-active
  // mirror snapshot the unblock queued: the snapshot carries the copy marker's version.
  const marker = await db.query.uts_account_import_outbox.findFirst({
    where: eq(copyOutbox.user_id, id),
  });
  expect(marker?.source_version).toBe(unblocked?.version);
  expect(effects[1]?.source_version).toBeLessThan(marker?.source_version ?? 0);
});

it('holds a claimed copy until its pending session end settles', async () => {
  const user = await insertTestUserAndGoogleAuth({ hosted_domain: 'example.test' });
  fixtures.add(user.id);
  const id = user.id;
  await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, id));
  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('Expected to own the import lease');
  try {
    const [claim] = await claimUtsImportBatch(lease, { mode: 'canary', userId: id }, 1);
    if (!claim) throw new Error('Expected to claim the copy');
    // The relink queues its session end after the claim was taken.
    await withWebAuthorityWriter(tx =>
      enqueueUserAuthority(tx, id, {
        kind: 'end-browser-sessions',
        body: { actor: `user:${id}`, reason: 'sign_out' },
      })
    );
    await settleBackgroundDeliveries();
    // The already-held claim cannot publish a snapshot the delayed effect would invalidate.
    await expect(loadWebAccountMirrors([id])).resolves.toEqual([
      { outcome: 'unsupported_snapshot', reason: 'authority_effect_pending' },
    ]);
    await expect(
      settleUtsImport(
        lease,
        claim,
        { status: 'pending', reason: 'authority_effect_pending', retryMs: 30_000 },
        0
      )
    ).resolves.toBe('pending');
  } finally {
    await releaseUtsImportDrain(lease);
    await db.delete(drainState).where(eq(drainState.singleton, true));
  }
  const send = jest.fn(async (snapshot: { source_version: number }) => ({
    status: 200,
    retryAfterMs: 0,
    result: { outcome: 'imported' as const, source_version: snapshot.source_version },
  }));
  // Once the session end settles, the drain publishes the replacement.
  await db
    .delete(authorityOutbox)
    .where(and(eq(authorityOutbox.subject, id), eq(authorityOutbox.kind, 'end-browser-sessions')));
  await expect(
    drainUtsAccounts({ mode: 'canary', userId: id }, send, AbortSignal.timeout(5000))
  ).resolves.toMatchObject({ completed_count: 1 });
  expect(send).toHaveBeenCalledTimes(1);
  await db.delete(drainState).where(eq(drainState.singleton, true));
});

test('settleUtsImport readmits a refused signaled claim and returns null for a stale claim', async () => {
  const id = `single-settle-${randomUUID().slice(0, 8)}`;
  await seedTestUser({ id, google_user_email: `${id}@gmail.com` });
  await db.insert(copyOutbox).values({
    subject_key: id,
    user_id: id,
    status: 'pending',
    source_version: 10,
  });

  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('Expected to own the import lease');
  try {
    const [claim] = await claimUtsImportBatch(lease, { mode: 'canary', userId: id }, 1);
    if (!claim) throw new Error('Expected to claim the copy');
    await db
      .update(copyOutbox)
      .set({ signaled_during_claim: true })
      .where(eq(copyOutbox.subject_key, id));

    await expect(
      settleUtsImport(lease, claim, { status: 'refused', reason: 'unsupported_provider' }, 0)
    ).resolves.toBe('pending');
    const admitted = await db.query.uts_account_import_outbox.findFirst({
      where: eq(copyOutbox.subject_key, id),
    });
    expect(admitted).toMatchObject({
      status: 'pending',
      attempts: 0,
      signaled_during_claim: false,
      claim_id: null,
      source_version: 10,
    });

    await expect(
      settleUtsImport(
        lease,
        { ...claim, claimId: randomUUID() },
        { status: 'completed', reason: 'imported', version: 15 },
        0
      )
    ).resolves.toBeNull();
  } finally {
    await releaseUtsImportDrain(lease);
    await db.delete(copyOutbox).where(eq(copyOutbox.subject_key, id));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, id));
    await db.delete(drainState).where(eq(drainState.singleton, true));
  }
});

test('settleUtsImportBatch settles completed, deleted, pending, refused-readmit, stale-version, and claim-fenced rows in one statement', async () => {
  const prefix = `batch-settle-${randomUUID().slice(0, 8)}`;
  const ids = Array.from({ length: 6 }, (_, i) => `${prefix}-${i}`);
  const [idCompleted, idDeleted, idPending, idRefusedSignaled, idNewerVersion, idStaleClaim] = ids;

  for (const id of ids) {
    await seedTestUser({ id, google_user_email: `${id}@gmail.com` });
  }
  await db.insert(copyOutbox).values(
    ids.map(id => ({
      subject_key: id,
      user_id: id,
      status: 'pending' as const,
      source_version: 10,
    }))
  );

  const lease = await acquireUtsImportDrain();
  if (!lease) throw new Error('Expected to own the import lease');
  try {
    const claims = await claimUtsImportBatch(lease, { mode: 'all' }, 10);
    const byId = new Map(claims.map(c => [c.subjectKey, c]));
    for (const id of ids) expect(byId.get(id)).toBeDefined();

    // Mutate signaled_during_claim on refused row, bump source_version on newer-version row,
    // and tamper claim_id on stale-claim row before settling in bulk.
    await db
      .update(copyOutbox)
      .set({ signaled_during_claim: true })
      .where(eq(copyOutbox.subject_key, idRefusedSignaled));
    await db
      .update(copyOutbox)
      .set({ source_version: 20 })
      .where(eq(copyOutbox.subject_key, idNewerVersion));

    const settled = await settleUtsImportBatch([
      {
        claim: byId.get(idCompleted)!,
        settlement: { status: 'completed', reason: 'imported', version: 15 },
      },
      {
        claim: byId.get(idDeleted)!,
        settlement: { status: 'deleted', reason: 'account_deleted' },
      },
      {
        claim: byId.get(idPending)!,
        settlement: { status: 'pending', reason: 'throttled', retryMs: 30_000 },
      },
      {
        claim: byId.get(idRefusedSignaled)!,
        settlement: { status: 'refused', reason: 'unsupported_provider' },
      },
      {
        claim: byId.get(idNewerVersion)!,
        settlement: { status: 'completed', reason: 'imported', version: 10 },
      },
      {
        claim: { ...byId.get(idStaleClaim)!, claimId: randomUUID() },
        settlement: { status: 'completed', reason: 'imported', version: 10 },
      },
    ]);

    expect(settled.get(idCompleted)).toBe('completed');
    expect(settled.get(idDeleted)).toBe('deleted');
    expect(settled.get(idPending)).toBe('pending');
    expect(settled.get(idRefusedSignaled)).toBe('pending');
    expect(settled.get(idNewerVersion)).toBe('pending');
    expect(settled.has(idStaleClaim)).toBe(false);

    const stored = await db.select().from(copyOutbox).where(inArray(copyOutbox.subject_key, ids));
    const storedById = new Map(stored.map(r => [r.subject_key, r]));
    expect(storedById.get(idCompleted)).toMatchObject({
      status: 'completed',
      source_version: 15,
      claim_id: null,
      last_outcome: 'imported',
    });
    expect(storedById.get(idDeleted)).toMatchObject({
      status: 'deleted',
      user_id: null,
      claim_id: null,
      last_outcome: 'account_deleted',
    });
    expect(storedById.get(idPending)).toMatchObject({
      status: 'pending',
      claim_id: null,
      last_outcome: 'throttled',
    });
    expect(storedById.get(idRefusedSignaled)).toMatchObject({
      status: 'pending',
      attempts: 0,
      signaled_during_claim: false,
      claim_id: null,
    });
    expect(storedById.get(idNewerVersion)).toMatchObject({
      status: 'pending',
      source_version: 20,
      attempts: 0,
      last_outcome: null,
    });
    // Claim fence left the tampered row untouched.
    expect(storedById.get(idStaleClaim)?.claim_id).toBe(byId.get(idStaleClaim)!.claimId);
  } finally {
    await releaseUtsImportDrain(lease);
    await db.delete(copyOutbox).where(inArray(copyOutbox.subject_key, ids));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, ids));
    await db.delete(drainState).where(eq(drainState.singleton, true));
  }
});
