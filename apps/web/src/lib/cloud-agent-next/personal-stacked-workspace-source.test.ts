import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import {
  readFirstPageStreamStateRows,
  readPersonalUtsStackedWorkspaceSource,
} from './personal-session-read';

const mockMint = jest.fn();
const mockReadAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: () => ({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint, mintAccountTokenWithDeadline: mockMint },
  }),
  existingBrowserSessionSetup: () => ({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint, mintAccountTokenWithDeadline: mockMint },
  }),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

const issuer = 'http://localhost:8800';
const user = { id: 'fixture-stacked-user' } as User;
const sid = randomUUID();
const handle = 'C'.repeat(43);
const browserSession = {
  handle,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: sid,
  reservationLive: false,
  sso: null,
};
const scope = 'cloud-agent-next:sessions.read';
const sessionId = `workspace_${randomUUID()}`;
const ctx = {
  user,
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: browserSession,
  webSessionId: sid,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'fixture-stacked-cookie' }),
};
const session = {
  sessionId,
  userId: user.id,
  branchName: 'feature/stack',
  githubRepo: 'acme/widgets',
  githubIntegrationId: 'integration-1',
};

async function tokenWith(overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: 'cloud-agent-next',
    scope,
    env: 'development',
    client_id: 'kilo-web',
    sub: user.id,
    sid,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

beforeEach(async () => {
  jest.resetAllMocks();
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: `${handle}.none`,
  });
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(), sessionDeadline: null },
  });
});

afterEach(() => jest.restoreAllMocks());

it('reads only the source fields of the owning session under one scoped bearer', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.pathname).toBe('/trpc/getSession');
    expect(JSON.parse(url.searchParams.get('input') ?? '')).toEqual({
      cloudAgentSessionId: sessionId,
    });
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    expect(new Headers(init?.headers).has('cookie')).toBe(false);
    return Response.json({ result: { data: session } });
  });
  await expect(readPersonalUtsStackedWorkspaceSource(ctx, sessionId)).resolves.toEqual(session);
  expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['another owner', { userId: 'some-other-user' }],
  ['another session', { sessionId: `workspace_${randomUUID()}` }],
  ['an organization session', { orgId: '11111111-1111-4111-8111-111111111111' }],
])('refuses a returned session for %s without a legacy retry', async (_case, overrides) => {
  const fetch = jest
    .spyOn(globalThis, 'fetch')
    .mockResolvedValue(Response.json({ result: { data: { ...session, ...overrides } } }));
  await expect(readPersonalUtsStackedWorkspaceSource(ctx, sessionId)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

describe('readFirstPageStreamStateRows', () => {
  const attempts = [
    {
      id: 'attempt',
      triggerMessageId: 'message',
      status: 'completed',
      startedAt: 123,
      revision: 1,
      steps: [],
    },
  ];
  const watermarkSession = {
    sessionId,
    userId: user.id,
    latestEventId: 42,
  };

  function readerWith(sessionResult: unknown, attemptsResult: unknown = attempts) {
    return {
      getSession: jest.fn().mockResolvedValue(sessionResult),
      getPreparationAttempts: jest.fn().mockResolvedValue(attemptsResult),
    };
  }

  it('projects the validated watermark and preparation rows', async () => {
    const reader = readerWith(watermarkSession);
    await expect(readFirstPageStreamStateRows(reader, sessionId, user.id)).resolves.toEqual({
      watermarkEventId: 42,
      preparationAttempts: attempts,
    });
    expect(reader.getSession).toHaveBeenCalledTimes(1);
    expect(reader.getPreparationAttempts).toHaveBeenCalledTimes(1);
  });

  it('projects an omitted watermark field to null', async () => {
    const { latestEventId: _omit, ...withoutWatermark } = watermarkSession;
    await expect(
      readFirstPageStreamStateRows(readerWith(withoutWatermark), sessionId, user.id)
    ).resolves.toEqual({ watermarkEventId: null, preparationAttempts: attempts });
  });

  it.each([
    ['another owner', { userId: 'some-other-user' }],
    ['another session', { sessionId: `workspace_${randomUUID()}` }],
    ['an invalid watermark field', { latestEventId: 'not-a-number' }],
  ])('rejects a session for %s as unavailable', async (_case, overrides) => {
    const reader = readerWith({ ...watermarkSession, ...overrides });
    await expect(readFirstPageStreamStateRows(reader, sessionId, user.id)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('rejects malformed preparation rows and transport failures as unavailable', async () => {
    await expect(
      readFirstPageStreamStateRows(readerWith(watermarkSession, [null]), sessionId, user.id)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    const failing = {
      getSession: jest.fn().mockRejectedValue(new Error('transport')),
      getPreparationAttempts: jest.fn().mockResolvedValue(attempts),
    };
    await expect(readFirstPageStreamStateRows(failing, sessionId, user.id)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  });

  it('rethrows a TRPCError unchanged', async () => {
    const denied = new TRPCError({ code: 'FORBIDDEN', message: 'denied' });
    const reader = {
      getSession: jest.fn().mockResolvedValue(watermarkSession),
      getPreparationAttempts: jest.fn().mockRejectedValue(denied),
    };
    await expect(readFirstPageStreamStateRows(reader, sessionId, user.id)).rejects.toBe(denied);
  });
});
