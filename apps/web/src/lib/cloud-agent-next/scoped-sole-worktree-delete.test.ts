import { randomUUID } from 'node:crypto';
import { SignJWT } from 'jose';
import type { User } from '@kilocode/db/schema';
import { deleteScopedSoleWorktree } from './scoped-sole-worktree-delete';
import { z } from 'zod';
import { controlPersonalRuntime } from './personal-runtime-control';
import type * as BrowserSessionModule from '@kilocode/web-shared/lib/uts-bff/browser-session';

const mockMint = jest.fn();
const mockRequestMint = jest.fn();
const mockSetup = jest.fn();
const mockReadAuthority = jest.fn();

jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  NEXTAUTH_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: (...args: unknown[]) => mockSetup(...args),
  existingBrowserSessionSetup: (...args: unknown[]) => mockSetup(...args),
  mintFromRequestSession: (...args: unknown[]) => mockRequestMint(...args),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: (...args: unknown[]) => mockReadAuthority(...args),
}));

const scope = 'cloud-agent-next:worktrees.delete-sole-session';
const issuer = 'http://localhost:8800';
const user = { id: 'synthetic-worktree-owner' } as User;
const webSessionId = randomUUID();
const handle = 'A'.repeat(43);
const browserSession = {
  handle,
  expiresAt: Math.floor(Date.now() / 1000) + 3600,
  generation: randomUUID(),
  reservationLive: false,
  sso: null,
};
const ctx = {
  user,
  webSessionId,
  webSessionPepper: null,
  headersList: new Headers({ cookie: 'synthetic-browser-cookie' }),
  utsBrowserSession: browserSession,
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
    client: { mintAccountTokenWithDeadline: mockMint },
  });
  mockReadAuthority.mockResolvedValue({
    kind: 'current',
    authority: {
      family: 'uts',
      user_id: user.id,
      generation: browserSession.generation,
      reservation_hash: null,
      reservation_action: null,
      reservation_expires_at: null,
      reservation_rotated: false,
    },
    credential: `${handle}.none`,
  });
});

afterEach(() => jest.restoreAllMocks());

it('sends one guarded POST to the canonical audience with no internal key or cookie', async () => {
  const token = await tokenWith();
  mockRequestMint.mockResolvedValue({
    kind: 'issued',
    token,
    expiresAt: new Date((browserSession.expiresAt - 60) * 1000).toISOString(),
    sessionDeadline: browserSession.expiresAt,
  });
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
  expect(mockRequestMint).toHaveBeenCalledWith({
    session: browserSession,
    userId: user.id,
    webSessionId,
    target: { scope },
    setup: expect.objectContaining({ environment: 'development' }),
  });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it('refuses an ended browser session without sending a request', async () => {
  mockRequestMint.mockResolvedValue({ kind: 'invalid_session' });
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(deleteScopedSoleWorktree(ctx, input)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it.each([
  [
    'an ended authority',
    {
      kind: 'ended',
      authority: { family: 'uts', user_id: user.id, generation: browserSession.generation },
    },
  ],
  [
    'another generation',
    {
      kind: 'current',
      authority: { family: 'uts', user_id: user.id, generation: randomUUID() },
      credential: `${handle}.none`,
    },
  ],
  [
    'another handle',
    {
      kind: 'current',
      authority: {
        family: 'uts',
        user_id: user.id,
        generation: browserSession.generation,
        reservation_hash: null,
        reservation_action: null,
        reservation_expires_at: null,
        reservation_rotated: false,
      },
      credential: `${'B'.repeat(43)}.none`,
    },
  ],
] as const)('refuses %s before the mint', async (_name, authority) => {
  mockReadAuthority.mockResolvedValue(authority);

  await expect(deleteScopedSoleWorktree(ctx, input)).rejects.toMatchObject({
    code: 'UNAUTHORIZED',
  });
  expect(mockRequestMint).not.toHaveBeenCalled();
});

it('refuses a binding another pepper rotated before the mint', async () => {
  await expect(
    deleteScopedSoleWorktree({ ...ctx, webSessionPepper: 'changed' }, input)
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockRequestMint).not.toHaveBeenCalled();
});

it.each([
  ['an unavailable mint', { kind: 'refused', reason: 'unavailable' }],
  ['a denied mint', { kind: 'refused', reason: 'denied' }],
  ['a retryable mint', { kind: 'retryable', retryAfterSeconds: 3 }],
] as const)('answers %s as unavailable', async (_, outcome) => {
  mockRequestMint.mockResolvedValue(outcome);
  const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
  await expect(deleteScopedSoleWorktree(ctx, input)).rejects.toMatchObject({
    code: 'SERVICE_UNAVAILABLE',
  });
  expect(fetch).not.toHaveBeenCalled();
});

it('refuses a request that carries an Authorization bearer', async () => {
  await expect(
    deleteScopedSoleWorktree(
      { ...ctx, headersList: new Headers({ authorization: 'Bearer x' }) },
      input
    )
  ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  expect(mockRequestMint).not.toHaveBeenCalled();
});

describe('personal runtime control transport', () => {
  const operation = 'cancelQueuedMessage';
  const target = {
    sessionId: 'workspace_11111111-1111-4111-8111-111111111111',
    messageId: 'msg_000000000001AbCdEfGhIjKlMn',
  };
  const controlScope = 'cloud-agent-next:queue.cancel';
  const output = z.object({ dropped: z.boolean() });
  const legacy = jest.fn(async () => ({ dropped: false }));
  const browser = { ...ctx, scopedUtsBrowserSession: true as const };

  beforeEach(() => {
    const { mintFromRequestSession } = jest.requireActual<typeof BrowserSessionModule>(
      '@kilocode/web-shared/lib/uts-bff/browser-session'
    );
    mockRequestMint.mockImplementation(mintFromRequestSession);
    legacy.mockResolvedValue({ dropped: false });
  });

  it.each([
    ['a legacy browser session', ctx],
    ['a device bearer', { ...ctx, credential: 'human_bearer' as const, deviceSessionId: 'device' }],
    [
      'a bearer without a device session',
      {
        ...ctx,
        credential: 'human_bearer' as const,
        headersList: new Headers({ authorization: 'Bearer synthetic' }),
      },
    ],
  ])('keeps the previous issuer for %s while selected', async (_, caller) => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
    await expect(
      controlPersonalRuntime(caller, operation, target, output, legacy)
    ).resolves.toEqual({ dropped: false });
    expect(legacy).toHaveBeenCalledTimes(1);
    expect(mockReadAuthority).not.toHaveBeenCalled();
    expect(mockMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('refuses a selected browser without a scoped session without falling back', async () => {
    await expect(
      controlPersonalRuntime(
        { ...browser, utsBrowserSession: undefined },
        operation,
        target,
        output,
        legacy
      )
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockMint).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it.each([
    [
      'an ended authority',
      {
        kind: 'ended',
        authority: { family: 'uts', user_id: user.id, generation: browserSession.generation },
      },
    ],
    [
      'another generation',
      {
        kind: 'current',
        authority: { family: 'uts', user_id: user.id, generation: randomUUID() },
        credential: `${handle}.none`,
      },
    ],
    [
      'another handle',
      {
        kind: 'current',
        authority: {
          family: 'uts',
          user_id: user.id,
          generation: browserSession.generation,
          reservation_hash: null,
          reservation_action: null,
          reservation_expires_at: null,
          reservation_rotated: false,
        },
        credential: `${'B'.repeat(43)}.none`,
      },
    ],
  ] as const)('refuses personal runtime control for %s before the mint', async (_, authority) => {
    mockReadAuthority.mockResolvedValue(authority);
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
    await expect(
      controlPersonalRuntime(browser, operation, target, output, legacy)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockRequestMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('refuses personal runtime control for a rotated pepper binding before the mint', async () => {
    const fetch = jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('unexpected fetch'));
    await expect(
      controlPersonalRuntime(
        { ...browser, webSessionPepper: 'changed' },
        operation,
        target,
        output,
        legacy
      )
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(mockRequestMint).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('sends only the exact signed browser credential and target to the Worker', async () => {
    const token = await tokenWith({
      scope: controlScope,
      cloud_session: target.sessionId,
      amr: ['passkey'],
    });
    mockMint.mockResolvedValue({
      kind: 'ok',
      value: { token, sessionDeadline: browserSession.expiresAt },
    });
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
      expect(String(url)).toBe('http://localhost:8794/trpc/cancelQueuedMessage');
      expect(init).toMatchObject({ method: 'POST', redirect: 'error', cache: 'no-store' });
      expect(JSON.parse(String(init?.body))).toEqual(target);
      const headers = new Headers(init?.headers);
      expect(headers.get('authorization') === `Bearer ${token}`).toBe(true);
      expect(headers.has('cookie')).toBe(false);
      return Response.json({ result: { data: { dropped: true } } });
    });
    await expect(
      controlPersonalRuntime(browser, operation, target, output, legacy)
    ).resolves.toEqual({
      dropped: true,
    });
    expect(mockMint).toHaveBeenCalledWith(
      handle,
      { scope: controlScope, cloudSession: target.sessionId },
      undefined
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('does not send an issuer token derived from a legacy SSO bridge', async () => {
    mockMint.mockResolvedValue({
      kind: 'ok',
      value: {
        token: await tokenWith({
          scope: controlScope,
          cloud_session: target.sessionId,
          amr: ['legacy_session', 'sso'],
        }),
        sessionDeadline: browserSession.expiresAt,
      },
    });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network'));
    await expect(
      controlPersonalRuntime(browser, operation, target, output, legacy)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });

  it('preserves the scoped Worker reauthorization refusal without trying the previous issuer', async () => {
    mockMint.mockResolvedValue({
      kind: 'ok',
      value: {
        token: await tokenWith({
          scope: 'cloud-agent-next:questions.answer',
          cloud_session: target.sessionId,
          amr: ['passkey'],
        }),
        sessionDeadline: browserSession.expiresAt,
      },
    });
    const message = 'Runtime access expired. Your reply was not sent.';
    const fetch = jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      Response.json(
        {
          error: { message, code: -32001, data: { code: 'UNAUTHORIZED', httpStatus: 401 } },
        },
        { status: 401 }
      )
    );
    await expect(
      controlPersonalRuntime(browser, 'answerQuestion', target, output, legacy)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED', message });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(legacy).not.toHaveBeenCalled();
  });

  it('does not downgrade when the issuer is unavailable', async () => {
    mockMint.mockResolvedValue({ kind: 'unavailable' });
    const fetch = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('unexpected network'));
    await expect(
      controlPersonalRuntime(browser, operation, target, output, legacy)
    ).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect(fetch).not.toHaveBeenCalled();
    expect(legacy).not.toHaveBeenCalled();
  });
});
