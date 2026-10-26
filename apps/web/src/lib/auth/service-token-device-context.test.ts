import jwt from 'jsonwebtoken';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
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
});
