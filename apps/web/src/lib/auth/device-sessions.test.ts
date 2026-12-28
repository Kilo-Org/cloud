import { randomUUID } from 'node:crypto';
import { device_refresh_tokens, device_sessions, kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq } from 'drizzle-orm';
import { cleanupExpiredDeviceRefreshTokens } from './device-sessions';

test('deletes expired refresh tokens and keeps live ones', async () => {
  const user = await insertTestUser({});
  const sessionId = randomUUID();
  const live = randomUUID();
  try {
    await db.insert(device_sessions).values({ id: sessionId, kilo_user_id: user.id });
    await db.insert(device_refresh_tokens).values([
      {
        token_hash: randomUUID(),
        device_session_id: sessionId,
        expires_at: new Date(Date.now() - 1000).toISOString(),
      },
      {
        token_hash: live,
        device_session_id: sessionId,
        expires_at: new Date(Date.now() + 600_000).toISOString(),
      },
    ]);
    await cleanupExpiredDeviceRefreshTokens();
    const remaining = await db
      .select({ token_hash: device_refresh_tokens.token_hash })
      .from(device_refresh_tokens)
      .where(eq(device_refresh_tokens.device_session_id, sessionId));
    expect(remaining).toEqual([{ token_hash: live }]);
  } finally {
    await db.delete(kilocode_users).where(eq(kilocode_users.id, user.id));
  }
});
