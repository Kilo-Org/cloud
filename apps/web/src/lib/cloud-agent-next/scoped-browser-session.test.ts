import { TRPCError } from '@trpc/server';
import {
  assertCurrentBrowserAuthority,
  createScopedBrowserTrpcClient,
  mintScopedBrowserToken,
  resolveScopedBrowserSession,
  type ResolvedScopedBrowserSession,
  type ScopedBrowserContext,
} from './scoped-browser-session';

const mockMintFromRequestSession = jest.fn();
const mockReadAuthority = jest.fn();
const mockDecodeBrowserSessionCookie = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'https://example.test',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  decodeBrowserSessionCookie: (...args: unknown[]) => mockDecodeBrowserSessionCookie(...args),
  existingBrowserSessionSetup: jest.fn(),
  mintFromRequestSession: (...args: unknown[]) => mockMintFromRequestSession(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  browserReservationIsLive: jest.fn(),
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

const handle = 'A'.repeat(43);
const resolved = {
  session: {
    handle,
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    generation: 'generation-1',
    reservationLive: false,
    sso: null,
  },
  userId: 'user-1',
  headersList: new Headers(),
  webSessionId: 'web-session-1',
  webSessionPepper: null,
  setup: {} as ResolvedScopedBrowserSession['setup'],
  origin: 'https://example.test',
};
const errors = {
  stale: () => new TRPCError({ code: 'UNAUTHORIZED' }),
  unavailable: () => new TRPCError({ code: 'SERVICE_UNAVAILABLE' }),
};

afterEach(() => jest.restoreAllMocks());

const expiredResolved = {
  ...resolved,
  session: { ...resolved.session, expiresAt: Math.floor(Date.now() / 1000) - 1 },
};

it('refuses a resolved session that is already expired before reading authority', () => {
  let caught: unknown;
  try {
    resolveScopedBrowserSession(
      {
        user: { id: resolved.userId } as ScopedBrowserContext['user'],
        headersList: resolved.headersList,
        webSessionId: resolved.webSessionId,
        webSessionPepper: resolved.webSessionPepper,
        utsBrowserSession: expiredResolved.session,
      },
      errors
    );
  } catch (error) {
    caught = error;
  }
  expect(caught).toMatchObject({ code: 'UNAUTHORIZED' });
});

it('refuses a resolved session that expired while its authority read was in flight', async () => {
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: {
      family: 'uts',
      user_id: resolved.userId,
      generation: resolved.session.generation,
      reservation_live: false,
    },
    credential: `${handle}.none`,
  });
  mockDecodeBrowserSessionCookie.mockReturnValue({ handle, binding: 'none' });

  await expect(assertCurrentBrowserAuthority(expiredResolved, errors)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
});

it('forwards the mint budget signal into the shared mint', async () => {
  const budget = new AbortController();
  const minted = {
    kind: 'issued',
    token: 'token',
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    sessionDeadline: resolved.session.expiresAt,
  };
  mockMintFromRequestSession.mockResolvedValue(minted);

  await expect(
    mintScopedBrowserToken(resolved, { scope: 'scope' }, { ...errors, budget: budget.signal })
  ).resolves.toBe(minted);
  expect(mockMintFromRequestSession).toHaveBeenCalledWith(
    expect.objectContaining({ signal: budget.signal })
  );
});

it('combines the client budget with a per-query signal', async () => {
  const budget = new AbortController();
  const querySignal = new AbortController();
  let captured: AbortSignal | null | undefined;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    captured = init?.signal;
    return Response.json({ result: { data: { ok: true } } });
  });
  const client = createScopedBrowserTrpcClient(resolved.origin, 'token', budget.signal);

  await expect(client.query('test', undefined, { signal: querySignal.signal })).resolves.toEqual({
    ok: true,
  });
  expect(captured).toBeInstanceOf(AbortSignal);
  expect(captured).not.toBe(budget.signal);

  querySignal.abort();
  expect(captured?.aborted).toBe(true);
});

it('preserves the client budget when no per-query signal is supplied', async () => {
  const budget = new AbortController();
  let captured: AbortSignal | null | undefined;
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (_url, init) => {
    captured = init?.signal;
    return Response.json({ result: { data: { ok: true } } });
  });
  const client = createScopedBrowserTrpcClient(resolved.origin, 'token', budget.signal);

  await client.query('test', undefined);
  budget.abort();
  expect(captured?.aborted).toBe(true);
});
