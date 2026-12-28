import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { TRPC_ERROR_CODES_BY_KEY } from '@trpc/server/rpc';
import type { User } from '@kilocode/db/schema';
import { PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES } from '@cloud-agent-shared/personal-environment-build-read';
import { environmentBuildClientFor } from './environment-build-client';

const mockMint = jest.fn();
const mockSetup = jest.fn();
const mockReadAuthority = jest.fn();
const mockLegacyMint = jest.fn();
const mockLegacyStatus = jest.fn();
const mockLegacyLogs = jest.fn();
const mockLegacyBuild = jest.fn();
const mockLegacyCancel = jest.fn();
const mockLegacyDeleted = jest.fn();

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
  createCloudAgentNextClient: () => ({
    getEnvironmentBuildStatus: mockLegacyStatus,
    getEnvironmentBuildLogs: mockLegacyLogs,
    buildEnvironment: mockLegacyBuild,
    cancelEnvironmentBuild: mockLegacyCancel,
    notifyEnvironmentDeleted: mockLegacyDeleted,
  }),
  rethrowCloudAgentError: (error: unknown) => {
    throw error;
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
const environmentId = '8f1f1c58-6c3f-4a1a-9e64-0d5f1f3c2b11';
const buildId = 'b0b4a9cf-7d8e-4a49-9d5e-6ef2b9b0f2aa';
const headers = new Headers({ cookie: 'synthetic-browser-cookie' });
const read = {
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: browserSession,
  webSessionId: sid,
  webSessionPepper: null,
};
const scope = 'cloud-agent-next:environment-build.read';
const status = {
  environmentId,
  supported: true,
  unsupportedReason: null,
  configurationRevision: 3,
  activeBuild: null,
  latestBuild: null,
  published: null,
  automaticBackoff: null,
  sessionPreparationBudgetMs: 600_000,
};
const logs = {
  buildId,
  lines: [{ seq: 1, text: 'synthetic line' }],
  nextCursor: 1,
  truncated: false,
  complete: true,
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

function answer(path: string) {
  return Response.json({
    result: { data: path === '/trpc/getEnvironmentBuildStatus' ? status : logs },
  });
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
  mockLegacyStatus.mockResolvedValue(status);
  mockLegacyLogs.mockResolvedValue(logs);
});

afterEach(() => {
  jest.restoreAllMocks();
});

it.each([
  ['status', 'getEnvironmentBuildStatus', () => ({ environmentId })],
  ['logs', 'getEnvironmentBuildLogs', () => ({ environmentId, buildId, limit: 500 })],
] as const)(
  'mints the one personal scope for %s without the customer token',
  async (_name, procedure, input) => {
    expect(PERSONAL_ENVIRONMENT_BUILD_READ_PROCEDURES[procedure]).toBe(true);
    const token = await tokenWith();
    mockMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline: null } });
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      const address = new URL(String(url));
      expect(address.origin).toBe('http://localhost:8794');
      expect(address.pathname).toBe(`/trpc/${procedure}`);
      expect(address.searchParams.get('batch')).toBeNull();
      expect(JSON.parse(address.searchParams.get('input') ?? '')).toEqual(input());
      expect(init).toMatchObject({ method: 'GET', redirect: 'error', cache: 'no-store' });
      const sent = new Headers(init?.headers);
      expect(sent.get('authorization')).toBe(`Bearer ${token}`);
      expect(sent.has('x-internal-api-key')).toBe(false);
      expect(sent.has('cookie')).toBe(false);
      return answer(address.pathname);
    });

    const client = await environmentBuildClientFor(user, headers, undefined, read);
    const result =
      procedure === 'getEnvironmentBuildStatus'
        ? await client.status({ environmentId })
        : await client.logs({ environmentId, buildId, limit: 500 });

    expect(result).toEqual(procedure === 'getEnvironmentBuildStatus' ? status : logs);
    expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(mockLegacyMint).not.toHaveBeenCalled();
  }
);

it.each([
  ['organization', 'uts', 'synthetic-org', read],
  ['unscoped browser session', 'uts', undefined, { webSessionId: sid, webSessionPepper: null }],
] as const)('keeps the customer control token for %s', async (_name, _value, orgId, context) => {
  const client = await environmentBuildClientFor(user, headers, orgId, context);
  await expect(client.status({ environmentId })).resolves.toEqual(status);
  expect(mockLegacyMint).toHaveBeenCalledWith(user, 'cloud-agent-next', {
    headers,
    organizationId: orgId,
    tokenSource: 'cloud-agent',
  });
  expect(mockSetup).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it.each([
  ['no web session', { ...read, webSessionId: undefined }],
  ['no binding pepper', { ...read, webSessionPepper: undefined }],
] as const)(
  'fails closed without the binding facts of a scoped session: %s',
  async (_name, context) => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
    const client = await environmentBuildClientFor(user, new Headers(), undefined, context);
    await expect(client.status({ environmentId })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(fetch).not.toHaveBeenCalled();
    expect(mockLegacyMint).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
  }
);

it.each([
  ['an unscoped build session', { ...read, utsBrowserSession: undefined }],
  [
    'a session with no authority generation',
    { ...read, utsBrowserSession: { ...browserSession, generation: null } },
  ],
] as const)('fails closed for %s', async (_name, context) => {
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  const client = await environmentBuildClientFor(user, headers, undefined, context);
  await expect(client.status({ environmentId })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
  expect(mockMint).not.toHaveBeenCalled();
});

it.each([
  { sub: 'different-user' },
  { sid: randomUUID() },
  { aud: 'kilo-api' },
  { scope: 'cloud-agent-next:sessions.read' },
  { org: randomUUID() },
  { act: { sub: 'workload' } },
])('never forwards a bearer with mismatched claims %j', async override => {
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(override), sessionDeadline: null },
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  const client = await environmentBuildClientFor(user, headers, undefined, read);
  await expect(client.logs({ environmentId, buildId, limit: 500 })).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it('does not fall back to the customer token when the scoped session ended', async () => {
  mockMint.mockResolvedValue({ kind: 'invalid_session' });
  const client = await environmentBuildClientFor(user, headers, undefined, read);
  await expect(client.status({ environmentId })).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockLegacyMint).not.toHaveBeenCalled();
});

it.each([
  [TRPC_ERROR_CODES_BY_KEY.FORBIDDEN, 403, 'FORBIDDEN'],
  [TRPC_ERROR_CODES_BY_KEY.NOT_FOUND, 404, 'NOT_FOUND'],
  [TRPC_ERROR_CODES_BY_KEY.UNAUTHORIZED, 401, 'UNAUTHORIZED'],
] as const)(
  'maps a receiver %s refusal and does not retry it',
  async (code, httpStatus, expected) => {
    jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValue(
        Response.json(
          { error: { message: 'refused', code, data: { code: expected } } },
          { status: httpStatus }
        )
      );
    const client = await environmentBuildClientFor(user, headers, undefined, read);
    await expect(client.status({ environmentId })).rejects.toMatchObject({ code: expected });
    expect(mockLegacyMint).not.toHaveBeenCalled();
  }
);

it('keeps writing, cancelling and cleanup on the customer token', async () => {
  mockLegacyBuild.mockResolvedValue({ status: 'accepted', buildId, created: true });
  mockLegacyCancel.mockResolvedValue({ status: 'canceled' });
  mockLegacyDeleted.mockResolvedValue(undefined);
  const client = await environmentBuildClientFor(user, headers, undefined, read);
  await expect(
    client.build({ environmentId, expectedRevision: 3, requestId: buildId })
  ).resolves.toEqual({ status: 'accepted', buildId, created: true });
  await expect(client.cancel({ environmentId, buildId })).resolves.toEqual({ status: 'canceled' });
  await expect(client.environmentDeleted(environmentId)).resolves.toBeUndefined();
  expect(mockMint).not.toHaveBeenCalled();
  expect(mockLegacyMint).toHaveBeenCalledTimes(1);
});
