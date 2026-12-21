import jwt from 'jsonwebtoken';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { device_sessions } from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import { invalidateDeviceSession } from '@kilocode/web-shared/lib/auth/device-session-cache';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { generateApiToken, TOKEN_EXPIRY } from '@/lib/auth/kilo-token-signing';
import { createCallerForUser } from '@/routers/test-utils';
import type { User } from '@kilocode/db/schema';

let testUser: User;

beforeAll(async () => {
  testUser = await insertTestUser({
    google_user_email: `kilo-chat-device-${crypto.randomUUID()}@example.com`,
    google_user_name: 'Kilo Chat Device Test User',
  });
});

describe('Kilo Chat legacy service token context', () => {
  it('retains the active device context through token minting', async () => {
    const deviceSessionId = crypto.randomUUID();
    const caller = await createCallerForUser(testUser.id, { deviceSessionId });

    const result = await caller.kiloChat.getToken();
    const claims = jwt.decode(result.token) as jwt.JwtPayload;

    expect(claims).toMatchObject({
      kiloUserId: testUser.id,
      tokenSource: 'kilo-chat',
      deviceSessionId,
    });
  });

  it('mints without a device claim when the caller has no device session', async () => {
    const caller = await createCallerForUser(testUser.id);

    const result = await caller.kiloChat.getToken();
    const claims = jwt.decode(result.token) as jwt.JwtPayload;

    expect(claims).toMatchObject({ kiloUserId: testUser.id, tokenSource: 'kilo-chat' });
    expect(claims.deviceSessionId).toBeUndefined();
  });

  it('observes device revocation through the auth cache', async () => {
    const user = await insertTestUser({
      google_user_email: `kilo-chat-revoked-${crypto.randomUUID()}@example.com`,
    });
    const [session] = await db
      .insert(device_sessions)
      .values({ kilo_user_id: user.id })
      .returning({ id: device_sessions.id });
    const token = await generateApiToken(
      user,
      { deviceSessionId: session.id },
      { expiresIn: TOKEN_EXPIRY.oneHour }
    );
    const requestHeaders = () => new Headers({ Authorization: `Bearer ${token}` });

    const admitted = await getUserFromAuth({
      adminOnly: false,
      requestHeaders: requestHeaders(),
    });
    expect(admitted.user?.id).toBe(user.id);
    expect(admitted.deviceSessionId).toBe(session.id);

    await db
      .update(device_sessions)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(device_sessions.id, session.id));
    // Revocation from this instance drops its cached answer immediately.
    invalidateDeviceSession(session.id);

    const refused = await getUserFromAuth({
      adminOnly: false,
      requestHeaders: requestHeaders(),
    });
    expect(refused.user).toBeNull();
  });
});
