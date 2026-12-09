import { STS_ISSUERS } from '@kilocode/sts-contracts';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ db: {} }));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateBoundedInternalServiceToken: (...args: unknown[]) => mockSignUser(...args),
  generatePurposeLabelledInternalServiceToken: (...args: unknown[]) =>
    mockSignPurposeLabelled(...args),
}));
jest.mock('@vercel/functions', () => ({ getCache: jest.fn(() => ({})), waitUntil: jest.fn() }));
jest.mock('@kilocode/service-token-client/vercel', () => ({
  vercelIdentity: jest.fn(() => async () => 'fixture-vercel-identity'),
}));
jest.mock('@kilocode/service-token-client', () => ({
  ...jest.requireActual('@kilocode/service-token-client'),
  createHttpServiceTokens: (options: { stsUrl: string }) => mockCreateTokens(options),
}));

const ORIGIN = 'https://ingest.kilosessions.ai';
const USER_ID = 'usr_fixture';
const SESSION_ID = 'ses_12345678901234567890123456';
const fixtureUserAssertion = 'fixture-user-assertion';
const fixturePurposeAssertion = 'fixture-purpose-assertion';
const fixtureServiceToken = 'fixture-service-token';
const mockSignUser = jest.fn<Promise<string>, unknown[]>(async () => fixtureUserAssertion);
const mockSignPurposeLabelled = jest.fn<Promise<string>, unknown[]>(
  async () => fixturePurposeAssertion
);
const mockGetToken = jest.fn<Promise<string>, [ServiceTokenRequest, unknown]>();
const mockCreateTokens = jest.fn((_options: { stsUrl: string }) => ({ get: mockGetToken }));
const mockAfter = jest.fn<void, [() => Promise<void>]>();
jest.mock('next/server', () => ({ after: (callback: () => Promise<void>) => mockAfter(callback) }));

const originalEnv = process.env;

async function clients(
  options: {
    mode?: string;
    renameMode?: string;
    url?: string;
    env?: string;
    target?: string;
  } = {}
) {
  process.env = {
    ...originalEnv,
    VERCEL_ENV: options.env ?? 'production',
    VERCEL_TARGET_ENV: options.target ?? 'production',
    ...(options.renameMode === undefined
      ? {}
      : { SESSION_INGEST_RENAME_SENDER_AUTH: options.renameMode }),
  };
  jest.resetModules();
  jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
    SESSION_INGEST_WORKER_URL: options.url ?? ORIGIN,
    SESSION_INGEST_WEB_ROUTES_SENDER_AUTH: options.mode,
  }));
  // The sender resolves its switch on import, so each scenario must load it after setting config.
  const { listActiveSessions } = await import('./active-sessions-list');
  const { notifyCliSessionRenamed, queueWorkspaceUpdates } =
    await import('./cloud-agent/session-events');
  return {
    queueWorkspaceUpdates,
    list: (signal?: AbortSignal) =>
      listActiveSessions({
        userId: USER_ID,
        organizationId: undefined,
        includeCloudAgentSessions: false,
        signal,
      }),
    rename: () =>
      notifyCliSessionRenamed({
        credential: USER_ID,
        sessionId: SESSION_ID,
        title: 'Renamed',
        organizationId: null,
      }),
    renameScoped: () =>
      notifyCliSessionRenamed({
        credential: { token: 'fixture-uts-browser-token' },
        sessionId: SESSION_ID,
        title: 'Renamed',
        organizationId: null,
      }),
  };
}

let fetchMock: jest.SpiedFunction<typeof fetch>;

beforeEach(() => {
  jest.clearAllMocks();
  mockSignPurposeLabelled.mockReset().mockResolvedValue(fixturePurposeAssertion);
  mockGetToken.mockReset().mockResolvedValue(fixtureServiceToken);
  fetchMock = jest.spyOn(globalThis, 'fetch');
  jest.spyOn(console, 'error').mockImplementation(() => {});
  jest.spyOn(console, 'log').mockImplementation(() => {});
});

afterEach(() => {
  process.env = originalEnv;
  jest.restoreAllMocks();
  jest.dontMock('@kilocode/web-shared/lib/config.server');
});

it.each(['legacy', 'sts'])(
  'sends workspace updates with the exact credentials in %s mode',
  async mode => {
    const { queueWorkspaceUpdates } = await clients(
      mode === 'legacy' ? { mode, env: 'preview', target: 'staging' } : { mode }
    );
    fetchMock.mockResolvedValueOnce(Response.json({ delivered: 1 }));
    const worktreeIds = ['worktree_11111111-1111-4111-8111-111111111111'];
    queueWorkspaceUpdates({ userId: USER_ID, organizationId: null }, worktreeIds);
    const callback = mockAfter.mock.calls[0]?.[0];
    if (!callback) throw new Error('Expected a scheduled workspace notification');
    await callback();
    expect(fetchMock).toHaveBeenCalledWith(
      `${ORIGIN}/api/workspaces/notify`,
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ organizationId: null, worktreeIds }),
      })
    );
    const [call] = fetchMock.mock.calls;
    expect(Object.fromEntries(new Headers(call?.[1]?.headers))).toEqual({
      authorization: `Bearer ${fixtureUserAssertion}`,
      'content-type': 'application/json',
      ...(mode === 'sts'
        ? { 'x-kilo-service-authorization': `Bearer ${fixtureServiceToken}` }
        : {}),
    });
    if (mode === 'sts') {
      expect(mockGetToken).toHaveBeenCalledWith(
        { audience: 'session-ingest', scope: 'session-ingest:workspace-updates.notify' },
        expect.anything()
      );
    } else {
      expect(mockGetToken).not.toHaveBeenCalled();
    }
  }
);

it.each([undefined, 'legacy'] as const)(
  'keeps the legacy user proof outside production when sender mode is %s',
  async mode => {
    const client = await clients({ mode, url: ORIGIN, env: 'preview', target: 'staging' });
    fetchMock
      .mockResolvedValueOnce(Response.json({ sessions: [] }))
      .mockResolvedValueOnce(Response.json({ delivered: true }));
    await expect(client.list()).resolves.toEqual({ sessions: [] });
    await expect(client.rename()).resolves.toEqual({ delivered: true });
    expect(mockSignUser.mock.calls).toEqual([
      [USER_ID, { audience: 'session-ingest', expiresIn: 3600 }],
    ]);
    expect(mockSignPurposeLabelled.mock.calls).toEqual([
      [USER_ID, { audience: 'session-ingest', expiresIn: 3600 }],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [list, rename] = fetchMock.mock.calls;
    expect(list?.[0]).toBe(`${ORIGIN}/api/sessions/active`);
    expect(list?.[1]?.body).toBeUndefined();
    expect(list?.[1]?.method).toBeUndefined();
    expect(rename?.[0]).toBe(`${ORIGIN}/api/session/${SESSION_ID}/rename-notify`);
    expect(rename?.[1]?.method).toBe('POST');
    expect(rename?.[1]?.body).toBe(JSON.stringify({ title: 'Renamed', organization_id: null }));
    expect(new Headers(rename?.[1]?.headers).get('content-type')).toBe('application/json');
    expect(new Headers(list?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${fixtureUserAssertion}`
    );
    expect(new Headers(rename?.[1]?.headers).get('authorization')).toBe(
      `Bearer ${fixturePurposeAssertion}`
    );
    for (const call of [list, rename]) {
      const headers = new Headers(call?.[1]?.headers);
      expect(headers.has('x-internal-secret')).toBe(false);
      expect(headers.get('x-kilo-service-authorization')).toBeNull();
    }
    // The roster read is an eligible connect-retry call and therefore refuses
    // redirects; the rename notify path is not eligible and keeps its previous
    // redirect behavior.
    expect(list?.[1]?.redirect).toBe('error');
    expect(rename?.[1]?.redirect).toBeUndefined();
    expect(mockCreateTokens).not.toHaveBeenCalled();
  }
);

it.each([undefined, 'legacy', 'sts'] as const)(
  'pins the confirmed production sender to STS when the mode is %s',
  async mode => {
    const client = await clients({ mode, url: ORIGIN });
    fetchMock
      .mockResolvedValueOnce(Response.json({ sessions: [] }))
      .mockResolvedValueOnce(Response.json({ delivered: true }));
    await expect(client.list()).resolves.toEqual({ sessions: [] });
    await expect(client.rename()).resolves.toEqual({ delivered: true });
    expect(mockSignUser.mock.calls).toEqual([
      [USER_ID, { audience: 'session-ingest', expiresIn: 3600 }],
    ]);
    expect(mockSignPurposeLabelled.mock.calls).toEqual([
      [USER_ID, { audience: 'session-ingest', expiresIn: 3600 }],
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    const [list, rename] = fetchMock.mock.calls;
    expect(list?.[0]).toBe(`${ORIGIN}/api/sessions/active`);
    expect(rename?.[0]).toBe(`${ORIGIN}/api/session/${SESSION_ID}/rename-notify`);
    for (const call of [list, rename]) {
      const headers = new Headers(call?.[1]?.headers);
      expect(headers.has('x-internal-secret')).toBe(false);
      expect(headers.get('x-kilo-service-authorization')).toBe(`Bearer ${fixtureServiceToken}`);
      expect(call?.[1]?.redirect).toBe('error');
    }
    expect(mockCreateTokens.mock.calls[0]?.[0].stsUrl).toBe(STS_ISSUERS.production);
    expect(mockGetToken.mock.calls.map(([request]) => request)).toEqual([
      { audience: 'session-ingest', scope: 'session-ingest:active-sessions.read' },
      { audience: 'session-ingest', scope: 'session-ingest:session-rename.notify' },
    ]);
  }
);

it.each([
  { url: 'https://ingest.kilosessions.ai.fixture.invalid' },
  { url: 'https://ingest.kilosessions.ai:8443' },
  { url: 'https://ingest.kilosessions.ai/prefix' },
  { url: 'https://fixture@ingest.kilosessions.ai' },
  { url: 'http://ingest.kilosessions.ai' },
  { env: 'preview', target: 'staging' },
  { mode: 'dual', env: 'preview', target: 'staging' },
])('refuses %j before minting or sending either credential', async options => {
  const client = await clients({ mode: 'sts', ...options });
  await expect(client.list()).rejects.toThrow();
  await expect(client.rename()).rejects.toThrow();
  expect(mockGetToken).not.toHaveBeenCalled();
  expect(mockSignUser).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('sends the scoped browser bearer beside the required STS rename proof', async () => {
  const client = await clients({ mode: 'legacy', renameMode: 'sts' });
  fetchMock.mockResolvedValueOnce(Response.json({ delivered: true }));

  await expect(client.renameScoped()).resolves.toEqual({ delivered: true });

  expect(mockSignUser).not.toHaveBeenCalled();
  expect(mockGetToken.mock.calls.map(([request]) => request)).toEqual([
    { audience: 'session-ingest', scope: 'session-ingest:session-rename.notify' },
  ]);
  expect(fetchMock).toHaveBeenCalledTimes(1);
  const [url, init] = fetchMock.mock.calls[0] ?? [];
  expect(url).toBe(`${ORIGIN}/api/session/${SESSION_ID}/rename-notify`);
  const headers = new Headers(init?.headers);
  expect(headers.get('authorization')).toBe('Bearer fixture-uts-browser-token');
  expect(headers.get('x-kilo-service-authorization')).toBe(`Bearer ${fixtureServiceToken}`);
  expect(init?.redirect).toBe('error');
});

it('refuses the scoped browser bearer when the rename sender is not sts', async () => {
  const client = await clients({
    mode: 'legacy',
    renameMode: 'legacy',
    env: 'preview',
    target: 'staging',
  });

  await expect(client.renameScoped()).rejects.toThrow('must be sts');
  expect(mockGetToken).not.toHaveBeenCalled();
  expect(mockSignUser).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();
});

it('refuses a switched sender without a destination instead of answering the legacy empty list', async () => {
  const switched = await clients({ mode: 'sts', url: '' });
  await expect(switched.list()).rejects.toThrow('SESSION_INGEST_WEB_ROUTES_SENDER_AUTH');
  expect(mockGetToken).not.toHaveBeenCalled();
  expect(mockSignUser).not.toHaveBeenCalled();
  expect(fetchMock).not.toHaveBeenCalled();

  // The legacy credential keeps its historical answer for an unconfigured source.
  const legacy = await clients({
    mode: 'legacy',
    url: '',
    env: 'preview',
    target: 'staging',
  });
  await expect(legacy.list()).resolves.toEqual({ sessions: [] });
  expect(fetchMock).not.toHaveBeenCalled();
});

it('bounds a cold STS mint by the read budget and reports it as an upstream failure', async () => {
  const client = await clients({ mode: 'sts' });
  mockGetToken.mockImplementationOnce(() => new Promise<string>(() => {}));
  jest.useFakeTimers();
  try {
    const listed = client.list();
    const settled = expect(listed).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    await jest.advanceTimersByTimeAsync(5_000);
    await settled;
  } finally {
    jest.useRealTimers();
  }
  expect(mockGetToken).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
  expect(mockSignUser).not.toHaveBeenCalled();
});

it('bounds a cold STS mint by the notify deadline', async () => {
  const client = await clients({ mode: 'sts' });
  mockGetToken.mockImplementationOnce(() => new Promise<string>(() => {}));
  jest.useFakeTimers();
  try {
    const notified = client.rename();
    const settled = expect(notified).rejects.toMatchObject({
      name: 'ServiceFetchTimeoutError',
    });
    await jest.advanceTimersByTimeAsync(30_000);
    await settled;
  } finally {
    jest.useRealTimers();
  }
  expect(fetchMock).not.toHaveBeenCalled();
});

it('does not dispatch when the credential answers with no read budget left', async () => {
  const client = await clients({ mode: 'sts' });
  // The clock passes the read budget while the mint resolves, so the credential
  // succeeds and the read still has nothing left to send with.
  mockGetToken.mockImplementationOnce(async () => {
    jest.setSystemTime(new Date(Date.now() + 60_000));
    return fixtureServiceToken;
  });
  jest.useFakeTimers();
  try {
    await expect(client.list()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  } finally {
    jest.useRealTimers();
  }
  expect(mockGetToken).toHaveBeenCalledTimes(1);
  expect(fetchMock).not.toHaveBeenCalled();
  // The user assertion is prepared together with the service credential, so
  // only the dispatch itself can be absent here.
  expect(mockSignUser).toHaveBeenCalledTimes(1);
});

it('gives up the credential wait when the caller aborts, leaving the mint in flight', async () => {
  const client = await clients({ mode: 'sts' });
  const controller = new AbortController();
  const mint = new Promise<string>(() => {});
  mockGetToken.mockImplementationOnce(() => mint);
  jest.useFakeTimers();
  try {
    const listed = client.list(controller.signal);
    controller.abort(new Error('caller gone'));
    // Settles without any timer advancing: the caller's deadline ended the wait.
    await expect(listed).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  } finally {
    jest.useRealTimers();
  }
  // The shared mint is neither cancelled nor restarted: same pending read, one call.
  expect(mockGetToken).toHaveBeenCalledTimes(1);
  let mintSettled = false;
  void mint.then(() => {
    mintSettled = true;
  });
  await Promise.resolve();
  expect(mintSettled).toBe(false);
  expect(fetchMock).not.toHaveBeenCalled();
});

it('does not send a user-only request after a mint or service transport failure', async () => {
  const client = await clients({ mode: 'sts' });
  mockGetToken.mockRejectedValueOnce(new Error('mint failed'));
  // The mint is this read's failure: it degrades into the existing retryable
  // upstream answer rather than escaping as a bare credential error.
  await expect(client.list()).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  expect(fetchMock).not.toHaveBeenCalled();
  expect(mockSignUser).not.toHaveBeenCalled();

  fetchMock.mockRejectedValueOnce(new TypeError('unexpected redirect'));
  await expect(client.rename()).rejects.toThrow('unexpected redirect');
  expect(fetchMock).toHaveBeenCalledTimes(1);
  expect(fetchMock.mock.calls[0]?.[1]?.redirect).toBe('error');
});
