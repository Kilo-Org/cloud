import { eq, and, sql } from 'drizzle-orm';
import {
  kilocode_users,
  uts_account_import_outbox as copyOutbox,
  uts_web_authority_outbox as authorityOutbox,
  uts_web_authority_versions as versions,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { UTS_ENDPOINTS, SubjectOperationRequestSchema } from '@kilocode/uts-contracts';
import { drainWebAuthority } from '@kilocode/web-shared/lib/uts-bff/web-authority-drain';
import { keyUtsImportSubjects } from '@kilocode/web-shared/lib/uts-bff/account-import-key';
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

beforeEach(() => {
  jest.replaceProperty(process, 'env', {
    ...process.env,
    UTS_WEB_ACCOUNT_COPY: 'on',
    VERCEL_ENV: 'production',
    VERCEL_TARGET_ENV: 'production',
  });
});

afterEach(() => jest.restoreAllMocks());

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
  const [unblocked] = await db.select({ blocked: kilocode_users.blocked_at }).from(kilocode_users)
    .where(eq(kilocode_users.id, user.id));
  expect(unblocked.blocked).toBeNull();
  expect(await db.query.uts_account_import_outbox.findFirst({where: eq(copyOutbox.user_id, user.id)}))
    .toBeUndefined();
  expect(await db.query.uts_web_authority_versions.findFirst({where: eq(versions.subject, user.id)}))
    .toBeUndefined();
  expect(await db.query.uts_web_authority_outbox.findFirst({where: eq(authorityOutbox.subject, user.id)}))
    .toBeUndefined();
  expect(fetch).not.toHaveBeenCalled();
});

it.each(['access_block', 'account_deleted'] as const)('sends %s after commit and retries the same operation', async reason => {
  const user = await insertTestUser();
  const [{ subject_key }] = await keyUtsImportSubjects([user.id]);
  const calls: { path: string; operation: string; reason: string; blocked: boolean; status?: string }[] = [];
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const request = new Request(input, init);
    if (new URL(request.url).origin !== UTS_ENDPOINTS.production.issuer) throw new Error('Unexpected origin');
    const payload = SubjectOperationRequestSchema.parse(await request.json());
    const [source] = await db.select({ blocked: kilocode_users.blocked_at }).from(kilocode_users)
      .where(eq(kilocode_users.id, payload.subject));
    const marker = await db.query.uts_account_import_outbox.findFirst({where: eq(copyOutbox.subject_key, subject_key)});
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
    await withWebAuthorityWriter(tx => disableUserAccessForDeletion(tx, {
      userId: user.id,
      requestedByKiloUserId: null,
      nowIso: new Date().toISOString(),
    }));
  }
  expect(calls).toEqual([{
    path: '/internal/subjects/revoke',
    operation: expect.any(String),
    reason,
    blocked: true,
    status: reason === 'access_block' ? 'pending' : 'deleted',
  }]);
  const [{ operation_id, attempts }] = await db.select().from(authorityOutbox)
    .where(and(eq(authorityOutbox.stream, 'user'), eq(authorityOutbox.subject, user.id)));
  expect({ operation_id, attempts }).toEqual({ operation_id: calls[0].operation, attempts: 1 });
  await db.update(authorityOutbox).set({due_at: sql`now()`})
    .where(eq(authorityOutbox.operation_id, operation_id));
  await expect(drainWebAuthority({ lookupSso: async () => null })).resolves.toMatchObject({ done: 1 });
  expect(calls).toEqual([calls[0], calls[0]]);
  expect(await db.query.uts_web_authority_outbox.findFirst({where: eq(authorityOutbox.operation_id, operation_id)}))
    .toBeUndefined();
});

it('keeps the invalidation floor when a later positive mutation reopens the copy', async () => {
  const user = await insertTestUser();
  const { id } = user;
  jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('offline'));
  await withWebAuthorityWriter(tx => enqueueUserAuthority(tx, id, {
    kind: 'end-browser-sessions', body: { actor: `user:${id}`, reason: 'sign_out' },
  }));
  const [old] = await db.update(copyOutbox).set({ status: 'completed' })
    .where(eq(copyOutbox.user_id, id)).returning({ version: copyOutbox.source_version });
  await withWebAuthorityWriter(tx => advanceUserAuthorityVersion(tx, id));
  const current = await db.query.uts_account_import_outbox.findFirst({where: eq(copyOutbox.user_id, id)});
  expect(current).toMatchObject({ status: 'pending', attempts: 0 });
  expect(current?.source_version).toBeGreaterThan(old.version ?? 0);
  await db.transaction(async tx => {
    expect(await readUserAuthorityVersion(tx, id)).toMatchObject({
      version: current?.source_version,
      lastInvalidatingVersion: old.version,
    });
  });
});
