jest.mock('@kilocode/web-shared/lib/user/server', () => ({ getUserFromAuth: jest.fn() }));

import { eq } from 'drizzle-orm';
import { kilocode_users } from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { getUserFromAuth } from '@kilocode/web-shared/lib/user/server';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { setAuthActionSinkForTest, type AuthActionEvent } from '@/lib/auth/auth-audit';
import { POST } from './route';

const mockAuth = jest.mocked(getUserFromAuth);

let events: AuthActionEvent[];
let revokeSpy: jest.SpyInstance;
const savedSessions = process.env.UTS_BROWSER_SESSIONS;

beforeEach(() => {
  events = [];
  jest.clearAllMocks();
  delete process.env.UTS_BROWSER_SESSIONS;
  setAuthActionSinkForTest(event => events.push(event));
  revokeSpy = jest
    .spyOn(db, 'transaction')
    .mockRejectedValue(new Error('revocation store unavailable'));
});

afterEach(() => {
  revokeSpy?.mockRestore();
  setAuthActionSinkForTest(null);
  if (savedSessions === undefined) delete process.env.UTS_BROWSER_SESSIONS;
  else process.env.UTS_BROWSER_SESSIONS = savedSessions;
});

function revokeRequest(body: unknown) {
  return new Request(`${APP_URL}/api/auth/revoke-web-session`, {
    method: 'POST',
    headers: { 'sec-fetch-site': 'same-origin', 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

describe('POST /api/auth/revoke-web-session localOnly revocation failure', () => {
  it('answers 503 retryable and expires no cookie when the revocation write fails', async () => {
    const user = await insertTestUser();
    const webSessionId = crypto.randomUUID();
    mockAuth.mockResolvedValue({ user, authFailedResponse: null, webSessionId } as never);

    const response = await POST(revokeRequest({ expectedUserId: user.id, localOnly: true }));

    expect(revokeSpy).toHaveBeenCalled();
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ error: 'revocation_unavailable', retryable: true });
    expect(response.headers.get('x-kilo-session-cleared')).toBeNull();
    expect(response.headers.get('Clear-Site-Data')).toBeNull();
    expect(response.headers.getSetCookie()).toEqual([]);
    const [row] = await db
      .select({ pepper: kilocode_users.web_session_pepper })
      .from(kilocode_users)
      .where(eq(kilocode_users.id, user.id));
    expect(row?.pepper).toBeNull();
  });
});
