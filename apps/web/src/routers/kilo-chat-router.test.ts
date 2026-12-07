import jwt from 'jsonwebtoken';
import { createCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import type { User } from '@kilocode/db/schema';

const mockBrowserSessionSetup = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
}));

let testUser: User;

describe('kiloChat router - getToken', () => {
  beforeAll(async () => {
    testUser = await insertTestUser({
      google_user_email: `kilo-chat-token-${crypto.randomUUID()}@example.com`,
      google_user_name: 'Kilo Chat Token Test User',
    });
  });

  it('returns a verifiable kilo-chat JWT for the caller, expiring in ~1h', async () => {
    const caller = await createCallerForUser(testUser.id);
    const before = Date.now();
    const result = await caller.kiloChat.getToken();
    const after = Date.now();

    const payload = jwt.verify(result.token, getEnvVariable('NEXTAUTH_SECRET'), {
      algorithms: ['HS256'],
    }) as jwt.JwtPayload & { kiloUserId: string; tokenSource: string; version: number };

    expect(result.userId).toBe(testUser.id);
    // Mobile keeps main's exact wire shape: token, expiresAt and userId, no issuer members.
    expect(Object.keys(result).sort()).toEqual(['expiresAt', 'token', 'userId']);
    expect(payload.kiloUserId).toBe(testUser.id);
    expect(payload.tokenSource).toBe('kilo-chat');
    expect(payload.version).toBe(KILO_TOKEN_VERSION);

    const expiresAtMs = Date.parse(result.expiresAt);
    expect(Number.isNaN(expiresAtMs)).toBe(false);
    // Router uses a 1h TTL; allow ±5s of clock slop around the call window.
    const oneHourMs = 60 * 60 * 1000;
    expect(expiresAtMs).toBeGreaterThanOrEqual(before + oneHourMs - 5_000);
    expect(expiresAtMs).toBeLessThanOrEqual(after + oneHourMs + 5_000);
  });

  it('with the UTS issuer selected keeps minting the legacy token for installed mobile callers', async () => {
    process.env.KILO_CHAT_TOKEN_ISSUER = 'uts';
    try {
      const caller = await createCallerForUser(testUser.id);
      const result = await caller.kiloChat.getToken();
      const payload = jwt.verify(result.token, getEnvVariable('NEXTAUTH_SECRET'), {
        algorithms: ['HS256'],
      }) as jwt.JwtPayload & { kiloUserId: string; tokenSource: string };
      expect(result.userId).toBe(testUser.id);
      expect(Object.keys(result).sort()).toEqual(['expiresAt', 'token', 'userId']);
      expect(payload.kiloUserId).toBe(testUser.id);
      expect(payload.tokenSource).toBe('kilo-chat');
      expect(mockBrowserSessionSetup).not.toHaveBeenCalled();
    } finally {
      delete process.env.KILO_CHAT_TOKEN_ISSUER;
    }
  });
});
