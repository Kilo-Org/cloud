import jwt from 'jsonwebtoken';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { rootRouter } from '@/routers/root-router';
import { createCallerForUser, createNativeCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { KILO_TOKEN_VERSION } from '@kilocode/worker-utils/kilo-token';
import type { User } from '@kilocode/db/schema';

const createRootCaller = createCallerFactory(rootRouter);

const mockBrowserSessionSetup = jest.fn();

jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
  existingBrowserSessionSetup: (...args: unknown[]) => mockBrowserSessionSetup(...args),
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

  it('keeps minting the legacy token for installed mobile callers', async () => {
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
  });

  it('mints the legacy token for personal credentials with a deviceSessionId or utsPersonalScopeOnly', async () => {
    const deviceSessionId = `ds_${crypto.randomUUID()}`;
    const nativeCaller = await createNativeCallerForUser(testUser.id, deviceSessionId);
    const nativeResult = await nativeCaller.kiloChat.getToken();
    const nativePayload = jwt.verify(nativeResult.token, getEnvVariable('NEXTAUTH_SECRET'), {
      algorithms: ['HS256'],
    }) as jwt.JwtPayload & { kiloUserId: string; tokenSource: string; deviceSessionId?: string };
    expect(nativePayload.kiloUserId).toBe(testUser.id);
    expect(nativePayload.tokenSource).toBe('kilo-chat');
    expect(nativePayload.deviceSessionId).toBe(deviceSessionId);

    const personalOnlyCaller = createRootCaller({
      user: testUser,
      utsPersonalScopeOnly: true,
    });
    const personalResult = await personalOnlyCaller.kiloChat.getToken();
    expect(personalResult.userId).toBe(testUser.id);
  });

  it.each([
    ['signedOrganizationId', { signedOrganizationId: crypto.randomUUID() }],
    ['utsSignedOrganizationId', { utsSignedOrganizationId: crypto.randomUUID() }],
  ] as const)('rejects organization-bound %s credentials with FORBIDDEN', async (_field, scope) => {
    const caller = createRootCaller({ user: testUser, ...scope });

    await expect(caller.kiloChat.getToken()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Organization does not match the credential',
    });
  });
});
