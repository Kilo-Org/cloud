import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import type { User } from '@kilocode/db/schema';
import {
  deleteScopedHostedWorkspaceSession,
  deleteScopedSession,
  hostedWorkspaceSessionDeleteOperationKey,
} from './scoped-personal-delete';

const mockMint = jest.fn();
const mockSetup = jest.fn();
const mockReadAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockSetup(...args),
  existingBrowserSessionSetup: (...args: unknown[]) => mockSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

const issuer = 'http://localhost:8800';
const user = { id: 'synthetic-personal-delete-owner' } as User;
const webSessionId = randomUUID();
const handle = 'A'.repeat(43);
const browserSession = {
  handle,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: webSessionId,
  reservationLive: false,
  sso: null,
};
const ctx = {
  user,
  webSessionId,
  utsBrowserSession: browserSession,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'synthetic-browser-cookie' }),
  scopedUtsBrowserSession: true as const,
};
const kiloSessionId = 'ses_12345678901234567890123456';

async function tokenFor(scope: string, overrides: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer,
    aud: 'cloud-agent-next',
    scope,
    env: 'development',
    client_id: 'kilo-web',
    sub: user.id,
    sid: webSessionId,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

const currentAuthority = {
  family: 'uts',
  user_id: user.id,
  generation: webSessionId,
  reservation_hash: null,
  reservation_action: null,
  reservation_expires_at: null,
  reservation_rotated: false,
};

beforeEach(() => {
  jest.resetAllMocks();
  mockSetup.mockReturnValue({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint, mintAccountTokenWithDeadline: mockMint },
  });
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: currentAuthority,
    credential: `${handle}.none`,
  });
});

afterEach(() => jest.restoreAllMocks());

it('sends one hosted workspace delete with the personal scope and no cookie', async () => {
  const scope = 'cloud-agent-next:hosted-workspace-sessions.delete-personal';
  const token = await tokenFor(scope);
  mockMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline: null } });
  const input = {
    workspaceId: 'worktree_84e4feae-4ad1-417d-8174-d733b7452a2f',
    sessionId: 'workspace_84e4feae-4ad1-417d-8174-d733b7452a2f',
    kiloSessionId,
    operationKey: '00000000-0000-4000-8000-000000000000',
  };
  const data = {
    success: true,
    workspaceId: input.workspaceId,
    sessionId: input.sessionId,
    cleanup: 'pending',
  };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('http://localhost:8794/trpc/deleteHostedWorkspaceSession');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect(JSON.parse(String(init?.body))).toEqual(input);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization') === `Bearer ${token}`).toBe(true);
    expect(headers.has('cookie')).toBe(false);
    return Response.json({ result: { data } });
  });

  await expect(deleteScopedHostedWorkspaceSession(ctx, input)).resolves.toEqual(data);
  expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('sends one session delete with the session-delete scope', async () => {
  const scope = 'cloud-agent-next:sessions.delete';
  const token = await tokenFor(scope);
  mockMint.mockResolvedValue({ kind: 'ok', value: { token, sessionDeadline: null } });
  const input = { sessionId: 'workspace_84e4feae-4ad1-417d-8174-d733b7452a2f', kiloSessionId };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('http://localhost:8794/trpc/deleteSession');
    expect(JSON.parse(String(init?.body))).toEqual(input);
    return Response.json({ result: { data: { success: true } } });
  });

  await expect(deleteScopedSession(ctx, input)).resolves.toEqual({ success: true });
  expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  { scope: 'cloud-agent-next:sessions.read' },
  { sid: randomUUID() },
  { sub: 'wrong-user' },
  { org: randomUUID() },
  { act: { sub: 'workload' } },
])('sends no request for mismatched mint claims %j', async overrides => {
  const scope = 'cloud-agent-next:sessions.delete';
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenFor(scope, overrides), sessionDeadline: null },
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));

  await expect(
    deleteScopedSession(ctx, { sessionId: 'workspace_x', kiloSessionId })
  ).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  ['an ended session', { kind: 'ended' }],
  [
    'another generation',
    {
      kind: 'current',
      authority: { ...currentAuthority, generation: randomUUID() },
      credential: `${handle}.none`,
    },
  ],
])('refuses both deletions for %s before the mint', async (_name, authority) => {
  mockReadAuthority.mockResolvedValue(authority);

  await expect(
    deleteScopedSession(ctx, { sessionId: 'workspace_x', kiloSessionId })
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  await expect(
    deleteScopedHostedWorkspaceSession(ctx, {
      workspaceId: 'worktree_x',
      sessionId: 'workspace_x',
      kiloSessionId,
      operationKey: '00000000-0000-4000-8000-000000000000',
    })
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockMint).not.toHaveBeenCalled();
});

it('refuses a non-scoped browser context before minting', async () => {
  await expect(
    deleteScopedSession(
      { ...ctx, scopedUtsBrowserSession: undefined },
      { sessionId: 'workspace_x', kiloSessionId }
    )
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockMint).not.toHaveBeenCalled();
});

it('derives one stable operation key per session', () => {
  const first = hostedWorkspaceSessionDeleteOperationKey('ses_12345678901234567890123456');
  expect(first).toBe(hostedWorkspaceSessionDeleteOperationKey('ses_12345678901234567890123456'));
  expect(first).not.toBe(hostedWorkspaceSessionDeleteOperationKey('ses_other'));
  expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});
