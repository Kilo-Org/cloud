import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import { SignJWT } from 'jose';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import type { User } from '@kilocode/db/schema';
import { readFirstPageStreamState } from './first-page-stream-state';
import { readScopedPendingInteractions } from './pending-interactions';

const mockMint = jest.fn();
const mockSetup = jest.fn();
const mockReadAuthority = jest.fn();
const mockLegacyMint = jest.fn();
const mockLegacyGetSession = jest.fn();
const mockLegacyGetAttempts = jest.fn();
const mockCreateClient = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockSetup(...args),
  existingBrowserSessionSetup: (...args: unknown[]) => mockSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: (...args: unknown[]) => mockLegacyMint(...args),
}));
jest.mock('./cloud-agent-client', () => ({
  createCloudAgentNextClient: (...args: unknown[]) => {
    mockCreateClient(...args);
    return { getSession: mockLegacyGetSession, getPreparationAttempts: mockLegacyGetAttempts };
  },
}));

const issuer = 'http://localhost:8800';
const user = { id: 'synthetic-user' } as User;
const sid = randomUUID();
const handle = 'A'.repeat(43);
const browserSession = {
  handle,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: sid,
  reservationLive: false,
  sso: null,
};
const sessionId = 'workspace_84e4feae-4ad1-417d-8174-d733b7452a2f';
const ctx = {
  user,
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: browserSession,
  webSessionId: sid,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'synthetic-browser-cookie' }),
};
const scope = 'cloud-agent-next:sessions.read';
const session = {
  sessionId,
  kiloSessionId: 'ses_native',
  userId: user.id,
  execution: null,
  timestamp: 123,
  version: 1,
  latestEventId: 42,
};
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
const result = { watermarkEventId: 42, preparationAttempts: attempts };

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
  mockSetup.mockReturnValue({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint, mintAccountTokenWithDeadline: mockMint },
  });
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: `${handle}.none`,
  });
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(), sessionDeadline: null },
  });
  mockLegacyMint.mockResolvedValue({ token: 'legacy-fixture' });
  mockLegacyGetSession.mockResolvedValue({ latestEventId: 42 });
  mockLegacyGetAttempts.mockResolvedValue(attempts);
});

afterEach(() => {
  jest.restoreAllMocks();
});

it('sends one scope mint and exactly two unbatched GETs without legacy or internal credentials', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('http://localhost:8794');
    expect(url.searchParams.get('batch')).toBeNull();
    expect(JSON.parse(url.searchParams.get('input') ?? '')).toEqual({
      cloudAgentSessionId: sessionId,
    });
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.has('x-internal-api-key')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.get('authorization')).toBe(
      `Bearer ${(await mockMint.mock.results[0].value).value.token}`
    );
    return Response.json({
      result: { data: url.pathname === '/trpc/getSession' ? session : attempts },
    });
  });
  await expect(readFirstPageStreamState(ctx, null, sessionId)).resolves.toEqual(result);
  expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
  expect(fetch.mock.calls.map(([url]) => new URL(String(url)).pathname).sort()).toEqual([
    '/trpc/getPreparationAttempts',
    '/trpc/getSession',
  ]);
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('keeps historical transcripts readable without minting a token for a retired runtime ID', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(readFirstPageStreamState(ctx, null, 'retired-runtime')).resolves.toEqual({
    watermarkEventId: null,
    preparationAttempts: [],
  });
  expect(mockSetup).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['organization', 'uts', 'synthetic-org', ctx],
  [
    'fixed UTS cookie',
    'uts',
    null,
    {
      user,
      browserSessionFamily: 'uts',
      webSessionId: sid,
      webSessionPepper: null,
      headersList: ctx.headersList,
    },
  ],
  ['legacy browser or bearer', 'uts', null, { user, headersList: new Headers() }],
] as const)('keeps the existing control mint for %s', async (_name, _value, orgId, context) => {
  await expect(readFirstPageStreamState(context, orgId, sessionId)).resolves.toEqual(result);
  expect(mockLegacyMint).toHaveBeenCalledWith(user, 'cloud-agent-next', {
    headers: context.headersList,
    organizationId: orgId ?? undefined,
    tokenSource: 'cloud-agent',
  });
  expect(mockSetup).not.toHaveBeenCalled();
});

it('reads an organization session for a native UTS bearer through its forwarded bearer and organization', async () => {
  const organizationId = 'synthetic-org';
  const native = {
    user,
    userBearerFamily: 'uts' as const,
    headersList: new Headers(),
  };
  mockLegacyMint.mockResolvedValue({ token: 'forwarded-uts-fixture' });

  await expect(readFirstPageStreamState(native, organizationId, sessionId)).resolves.toEqual(
    result
  );

  expect(mockLegacyMint).toHaveBeenCalledWith(user, 'cloud-agent-next', {
    headers: native.headersList,
    organizationId,
    tokenSource: 'cloud-agent',
  });
  expect(mockCreateClient).toHaveBeenCalledWith('forwarded-uts-fixture', {
    forwardedUtsBearer: true,
  });
  expect(mockLegacyGetSession).toHaveBeenCalledWith(sessionId, organizationId);
  expect(mockLegacyGetAttempts).toHaveBeenCalledWith(sessionId, organizationId);
});

it.each([
  { sub: 'different-user' },
  { sid: randomUUID() },
  { aud: 'kilo-api' },
  { scope: 'cloud-agent-next:sessions.write' },
  { org: randomUUID() },
  { act: { sub: 'workload' } },
])('never forwards a bearer with mismatched claims %j', async override => {
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(override), sessionDeadline: null },
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(readFirstPageStreamState(ctx, null, sessionId)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('does not downgrade an authorized source whose browser session ended', async () => {
  mockMint.mockResolvedValue({ kind: 'invalid_session' });
  await expect(readFirstPageStreamState(ctx, null, sessionId)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('returns unavailable before a stalled token mint completes', async () => {
  const controller = new AbortController();
  jest.spyOn(AbortSignal, 'timeout').mockReturnValue(controller.signal);
  const minted = await mockMint.getMockImplementation()?.();
  const started = Promise.withResolvers<void>();
  const stalled = Promise.withResolvers<unknown>();
  mockMint.mockImplementationOnce(() => {
    started.resolve();
    return stalled.promise;
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  const read = readFirstPageStreamState(ctx, null, sessionId);
  try {
    await started.promise;
    controller.abort();
    await expect(Promise.race([read, setImmediate('still pending')])).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
    });
  } finally {
    stalled.resolve(minted);
  }
  await setImmediate();
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it.each([
  ['empty', {}],
  [
    'different session',
    { ...session, sessionId: 'workspace_aac6a39c-070f-4fe2-9492-9ea257b81073' },
  ],
  ['different user', { ...session, userId: 'other-user' }],
])('does not use stream metadata from a %s Worker response', async (_case, workerSession) => {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
    Response.json({
      result: {
        data: new URL(String(input)).pathname === '/trpc/getSession' ? workerSession : attempts,
      },
    })
  );
  await expect(readFirstPageStreamState(ctx, null, sessionId)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('refuses the full opted-in read if the preparation receiver denies it', async () => {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
    new URL(String(input)).pathname === '/trpc/getSession'
      ? Response.json({ result: { data: session } })
      : Response.json(
          {
            error: {
              message: 'denied',
              code: TRPC_ERROR_CODES_BY_KEY.FORBIDDEN,
              data: { code: 'FORBIDDEN' },
            },
          },
          { status: 403 }
        )
  );
  await expect(readFirstPageStreamState(ctx, null, sessionId)).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('rejects malformed preparation attempt rows without a legacy retry', async () => {
  jest.spyOn(globalThis, 'fetch').mockImplementation(async input =>
    Response.json({
      result: {
        data: new URL(String(input)).pathname === '/trpc/getSession' ? session : [null],
      },
    })
  );
  await expect(readFirstPageStreamState(ctx, null, sessionId)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('mints a separate scope and sends one unbatched GET for pending interactions', async () => {
  const pendingScope = 'cloud-agent-next:pending-interactions.read';
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith({ scope: pendingScope }), sessionDeadline: null },
  });
  const body = { questions: [{ id: 'question' }], permissions: [{ id: 'permission' }] };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('http://localhost:8794');
    expect(url.pathname).toBe('/trpc/getPendingInteractions');
    expect(url.searchParams.get('batch')).toBeNull();
    expect(JSON.parse(url.searchParams.get('input') ?? '')).toEqual({
      cloudAgentSessionId: sessionId,
    });
    expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(true);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('x-internal-api-key')).toBe(false);
    return Response.json({ result: { data: body } });
  });
  await expect(readScopedPendingInteractions(ctx, sessionId)).resolves.toEqual(body);
  expect(mockMint.mock.calls).toEqual([[handle, { scope: pendingScope }, expect.any(AbortSignal)]]);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('does not send a sessions.read bearer to pending interactions', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(readScopedPendingInteractions(ctx, sessionId)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('projects the pending-interactions receiver refusal without a legacy retry', async () => {
  const scope = 'cloud-agent-next:pending-interactions.read';
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith({ scope }), sessionDeadline: null },
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
    Response.json(
      {
        error: {
          message: 'upstream details',
          code: TRPC_ERROR_CODES_BY_KEY.FORBIDDEN,
          data: { code: 'FORBIDDEN' },
        },
      },
      { status: 403 }
    )
  );
  await expect(readScopedPendingInteractions(ctx, sessionId)).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'Cloud Agent session access denied',
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(mockLegacyMint).not.toHaveBeenCalled();
});
