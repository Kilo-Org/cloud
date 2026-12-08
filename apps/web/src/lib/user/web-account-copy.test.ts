import { eq, and, sql } from 'drizzle-orm';
import { randomUUID } from 'node:crypto';
import {
  kilocode_users,
  organization_memberships,
  organizations,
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
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  addUserToOrganization,
  updateUserRoleInOrganization,
} from '@kilocode/web-shared/lib/organizations/organizations';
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
} from '@kilocode/web-shared/lib/uts-bff/account-import-outbox';
import {
  advanceUserAuthorityVersion,
  enqueueSsoAuthority,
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

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_WEB_ACCOUNT_COPY: 'on',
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
  ['staging', 'access_block'],
  ['staging', 'account_deleted'],
] as const)(
  'sends %s %s after commit and retries the same operation',
  async (environment, reason) => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      VERCEL_ENV: environment === 'production' ? 'production' : 'preview',
      VERCEL_TARGET_ENV: environment,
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
    await expect(drainWebAuthority({ lookupSso: async () => null })).resolves.toMatchObject({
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

it('claims a pending copy despite a dead non-membership effect but waits for a live one', async () => {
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
  const [blocked] = await db
    .select({ day: sql<string>`DATE(${kilocode_users.blocked_at})::text` })
    .from(kilocode_users)
    .where(eq(kilocode_users.id, id));
  const floor = await db.transaction(tx => readUserAuthorityVersion(tx, id));
  await expect(unblockBulkBlockedUsers(reason, blocked.day, null)).resolves.toMatchObject({
    unblockedUserIds: [id],
  });
  expect(send).toHaveBeenCalledTimes(1);
  const unblocked = await db.transaction(tx => readUserAuthorityVersion(tx, id));
  expect(unblocked?.version).toBeGreaterThan(floor?.version ?? 0);
  expect(unblocked?.lastInvalidatingVersion).toBe(floor?.lastInvalidatingVersion);
  const effects = await db
    .select({ kind: authorityOutbox.kind })
    .from(authorityOutbox)
    .where(eq(authorityOutbox.subject, id))
    .orderBy(authorityOutbox.source_version);
  expect(effects.map(row => row.kind)).toEqual(['revoke', 'unblock']);
});

it('captures a real membership role change and an org-wide SSO update atomically', async () => {
  const owner = await insertTestUser();
  const member = await insertTestUser();
  const org = await createTestOrganization('Copy fixture', owner.id, 0);
  fixtures.add(org.id);
  const domain = 'sso-copy.example.test';
  const memberWhere = and(
    eq(organization_memberships.organization_id, org.id),
    eq(organization_memberships.kilo_user_id, member.id)
  );
  await expect(
    withWebAuthorityWriter(async tx => {
      await addUserToOrganization(org.id, member.id, 'admin', tx);
      await tx
        .update(organizations)
        .set({ sso_domain: domain })
        .where(eq(organizations.id, org.id));
      await enqueueSsoAuthority(tx, org.id, { actor: 'system:fixture', domain, released: false });
      throw new Error('abort organization policy');
    })
  ).rejects.toThrow('abort organization policy');
  expect(await db.query.organization_memberships.findFirst({ where: memberWhere })).toBeUndefined();
  expect(
    await db.query.uts_account_import_outbox.findFirst({ where: eq(copyOutbox.user_id, member.id) })
  ).toBeUndefined();
  expect(
    await db.query.uts_web_authority_versions.findFirst({ where: eq(versions.subject, org.id) })
  ).toBeUndefined();

  await withWebAuthorityWriter(async tx => {
    await addUserToOrganization(org.id, member.id, 'admin', tx);
    await tx.update(organizations).set({ sso_domain: domain }).where(eq(organizations.id, org.id));
    await enqueueSsoAuthority(tx, org.id, { actor: 'system:fixture', domain, released: false });
  });
  const memberAdded = await db.transaction(tx => readUserAuthorityVersion(tx, member.id));
  expect(memberAdded?.lastInvalidatingVersion).toBeNull();
  await updateUserRoleInOrganization(org.id, member.id, 'member');
  const memberChanged = await db.transaction(tx => readUserAuthorityVersion(tx, member.id));
  expect(memberChanged?.version).toBeGreaterThan(memberAdded?.version ?? 0);
  expect(memberChanged?.lastInvalidatingVersion).toBe(memberChanged?.version);
  expect(
    await db.query.uts_web_authority_outbox.findFirst({
      where: eq(authorityOutbox.subject, org.id),
    })
  ).toMatchObject({ stream: 'organization', kind: 'sso-organization', body: { domain } });
  expect(
    await db.query.uts_account_import_outbox.findFirst({ where: eq(copyOutbox.user_id, owner.id) })
  ).toBeUndefined();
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
