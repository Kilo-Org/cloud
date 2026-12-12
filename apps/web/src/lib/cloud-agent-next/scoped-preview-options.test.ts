import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import { TRPCError } from '@trpc/server';
import type { User } from '@kilocode/db/schema';
import { queryScopedPreviewOptions } from './scoped-browser-read';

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
const user = { id: 'fixture-preview-user' } as User;
const sid = randomUUID();
const handle = 'B'.repeat(43);
const browserSession = {
  handle,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: sid,
  reservationLive: false,
  sso: null,
};
const scope = 'cloud-agent-next:preview-options.read';
const target = { worktreeId: 'worktree_84e4feae-4ad1-417d-8174-d733b7452a2f' } as const;
const ctx = {
  user,
  scopedUtsBrowserSession: true as const,
  utsBrowserSession: browserSession,
  webSessionId: sid,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'fixture-preview-cookie' }),
};

function unavailable(): TRPCError {
  return new TRPCError({ code: 'SERVICE_UNAVAILABLE', message: 'Preview options are unavailable' });
}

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

it('sends only the preview-options GET, with cancellation and no browser or internal credential', async () => {
  const answer = { enabled: true, hostTemplate: 'w{port}-84e4.preview.test' };
  const controller = new AbortController();
  const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    expect(url.origin).toBe('http://localhost:8794');
    expect(url.pathname).toBe('/trpc/getPreviewOptions');
    expect(Array.from(url.searchParams.keys())).toEqual(['input']);
    expect(JSON.parse(url.searchParams.get('input') ?? '')).toEqual(target);
    expect(init?.method).toBe('GET');
    expect(init?.cache).toBe('no-store');
    expect(init?.redirect).toBe('error');
    expect(init?.signal?.aborted).toBe(false);
    controller.abort();
    expect(init?.signal?.aborted).toBe(true);
    const headers = new Headers(init?.headers);
    expect(headers.has('authorization')).toBe(true);
    expect(headers.has('cookie')).toBe(false);
    expect(headers.has('x-internal-api-key')).toBe(false);
    return Response.json({ result: { data: answer } });
  });
  await expect(
    queryScopedPreviewOptions(ctx, target, unavailable, controller.signal)
  ).resolves.toEqual(answer);
  expect(mockMint.mock.calls).toEqual([[handle, { scope }, expect.any(AbortSignal)]]);
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([
  ['scope', { scope: 'cloud-agent-next:sessions.read' }],
  ['browser session', { sid: randomUUID() }],
  ['subject', { sub: 'some-other-user' }],
  ['organization', { org: '11111111-1111-4111-8111-111111111111' }],
])('rejects a returned bearer with a different %s before sending it', async (_kind, claims) => {
  mockMint.mockResolvedValue({
    kind: 'ok',
    value: { token: await tokenWith(claims), sessionDeadline: null },
  });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(queryScopedPreviewOptions(ctx, target, unavailable)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('does not mint for a stale binding or a caller also carrying Authorization', async () => {
  const headersList = new Headers(ctx.headersList);
  headersList.set('authorization', 'Bearer fixture');
  for (const invalid of [
    { ...ctx, headersList },
    { ...ctx, utsBrowserSession: { ...browserSession, generation: null } },
  ]) {
    await expect(queryScopedPreviewOptions(invalid, target, unavailable)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });
  }
  expect(mockMint).not.toHaveBeenCalled();
});
