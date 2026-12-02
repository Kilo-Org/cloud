import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import type { User } from '@kilocode/db/schema';
import { deleteScopedSoleWorktree } from './scoped-sole-worktree-delete';

const mockMint = jest.fn();
const mockSetup = jest.fn();
const mockReadAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockSetup(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

const scope = 'cloud-agent-next:worktrees.delete-sole-session';
const issuer = 'http://localhost:8800';
const user = { id: 'synthetic-worktree-owner' } as User;
const webSessionId = randomUUID();
const handle = 'A'.repeat(43);
const ctx = {
  user,
  webSessionId,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'synthetic-browser-cookie' }),
};
const input = {
  worktreeId: 'worktree_84e4feae-4ad1-417d-8174-d733b7452a2f',
  onlyIfSoleSessionId: 'ses_12345678901234567890123456',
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
    sid: webSessionId,
    iat: now,
    exp: now + 600,
    jti: randomUUID(),
    ...overrides,
  })
    .setProtectedHeader({ alg: 'HS256' })
    .sign(new Uint8Array(32));
}

beforeEach(() => {
  jest.resetAllMocks();
  mockSetup.mockReturnValue({
    issuer,
    environment: 'development',
    client: { mintAccountToken: mockMint },
  });
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: { family: 'uts', user_id: user.id },
    credential: `${handle}.none`,
  });
});

afterEach(() => jest.restoreAllMocks());

it('sends one guarded POST to the canonical audience with no internal key or cookie', async () => {
  const token = await tokenWith();
  mockMint.mockResolvedValue({ kind: 'ok', value: token });
  const data = {
    success: true,
    deletedSessionIds: [input.onlyIfSoleSessionId],
    cleanup: 'pending',
  };
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(String(url)).toBe('http://localhost:8794/trpc/deleteWorktree');
    expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
    expect(JSON.parse(String(init?.body))).toEqual(input);
    const headers = new Headers(init?.headers);
    expect(headers.get('authorization') === `Bearer ${token}`).toBe(true);
    expect(headers.has('x-internal-api-key')).toBe(false);
    expect(headers.has('cookie')).toBe(false);
    return Response.json({ result: { data } });
  });
  await expect(deleteScopedSoleWorktree(ctx, input)).resolves.toEqual(data);
  expect(mockMint.mock.calls).toEqual([[handle, { scope }]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  { scope: 'cloud-agent-next:sessions.read' },
  { sid: randomUUID() },
  { sub: 'wrong-user' },
  { org: randomUUID() },
  { act: { sub: 'workload' } },
])('sends no request for mismatched mint claims %j', async overrides => {
  mockMint.mockResolvedValue({ kind: 'ok', value: await tokenWith(overrides) });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(deleteScopedSoleWorktree(ctx, input)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses a stale browser binding before minting', async () => {
  await expect(
    deleteScopedSoleWorktree({ ...ctx, webSessionPepper: 'changed' }, input)
  ).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(mockMint).not.toHaveBeenCalled();
});
