import { expect, test } from '@jest/globals';
import jwt from 'jsonwebtoken';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { scopedWebSessionCookie } from '@kilocode/web-shared/tests/helpers/scoped-web-session.helper';
import { createControlTokenForRequest } from './resource-delegation';

test('issues a Cloud Agent control token from captured headers after rendering', async () => {
  const user = await insertTestUser({ web_session_pepper: 'current-session-pepper' });
  const cookie = await scopedWebSessionCookie(user);

  const result = await createControlTokenForRequest(user, 'cloud-agent-next', {
    headers: new Headers({ cookie }),
  });

  expect(jwt.decode(result.token)).toMatchObject({ kiloUserId: user.id });
  await expect(
    createControlTokenForRequest(user, 'cloud-agent-next', {
      headers: new Headers({ cookie: 'kilo-web-session=invalid' }),
    })
  ).rejects.toMatchObject({ status: 401 });
});
