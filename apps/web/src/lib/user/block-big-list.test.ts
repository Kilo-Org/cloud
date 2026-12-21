import { expect, test } from '@jest/globals';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import { device_sessions, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { unblockBulkBlockedUsers } from '@/lib/abuse/bulkBlock';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { run } from '@/scripts/db/block-big-list';

function authenticate(token: string) {
  return getUserFromAuth({
    adminOnly: false,
    requestHeaders: new Headers({ Authorization: `Bearer ${token}` }),
  });
}

test('bulk script invalidates an existing API token and device session even after unblock', async () => {
  const user = await insertTestUser({ api_token_pepper: crypto.randomUUID() });
  const [session] = await db
    .insert(device_sessions)
    .values({ kilo_user_id: user.id, user_agent: 'BulkBlockTest/1.0' })
    .returning({ id: device_sessions.id });
  const mint = (currentUser: typeof user) =>
    generateApiToken(currentUser, undefined, { expiresIn: TOKEN_EXPIRY.oneHour });
  const oldToken = await mint(user);
  expect((await authenticate(oldToken)).user?.id).toBe(user.id);

  const alreadyBlocked = await insertTestUser({
    blocked_reason: 'existing block',
    blocked_at: new Date().toISOString(),
    api_token_pepper: crypto.randomUUID(),
  });
  const directory = await mkdtemp(join(tmpdir(), 'bulk-block-test-'));
  try {
    await writeFile(
      join(directory, 'block-list.txt'),
      ` ${user.google_user_email} \n\n${alreadyBlocked.google_user_email}\n`
    );
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const blockedUser = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, user.id),
  });
  if (!blockedUser?.blocked_at || !blockedUser.blocked_reason) {
    throw new Error('The bulk script did not block the target');
  }
  expect(blockedUser.blocked_reason).toBe('stytch-attacker-list');
  expect((await authenticate(oldToken)).user).toBeNull();

  const untouched = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, alreadyBlocked.id),
  });
  expect(untouched?.blocked_reason).toBe(alreadyBlocked.blocked_reason);
  expect(untouched?.blocked_at).toBe(alreadyBlocked.blocked_at);
  expect(untouched?.api_token_pepper === alreadyBlocked.api_token_pepper).toBe(true);

  expect(
    await unblockBulkBlockedUsers(
      blockedUser.blocked_reason,
      blockedUser.blocked_at.slice(0, 10),
      blockedUser.blocked_by_kilo_user_id
    )
  ).toEqual({ updatedCount: 1, unblockedUserIds: [user.id] });
  const unblockedUser = await db.query.kilocode_users.findFirst({
    where: eq(kilocode_users.id, user.id),
  });
  if (!unblockedUser) throw new Error('Unblocked user no longer exists');
  expect((await authenticate(await mint(unblockedUser))).user?.id).toBe(user.id);

  const afterSession = await db.query.device_sessions.findFirst({
    where: eq(device_sessions.id, session.id),
    columns: { revoked_at: true, revoked_reason: true },
  });
  expect({
    pepperRotated: blockedUser.api_token_pepper !== user.api_token_pepper,
    deviceSessionRevoked: Boolean(afterSession?.revoked_at),
    deviceRevocationReason: afterSession?.revoked_reason,
    oldTokenRefusedAfterUnblock: (await authenticate(oldToken)).user === null,
  }).toEqual({
    pepperRotated: true,
    deviceSessionRevoked: true,
    deviceRevocationReason: 'user_blocked',
    oldTokenRefusedAfterUnblock: true,
  });
});
