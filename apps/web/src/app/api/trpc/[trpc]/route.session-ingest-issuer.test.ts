import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { decodeJwt, SignJWT } from 'jose';
import {
  cli_session_retirements,
  cli_sessions_v2,
  organization_memberships,
  organizations,
  type User,
} from '@kilocode/db/schema';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { browserSessionSetup } from '@kilocode/web-shared/lib/uts-bff/browser-session';
import { createKiloWebClient } from '@kilocode/web-shared/lib/uts-bff/kilo-web-client';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { UTS_BROWSER_SESSION_TOKEN_PATH } from '@kilocode/uts-contracts';
import { rootRouter } from '@/routers/root-router';
import type * as KiloTokenSigning from '@/lib/auth/kilo-token-signing';
import { GET, POST } from './route';

const mockGetUserFromAuth = jest.fn();
const mockAfterCallbacks: Array<() => Promise<void>> = [];

jest.mock('next/server', () => ({
  ...jest.requireActual('next/server'),
  after: (callback: () => Promise<void>) => mockAfterCallbacks.push(callback),
}));

jest.mock('@kilocode/web-shared/lib/user/server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/user/server'),
  getUserFromAuth: (...args: unknown[]) => mockGetUserFromAuth(...args),
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/config.server'),
  NEXTAUTH_URL: 'http://localhost:3000',
  SESSION_INGEST_WORKER_URL: 'http://localhost:8821',
}));
// The dual-credential assembly itself is proven in session-ingest-web-request.test.ts; this suite
// isolates the router's commit/mint/notify ordering, so it stands in for the sender transport.
const mockScopedRequests: Array<{ path: string; token: string }> = [];
jest.mock('@/lib/session-ingest-web-request', () => {
  // A jest factory is hoisted above the module graph and must be synchronous, so the real token
  // signer is required here; the fixture token stays a real JWT for the Worker-side decoding.
  const { generateBoundedInternalServiceToken } = jest.requireActual<typeof KiloTokenSigning>(
    '@/lib/auth/kilo-token-signing'
  );
  return {
    sessionIngestWebRequest: async (path: string, userId: string) => ({
      url: `http://localhost:8821${path}`,
      init: {
        headers: {
          Authorization: `Bearer ${await generateBoundedInternalServiceToken(userId, {
            audience: 'session-ingest',
            expiresIn: 60 * 60,
          })}`,
        },
      },
    }),
    sessionIngestWebRequestWithUserBearer: async (path: string, token: string) => {
      mockScopedRequests.push({ path, token });
      return {
        url: `http://localhost:8821${path}`,
        init: {
          headers: {
            Authorization: `Bearer ${token}`,
            'x-kilo-service-authorization': 'Bearer fixture-sts-service',
          },
          redirect: 'error' as const,
        },
      };
    },
  };
});
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session'),
  browserSessionSetup: jest.fn(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/web-browser-authority', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/web-browser-authority'),
  readBrowserAuthority: jest.fn(),
}));
jest.mock('@/routers/root-router', () => {
  const { createTRPCRouter } = jest.requireActual('@kilocode/web-shared/lib/trpc/init');
  const { cliSessionsV2Router } = jest.requireActual('@/routers/cli-sessions-v2-router');
  return { rootRouter: createTRPCRouter({ cliSessionsV2: cliSessionsV2Router }) };
});

const issuer = 'http://localhost:8800';
const ingest = 'http://localhost:8821';
const readFlag = 'SESSION_INGEST_READ_TOKEN_ISSUER';
const shareFlag = 'SESSION_INGEST_SHARE_TOKEN_ISSUER';
<<<<<<< HEAD
const renameFlag = 'SESSION_INGEST_RENAME_NOTIFY_TOKEN_ISSUER';
||||||| b9727f7414
=======
const deleteFlag = 'SESSION_INGEST_DELETE_TOKEN_ISSUER';
>>>>>>> origin/main
const handle = 'A'.repeat(43);
const sid = randomUUID();
const headers = { cookie: 'fixture=browser-authority' };
const personal = 'ses_00000000000000000000000001';
const organization = 'ses_00000000000000000000000002';
const foreign = 'ses_00000000000000000000000003';
const originalRead = process.env[readFlag];
const originalShare = process.env[shareFlag];
<<<<<<< HEAD
const originalRename = process.env[renameFlag];
||||||| b9727f7414
=======
const originalDelete = process.env[deleteFlag];
>>>>>>> origin/main

type CurrentAuthority = Extract<
  Awaited<ReturnType<typeof readBrowserAuthority>>,
  { kind: 'current' }
>;

let owner: User;
let authority: CurrentAuthority;
let claimsOverrides: Record<string, unknown>;
let issuerStatus: number;
let workerStatus: number;
let workerRetryAfter: string | null;
let failDeleteCleanupOnce: boolean;
const issuerScopes: string[] = [];
const workerCalls: {
  method: string;
  path: string;
  scope: unknown;
  redirect: RequestRedirect | undefined;
}[] = [];

function send(
  procedure: string,
  sessionId = personal,
  requestHeaders: Record<string, string> = headers
) {
  const input = { session_id: sessionId };
  const url = new URL(`http://localhost:3000/api/trpc/cliSessionsV2.${procedure}`);
  if (['share', 'unshare', 'delete'].includes(procedure)) {
    return POST(
      new Request(url, {
        method: 'POST',
        headers: { ...requestHeaders, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      })
    );
  }
  url.searchParams.set('input', JSON.stringify(input));
  return GET(new Request(url, { headers: requestHeaders }));
}

beforeEach(async () => {
  delete process.env[readFlag];
  delete process.env[shareFlag];
<<<<<<< HEAD
  delete process.env[renameFlag];
  mockAfterCallbacks.length = 0;
  mockScopedRequests.length = 0;
||||||| b9727f7414
=======
  delete process.env[deleteFlag];
>>>>>>> origin/main
  issuerScopes.length = 0;
  workerCalls.length = 0;
  claimsOverrides = {};
  issuerStatus = 200;
  workerStatus = 200;
  workerRetryAfter = null;
  failDeleteCleanupOnce = false;
  owner = await insertTestUser();
  const other = await insertTestUser();
  const org = randomUUID();
  await db
    .insert(organizations)
    .values({ id: org, name: 'Fixture', created_by_kilo_user_id: owner.id });
  await db
    .insert(organization_memberships)
    .values({ organization_id: org, kilo_user_id: owner.id, role: 'owner' });
  await db.insert(cli_sessions_v2).values([
    { session_id: personal, kilo_user_id: owner.id },
    { session_id: organization, kilo_user_id: owner.id, organization_id: org },
    { session_id: foreign, kilo_user_id: other.id },
  ]);
  mockGetUserFromAuth.mockResolvedValue({
    user: owner,
    authFailedResponse: null,
    browserSessionFamily: 'uts',
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    webSessionPepper: null,
  });
  jest.mocked(readBrowserAuthority).mockReset();
  authority = {
    kind: 'current',
    credential: `${handle}.none`,
    authority: {
      family: 'uts',
      user_id: owner.id,
      generation: randomUUID(),
      state: 'live',
      binding_hash: 'fixture-binding',
      credential_hash: 'fixture-credential',
      expires_at: new Date(Date.now() + 60_000).toISOString(),
      binding_expires_at: new Date(Date.now() + 60_000).toISOString(),
      reservation_hash: null,
      reservation_action: null,
      reservation_rotated: false,
      reservation_expires_at: null,
      last_end_hash: null,
    },
  };
  jest.mocked(readBrowserAuthority).mockResolvedValue(authority);
  const { privateKey } = await crypto.subtle.generateKey({ name: 'Ed25519' }, false, ['sign']);
  const client = createKiloWebClient({
    issuer,
    environment: 'development',
    signingKey: () => Promise.resolve({ status: 'ready', key: { privateKey, kid: 'fixture' } }),
    fetch: (input, init) => globalThis.fetch(input, init),
  });
  jest.mocked(browserSessionSetup).mockReturnValue({
    issuer,
    environment: 'development',
    appOrigin: 'http://localhost:3000',
    redirectUri: 'http://localhost:3000/api/auth/uts/callback',
    cookies: { session: 'fixture-session', transaction: 'fixture-transaction' },
    client,
  });
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    const target = new URL(String(url));
    if (target.origin === issuer) {
      expect(target.pathname).toBe(UTS_BROWSER_SESSION_TOKEN_PATH);
      expect(init?.method).toBe('POST');
      const form = new URLSearchParams(String(init?.body));
      expect(form.get('resource')).toBe(ingest);
      expect(form.has('org')).toBe(false);
      expect(form.get('session_handle') === handle).toBe(true);
      const scope = form.get('scope') ?? '';
      issuerScopes.push(scope);
      if (issuerStatus !== 200)
        return Response.json({ error: 'temporarily_unavailable' }, { status: issuerStatus });
      const now = Math.floor(Date.now() / 1000);
      const token = await new SignJWT({
        iss: issuer,
        aud: 'session-ingest',
        sub: owner.id,
        scope,
        sid,
        client_id: 'kilo-web',
        env: 'development',
        iat: now,
        exp: now + 300,
        jti: randomUUID(),
        ...claimsOverrides,
      })
        .setProtectedHeader({ alg: 'EdDSA' })
        .sign(privateKey);
      return Response.json(
        {
          access_token: token,
          token_type: 'Bearer',
          expires_in: 300,
          session_deadline: 2_000_000_000,
          scope,
        },
        { headers: { 'cache-control': 'no-store' } }
      );
    }
    if (target.origin !== ingest) throw new Error('Unexpected network destination');
    const auth = new Headers(init?.headers).get('authorization');
    if (!auth?.startsWith('Bearer ')) throw new Error('Missing worker bearer');
    const claims = decodeJwt(auth.slice(7));
    workerCalls.push({
      method: init?.method ?? 'GET',
      path: target.pathname,
      scope: claims.scope,
      redirect: init?.redirect,
    });
    if (failDeleteCleanupOnce && init?.method === 'DELETE') {
      failDeleteCleanupOnce = false;
      await db.transaction(async tx => {
        await tx.insert(cli_session_retirements).values({
          kilo_user_id: owner.id,
          session_id: personal,
          erase_root_session_id: personal,
        });
        await tx
          .delete(cli_sessions_v2)
          .where(
            and(
              eq(cli_sessions_v2.kilo_user_id, owner.id),
              eq(cli_sessions_v2.session_id, personal)
            )
          );
      });
      return Response.json({ success: false, error: 'session_delete_retry' }, { status: 409 });
    }
    if (workerStatus !== 200)
      return Response.json(
        { success: false },
        {
          status: workerStatus,
          ...(workerRetryAfter === null ? {} : { headers: { 'Retry-After': workerRetryAfter } }),
        }
      );
    if (target.pathname.endsWith('/export'))
      return Response.json({ info: { id: personal }, messages: [] });
    if (target.pathname.endsWith('/messages'))
      return Response.json({ success: true, kiloSessionId: personal, history: null });
    if (target.pathname.endsWith('/share'))
      return Response.json({
        success: true,
        share_token: 'fixture-public-link',
        public_id: 'fixture-public-id',
      });
    if (target.pathname.endsWith('/rename-notify')) return Response.json({ delivered: true });
    return Response.json({ success: true });
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  if (originalRead === undefined) delete process.env[readFlag];
  else process.env[readFlag] = originalRead;
  if (originalShare === undefined) delete process.env[shareFlag];
  else process.env[shareFlag] = originalShare;
<<<<<<< HEAD
  if (originalRename === undefined) delete process.env[renameFlag];
  else process.env[renameFlag] = originalRename;
||||||| b9727f7414
=======
  if (originalDelete === undefined) delete process.env[deleteFlag];
  else process.env[deleteFlag] = originalDelete;
>>>>>>> origin/main
});

it.each([
  ['getSessionMessages', 'GET', 'export', readFlag, 'session-ingest:sessions.read'],
  ['getSessionMessagesPage', 'GET', 'messages', readFlag, 'session-ingest:sessions.read'],
  ['share', 'POST', 'share', shareFlag, 'session-ingest:sessions.share'],
  ['unshare', 'POST', 'unshare', shareFlag, 'session-ingest:sessions.share'],
])(
  'switches only the bearer for %s at its own exact scope and route',
  async (procedure, method, endpoint, flag, scope) => {
    process.env[flag === readFlag ? shareFlag : readFlag] = 'uts';
    const legacy = await send(procedure);
    expect(legacy.status).toBe(200);
    expect(issuerScopes).toEqual([]);
    process.env[flag] = 'uts';
    const uts = await send(procedure);
    expect(uts.status).toBe(200);
    expect(await uts.text()).toBe(await legacy.text());
    expect(issuerScopes).toEqual([scope]);
    const path = `/api/session/${personal}/${endpoint}`;
    expect(workerCalls).toEqual([
      { method, path, scope: undefined, redirect: undefined },
      { method, path, scope, redirect: 'error' },
    ]);
  }
);

it.each([
  ['getSessionMessages', readFlag],
  ['share', shareFlag],
])('keeps %s on the legacy issuer for a nonexact selector', async (procedure, flag) => {
  process.env[flag] = 'UTS';
  expect((await send(procedure)).status).toBe(200);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(issuerScopes).toEqual([]);
  expect(workerCalls.map(call => call.scope)).toEqual([undefined]);
});

it('keeps a legacy browser cookie on legacy credentials when both switches are on', async () => {
  process.env[readFlag] = 'uts';
  process.env[shareFlag] = 'uts';
  mockGetUserFromAuth.mockResolvedValue({ user: owner, authFailedResponse: null });
  expect((await send('getSessionMessages')).status).toBe(200);
  expect((await send('share')).status).toBe(200);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(issuerScopes).toEqual([]);
  expect(workerCalls.map(call => call.scope)).toEqual([undefined, undefined]);
});

it('keeps fixed-cookie UTS sessions on legacy credentials when both switches are on', async () => {
  process.env[readFlag] = 'uts';
  process.env[shareFlag] = 'uts';
  mockGetUserFromAuth.mockResolvedValue({
    user: owner,
    authFailedResponse: null,
    browserSessionFamily: 'uts',
    webSessionId: sid,
    webSessionPepper: null,
  });
  expect((await send('getSessionMessages')).status).toBe(200);
  expect((await send('share')).status).toBe(200);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(issuerScopes).toEqual([]);
  expect(workerCalls.map(call => call.scope)).toEqual([undefined, undefined]);
});

it('does not mint for organization rows, bearer requests, or an in-process caller with a browser context', async () => {
  process.env[readFlag] = 'uts';
  expect((await send('getSessionMessages', organization)).status).toBe(200);
  expect(
    (await send('getSessionMessages', personal, { ...headers, authorization: 'Bearer fixture' }))
      .status
  ).toBe(200);
  await rootRouter
    .createCaller({
      user: owner,
      credential: 'uts_session',
      scopedUtsBrowserSession: true,
      webSessionId: sid,
      webSessionPepper: null,
      headersList: new Headers(headers),
    })
    .cliSessionsV2.getSessionMessages({ session_id: personal });
  expect(issuerScopes).toEqual([]);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(workerCalls.map(call => call.scope)).toEqual([undefined, undefined, undefined]);
});

it('refuses a different owner before reading browser authority or minting', async () => {
  process.env[shareFlag] = 'uts';
  expect((await send('share', foreign)).status).toBe(404);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(issuerScopes).toEqual([]);
  expect(workerCalls).toEqual([]);
});

it('fails closed without a current scoped browser authority', async () => {
  process.env[readFlag] = 'uts';
  jest.mocked(readBrowserAuthority).mockResolvedValue({ kind: 'unbound' });
  expect((await send('getSessionMessages')).status).toBe(401);
  expect(issuerScopes).toEqual([]);
  expect(workerCalls).toEqual([]);
});

it('refuses current browser authority for a different subject before minting', async () => {
  process.env[shareFlag] = 'uts';
  jest.mocked(readBrowserAuthority).mockResolvedValue({
    ...authority,
    authority: { ...authority.authority, user_id: randomUUID() },
  });
  expect((await send('share')).status).toBe(401);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('refuses a credential bound to the previous browser-session pepper', async () => {
  process.env[readFlag] = 'uts';
  mockGetUserFromAuth.mockResolvedValue({
    user: owner,
    authFailedResponse: null,
    browserSessionFamily: 'uts',
    scopedUtsBrowserSession: true,
    webSessionId: sid,
    webSessionPepper: 'new-pepper',
  });
  expect((await send('getSessionMessages')).status).toBe(401);
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it('refuses a worker origin that is not registered for the browser issuer environment', async () => {
  process.env[readFlag] = 'uts';
  const setup = browserSessionSetup(undefined, undefined, 'existing');
  if (setup === null) throw new Error('Missing browser-session fixture');
  jest.mocked(browserSessionSetup).mockReturnValueOnce({ ...setup, environment: 'production' });
  expect((await send('getSessionMessages')).status).toBe(503);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(globalThis.fetch).not.toHaveBeenCalled();
});

it.each([
  { sid: randomUUID() },
  { sub: 'other-user' },
  { org: randomUUID() },
  { aud: 'kilo-chat' },
])('does not send a mismatched mint to Session Ingest: %j', async overrides => {
  process.env[readFlag] = 'uts';
  claimsOverrides = overrides;
  expect((await send('getSessionMessagesPage')).status).toBe(503);
  expect(issuerScopes).toEqual(['session-ingest:sessions.read']);
  expect(workerCalls).toEqual([]);
});

it('refuses a read envelope minted with only the share scope before any dispatch', async () => {
  process.env[readFlag] = 'uts';
  // The envelope asks for the read scope; the JWT UTS signed carries the share
  // scope instead. The read must be refused, never dispatched with it.
  claimsOverrides = { scope: 'session-ingest:sessions.share' };
  expect((await send('getSessionMessagesPage')).status).toBe(503);
  expect(issuerScopes).toEqual(['session-ingest:sessions.read']);
  expect(workerCalls).toEqual([]);
});

it('does not fall back when either the issuer or the worker refuses', async () => {
  process.env[readFlag] = 'uts';
  issuerStatus = 503;
  expect((await send('getSessionMessages')).status).toBe(503);
  expect(workerCalls).toEqual([]);
  issuerStatus = 200;
  workerStatus = 401;
  expect((await send('getSessionMessages')).status).toBe(401);
  expect(workerCalls.map(call => call.scope)).toEqual(['session-ingest:sessions.read']);
});

it('keeps a worker 503 retryable with the worker Retry-After and no second request', async () => {
  process.env[readFlag] = 'uts';
  workerStatus = 503;
  workerRetryAfter = '7';
  const response = await send('getSessionMessages');
  expect(response.status).toBe(503);
  expect(response.headers.get('Retry-After')).toBe('7');
  expect(workerCalls.map(call => call.scope)).toEqual(['session-ingest:sessions.read']);
});

it.each(['share', 'unshare'])(
  'keeps a UTS worker 401 typed and the legacy arm at 500 for %s',
  async procedure => {
    process.env[shareFlag] = 'uts';
    workerStatus = 401;
    expect((await send(procedure)).status).toBe(401);
    expect(workerCalls.map(call => call.scope)).toEqual(['session-ingest:sessions.share']);

    workerCalls.length = 0;
    delete process.env[shareFlag];
    expect((await send(procedure)).status).toBe(500);
    expect(workerCalls.map(call => call.scope)).toEqual([undefined]);
  }
);

it.each(['share', 'unshare'])(
  'keeps a UTS worker 503 retryable with its Retry-After for %s',
  async procedure => {
    process.env[shareFlag] = 'uts';
    workerStatus = 503;
    workerRetryAfter = '9';
    const response = await send(procedure);
    expect(response.status).toBe(503);
    expect(response.headers.get('Retry-After')).toBe('9');
    expect(workerCalls.map(call => call.scope)).toEqual(['session-ingest:sessions.share']);
  }
);
<<<<<<< HEAD

function sendRename(title: string, sessionId = personal) {
  return POST(
    new Request(new URL('http://localhost:3000/api/trpc/cliSessionsV2.rename'), {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({ session_id: sessionId, title }),
    })
  );
}

async function committedTitle(sessionId: string): Promise<string | null | undefined> {
  const [row] = await db
    .select({ title: cli_sessions_v2.title })
    .from(cli_sessions_v2)
    .where(
      and(eq(cli_sessions_v2.session_id, sessionId), eq(cli_sessions_v2.kilo_user_id, owner.id))
    );
  return row?.title;
}

it('commits the rename before mint or relay and never undoes it on refusal', async () => {
  const legacy = await sendRename('Renamed from web');
  expect(legacy.status).toBe(200);
  expect(workerCalls).toHaveLength(0);
  expect(issuerScopes).toHaveLength(0);
  const legacyNotify = mockAfterCallbacks.shift();
  expect(legacyNotify).toBeDefined();
  await legacyNotify?.();
  expect(workerCalls.map(call => call.scope)).toEqual([undefined]);

  process.env[renameFlag] = 'uts';
  await db
    .update(cli_sessions_v2)
    .set({ title: 'Before scoped rename' })
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, owner.id), eq(cli_sessions_v2.session_id, personal))
    );
  workerStatus = 401;
  expect((await sendRename('Renamed from web')).status).toBe(200);
  expect(issuerScopes).toHaveLength(0);
  expect(await committedTitle(personal)).toBe('Renamed from web');
  const scopedNotify = mockAfterCallbacks.shift();
  expect(scopedNotify).toBeDefined();
  await scopedNotify?.();
  expect(issuerScopes).toEqual(['session-ingest:sessions.rename-notify']);
  expect(workerCalls.at(-1)).toEqual({
    method: 'POST',
    path: `/api/session/${personal}/rename-notify`,
    scope: 'session-ingest:sessions.rename-notify',
    redirect: 'error',
  });
  // The notification carries the minted browser bearer; the transport adds the workload proof.
  expect(mockScopedRequests).toHaveLength(1);
  expect(mockScopedRequests[0]?.token.split('.')).toHaveLength(3);
  expect(await committedTitle(personal)).toBe('Renamed from web');
});

it('keeps an organization rename on the legacy workload sender', async () => {
  process.env[renameFlag] = 'uts';
  expect((await sendRename('Organization rename', organization)).status).toBe(200);
  const notify = mockAfterCallbacks.shift();
  expect(notify).toBeDefined();
  await notify?.();
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(issuerScopes).toEqual([]);
  expect(workerCalls.map(call => call.scope)).toEqual([undefined]);
});
||||||| b9727f7414
=======

it('opts personal delete in independently without changing the cleanup response', async () => {
  process.env[readFlag] = 'uts';
  const legacy = await send('delete');
  expect(legacy.status).toBe(200);
  expect(issuerScopes).toEqual([]);

  process.env[deleteFlag] = 'uts';
  const scoped = await send('delete');
  expect(scoped.status).toBe(200);
  expect(await scoped.json()).toEqual(await legacy.json());
  expect(issuerScopes).toEqual(['session-ingest:sessions.delete-personal']);
  expect(workerCalls).toEqual([
    { method: 'DELETE', path: `/api/session/${personal}`, scope: undefined, redirect: undefined },
    {
      method: 'DELETE',
      path: `/api/session/${personal}`,
      scope: 'session-ingest:sessions.delete-personal',
      redirect: 'error',
    },
  ]);
  workerStatus = 404;
  expect((await send('delete', foreign)).status).toBe(404);
  workerStatus = 200;
  expect((await send('delete', organization)).status).toBe(200);
  expect(issuerScopes).toEqual(['session-ingest:sessions.delete-personal']);
  expect(workerCalls.at(-1)?.scope).toBeUndefined();
});

it('retries committed personal deletion with the scoped bearer when the row is gone', async () => {
  process.env[deleteFlag] = 'uts';
  failDeleteCleanupOnce = true;
  const first = await send('delete');
  expect(first.status).toBe(503);
  const retry = await send('delete');
  expect(retry.status).toBe(200);
  expect(await retry.json()).toEqual({
    result: { data: { success: true, session_id: personal, cleanup: 'complete' } },
  });
  expect(workerCalls).toEqual(
    Array.from({ length: 2 }, () => ({
      method: 'DELETE',
      path: `/api/session/${personal}`,
      scope: 'session-ingest:sessions.delete-personal',
      redirect: 'error',
    }))
  );

  delete process.env[deleteFlag];
  expect((await send('delete')).status).toBe(200);
  expect(workerCalls.map(call => call.scope)).toEqual([
    'session-ingest:sessions.delete-personal',
    'session-ingest:sessions.delete-personal',
    undefined,
  ]);
});

it('keeps a managed delete and a fixed-cookie session on the legacy sender', async () => {
  process.env[deleteFlag] = 'uts';
  await db
    .update(cli_sessions_v2)
    .set({ cloud_agent_session_scope_id: 'fixture-scope' })
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, owner.id), eq(cli_sessions_v2.session_id, personal))
    );
  expect((await send('delete')).status).toBe(200);

  mockGetUserFromAuth.mockResolvedValue({
    user: owner,
    authFailedResponse: null,
    browserSessionFamily: 'uts',
    webSessionId: sid,
    webSessionPepper: null,
  });
  await db
    .update(cli_sessions_v2)
    .set({ cloud_agent_session_scope_id: null })
    .where(
      and(eq(cli_sessions_v2.kilo_user_id, owner.id), eq(cli_sessions_v2.session_id, personal))
    );
  expect((await send('delete')).status).toBe(200);
  expect(readBrowserAuthority).not.toHaveBeenCalled();
  expect(issuerScopes).toEqual([]);
  expect(workerCalls.map(call => call.scope)).toEqual([undefined, undefined]);
});
>>>>>>> origin/main
