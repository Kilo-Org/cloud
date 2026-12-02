import { createServer, type RequestListener } from 'node:http';
import { randomUUID } from 'node:crypto';
import { eq, inArray, isNotNull, sql } from 'drizzle-orm';
import {
  kilocode_users,
  organization_memberships as organizationMemberships,
  organizations,
  passkey_credentials as passkeyCredentials,
  user_auth_provider,
  uts_account_import_bulk_activation as activation,
  uts_account_import_bulk_checkpoint as checkpoints,
  uts_account_import_bulk_pacing as pacing,
  uts_account_import_bulk_partition as partitions,
  uts_account_import_bulk_range as ranges,
  uts_account_import_outbox as outbox,
  uts_web_authority_outbox as authorityOutbox,
  uts_web_authority_versions as authorityVersions,
} from '@kilocode/db/schema';
import {
  AccountImportBatchRequestSchema,
  accountImportSnapshotDigest,
  AuthorityImportAdmissionRequestSchema,
  UTS_ACCOUNT_IMPORT_BATCH_PATH,
  UTS_AUTHORITY_IMPORT_ADMISSION_PATH,
  createUtsAccountOperator,
  UTS_ACCOUNT_IMPORT_CONTINUITY_PATH,
} from '@kilocode/uts-contracts';
import { OPENAI_ISSUER } from '@kilocode/web-shared/lib/auth/openai/config';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { defineTestUserInsert } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { lockSsoDomainAuthorities } from '@kilocode/web-shared/lib/organizations/sso-domain-authority-lock';
import { runUtsBulkImport } from './account-import-bulk';
import { scanUtsBulkPartitionPage } from './account-import-bulk-scan';
import {
  acquireUtsBulkPartition,
  claimUtsBulkAccounts,
  listUtsBulkPartitions,
  releaseUtsBulkPartition,
  readUtsBulkRun,
  reserveUtsBulkDispatch,
  settleUtsBulkAccounts,
  setUtsBulkImportMode,
} from './account-import-bulk-state';
import { createUtsBulkImportTransport } from './account-import-bulk-transport';
import { keyUtsImportSubjects } from './account-import-key';
import { drainUtsAccounts } from './account-import-drain';
import { admitUtsImportPage, scrubUtsAccountImport } from './account-import-outbox';
import { createUtsImportContinuityReader } from './account-import-provider-registration';
import type { UtsBulkSend } from './account-import-bulk-transport';
import { loadUtsAccountSnapshot } from './account-snapshot';
import { isDeferredUtsImportSource } from './account-import-source';
import { holdsMatchImportVersions } from './web-authority-admission';
import { enrollWebAuthority } from './web-authority-enrollment';
import { advanceUserAuthorityVersion, enqueueSsoAuthority } from './web-authority-outbox';

const live = { mode: 'all', scan: 'd182-fixture' } as const;
const ids = ['10-fixture-uts-bulk', '10-fixture-uts-bulk-peer', '20-fixture-uts-bulk'];
const deadline = () => AbortSignal.timeout(10_000);

async function seed(userIds = ids) {
  const rows = userIds.map((id, index) =>
    defineTestUserInsert({
      id,
      google_user_email: `${userIds === ids ? id : `mixed-range-${index}`}@example.test`,
    })
  );
  await db.insert(kilocode_users).values(rows);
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

async function withHttp(handler: RequestListener, test: (issuer: string) => Promise<void>) {
  const server = createServer(handler);
  try {
    const ready = Promise.withResolvers<void>();
    server.listen(0, '127.0.0.1', ready.resolve);
    await ready.promise;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Missing fixture listener');
    await test(`http://127.0.0.1:${address.port}`);
  } finally {
    const done = Promise.withResolvers<void>();
    server.close(error => (error ? done.reject(error) : done.resolve()));
    await done.promise;
  }
}

beforeEach(async () => {
  await seed();
});

afterEach(async () => {
  await db.delete(activation).where(eq(activation.singleton, true));
  await db.delete(checkpoints).where(eq(checkpoints.scan, live.scan));
  await db
    .update(partitions)
    .set({ owner_id: null, lease_expires_at: sql`clock_timestamp()` })
    .where(isNotNull(partitions.owner_id));
  await db.delete(pacing).where(eq(pacing.singleton, true));
  const keys = await keyUtsImportSubjects(ids);
  await db.delete(outbox).where(
    inArray(
      outbox.subject_key,
      keys.map(row => row.subject_key)
    )
  );
  await db.delete(authorityOutbox).where(inArray(authorityOutbox.subject, ids));
  await db.delete(authorityVersions).where(inArray(authorityVersions.subject, ids));
  await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, ids));
  await db.delete(kilocode_users).where(inArray(kilocode_users.id, ids));
});

it('keeps dry-run separate, dispatches batches over HTTP and settles exact per-item outcomes', async () => {
  const dry = { ...live, mode: 'dry-run' } as const;
  await setUtsBulkImportMode({ ...dry, startsPerSecond: 500 });
  const noSend = jest.fn();
  expect(await runUtsBulkImport(dry, noSend, deadline())).toMatchObject({
    active: true,
    candidate_count: 3,
    eligible_count: 3,
    queued_count: 0,
    partition_count: 53,
    owner_lane_count: 32,
    finished_partitions: 53,
  });
  expect(noSend).not.toHaveBeenCalled();
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const calls: string[][] = [];
  await withHttp(
    async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body: { accounts: { app_user_id: string }[] } = JSON.parse(
        Buffer.concat(chunks).toString()
      );
      if (
        request.url !== '/internal/accounts/import-batch' ||
        request.headers.authorization !== 'Bearer fixture-web'
      ) {
        response.writeHead(403).end();
        return;
      }
      calls.push(body.accounts.map(row => row.app_user_id));
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          results: body.accounts
            .reverse()
            .map(({ app_user_id }) =>
              app_user_id === ids[1]
                ? { app_user_id, outcome: 'refused', error: 'email_taken' }
                : { app_user_id, outcome: 'imported', account_id: app_user_id }
            ),
        })
      );
    },
    async issuer => {
      const mint = jest.fn(async () => 'fixture-web');
      const send = createUtsBulkImportTransport({ issuer, mint });
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
        active: true,
        candidate_count: 3,
        eligible_count: 3,
        queued_count: 3,
        completed_count: 2,
        conflict_count: 1,
        dispatch_request_count: 2,
      });
      expect(calls.flat().sort()).toEqual([...ids].sort());
      expect(mint).toHaveBeenCalledTimes(2);
      expect(mint.mock.calls[0]).toEqual([{ audience: 'uts', scope: 'uts:accounts.import' }]);
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
        queued_count: 3,
        completed_count: 0,
        dispatch_request_count: 0,
      });
    }
  );
});

it('covers all 32 UUID lanes and spreads OAuth without duplicates or gaps', async () => {
  const uuidIds = Array.from(
    { length: 32 },
    (_, lane) => `${(lane * 8 + 4).toString(16).padStart(2, '0')}000000-0000-4000-8000-000000000000`
  );
  const githubIds = Array.from({ length: 9 }, (_, index) => `oauth/github:${index + 1}123`);
  const googleIds = Array.from(
    { length: 9 },
    (_, index) => `oauth/google:10${index + 1}123456789012345678`
  );
  const mixed = [...uuidIds, ...githubIds, ...googleIds, '08', 'g', 'oauth/other:42', 'ž-residual'];
  await seed(mixed);
  try {
    await setUtsBulkImportMode({ ...live, startsPerSecond: 2_000 });
    const layout = await listUtsBulkPartitions();
    const { rows } = await db.execute<{ id: string; lane: number }>(sql`
      SELECT u.id, r.owner_partition AS lane FROM ${kilocode_users} AS u
      JOIN ${ranges} AS r ON (r.lower_id IS NULL OR u.id >= r.lower_id)
        AND (r.upper_id IS NULL OR u.id < r.upper_id)
      WHERE u.id = ANY(${sql.param(mixed)}::text[])
    `);
    const laneById = new Map(rows.map(row => [row.id, row.lane]));
    expect(rows).toHaveLength(mixed.length);
    expect(laneById.size).toBe(mixed.length);
    expect(new Set(uuidIds.map(id => laneById.get(id))).size).toBe(32);
    expect(new Set(githubIds.map(id => laneById.get(id))).size).toBe(githubIds.length);
    expect(new Set(googleIds.map(id => laneById.get(id))).size).toBe(googleIds.length);
    const seen: string[] = [];
    const send = createUtsBulkImportTransport({
      issuer: 'http://127.0.0.1:1',
      mint: async () => 'fixture-web',
      fetchImpl: async (_url, init) => {
        if (typeof init?.body !== 'string') throw new Error('Missing encoded fixture request');
        const { accounts }: { accounts: { app_user_id: string }[] } = JSON.parse(init.body);
        return Response.json({
          results: accounts.map(({ app_user_id }) => {
            seen.push(app_user_id);
            return { app_user_id, account_id: app_user_id, outcome: 'imported' };
          }),
        });
      },
    });
    expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
      owner_lane_count: 32,
      partition_count: layout.length,
      finished_partitions: layout.length,
      candidate_count: mixed.length + ids.length,
      completed_count: mixed.length + ids.length,
    });
    expect(seen.sort()).toEqual([...mixed, ...ids].sort());
    await setUtsBulkImportMode({ mode: 'off' });
    await setUtsBulkImportMode({ ...live, startsPerSecond: 2_000 });
    expect(await listUtsBulkPartitions()).toEqual(layout);
    expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
      completed_count: 0,
      dispatch_request_count: 0,
    });
  } finally {
    await db.delete(outbox).where(inArray(outbox.user_id, mixed));
    await db.delete(user_auth_provider).where(inArray(user_auth_provider.kilo_user_id, mixed));
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, mixed));
  }
});

it('replays only the unacknowledged IDs after a local deadline without imposing global cooldown', async () => {
  const tail = ids.slice(0, 2);
  await db.transaction(async tx => {
    await admitUtsImportPage(tx, await keyUtsImportSubjects(ids));
    await tx.update(outbox).set({ attempts: 6 }).where(inArray(outbox.user_id, tail));
    await tx.update(outbox).set({ status: 'completed' }).where(eq(outbox.user_id, ids[2]));
  });
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const workBudget = new AbortController();
  const requests: string[][] = [];
  const imported = new Set<string>();
  await withHttp(
    async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(chunk);
      const body: { accounts: { app_user_id: string }[] } = JSON.parse(
        Buffer.concat(chunks).toString()
      );
      requests.push(body.accounts.map(row => row.app_user_id));
      const results = body.accounts.map(({ app_user_id }) => {
        const outcome = imported.has(app_user_id) ? 'already_imported' : 'imported';
        imported.add(app_user_id);
        return { app_user_id, account_id: app_user_id, outcome };
      });
      if (requests.length === 1) {
        workBudget.abort();
        return;
      }
      response
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ results }));
    },
    async issuer => {
      const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture-web' });
      expect(await runUtsBulkImport(live, send, workBudget.signal)).toMatchObject({
        completed_count: 0,
        retry_count: 2,
        sender_failure_count: 0,
        deliveryCounts: { work_budget_no_status: 1 },
      });
      const [{ cooled }] = await db
        .select({ cooled: sql<boolean>`${pacing.cooldown_until} > now()` })
        .from(pacing);
      expect(cooled).toBe(false);
      const deferred = await db
        .select({
          status: outbox.status,
          attempts: outbox.attempts,
          wait: sql<number>`EXTRACT(epoch FROM (${outbox.available_at} - now()))::float8`,
        })
        .from(outbox)
        .where(inArray(outbox.user_id, tail));
      expect(deferred).toHaveLength(2);
      for (const row of deferred) {
        expect(row).toMatchObject({ status: 'pending', attempts: 7 });
        expect(row.wait).toBeGreaterThan(59);
        expect(row.wait).toBeLessThanOrEqual(75);
      }
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
        dispatch_request_count: 0,
      });
      await setUtsBulkImportMode({ mode: 'off' });
      await db
        .update(outbox)
        .set({ available_at: sql`${outbox.available_at} - interval '75 seconds'` })
        .where(inArray(outbox.user_id, tail));
      expect(await runUtsBulkImport(live, send, deadline())).toEqual({ active: false });
      expect(requests).toHaveLength(1);
      await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({ completed_count: 2 });
      expect(requests.map(group => group.sort())).toEqual([tail, tail]);
      expect([...imported].sort()).toEqual(tail);
      const receipts = await db
        .select({ status: outbox.status, outcome: outbox.last_outcome })
        .from(outbox)
        .where(inArray(outbox.user_id, tail));
      expect(receipts).toEqual(
        tail.map(() => ({ status: 'completed', outcome: 'already_imported' }))
      );
    }
  );
});

it('uses exact text order across restart and rewinds safely if the numeric anchor disappears', async () => {
  const scan = { ...live, mode: 'dry-run' } as const;
  const pageIds = Array.from(
    { length: 501 },
    (_, n) => `a0-fixture-keyset-${String(n).padStart(3, '0')}`
  );
  const oauthIds = Array.from(
    { length: 501 },
    (_, n) => `oauth/google:1090000${String(n).padStart(3, '0')}`
  );
  const users = [...pageIds, ...oauthIds]
    .map((id, index) =>
      defineTestUserInsert({ id, google_user_email: `keyset-${index}@example.test` })
    )
    .reverse();
  await db.insert(kilocode_users).values(users);
  try {
    await setUtsBulkImportMode({ ...scan, startsPerSecond: 500 });
    const run = await readUtsBulkRun(scan);
    const layout = await listUtsBulkPartitions();
    const partition = layout.find(row => row.lowerId === 'a0');
    const oauth = layout.find(row => row.lowerId === 'oauth/google:109');
    if (!run || !partition || !oauth) throw new Error('Missing fixture range');
    expect(oauth.lane).toBe(partition.lane);
    const owner = await acquireUtsBulkPartition(partition, run);
    if (!owner) throw new Error('Missing fixture owner');
    expect(await acquireUtsBulkPartition(oauth, run)).toBeNull();
    expect(
      await scanUtsBulkPartitionPage({ ...oauth, ownerId: owner.ownerId }, run, deadline())
    ).toMatchObject({
      state: 'advanced',
      candidates: 500,
    });
    expect(await scanUtsBulkPartitionPage(owner, run, deadline())).toMatchObject({
      state: 'advanced',
      candidates: 500,
    });
    const [saved] = await db
      .select()
      .from(checkpoints)
      .where(eq(checkpoints.range_id, partition.partition));
    if (saved?.cursor == null) throw new Error('Missing durable fixture checkpoint');
    const [anchor] = await db
      .select({ id: kilocode_users.id })
      .from(kilocode_users)
      .where(eq(kilocode_users.user_numeric_id, saved.cursor));
    expect(anchor.id).toBe(pageIds[499]);
    await db.delete(kilocode_users).where(eq(kilocode_users.id, anchor.id));
    await db
      .update(partitions)
      .set({ lease_expires_at: sql`now() - interval '1 second'` })
      .where(eq(partitions.partition, owner.lane));
    const restarted = await acquireUtsBulkPartition(partition, run);
    if (!restarted) throw new Error('Fixture lease not restarted');
    expect(
      await scanUtsBulkPartitionPage({ ...oauth, ownerId: owner.ownerId }, run, deadline())
    ).toMatchObject({ state: 'stopped' });
    expect(
      await scanUtsBulkPartitionPage({ ...oauth, ownerId: restarted.ownerId }, run, deadline())
    ).toMatchObject({
      state: 'finished',
      candidates: 1,
    });
    expect(await scanUtsBulkPartitionPage(restarted, run, deadline())).toMatchObject({
      state: 'advanced',
      candidates: 500,
    });
    expect(await scanUtsBulkPartitionPage(restarted, run, deadline())).toMatchObject({
      state: 'finished',
      candidates: 0,
    });
    const [finished] = await db
      .select()
      .from(checkpoints)
      .where(eq(checkpoints.range_id, partition.partition));
    expect(finished).toMatchObject({
      cursor: null,
      finished: true,
      candidate_count: 500,
      queued_count: 0,
      refusal_counts: { unverified_primary_email: 500 },
    });
  } finally {
    await db.delete(kilocode_users).where(inArray(kilocode_users.id, [...pageIds, ...oauthIds]));
  }
});

it('does not send a prepared batch if the activation is stopped while mint is outstanding', async () => {
  const subject = await keyUtsImportSubjects([ids[0]]);
  await db.transaction(tx => admitUtsImportPage(tx, subject));
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const mintStarted = Promise.withResolvers<void>();
  const token = Promise.withResolvers<string>();
  const fetchImpl = jest.fn();
  const send = createUtsBulkImportTransport({
    issuer: 'http://127.0.0.1:1',
    fetchImpl,
    mint: () => {
      mintStarted.resolve();
      return token.promise;
    },
  });
  const work = runUtsBulkImport(live, send, deadline());
  await Promise.race([mintStarted.promise, work]);
  await setUtsBulkImportMode({ mode: 'off' });
  token.resolve('fixture-web');
  await work;
  expect(fetchImpl).not.toHaveBeenCalled();
  expect(await runUtsBulkImport(live, send, deadline())).toEqual({ active: false });
  const [row] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
  expect(row).toMatchObject({ status: 'pending', claim_id: null });
});

async function seedContinuityUsers(userIds: readonly string[]) {
  const users = await db
    .select({ id: kilocode_users.id, email: kilocode_users.google_user_email })
    .from(kilocode_users)
    .where(inArray(kilocode_users.id, [...userIds]));
  const clientId = 'oaiapp_fixture';
  await db.insert(user_auth_provider).values(
    users.map(({ id, email }) => ({
      kilo_user_id: id,
      provider: 'openai' as const,
      provider_account_id: `${OPENAI_ISSUER}#${id}`,
      email,
      avatar_url: '',
      uts_import_proof: {
        provider: 'openai',
        providerAccountId: `${OPENAI_ISSUER}#${id}`,
        issuer: OPENAI_ISSUER,
        subject: id,
        clientId,
        verifiedEmail: email,
        sourceEnvironment: 'production',
        observedAt: new Date().toISOString(),
      },
    }))
  );
  return jest.replaceProperty(process, 'env', {
    ...process.env,
    NODE_ENV: 'production',
    VERCEL: '1',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
    UTS_ACCOUNT_IMPORT_PROVIDERS: 'openai',
    OPENAI_CLIENT_ID: clientId,
  });
}

it('shares one authenticated registration outage across lanes without advancing their pages or refusing claims', async () => {
  const subjects = await keyUtsImportSubjects([ids[0]]);
  await db.transaction(tx => admitUtsImportPage(tx, subjects));
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const restoreEnv = await seedContinuityUsers([ids[0], ids[2]]);
  try {
    const requests: { path: string | undefined; authorization: string | undefined }[] = [];
    await withHttp(
      (request, response) => {
        requests.push({ path: request.url, authorization: request.headers.authorization });
        response.writeHead(503, { 'Retry-After': '120' }).end();
      },
      async issuer => {
        const token = 'fixture-registration-web';
        const mint = jest.fn(async () => token);
        const operator = createUtsAccountOperator({ issuer, mint });
        const send = jest.fn();
        expect(
          await runUtsBulkImport(live, send, deadline(), signal =>
            createUtsImportContinuityReader(signal, operator.readImportContinuity)
          )
        ).toMatchObject({
          owner_lane_count: 32,
          registration_unavailable: true,
          registration_retry_after_ms: 120_000,
          candidate_count: 0,
          completed_count: 0,
          retry_count: 1,
          drainRefusals: { uts_registration_unavailable: 1 },
        });
        expect(mint.mock.calls).toEqual([[{ audience: 'uts', scope: 'uts:accounts.import' }]]);
        expect(requests).toEqual([
          { path: UTS_ACCOUNT_IMPORT_CONTINUITY_PATH, authorization: `Bearer ${token}` },
        ]);
        expect(send).not.toHaveBeenCalled();
        const [pending] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
        expect(pending).toMatchObject({
          status: 'pending',
          claim_id: null,
          last_outcome: 'uts_registration_unavailable',
        });
        const [shared] = await db.select().from(pacing);
        expect(shared.cooldown_until.getTime() - Date.now()).toBeGreaterThan(115_000);
        expect(pending.available_at.getTime() - Date.now()).toBeGreaterThan(115_000);
        const layout = await listUtsBulkPartitions();
        const affected = layout.filter(range => range.lowerId === '10' || range.lowerId === '20');
        expect(affected).toHaveLength(2);
        expect(
          await db
            .select()
            .from(checkpoints)
            .where(
              inArray(
                checkpoints.range_id,
                affected.map(range => range.partition)
              )
            )
        ).toEqual([]);
      }
    );
  } finally {
    restoreEnv.restore();
  }
});

function enableAdmission() {
  return jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_WEB_AUTHORITY_SCRUB: 'on',
    UTS_WEB_AUTHORITY_OUTBOX: 'on',
    UTS_WEB_AUTHORITY_HOLD: 'on',
    UTS_WEB_ORGANIZATION_AUTHORITY_HOLD: 'on',
    UTS_WEB_AUTHORITY_HEARTBEAT: 'on',
  });
}

it('queues unenrolled and unsettled users even after the scan label finishes', async () => {
  const restore = enableAdmission();
  try {
    await db.insert(authorityVersions).values({
      stream: 'user',
      subject: ids[1],
      source_version: 7,
      hold_required: true,
      enrolled_epoch: randomUUID(),
    });
    await db.insert(authorityOutbox).values({
      operation_id: randomUUID(),
      stream: 'user',
      subject: ids[1],
      source_version: 7,
      kind: 'unblock',
      body: { reason: 'access_unblock', actor: 'system:fixture' },
    });
    await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
    const send = jest.fn();
    expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
      finished_partitions: 53,
      refusals: { authority_not_enrolled: 2, authority_work_pending: 1 },
    });
    const rows = await db
      .select({ id: outbox.user_id, status: outbox.status })
      .from(outbox)
      .where(inArray(outbox.user_id, ids));
    expect(rows).toEqual(expect.arrayContaining(ids.map(id => ({ id, status: 'pending' }))));
    expect(send).not.toHaveBeenCalled();
  } finally {
    restore.restore();
  }
});

it('refuses a prepared dispatch after a nonmember organization claims the mailbox domain', async () => {
  const org = await createTestOrganization('Nonmember fixture', ids[1], 0);
  const restore = enableAdmission();
  try {
    await db.insert(authorityVersions).values({
      stream: 'user',
      subject: ids[0],
      source_version: 7,
      hold_required: true,
      enrolled_epoch: randomUUID(),
    });
    const source = await loadUtsAccountSnapshot(ids[0], 'bulk');
    if (source.outcome !== 'snapshot') throw new Error('Missing fixture snapshot');
    const prepared = [
      {
        subject: ids[0],
        version: 7,
        email: source.snapshot.primary_email,
        epoch: source.fence?.epoch ?? '',
        proofFingerprint: source.fence?.proofFingerprint ?? '',
        passkeyFingerprint: source.fence?.passkeyFingerprint ?? '',
      },
    ];
    expect(await db.transaction(tx => holdsMatchImportVersions(tx, prepared))).toBe(true);
    await db.transaction(async tx => {
      await tx
        .select({ id: organizations.id })
        .from(organizations)
        .where(eq(organizations.id, org.id))
        .for('update');
      await lockSsoDomainAuthorities(tx, ['example.test']);
      await tx
        .update(organizations)
        .set({ sso_domain: 'example.test' })
        .where(eq(organizations.id, org.id));
      await enqueueSsoAuthority(tx, org.id, {
        actor: 'system:fixture',
        domain: 'example.test',
        released: false,
      });
    });
    expect(await db.transaction(tx => holdsMatchImportVersions(tx, prepared))).toBe(false);
  } finally {
    restore.restore();
    await db.delete(authorityOutbox).where(eq(authorityOutbox.subject, org.id));
    await db.delete(authorityVersions).where(eq(authorityVersions.subject, org.id));
    await db
      .delete(organizationMemberships)
      .where(eq(organizationMemberships.organization_id, org.id));
    await db.delete(organizations).where(eq(organizations.id, org.id));
  }
});

it('refuses nonempty bootstrap rosters without contacting UTS but still accepts an exact checkpoint', async () => {
  const org = await createTestOrganization('Roster fixture', ids[0], 0);
  try {
    await db.insert(authorityVersions).values([
      { stream: 'user', subject: ids[0], source_version: 7 },
      {
        stream: 'organization',
        subject: org.id,
        source_version: 8,
        settled_sso: [org.id, 8, null, 'optional', [], []],
      },
    ]);
    const confirm = jest.fn(async () => true);
    const options = { epoch: randomUUID(), subject: ids[0], signal: deadline(), confirm };
    expect(await enrollWebAuthority({ ...options, kind: 'bootstrap' })).toBe(false);
    expect(confirm).not.toHaveBeenCalled();
    expect(await enrollWebAuthority({ ...options, kind: 'checkpoint' })).toBe(true);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ memberships: [[org.id, 'owner']] }),
      'checkpoint',
      expect.any(AbortSignal)
    );
  } finally {
    await db.delete(authorityVersions).where(eq(authorityVersions.subject, org.id));
    await db
      .delete(organizationMemberships)
      .where(eq(organizationMemberships.organization_id, org.id));
    await db.delete(organizations).where(eq(organizations.id, org.id));
  }
});

it('finalizes empty bootstrap evidence only after the Web enrollment is committed', async () => {
  const epoch = randomUUID();
  await db.insert(authorityVersions).values({ stream: 'user', subject: ids[0], source_version: 7 });
  const finalize = jest.fn(async () => {
    const [committed] = await db
      .select()
      .from(authorityVersions)
      .where(eq(authorityVersions.subject, ids[0]));
    return committed?.hold_required === true && committed.enrolled_epoch === null;
  });
  const options = { epoch, subject: ids[0], signal: deadline(), kind: 'bootstrap' as const };
  expect(
    await enrollWebAuthority({
      ...options,
      confirm: async () => {
        await db
          .update(authorityVersions)
          .set({ source_version: 8 })
          .where(eq(authorityVersions.subject, ids[0]));
        return finalize;
      },
    })
  ).toBe(false);
  expect(finalize).not.toHaveBeenCalled();
  expect(await enrollWebAuthority({ ...options, confirm: async () => finalize })).toBe(true);
  expect(finalize).toHaveBeenCalledTimes(1);
  expect(
    await db.select().from(authorityVersions).where(eq(authorityVersions.subject, ids[0]))
  ).toMatchObject([{ enrolled_epoch: epoch }]);
});

it('submits the exact Web-enrolled snapshot it reserved over HTTP', async () => {
  const restore = enableAdmission();
  const epoch = randomUUID();
  const paths: string[] = [];
  let reserved:
    | { epoch: string; subject: string; sourceVersion: number; snapshotDigest: string }
    | undefined;
  try {
    await db.insert(authorityVersions).values({
      stream: 'user',
      subject: ids[0],
      source_version: 7,
      hold_required: true,
      enrolled_epoch: epoch,
    });
    await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
    await withHttp(
      async (request, response) => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(chunk);
        const body: unknown = JSON.parse(Buffer.concat(chunks).toString());
        paths.push(request.url ?? '');
        response.setHeader('Content-Type', 'application/json');
        if (request.url === UTS_AUTHORITY_IMPORT_ADMISSION_PATH) {
          const parsed = AuthorityImportAdmissionRequestSchema.safeParse(body).data;
          if (!parsed || parsed.admissions.length !== 1) return void response.writeHead(400).end();
          [reserved] = parsed.admissions;
          return void response.end(
            JSON.stringify({ results: [{ ...reserved, outcome: 'admitted' }] })
          );
        }
        const parsed = AccountImportBatchRequestSchema.safeParse(body).data;
        if (request.url !== UTS_ACCOUNT_IMPORT_BATCH_PATH || parsed?.accounts.length !== 1)
          return void response.writeHead(400).end();
        const { enrollment, ...snapshot } = parsed.accounts[0];
        if (
          !reserved ||
          enrollment?.epoch !== reserved.epoch ||
          snapshot.app_user_id !== reserved.subject ||
          snapshot.source_version !== reserved.sourceVersion ||
          enrollment.snapshotDigest !== reserved.snapshotDigest ||
          (await accountImportSnapshotDigest(snapshot)) !== reserved.snapshotDigest
        )
          return void response.writeHead(409).end();
        response.end(
          JSON.stringify({
            results: [
              {
                app_user_id: snapshot.app_user_id,
                account_id: snapshot.app_user_id,
                outcome: 'imported',
              },
            ],
          })
        );
      },
      async issuer => {
        const send = createUtsBulkImportTransport({ issuer, mint: async () => 'fixture' });
        expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
          completed_count: 1,
          dispatch_request_count: 1,
        });
      }
    );
    expect(paths).toEqual([UTS_AUTHORITY_IMPORT_ADMISSION_PATH, UTS_ACCOUNT_IMPORT_BATCH_PATH]);
    expect(reserved).toMatchObject({ epoch, subject: ids[0], sourceVersion: 7 });
  } finally {
    restore.restore();
  }
});

it('refuses two subjects that claim each other or a plus/dotted alias', async () => {
  const restore = enableAdmission();
  const epoch = randomUUID();
  try {
    await db.insert(authorityVersions).values([
      {
        stream: 'user',
        subject: ids[0],
        source_version: 7,
        hold_required: true,
        enrolled_epoch: epoch,
      },
      {
        stream: 'user',
        subject: ids[1],
        source_version: 7,
        hold_required: true,
        enrolled_epoch: epoch,
      },
    ]);
    await db
      .update(kilocode_users)
      .set({ google_user_email: 'cross.name@gmail.com', normalized_email: 'crossname@gmail.com' })
      .where(eq(kilocode_users.id, ids[0]));
    await db
      .update(kilocode_users)
      .set({ google_user_email: 'crossname@gmail.com', normalized_email: 'crossname@gmail.com' })
      .where(eq(kilocode_users.id, ids[1]));
    await db
      .update(user_auth_provider)
      .set({ email: 'cross.name@gmail.com', provider_account_id: 'cross.name@gmail.com' })
      .where(eq(user_auth_provider.kilo_user_id, ids[0]));
    await db
      .update(user_auth_provider)
      .set({ email: 'crossname@gmail.com', provider_account_id: 'crossname@gmail.com' })
      .where(eq(user_auth_provider.kilo_user_id, ids[1]));
    const first = await loadUtsAccountSnapshot(ids[0], 'bulk');
    const second = await loadUtsAccountSnapshot(ids[1], 'bulk');
    if (first.outcome !== 'snapshot' || second.outcome !== 'snapshot') throw new Error('fixture');
    const fences = [first.fence!, second.fence!];
    // The canonical claim treats the dot variant as the same mailbox for another account.
    expect(await db.transaction(tx => holdsMatchImportVersions(tx, fences))).toBe(false);

    await db
      .update(kilocode_users)
      .set({ google_user_email: 'alias.base@gmail.com', normalized_email: 'aliasbase@gmail.com' })
      .where(eq(kilocode_users.id, ids[0]));
    await db
      .update(kilocode_users)
      .set({ google_user_email: 'aliasbase@gmail.com', normalized_email: 'aliasbase@gmail.com' })
      .where(eq(kilocode_users.id, ids[1]));
    await db
      .update(user_auth_provider)
      .set({ email: 'alias.base@gmail.com', provider_account_id: 'alias.base@gmail.com' })
      .where(eq(user_auth_provider.kilo_user_id, ids[0]));
    await db
      .update(user_auth_provider)
      .set({ email: 'aliasbase@gmail.com', provider_account_id: 'aliasbase@gmail.com' })
      .where(eq(user_auth_provider.kilo_user_id, ids[1]));
    const plain = await loadUtsAccountSnapshot(ids[0], 'bulk');
    const alias = await loadUtsAccountSnapshot(ids[1], 'bulk');
    if (plain.outcome !== 'snapshot' || alias.outcome !== 'snapshot') throw new Error('fixture');
    expect(
      await db.transaction(tx => holdsMatchImportVersions(tx, [plain.fence!, alias.fence!]))
    ).toBe(false);
  } finally {
    restore.restore();
  }
});

it('fences deletion, passkey counters and ambiguous mailbox ownership after preparation', async () => {
  const restore = enableAdmission();
  const alias = `alias-${randomUUID()}`;
  try {
    await db.insert(authorityVersions).values({
      stream: 'user',
      subject: ids[0],
      source_version: 7,
      hold_required: true,
      enrolled_epoch: randomUUID(),
    });
    const prepared = await loadUtsAccountSnapshot(ids[0], 'bulk');
    if (prepared.outcome !== 'snapshot' || !prepared.fence)
      throw new Error('Missing fixture fence');
    const holds = () => db.transaction(tx => holdsMatchImportVersions(tx, [prepared.fence!]));
    expect(await holds()).toBe(true);

    await db
      .update(kilocode_users)
      .set({ account_deletion_requested_at: sql`now()` })
      .where(eq(kilocode_users.id, ids[0]));
    expect(await holds()).toBe(false);
    await db
      .update(kilocode_users)
      .set({ account_deletion_requested_at: sql`now() - interval '2 hours'` })
      .where(eq(kilocode_users.id, ids[0]));
    expect(await holds()).toBe(true);
    await db
      .update(kilocode_users)
      .set({ account_deletion_requested_at: null })
      .where(eq(kilocode_users.id, ids[0]));

    await db.insert(passkeyCredentials).values({
      kilo_user_id: ids[0],
      credential_id: `fixture-${randomUUID()}`,
      public_key: 'fixture-key',
      sign_count: 0,
      device_type: 'singleDevice',
    });
    expect(await holds()).toBe(false);
    const withPasskey = await loadUtsAccountSnapshot(ids[0], 'bulk');
    if (withPasskey.outcome !== 'snapshot' || !withPasskey.fence)
      throw new Error('Missing passkey fence');
    expect(await db.transaction(tx => holdsMatchImportVersions(tx, [withPasskey.fence!]))).toBe(
      true
    );
    await db
      .update(passkeyCredentials)
      .set({ sign_count: 1 })
      .where(eq(passkeyCredentials.kilo_user_id, ids[0]));
    expect(await db.transaction(tx => holdsMatchImportVersions(tx, [withPasskey.fence!]))).toBe(
      false
    );

    await db.insert(kilocode_users).values(
      defineTestUserInsert({
        id: alias,
        google_user_email: ids[0].toUpperCase() + '@EXAMPLE.TEST',
      })
    );
    const unique = await loadUtsAccountSnapshot(ids[0], 'bulk');
    if (unique.outcome !== 'snapshot' || !unique.fence) throw new Error('Missing unique fence');
    expect(await db.transaction(tx => holdsMatchImportVersions(tx, [unique.fence!]))).toBe(false);
  } finally {
    restore.restore();
    await db.delete(passkeyCredentials).where(eq(passkeyCredentials.kilo_user_id, ids[0]));
    await db.delete(kilocode_users).where(eq(kilocode_users.id, alias));
  }
});

it('establishes the canonical initial version for a rowless legacy checkpoint', async () => {
  const epoch = randomUUID();
  await db.delete(authorityVersions).where(eq(authorityVersions.subject, ids[0]));
  const confirm = jest.fn(async () => true);
  expect(
    await enrollWebAuthority({
      epoch,
      subject: ids[0],
      kind: 'checkpoint',
      signal: deadline(),
      confirm,
    })
  ).toBe(true);
  const [user] = await db
    .select({ updatedAt: kilocode_users.updated_at })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, ids[0]));
  const [row] = await db
    .select()
    .from(authorityVersions)
    .where(eq(authorityVersions.subject, ids[0]));
  expect(row).toMatchObject({
    source_version: Math.max(Date.parse(user.updatedAt), 1),
    enrolled_epoch: null,
    hold_required: true,
  });
});

it('does not queue an existing checkpoint-only account for creation', async () => {
  const restore = enableAdmission();
  try {
    expect(
      await enrollWebAuthority({
        epoch: randomUUID(),
        subject: ids[0],
        kind: 'checkpoint',
        signal: deadline(),
        confirm: async () => true,
      })
    ).toBe(true);
    const keys = await keyUtsImportSubjects([ids[0]]);
    expect(await db.transaction(tx => admitUtsImportPage(tx, keys))).toBe(0);
    await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
    const send = jest.fn();
    expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
      refusals: { authority_creation_not_finalized: 1 },
    });
    expect(send).not.toHaveBeenCalled();
    expect(await db.select().from(outbox).where(eq(outbox.user_id, ids[0]))).toEqual([]);
  } finally {
    restore.restore();
  }
});

it('attests a child-only membership without the parent policy row', async () => {
  const parent = await createTestOrganization('Parent fixture', ids[1], 0);
  const child = await createTestOrganization('Child fixture', ids[0], 0);
  try {
    await db
      .update(organizations)
      .set({ parent_organization_id: parent.id })
      .where(eq(organizations.id, child.id));
    await db.insert(authorityVersions).values([
      { stream: 'user', subject: ids[0], source_version: 7 },
      {
        stream: 'organization',
        subject: child.id,
        source_version: 8,
        settled_sso: [child.id, 8, null, 'optional', [], []],
      },
    ]);
    const confirm = jest.fn(async () => true);
    expect(
      await enrollWebAuthority({
        epoch: randomUUID(),
        subject: ids[0],
        kind: 'checkpoint',
        signal: deadline(),
        confirm,
      })
    ).toBe(true);
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        memberships: [[child.id, 'owner']],
        policies: [expect.arrayContaining([child.id, 8])],
      }),
      'checkpoint',
      expect.any(AbortSignal)
    );
  } finally {
    await db.delete(authorityVersions).where(eq(authorityVersions.subject, parent.id));
    await db.delete(authorityVersions).where(eq(authorityVersions.subject, child.id));
    await db
      .delete(organizationMemberships)
      .where(eq(organizationMemberships.organization_id, child.id));
    await db
      .delete(organizationMemberships)
      .where(eq(organizationMemberships.organization_id, parent.id));
    await db.delete(organizations).where(eq(organizations.id, child.id));
    await db.delete(organizations).where(eq(organizations.id, parent.id));
  }
});

it('shares the temporary SSO classification with the drain', () => {
  expect(isDeferredUtsImportSource('sso_policy_misconfigured')).toBe(true);
});

async function prepareEnrolledBulk() {
  const epoch = randomUUID();
  await db.insert(authorityVersions).values({
    stream: 'user',
    subject: ids[0],
    source_version: 7,
    hold_required: true,
    enrolled_epoch: epoch,
  });
  const subjects = await keyUtsImportSubjects([ids[0]]);
  await db.transaction(tx => admitUtsImportPage(tx, subjects));
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  return epoch;
}

it.each([false, true])(
  'spends pacing only for admitted credentials (all refused: %s)',
  async allRefused => {
    const restore = enableAdmission();
    const [first, peer] = ids;
    try {
      const epoch = await prepareEnrolledBulk();
      await db.insert(authorityVersions).values({
        stream: 'user',
        subject: peer,
        source_version: 7,
        hold_required: true,
        enrolled_epoch: epoch,
      });
      const subjects = await keyUtsImportSubjects([peer]);
      await db.transaction(tx => admitUtsImportPage(tx, subjects));
      const empty = new Date(0);
      await db.update(pacing).set({ next_dispatch_at: empty }).where(eq(pacing.singleton, true));
      const credentialStarts: {
        ids: string[];
        bytes: number;
        records: (string | null)[];
        paced: boolean;
      }[] = [];
      const reservationClock: Date[] = [];
      const send = createUtsBulkImportTransport({
        issuer: 'http://127.0.0.1:1',
        mint: async () => 'fixture',
        fetchImpl: async (url, init) => {
          if (!(url instanceof URL) || typeof init?.body !== 'string')
            throw new Error('Invalid fixture request');
          const [pace] = await db.select({ next: pacing.next_dispatch_at }).from(pacing);
          if (url.pathname === UTS_AUTHORITY_IMPORT_ADMISSION_PATH) {
            reservationClock.push(pace.next);
            const { admissions } = AuthorityImportAdmissionRequestSchema.parse(
              JSON.parse(init.body)
            );
            return Response.json({
              results: admissions.map(ref => ({
                ...ref,
                outcome: !allRefused && ref.subject === peer ? 'admitted' : 'refused',
              })),
            });
          }
          const { accounts } = AccountImportBatchRequestSchema.parse(JSON.parse(init.body));
          const rows = await db
            .select({ record: outbox.last_outcome })
            .from(outbox)
            .where(inArray(outbox.user_id, [first, peer]))
            .orderBy(outbox.user_id);
          credentialStarts.push({
            ids: accounts.map(item => item.app_user_id),
            bytes: Buffer.byteLength(init.body),
            records: rows.map(row => row.record),
            paced: pace.next > empty,
          });
          return Response.json({
            results: accounts.map(item => ({
              app_user_id: item.app_user_id,
              account_id: item.app_user_id,
              outcome: 'imported',
            })),
          });
        },
      });
      const result = await runUtsBulkImport(live, send, deadline());
      expect(reservationClock).toEqual([empty]);
      expect(result).toMatchObject({
        dispatch_request_count: allRefused ? 0 : 1,
        completed_count: allRefused ? 0 : 1,
      });
      if (allRefused) {
        expect(credentialStarts).toEqual([]);
        expect(await db.select({ next: pacing.next_dispatch_at }).from(pacing)).toEqual([
          { next: empty },
        ]);
      } else {
        expect(credentialStarts).toEqual([
          {
            ids: [peer],
            bytes: expect.any(Number),
            records: [null, expect.stringMatching(/^dispatch:/)],
            paced: true,
          },
        ]);
        expect(result).toMatchObject({ dispatch_bytes: credentialStarts[0].bytes });
      }
      expect(await db.select().from(outbox).where(eq(outbox.user_id, first))).toMatchObject([
        { status: 'pending', last_outcome: 'authority_work_pending' },
      ]);
    } finally {
      restore.restore();
    }
  }
);

it('leaves eligible work untouched when a single drain is called in held mode', async () => {
  const restore = enableAdmission();
  try {
    await prepareEnrolledBulk();
    const send = jest.fn();
    expect(await drainUtsAccounts(live, send, deadline())).toMatchObject({ claimed_count: 0 });
    expect(send).not.toHaveBeenCalled();
    expect(await db.select().from(outbox).where(eq(outbox.user_id, ids[0]))).toMatchObject([
      { status: 'pending', attempts: 0 },
    ]);
  } finally {
    restore.restore();
  }
});

it.each(['lost_reply', 'stale', 'item_unavailable'] as const)(
  'preserves the snapshot sent on %s without sending a later digest',
  async outcome => {
    const restore = enableAdmission();
    try {
      const epoch = await prepareEnrolledBulk();
      await db.insert(passkeyCredentials).values({
        kilo_user_id: ids[0],
        credential_id: `fixture-${randomUUID()}`,
        public_key: 'fixture-key',
        sign_count: 0,
        device_type: 'singleDevice',
      });
      let recordedAtFetch: string | null = null;
      let sentDigest = '';
      const credentialCall = jest.fn(async (body: string) => {
        const [{ enrollment, ...snapshot }] = AccountImportBatchRequestSchema.parse(
          JSON.parse(body)
        ).accounts;
        const digest = await accountImportSnapshotDigest(snapshot);
        expect(enrollment).toEqual({ epoch, snapshotDigest: digest });
        const [row] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
        sentDigest = digest;
        recordedAtFetch = row.last_outcome;
        await db
          .update(passkeyCredentials)
          .set({ sign_count: 1 })
          .where(eq(passkeyCredentials.kilo_user_id, ids[0]));
        if (outcome === 'lost_reply') throw new Error('response lost');
        return Response.json({
          results: [
            outcome === 'stale'
              ? { app_user_id: ids[0], outcome: 'refused', error: 'stale' }
              : { app_user_id: ids[0], outcome: 'retry_later', error: 'item_unavailable' },
          ],
        });
      });
      const fetchImpl: typeof fetch = async (url, init) => {
        if (!(url instanceof URL) || typeof init?.body !== 'string') {
          throw new Error('Missing fixture request URL or body');
        }
        if (url.pathname === UTS_AUTHORITY_IMPORT_ADMISSION_PATH) {
          const { admissions } = AuthorityImportAdmissionRequestSchema.parse(JSON.parse(init.body));
          return Response.json({
            results: admissions.map(ref => ({ ...ref, outcome: 'admitted' })),
          });
        }
        return credentialCall(init.body);
      };
      const send = createUtsBulkImportTransport({
        issuer: 'http://127.0.0.1:1',
        mint: async () => 'fixture',
        fetchImpl,
      });
      const result = await runUtsBulkImport(live, send, deadline());
      expect(result).toMatchObject({
        conflict_count: 1,
        dispatch_request_count: 1,
        drainRefusals: { needs_reconciliation: 1 },
      });
      if (!result.active) throw new Error('Missing live fixture run');
      expect(
        Object.keys(result.drainRefusals).filter(reason =>
          reason.startsWith('needs_reconciliation')
        )
      ).toEqual(['needs_reconciliation']);
      expect(recordedAtFetch).toBe(`dispatch:${epoch}:7:${sentDigest}`);
      const prepared = await loadUtsAccountSnapshot(ids[0], 'bulk');
      if (prepared.outcome !== 'snapshot') throw new Error('Missing revised fixture snapshot');
      const [row] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
      expect(row).toMatchObject({ status: 'conflict', last_outcome: recordedAtFetch });
      expect(await accountImportSnapshotDigest(prepared.snapshot)).not.toBe(sentDigest);
      await db
        .update(outbox)
        .set({ available_at: new Date(0) })
        .where(eq(outbox.user_id, ids[0]));
      await db
        .update(pacing)
        .set({ cooldown_until: new Date(0) })
        .where(eq(pacing.singleton, true));
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
        dispatch_request_count: 0,
      });
      expect(credentialCall).toHaveBeenCalledTimes(1);
    } finally {
      restore.restore();
      await db.delete(passkeyCredentials).where(eq(passkeyCredentials.kilo_user_id, ids[0]));
    }
  }
);

it.each(['mint', 'admission', 'definitive_refusal', 'provider_outage'] as const)(
  'does not park previous non-dispatching claims on %s',
  async stage => {
    const restore = enableAdmission();
    try {
      await prepareEnrolledBulk();
      await db.update(outbox).set({ attempts: 3 }).where(eq(outbox.user_id, ids[0]));
      const fetchImpl = jest.fn(async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
        if (stage === 'admission') return new Response(null, { status: 503 });
        if (!(url instanceof URL) || typeof init?.body !== 'string') {
          throw new Error('Missing fixture request URL or body');
        }
        if (url.pathname === UTS_AUTHORITY_IMPORT_ADMISSION_PATH) {
          const { admissions } = AuthorityImportAdmissionRequestSchema.parse(JSON.parse(init.body));
          return Response.json({
            results: admissions.map(ref => ({ ...ref, outcome: 'admitted' })),
          });
        }
        return Response.json({
          results: [
            stage === 'provider_outage'
              ? { app_user_id: ids[0], outcome: 'retry_later', error: 'item_not_started' }
              : { app_user_id: ids[0], outcome: 'refused', error: 'enrollment_not_admitted' },
          ],
        });
      });
      const send = createUtsBulkImportTransport({
        issuer: 'http://127.0.0.1:1',
        mint: async () => {
          if (stage === 'mint') throw new Error('mint failed');
          return 'fixture';
        },
        fetchImpl,
      });
      const credentialCount = stage === 'definitive_refusal' || stage === 'provider_outage' ? 1 : 0;
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
        conflict_count: 0,
        dispatch_request_count: credentialCount,
        ...(credentialCount === 0 ? { dispatch_bytes: 0 } : {}),
      });
      const [row] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
      expect(row.status).toBe('pending');
      expect(row.last_outcome).not.toMatch(/^dispatch:/);
    } finally {
      restore.restore();
    }
  }
);

it.each(['passkey', 'claim'])(
  'does not write a UTS reservation after the %s changes during mint',
  async changed => {
    const restore = enableAdmission();
    try {
      await prepareEnrolledBulk();
      await db.insert(passkeyCredentials).values({
        kilo_user_id: ids[0],
        credential_id: `fixture-${randomUUID()}`,
        public_key: 'fixture-key',
        sign_count: 0,
        device_type: 'singleDevice',
      });
      const fetchImpl = jest.fn();
      const send = createUtsBulkImportTransport({
        issuer: 'http://127.0.0.1:1',
        mint: async () => {
          if (changed === 'passkey') {
            await db
              .update(passkeyCredentials)
              .set({ sign_count: 1 })
              .where(eq(passkeyCredentials.kilo_user_id, ids[0]));
          } else {
            await db.transaction(tx => scrubUtsAccountImport(tx, ids[0]));
          }
          return 'fixture';
        },
        fetchImpl,
      });
      expect(await runUtsBulkImport(live, send, deadline())).toMatchObject({
        dispatch_request_count: 0,
      });
      expect(fetchImpl).not.toHaveBeenCalled();
    } finally {
      restore.restore();
      await db.delete(passkeyCredentials).where(eq(passkeyCredentials.kilo_user_id, ids[0]));
    }
  }
);

it('does not move the dispatch clock for a stopped generation', async () => {
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const run = await readUtsBulkRun(live);
  const partition = (await listUtsBulkPartitions()).find(row => row.lowerId === '10');
  if (!run || !partition) throw new Error('Missing test lane');
  const owner = await acquireUtsBulkPartition(partition, run);
  if (!owner) throw new Error('Missing test owner');
  const subjects = await keyUtsImportSubjects([ids[0]]);
  await db.transaction(tx => admitUtsImportPage(tx, subjects));
  const claims = await claimUtsBulkAccounts(owner, run, 1);
  expect(claims).toHaveLength(1);
  const next = new Date(0);
  await db.update(pacing).set({ next_dispatch_at: next }).where(eq(pacing.singleton, true));
  await setUtsBulkImportMode({ mode: 'off' });
  expect(await reserveUtsBulkDispatch(owner, run, claims)).toEqual({ kind: 'stopped' });
  expect(await db.select({ next: pacing.next_dispatch_at }).from(pacing)).toEqual([{ next }]);
});

it.each(['direct', 'parent'] as const)(
  'fences pending or contended authority on a %s organization outside the mailbox domain',
  async relation => {
    const restore = enableAdmission();
    const parent = await createTestOrganization('Related parent fixture', ids[1], 0);
    const child = await createTestOrganization('Direct fixture', ids[0], 0);
    const related = relation === 'direct' ? child.id : parent.id;
    try {
      await db
        .update(organizations)
        .set({ parent_organization_id: parent.id })
        .where(eq(organizations.id, child.id));
      await prepareEnrolledBulk();
      const prepared = await loadUtsAccountSnapshot(ids[0], 'bulk');
      if (prepared.outcome !== 'snapshot' || !prepared.fence)
        throw new Error('Missing fixture fence');
      const fence = prepared.fence;
      const holds = () => db.transaction(tx => holdsMatchImportVersions(tx, [fence]));
      expect(await holds()).toBe(true);
      await db.transaction(async tx => {
        await tx
          .select({ id: organizations.id })
          .from(organizations)
          .where(eq(organizations.id, related))
          .for('update');
        expect(await holds()).toBe(false);
        await enqueueSsoAuthority(tx, related, {
          actor: 'system:fixture',
          domain: 'different.test',
          released: false,
        });
      });
      expect(await holds()).toBe(false);
      await db.delete(authorityOutbox).where(eq(authorityOutbox.subject, related));
      expect(await holds()).toBe(true);
    } finally {
      restore.restore();
      await db.delete(authorityOutbox).where(eq(authorityOutbox.subject, related));
      await db.delete(authorityVersions).where(eq(authorityVersions.subject, related));
      await db
        .delete(organizationMemberships)
        .where(inArray(organizationMemberships.organization_id, [child.id, parent.id]));
      await db.delete(organizations).where(eq(organizations.id, child.id));
      await db.delete(organizations).where(eq(organizations.id, parent.id));
    }
  }
);

it('records creation and hands off authority when the Web source advances in flight', async () => {
  const restore = jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_WEB_AUTHORITY_SCRUB: 'on',
    UTS_WEB_AUTHORITY_OUTBOX: 'on',
  });
  const stop = new AbortController();
  try {
    await db
      .insert(authorityVersions)
      .values({ stream: 'user', subject: ids[0], source_version: 7 });
    const subjects = await keyUtsImportSubjects([ids[0]]);
    await db.transaction(tx => admitUtsImportPage(tx, subjects));
    await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
    const send: UtsBulkSend = async ({ accounts }, beforeStart, signal) => {
      expect(await beforeStart(signal)).not.toBeNull();
      await db.transaction(tx => advanceUserAuthorityVersion(tx, ids[0]));
      stop.abort();
      return {
        kind: 'answered',
        retryAfterMs: 0,
        answer: {
          results: accounts.map(({ app_user_id }) => ({
            app_user_id,
            account_id: app_user_id,
            outcome: 'imported',
          })),
        },
      };
    };
    expect(
      await runUtsBulkImport(live, send, AbortSignal.any([stop.signal, deadline()]))
    ).toMatchObject({
      completed_count: 1,
      retry_count: 0,
      authority_reconciliation_count: 1,
    });
    const [row] = await db.select().from(outbox).where(eq(outbox.user_id, ids[0]));
    expect(row).toMatchObject({
      status: 'completed',
      last_outcome: 'authority_reconciliation_required',
      claim_id: null,
    });
    expect(await db.transaction(tx => admitUtsImportPage(tx, subjects))).toBe(0);
  } finally {
    restore.restore();
  }
});

it('dispatches a fresh primary reread after continuity qualification outlives the first snapshot', async () => {
  const subjects = await keyUtsImportSubjects(ids);
  await db.transaction(async tx => {
    await admitUtsImportPage(tx, subjects);
    await tx
      .update(outbox)
      .set({ status: 'completed' })
      .where(inArray(outbox.user_id, ids.slice(1)));
  });
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const restore = await seedContinuityUsers([ids[0]]);
  let now = 0;
  const clock = Object.getOwnPropertyDescriptor(performance, 'now');
  Object.defineProperty(performance, 'now', { configurable: true, value: () => now });
  const stop = new AbortController();
  try {
    const registration = { issuer: OPENAI_ISSUER, clientId: 'oaiapp_fixture', teamId: null };
    const send: UtsBulkSend = async ({ accounts }, beforeStart, signal) => {
      const allowed = await beforeStart(signal);
      if (allowed === null) return { kind: 'not_started' };
      expect(accounts.map(account => account.app_user_id)).toEqual([ids[0]]);
      stop.abort();
      return {
        kind: 'answered',
        retryAfterMs: 0,
        answer: {
          results: accounts.map(({ app_user_id }) => ({
            app_user_id,
            account_id: app_user_id,
            outcome: 'imported',
          })),
        },
      };
    };
    expect(
      await runUtsBulkImport(
        live,
        send,
        AbortSignal.any([stop.signal, deadline()]),
        () => async () => {
          now = 6_000;
          return {
            status: 'read',
            registrations: {
              openai: {
                status: 'attested',
                pair: {
                  sourceEnvironment: 'production',
                  basis: 'same_registration',
                  legacy: registration,
                  uts: registration,
                  utsRegistrationVersion: `sha256:${'a'.repeat(64)}`,
                  evidence: 'fixture',
                },
              },
            },
          };
        }
      )
    ).toMatchObject({ completed_count: 1, dispatch_request_count: 1 });
    expect(now).toBe(6_000);
  } finally {
    if (clock) Object.defineProperty(performance, 'now', clock);
    else Reflect.deleteProperty(performance, 'now');
    restore.restore();
  }
});

it('does not checkpoint an aborted registration phase and rereads a newly held account after a fresh phase', async () => {
  const dry = { ...live, mode: 'dry-run' } as const;
  await setUtsBulkImportMode({ ...dry, startsPerSecond: 500 });
  const run = await readUtsBulkRun(dry);
  const range = (await listUtsBulkPartitions()).find(row => row.lowerId === '10');
  if (!run || !range) throw new Error('Missing fixture run and range');
  const owner = await acquireUtsBulkPartition(range, run);
  if (!owner) throw new Error('Missing fixture owner');
  const restoreEnv = await seedContinuityUsers([ids[0]]);
  try {
    const abort = new AbortController();
    expect(
      await scanUtsBulkPartitionPage(owner, run, abort.signal, async () => {
        abort.abort();
        return { status: 'unavailable', retryAfterMs: 999 };
      })
    ).toEqual({ state: 'stopped' });
    expect(
      await db.select().from(checkpoints).where(eq(checkpoints.range_id, owner.partition))
    ).toEqual([]);

    expect(
      await scanUtsBulkPartitionPage(owner, run, deadline(), async () => {
        await db.transaction(async tx => {
          await tx.execute(sql`set local lock_timeout = '300ms'`);
          await tx
            .update(partitions)
            .set({ lease_expires_at: sql`${partitions.lease_expires_at}` })
            .where(eq(partitions.partition, owner.lane));
          await tx
            .update(kilocode_users)
            .set({ account_deletion_requested_at: sql`now()` })
            .where(eq(kilocode_users.id, ids[0]));
        });
        return { status: 'read', registrations: { openai: { status: 'mismatch' } } };
      })
    ).toEqual({
      state: 'finished',
      candidates: 2,
      eligible: 1,
      queued: 0,
      refusals: { account_deletion_requested: 1 },
    });
    expect(
      await db.select().from(checkpoints).where(eq(checkpoints.range_id, owner.partition))
    ).toMatchObject([
      {
        finished: true,
        candidate_count: 2,
        eligible_count: 1,
        refusal_counts: { account_deletion_requested: 1 },
      },
    ]);
  } finally {
    restoreEnv.restore();
    await releaseUtsBulkPartition(owner);
  }
});

it('fences owners, claims and attempts and retains Retry-After after scrub and restart', async () => {
  const subjects = await keyUtsImportSubjects([ids[0], ids[2]]);
  await db.transaction(tx => admitUtsImportPage(tx, subjects));
  await setUtsBulkImportMode({ ...live, startsPerSecond: 2 });
  const run = await readUtsBulkRun(live);
  if (run === null) throw new Error('Missing active fixture');
  const layout = await listUtsBulkPartitions();
  const first = layout.find(row => row.lowerId === '10');
  const second = layout.find(row => row.lowerId === '20');
  if (!first || !second) throw new Error('Missing fixture boundaries');
  const owner = await acquireUtsBulkPartition(first, run);
  const otherOwner = await acquireUtsBulkPartition(second, run);
  if (!owner || !otherOwner) throw new Error('Missing fixture owner');
  expect(await acquireUtsBulkPartition(first, run)).toBeNull();
  const [claim] = await claimUtsBulkAccounts(owner, run, 50);
  const [otherClaim] = await claimUtsBulkAccounts(otherOwner, run, 50);
  expect(claim.userId).toBe(ids[0]);
  expect(otherClaim.userId).toBe(ids[2]);
  const settlement = { status: 'completed', reason: 'imported' } as const;
  expect(await settleUtsBulkAccounts(otherOwner, [{ claim, settlement }])).toEqual([]);
  expect(
    await settleUtsBulkAccounts(owner, [
      { claim: { ...claim, attempts: claim.attempts + 1 }, settlement },
    ])
  ).toEqual([]);
  expect(await reserveUtsBulkDispatch(owner, run, [claim])).toEqual({ kind: 'granted' });
  expect(await reserveUtsBulkDispatch(otherOwner, run, [otherClaim])).toMatchObject({
    kind: 'wait',
  });

  // Simulate a crash and lease expiry. Reclaim with a distinct owner and attempt.
  await db
    .update(partitions)
    .set({ lease_expires_at: sql`now() - interval '1 second'` })
    .where(eq(partitions.partition, owner.lane));
  await db
    .update(outbox)
    .set({ available_at: sql`now() - interval '1 second'` })
    .where(eq(outbox.user_id, ids[0]));
  const restartedOwner = await acquireUtsBulkPartition(first, run);
  if (!restartedOwner) throw new Error('Lease was not reclaimed');
  const [restart] = await claimUtsBulkAccounts(restartedOwner, run, 50);
  expect(restart.attempts).toBe(claim.attempts + 1);
  expect(await settleUtsBulkAccounts(owner, [{ claim: restart, settlement }])).toEqual([]);
  expect(await settleUtsBulkAccounts(restartedOwner, [{ claim, settlement }])).toEqual([]);

  // Release a second partition claim so the real coordinator can observe persisted cooldown.
  await settleUtsBulkAccounts(otherOwner, [
    { claim: otherClaim, settlement: { status: 'pending', reason: 'work_budget', retryMs: 0 } },
  ]);
  await releaseUtsBulkPartition(restartedOwner);
  await releaseUtsBulkPartition(otherOwner);
  await db
    .update(outbox)
    .set({ available_at: sql`now() - interval '1 second'` })
    .where(eq(outbox.user_id, ids[0]));
  const send = createUtsBulkImportTransport({
    issuer: 'http://127.0.0.1:1',
    mint: async () => 'fixture-web',
    fetchImpl: async (_url, init) => {
      if (typeof init?.body !== 'string') throw new Error('Missing encoded fixture request');
      const body: { accounts: { app_user_id: string }[] } = JSON.parse(init.body);
      for (const row of body.accounts)
        await db.transaction(tx => scrubUtsAccountImport(tx, row.app_user_id));
      return new Response(null, { status: 429, headers: { 'Retry-After': '120' } });
    },
  });
  const work = await runUtsBulkImport(live, send, deadline());
  if (!work.active) throw new Error('Missing active fixture results');
  expect(work.completed_count).toBe(0);
  expect(work.cleared_claim_count).toBeGreaterThan(0);
  expect(work.throttled_count).toBeGreaterThan(0);
  expect(work.deliveryCounts.http_status_429).toBeGreaterThan(0);
  await setUtsBulkImportMode({ mode: 'off' });
  await setUtsBulkImportMode({ ...live, startsPerSecond: 500 });
  const [{ remaining }] = await db
    .select({
      remaining: sql<number>`EXTRACT(epoch FROM (${pacing.cooldown_until} - now()))::float8`,
    })
    .from(pacing);
  expect(remaining).toBeGreaterThan(115);
  const rows = await db
    .select()
    .from(outbox)
    .where(
      inArray(
        outbox.subject_key,
        subjects.map(row => row.subject_key)
      )
    );
  expect(
    rows.some(row => row.status === 'deleted' && row.user_id === null && row.claim_id === null)
  ).toBe(true);
});
