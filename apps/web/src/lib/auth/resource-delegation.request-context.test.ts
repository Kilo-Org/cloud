import { afterAll, beforeAll, expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { encode } from 'next-auth/jwt';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import { readNextAuthSecret } from '@kilocode/web-shared/lib/tokens';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createControlTokenForRequest } from './resource-delegation';

// Credential issuance reads a NextAuth session. Keep the modern UTS family out of
// this test so the legacy read path runs as it does where the switch is off.
const previousBrowserSessionSwitch = process.env.UTS_BROWSER_SESSIONS;

beforeAll(() => {
  process.env.UTS_BROWSER_SESSIONS = 'off';
});

afterAll(() => {
  if (previousBrowserSessionSwitch === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = previousBrowserSessionSwitch;
});

test('issues a Cloud Agent control token from captured headers after rendering', async () => {
  const user = await insertTestUser({ web_session_pepper: 'current-session-pepper' });
  const name = `${NEXTAUTH_URL.startsWith('https://') ? '__Secure-' : ''}next-auth.session-token`;
  const cookieHeaders = async (webSessionPepper: string) => {
    const token = await encode({
      secret: await readNextAuthSecret(),
      token: { sub: user.id, kiloUserId: user.id, webSessionPepper },
    });
    return new Headers({ cookie: `${name}=${token}` });
  };

  const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers: await cookieHeaders('current-session-pepper'),
  });

  expect(jwt.decode(result.token)).toMatchObject({ kiloUserId: user.id });
  await expect(
    createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: await cookieHeaders('stale-session-pepper'),
    })
  ).rejects.toMatchObject({ status: 401 });
});
