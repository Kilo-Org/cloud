import jwt from 'jsonwebtoken';
import { TRPCError } from '@trpc/server';
import { SecretUnavailableError } from '@kilocode/secrets-client';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('cloudflare:workers', () => ({ DurableObject: class {} }));
import {
  mintPreviewSessionToken,
  validatePreviewSessionToken,
  type PreviewClaims,
} from '../auth.js';
import type {
  PreviewProviderCoordinates,
  ResolvedPreviewTarget,
} from '../control-plane/sandbox/preview-target.js';
import { PREVIEW_COOKIE_NAME, PREVIEW_HOST_COOKIE_NAME } from '../shared/preview-headers.js';
import { UTS_SOCKET_RECHECK_INTERVAL_MS } from '../uts-socket-revocation.js';
import type { Env } from '../types.js';
import * as utsLocalCredentials from '../uts-local-credentials.js';
import { PREVIEW_SESSION_MISSING_TEXT } from './container-port-fetch.js';
import * as utsSession from './uts-session.js';
import * as sandboxAuth from '../v1/auth.js';
import { V1Failure } from '../v1/errors.js';
import {
  PREVIEW_ENTER_PATH,
  PREVIEW_PROXY_LOOKUP_MAX_ENTRIES,
  PREVIEW_PROXY_LOOKUP_TTL_MS,
  PREVIEW_TICKET_USED_TEXT,
  handlePreviewOpen,
  handlePreviewRequest,
  invalidatePreviewProxyLookup,
  type PreviewRouteDeps,
  type PreviewSessionStub,
} from './route.js';

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

const SECRET = 'test-secret';
const SESSION_ID = 'workspace_11111111-1111-4111-8111-111111111111';
const WORKTREE_ID = 'worktree_22222222-2222-4222-8222-222222222222';
const HEX = '11111111111141118111111111111111';
const WORKTREE_HEX = '22222222222242228222222222222222';
const PORT = 5173;
const LABEL = `p${PORT}-${HEX}`;
const WORKTREE_LABEL = `w${PORT}-${WORKTREE_HEX}`;
const SUFFIX = 'preview.test';
const HOST = `${LABEL}.${SUFFIX}`;
const WORKTREE_HOST = `${WORKTREE_LABEL}.${SUFFIX}`;
const ORIGIN = `https://${HOST}`;
const WORKTREE_ORIGIN = `https://${WORKTREE_HOST}`;

const env = { NEXTAUTH_SECRET: SECRET, PREVIEW_HOST_SUFFIX: SUFFIX } as unknown as Env;

const FENCE = {
  transport: 'durable-object',
  provider: 'cloudflare-containers',
  logicalSandboxId: 'workspace-container',
  allocationRef: 'allocation-ref',
} as const;

const CONTAINERS_TARGET: ResolvedPreviewTarget = {
  status: 'ok',
  coordinates: FENCE,
};

function entryTicket(overrides: Record<string, unknown> = {}): string {
  return jwt.sign(
    {
      type: 'stream_ticket',
      purpose: 'preview',
      userId: 'user-1',
      cloudAgentSessionId: SESSION_ID,
      port: PORT,
      nonce: 'nonce-1',
      ...overrides,
    },
    SECRET,
    { algorithm: 'HS256', expiresIn: 3600, audience: 'cloud-agent-preview' }
  );
}

function workspaceEntryTicket(overrides: Record<string, unknown> = {}): string {
  return entryTicket({
    cloudAgentSessionId: undefined,
    worktreeId: WORKTREE_ID,
    ...overrides,
  });
}

function sessionToken(overrides: Record<string, unknown> = {}): string {
  return mintPreviewSessionToken(
    {
      userId: 'user-1',
      cloudAgentSessionId: SESSION_ID,
      port: PORT,
      ...FENCE,
      ...overrides,
    } as unknown as PreviewClaims,
    SECRET
  );
}

function workspaceToken(overrides: Record<string, unknown> = {}): string {
  return mintPreviewSessionToken(
    {
      userId: 'user-1',
      worktreeId: WORKTREE_ID,
      port: PORT,
      ...FENCE,
      ...overrides,
    } as unknown as PreviewClaims,
    SECRET
  );
}

type PreviewSocketListener = (event: unknown) => void;

class FakePreviewSocket {
  readonly sent: unknown[] = [];
  readonly closes: Array<{ code: number; reason: string }> = [];
  private closed = false;
  private readonly listeners = new Map<string, PreviewSocketListener[]>();

  accept(): void {}

  addEventListener(type: string, listener: PreviewSocketListener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), listener]);
  }

  send(data: unknown): void {
    if (this.closed) throw new TypeError('WebSocket is closed');
    this.sent.push(data);
  }

  close(code: number, reason: string): void {
    if (this.closed) throw new TypeError('WebSocket already closed');
    this.closed = true;
    this.closes.push({ code, reason });
  }

  emit(type: string, event: unknown): void {
    for (const listener of this.listeners.get(type) ?? []) listener(event);
  }
}

function stubPreviewUpgradeRuntime(): Array<{
  client: FakePreviewSocket;
  server: FakePreviewSocket;
}> {
  const RealResponse = globalThis.Response;
  type PreviewResponseInit = ResponseInit & { webSocket?: WebSocket | null };
  class PreviewResponse extends RealResponse {
    constructor(body?: BodyInit | null, init?: PreviewResponseInit) {
      super(body, init?.status === 101 ? { ...init, status: 200 } : init);
      if (init?.status === 101) Object.defineProperty(this, 'status', { value: 101 });
      if (init?.webSocket != null) {
        Object.defineProperty(this, 'webSocket', { value: init.webSocket });
      }
    }
  }
  vi.stubGlobal('Response', PreviewResponse);
  const pairs: Array<{ client: FakePreviewSocket; server: FakePreviewSocket }> = [];
  vi.stubGlobal(
    'WebSocketPair',
    class {
      readonly 0: FakePreviewSocket;
      readonly 1: FakePreviewSocket;

      constructor() {
        const client = new FakePreviewSocket();
        const server = new FakePreviewSocket();
        this[0] = client;
        this[1] = server;
        pairs.push({ client, server });
      }
    }
  );
  return pairs;
}

function upgradedResponse(
  socket: FakePreviewSocket,
  headers: Record<string, string> = {}
): Response {
  const response = new Response(null, { status: 200, headers });
  Object.defineProperty(response, 'status', { value: 101 });
  Object.defineProperty(response, 'webSocket', { value: socket });
  return response;
}

function fixture(
  input: {
    target?: ResolvedPreviewTarget;
    workspaceTarget?: ResolvedPreviewTarget;
    accessError?: unknown;
    workspaceAccessError?: unknown;
  } = {}
) {
  const validateAccess = vi.fn(async () => {
    if (input.accessError !== undefined) throw input.accessError;
  });
  const resolvePreviewTarget = vi.fn(async () => input.target ?? CONTAINERS_TARGET);
  const resolveWorkspaceTarget = vi.fn(async () => {
    if (input.workspaceAccessError !== undefined) throw input.workspaceAccessError;
    return input.workspaceTarget ?? input.target ?? CONTAINERS_TARGET;
  });
  const stub: PreviewSessionStub = { resolvePreviewTarget };
  const getSessionStub = vi.fn(() => stub);
  const usedNonces = new Set<string>();
  const consumeTicketNonce = vi.fn(async (_env: Env, nonce: string, _expiresAtMs: number) => {
    if (usedNonces.has(nonce)) return false;
    usedNonces.add(nonce);
    return true;
  });
  const fetchUpstream = vi.fn(
    async () =>
      new Response('<h1>app</h1>', { status: 200, headers: { 'Content-Type': 'text/html' } })
  );
  const deps: PreviewRouteDeps = {
    validateAccess,
    getSessionStub,
    resolveWorkspaceTarget,
    consumeTicketNonce,
    fetchUpstream,
  };
  return {
    deps,
    validateAccess,
    resolvePreviewTarget,
    resolveWorkspaceTarget,
    getSessionStub,
    consumeTicketNonce,
    fetchUpstream,
  };
}

it('preserves the one-use entry until the target is ready', async () => {
  const { deps, resolvePreviewTarget } = fixture();
  resolvePreviewTarget.mockResolvedValueOnce({ status: 'not_ready' });
  const inspect = vi.spyOn(utsSession, 'inspectUtsPreviewEntry').mockResolvedValue({
    status: 'ok',
    value: { userId: 'fixture-owner', cloudAgentSessionId: SESSION_ID, port: PORT },
  });
  const issue = vi.spyOn(utsSession, 'issueUtsPreviewSession').mockResolvedValue({
    status: 'ok',
    value: {
      credential: `kilo_pvs_${'a'.repeat(43)}`,
      expiresAt: Math.floor(Date.now() / 1000) + 60,
    },
  });
  try {
    const selected = { ...env, ENVIRONMENT: 'production' };
    const url = `https://${HOST}${PREVIEW_ENTER_PATH}?issuer=uts&ticket=${'a'.repeat(43)}`;
    const unavailable = await handlePreviewRequest(new Request(url), selected, deps);
    expect(unavailable.status).toBe(503);
    expect(unavailable.headers.get('Retry-After')).toBe('1');
    expect(issue).not.toHaveBeenCalled();
    const ready = await handlePreviewRequest(new Request(url), selected, deps);
    expect(ready.status).toBe(303);
    expect(ready.headers.get('Set-Cookie')).toContain('; Secure');
    expect(issue).toHaveBeenCalledOnce();
  } finally {
    inspect.mockRestore();
    issue.mockRestore();
  }
});

it('refuses selected preview entry and cookies over non-loopback HTTP', async () => {
  const { deps, resolvePreviewTarget } = fixture();
  const selected = { ...env, ENVIRONMENT: 'development' };
  const entry = new Request(
    `http://${HOST}${PREVIEW_ENTER_PATH}?issuer=uts&ticket=${'a'.repeat(43)}`
  );
  expect((await handlePreviewRequest(entry, selected, deps)).status).toBe(401);
  expect(
    (
      await handlePreviewRequest(
        new Request(`http://${HOST}/page`, {
          headers: { Cookie: `${PREVIEW_COOKIE_NAME}=kilo_pvs_${'a'.repeat(43)}` },
        }),
        selected,
        deps
      )
    ).status
  ).toBe(401);
  expect(resolvePreviewTarget).not.toHaveBeenCalled();
});

it('rejects legacy preview entry over non-loopback HTTP before validating or consuming the ticket', async () => {
  const { deps, consumeTicketNonce, resolvePreviewTarget } = fixture();
  const selected = { ...env, ENVIRONMENT: 'development' };
  const response = await handlePreviewRequest(
    new Request(`http://${HOST}${PREVIEW_ENTER_PATH}?ticket=${entryTicket()}`),
    selected,
    deps
  );
  expect(response.status).toBe(401);
  expect(response.headers.get('set-cookie')).toBeNull();
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  expect(consumeTicketNonce).not.toHaveBeenCalled();
  expect(resolvePreviewTarget).not.toHaveBeenCalled();
});

it('rejects v1 preview entry over non-loopback HTTP before validating the credential', async () => {
  const generation = 'allocation-1';
  const credential = { kind: 'pat', patId: 'pat-1', exp: Math.floor(Date.now() / 1000) + 300 };
  const ticket = workspaceEntryTicket({ allocationGeneration: generation, credential });
  const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(true);
  try {
    const { deps, consumeTicketNonce, resolveWorkspaceTarget } = fixture();
    const selected = { ...env, ENVIRONMENT: 'production' };
    const response = await handlePreviewRequest(
      new Request(`http://${WORKTREE_HOST}${PREVIEW_ENTER_PATH}?ticket=${ticket}`),
      selected,
      deps
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(proof).not.toHaveBeenCalled();
    expect(consumeTicketNonce).not.toHaveBeenCalled();
    expect(resolveWorkspaceTarget).not.toHaveBeenCalled();
  } finally {
    proof.mockRestore();
  }
});

it('rejects legacy preview cookies over non-loopback HTTP before validating them', async () => {
  const { deps, validateAccess, resolvePreviewTarget } = fixture();
  const selected = { ...env, ENVIRONMENT: 'development' };
  const response = await handlePreviewRequest(
    new Request(`http://${HOST}/page`, {
      headers: { Cookie: `${PREVIEW_COOKIE_NAME}=${sessionToken()}` },
    }),
    selected,
    deps
  );
  expect(response.status).toBe(401);
  expect(validateAccess).not.toHaveBeenCalled();
  expect(resolvePreviewTarget).not.toHaveBeenCalled();
});

it('forwards the verified preview parent on WebSocket upgrades and HTTP requests', async () => {
  const { deps } = fixture();
  const now = Math.floor(Date.now() / 1000);
  const parentSession = {
    sub: 'fixture-owner',
    sid: '22222222-2222-4222-8222-222222222222',
    issuedAt: now - 60,
  };
  const organizationId = '33333333-3333-4333-8333-33333333333a';
  const verify = vi.spyOn(utsLocalCredentials, 'requestUtsLocalCredential').mockResolvedValue({
    status: 'ok',
    body: {
      provider: FENCE.provider,
      logicalSandboxId: FENCE.logicalSandboxId,
      allocationRef: FENCE.allocationRef,
      userId: parentSession.sub,
      organizationId,
      targetId: SESSION_ID,
      host: HOST,
      port: PORT,
      expiresAt: now + 60,
    },
    headers: new Headers({
      'x-kilo-preview-parent-sid': parentSession.sid,
      'x-kilo-preview-parent-issued-at': String(parentSession.issuedAt),
    }),
  });
  const upstream = vi.mocked(deps.fetchUpstream);
  const origin = `https://${HOST}`;
  const selected = { ...env, ENVIRONMENT: 'development' };
  const headers = {
    Cookie: `${PREVIEW_HOST_COOKIE_NAME}=kilo_pvs_${'a'.repeat(43)}`,
    'x-kilo-preview-parent-sid': 'untrusted',
    'x-kilo-preview-parent-org': 'untrusted',
  };
  try {
    expect(
      (
        await handlePreviewRequest(
          new Request(origin, { headers: { ...headers, Upgrade: 'websocket', Origin: origin } }),
          selected,
          deps
        )
      ).status
    ).toBe(200);
    const upgrade = upstream.mock.calls[0]?.[2];
    expect(upgrade?.headers.get('x-kilo-preview-parent-sid')).toBe(parentSession.sid);
    expect(upgrade?.headers.get('x-kilo-preview-parent-sub')).toBe(parentSession.sub);
    expect(upgrade?.headers.get('x-kilo-preview-parent-org')).toBe(organizationId);
    expect(upgrade?.headers.get('x-kilo-preview-parent-issued-at')).toBe(
      String(parentSession.issuedAt)
    );
    expect(
      (await handlePreviewRequest(new Request(origin, { headers }), selected, deps)).status
    ).toBe(200);
    const http = upstream.mock.calls[1]?.[2];
    expect(http?.headers.get('x-kilo-preview-parent-sid')).toBe(parentSession.sid);
    expect(http?.headers.get('x-kilo-preview-parent-sub')).toBe(parentSession.sub);
    expect(http?.headers.get('x-kilo-preview-parent-org')).toBe(organizationId);
    expect(http?.headers.get('x-kilo-preview-parent-issued-at')).toBe(
      String(parentSession.issuedAt)
    );
  } finally {
    verify.mockRestore();
  }
});

function entryRequest(ticket: string | null, init: RequestInit = {}): Request {
  const url =
    ticket === null
      ? `${ORIGIN}${PREVIEW_ENTER_PATH}`
      : `${ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${ticket}`;
  return new Request(url, init);
}

function proxyRequest(
  token: string | null,
  init: RequestInit & { cookieName?: string } = {}
): Request {
  const secure = ORIGIN.startsWith('https:');
  const cookieName = init.cookieName ?? (secure ? PREVIEW_HOST_COOKIE_NAME : PREVIEW_COOKIE_NAME);
  const headers = new Headers(init.headers);
  if (token !== null) headers.set('Cookie', `${cookieName}=${token}`);
  return new Request(`${ORIGIN}/page?q=1`, { ...init, headers });
}

function workspaceProxyRequest(token: string | null): Request {
  const secure = WORKTREE_ORIGIN.startsWith('https:');
  const cookieName = secure ? PREVIEW_HOST_COOKIE_NAME : PREVIEW_COOKIE_NAME;
  const headers = new Headers();
  if (token !== null) headers.set('Cookie', `${cookieName}=${token}`);
  return new Request(`${WORKTREE_ORIGIN}/page?q=1`, { headers });
}

function coordinatesOf(
  fetchUpstream: ReturnType<typeof vi.fn>,
  index = 0
): PreviewProviderCoordinates {
  const args = fetchUpstream.mock.calls[index] ?? [];
  return args[1] as PreviewProviderCoordinates;
}

function upstreamRequestOf(fetchUpstream: ReturnType<typeof vi.fn>, index = 0): Request {
  const args = fetchUpstream.mock.calls[index] ?? [];
  return args[2] as Request;
}

function withMethod(request: Request, method: string): Request {
  Object.defineProperty(request, 'method', { value: method, configurable: true });
  return request;
}

describe('preview host dispatch', () => {
  it('answers 404 for a non-preview hostname', async () => {
    const { deps } = fixture();
    const response = await handlePreviewRequest(new Request('http://worker.test/page'), env, deps);
    expect(response.status).toBe(404);
  });
});

describe('preview entry', () => {
  it('303-redirects to / and mints a host cookie bound to the label and allocation', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const response = await handlePreviewRequest(entryRequest(entryTicket()), env, deps);
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${PREVIEW_HOST_COOKIE_NAME}=`);
    expect(cookie).toContain('Secure');
    expect(cookie).toContain('HttpOnly');
    expect(cookie).toContain('Path=/');
    expect(cookie).toContain('SameSite=Lax');
    expect(validateAccess).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', cloudAgentSessionId: SESSION_ID })
    );
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(1);
  });

  it('refuses to mint a preview cookie when the only session secret is an empty NEXTAUTH_SECRET', async () => {
    const { deps, validateAccess } = fixture();
    const streamSecret = 'fixture-stream-ticket-secret';
    const ticket = jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'preview',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
        nonce: 'nonce-empty-nextauth',
      },
      streamSecret,
      { algorithm: 'HS256', expiresIn: 3600, audience: 'cloud-agent-preview' }
    );
    const emptyEnv = {
      NEXTAUTH_SECRET: '',
      CLOUD_AGENT_STREAM_TICKET_SECRET: streamSecret,
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;
    const response = await handlePreviewRequest(entryRequest(ticket), emptyEnv, deps);
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('rejects NEXTAUTH_SECRET-signed entry tickets once CLOUD_AGENT_STREAM_TICKET_SECRET is set', async () => {
    const { deps, validateAccess } = fixture();
    const streamSecret = 'dedicated-stream-ticket-secret';
    const dedicatedEnv = {
      NEXTAUTH_SECRET: SECRET,
      CLOUD_AGENT_STREAM_TICKET_SECRET: streamSecret,
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;

    const legacyTicket = entryTicket();
    const openRejected = await handlePreviewOpen(
      new Request(`https://worker.test/preview/open?ticket=${legacyTicket}`),
      dedicatedEnv
    );
    expect(openRejected.status).toBe(401);

    const entryRejected = await handlePreviewRequest(
      entryRequest(legacyTicket),
      dedicatedEnv,
      deps
    );
    expect(entryRejected.status).toBe(401);
    expect(validateAccess).not.toHaveBeenCalled();

    const dedicatedTicket = jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'preview',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
        nonce: 'nonce-dedicated',
      },
      streamSecret,
      { algorithm: 'HS384', expiresIn: 60, audience: 'cloud-agent-preview' }
    );
    const openAccepted = await handlePreviewOpen(
      new Request(`https://worker.test/preview/open?ticket=${dedicatedTicket}`),
      dedicatedEnv
    );
    expect(openAccepted.status).toBe(303);

    const entryAccepted = await handlePreviewRequest(
      entryRequest(dedicatedTicket),
      dedicatedEnv,
      deps
    );
    expect(entryAccepted.status).toBe(303);
  });

  it('fails closed in production when STS serves NEXTAUTH_SECRET without CLOUD_AGENT_STREAM_TICKET_SECRET', async () => {
    const { deps, validateAccess } = fixture();
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'cloud-agent-next',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-12-23T00:00:00.000Z',
      secrets: { NEXTAUTH_SECRET: { value: SECRET, version: 1 } },
      missing: ['CLOUD_AGENT_STREAM_TICKET_SECRET'],
    }));
    const prodEnv = {
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;
    const openResponse = await handlePreviewOpen(
      new Request(`https://worker.test/preview/open?ticket=${entryTicket()}`),
      prodEnv
    );
    expect(openResponse.status).toBe(401);

    const entryResponse = await handlePreviewRequest(entryRequest(entryTicket()), prodEnv, deps);
    expect(entryResponse.status).toBe(401);
    expect(validateAccess).not.toHaveBeenCalled();
    expect(getBundle).toHaveBeenCalled();
  });

  it('resolves a workspace target and binds the cookie to its allocation', async () => {
    const { deps, validateAccess, resolveWorkspaceTarget } = fixture();
    const response = await handlePreviewRequest(
      new Request(`${WORKTREE_ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${workspaceEntryTicket()}`),
      env,
      deps
    );
    expect(response.status).toBe(303);
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${PREVIEW_HOST_COOKIE_NAME}=`);
    expect(cookie).toContain('Secure');
    expect(validateAccess).not.toHaveBeenCalled();
    expect(resolveWorkspaceTarget).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', worktreeId: WORKTREE_ID })
    );

    const token = cookie.slice(cookie.indexOf('=') + 1, cookie.indexOf(';'));
    expect(validatePreviewSessionToken(token, SECRET)).toMatchObject({
      success: true,
      claims: {
        worktreeId: WORKTREE_ID,
        provider: 'cloudflare-containers',
        logicalSandboxId: 'workspace-container',
        allocationRef: 'allocation-ref',
      },
    });
  });

  it.each([
    ['stopped', { status: 'not_running' } as const, 503],
    ['unsupported_provider', { status: 'unsupported_provider' } as const, 409],
  ])('does not mint a cookie for a %s target', async (_name, target, status) => {
    const { deps, consumeTicketNonce } = fixture({ target });
    const response = await handlePreviewRequest(entryRequest(entryTicket()), env, deps);
    expect(response.status).toBe(status);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(consumeTicketNonce).not.toHaveBeenCalled();
  });

  it('answers 503 when the entry cannot resolve the current target', async () => {
    const { deps, consumeTicketNonce, resolvePreviewTarget } = fixture();
    resolvePreviewTarget.mockRejectedValueOnce(new Error('rpc down'));
    const response = await handlePreviewRequest(entryRequest(entryTicket()), env, deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(consumeTicketNonce).not.toHaveBeenCalled();
  });

  it('keeps the session cookie for the session lifetime, not the 60 s entry ticket lifetime', async () => {
    const { deps } = fixture();
    const shortTicket = jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'preview',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
        nonce: 'nonce-1',
      },
      SECRET,
      { algorithm: 'HS256', expiresIn: 60, audience: 'cloud-agent-preview' }
    );
    const response = await handlePreviewRequest(entryRequest(shortTicket), env, deps);
    expect(response.headers.get('set-cookie')).toContain('Max-Age=3600');
  });

  it('uses the __Host cookie on https and does not put the ticket in the response', async () => {
    const { deps } = fixture();
    const ticket = entryTicket();
    const response = await handlePreviewRequest(
      new Request(`https://${HOST}${PREVIEW_ENTER_PATH}?ticket=${ticket}`),
      env,
      deps
    );
    const cookie = response.headers.get('set-cookie') ?? '';
    expect(cookie).toContain(`${PREVIEW_HOST_COOKIE_NAME}=`);
    expect(cookie).toContain('Secure');
    expect(cookie).not.toContain(ticket);
    expect(response.headers.get('location')).toBe('/');
  });

  it('redirects to the requested path on the preview host', async () => {
    const { deps } = fixture();
    const query = new URLSearchParams({ ticket: entryTicket(), path: '/app/page?tab=2#top' });
    const response = await handlePreviewRequest(
      new Request(`${ORIGIN}${PREVIEW_ENTER_PATH}?${query.toString()}`),
      env,
      deps
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/app/page?tab=2#top');
  });

  it('redirects to / when the requested path leaves the preview host', async () => {
    const { deps } = fixture();
    const query = new URLSearchParams({ ticket: entryTicket(), path: '//evil.example/' });
    const response = await handlePreviewRequest(
      new Request(`${ORIGIN}${PREVIEW_ENTER_PATH}?${query.toString()}`),
      env,
      deps
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
  });

  it('keeps the entry redirect on the preview host for a path value with dot segments', async () => {
    const { deps } = fixture();
    const query = new URLSearchParams({ ticket: entryTicket(), path: '/a/..//evil.example/' });
    const response = await handlePreviewRequest(
      new Request(`${ORIGIN}${PREVIEW_ENTER_PATH}?${query.toString()}`),
      env,
      deps
    );
    expect(response.status).toBe(303);
    expect(response.headers.get('location')).toBe('/');
  });

  it.each([
    ['missing ticket', null],
    ['wrong purpose', entryTicket({ purpose: 'stream' })],
    [
      'wrong audience',
      jwt.sign(
        {
          type: 'stream_ticket',
          purpose: 'preview',
          userId: 'u',
          cloudAgentSessionId: SESSION_ID,
          port: PORT,
        },
        SECRET,
        { algorithm: 'HS256', expiresIn: 3600, audience: 'other' }
      ),
    ],
    [
      'wrong type',
      jwt.sign(
        {
          type: 'preview_session',
          purpose: 'preview',
          userId: 'u',
          cloudAgentSessionId: SESSION_ID,
          port: PORT,
        },
        SECRET,
        { algorithm: 'HS256', expiresIn: 3600, audience: 'cloud-agent-preview' }
      ),
    ],
    ['missing nonce', entryTicket({ nonce: undefined })],
    [
      'missing exp',
      jwt.sign(
        {
          type: 'stream_ticket',
          purpose: 'preview',
          userId: 'u',
          cloudAgentSessionId: SESSION_ID,
          port: PORT,
          nonce: 'nonce-1',
        },
        SECRET,
        { algorithm: 'HS256', noTimestamp: true, audience: 'cloud-agent-preview' }
      ),
    ],
    [
      'expired',
      jwt.sign(
        {
          type: 'stream_ticket',
          purpose: 'preview',
          userId: 'u',
          cloudAgentSessionId: SESSION_ID,
          port: PORT,
        },
        SECRET,
        { algorithm: 'HS256', expiresIn: -1, audience: 'cloud-agent-preview' }
      ),
    ],
    ['session token instead of ticket', sessionToken()],
  ])('rejects a %s with 401 before any RPC', async (_label, ticket) => {
    const { deps, validateAccess } = fixture();
    const response = await handlePreviewRequest(entryRequest(ticket), env, deps);
    expect(response.status).toBe(401);
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('rejects a label mismatch with 401 before any RPC', async () => {
    const { deps, validateAccess } = fixture();
    const response = await handlePreviewRequest(
      entryRequest(entryTicket({ port: 9999 })),
      env,
      deps
    );
    expect(response.status).toBe(401);
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('rejects a non-workspace session as a host mismatch before any RPC', async () => {
    const { deps, validateAccess } = fixture();
    const response = await handlePreviewRequest(
      entryRequest(
        entryTicket({ cloudAgentSessionId: 'agent_11111111-1111-4111-8111-111111111111' })
      ),
      env,
      deps
    );
    expect(response.status).toBe(401);
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('accepts a ticket once and answers a reuse with 401 and no cookie', async () => {
    const { deps, consumeTicketNonce } = fixture();
    const ticket = entryTicket();
    expect((await handlePreviewRequest(entryRequest(ticket), env, deps)).status).toBe(303);
    const reuse = await handlePreviewRequest(entryRequest(ticket), env, deps);
    expect(reuse.status).toBe(401);
    expect(await reuse.text()).toBe(PREVIEW_TICKET_USED_TEXT);
    expect(reuse.headers.get('set-cookie')).toBeNull();
    const { exp } = jwt.decode(ticket) as { exp: number };
    expect(consumeTicketNonce).toHaveBeenCalledWith(env, 'nonce-1', exp * 1000);
  });

  it('checks access before it consumes the ticket', async () => {
    const { deps, consumeTicketNonce } = fixture({
      accessError: new TRPCError({ code: 'FORBIDDEN' }),
    });
    expect((await handlePreviewRequest(entryRequest(entryTicket()), env, deps)).status).toBe(403);
    expect(consumeTicketNonce).not.toHaveBeenCalled();
  });

  it('answers 503 with Retry-After and no cookie when the nonce store fails', async () => {
    const { deps, consumeTicketNonce } = fixture();
    consumeTicketNonce.mockRejectedValueOnce(new Error('nonce DO down'));
    const response = await handlePreviewRequest(entryRequest(entryTicket()), env, deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('maps an access denial to 403 and an access outage to 503', async () => {
    const denied = fixture({ accessError: new TRPCError({ code: 'FORBIDDEN' }) });
    expect((await handlePreviewRequest(entryRequest(entryTicket()), env, denied.deps)).status).toBe(
      403
    );
    const outage = fixture({
      accessError: new TRPCError({ code: 'SERVICE_UNAVAILABLE' }),
    });
    expect((await handlePreviewRequest(entryRequest(entryTicket()), env, outage.deps)).status).toBe(
      503
    );
  });
});

describe('preview signing secret read failure diagnostics', () => {
  const LOG_TAG = 'cloud_agent_preview_secret_read_failed';
  const STREAM_SECRET = 'fixture-stream-ticket-secret';
  const DEDICATED_PREVIEW_SECRET = 'fixture-dedicated-preview-session-secret';
  const RAW_ERROR = 'raw-secret-store-error-with-sensitive-detail';

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function captureLogs(): Record<string, unknown>[] {
    const records: Record<string, unknown>[] = [];
    const capture = (...args: unknown[]) => {
      for (const arg of args) {
        if (arg && typeof arg === 'object') {
          records.push(arg as Record<string, unknown>);
          continue;
        }
        if (typeof arg !== 'string') continue;
        try {
          const parsed = JSON.parse(arg);
          if (parsed && typeof parsed === 'object') {
            records.push(parsed as Record<string, unknown>);
          }
        } catch {
          // Ignore non-JSON console output from unrelated code.
        }
      }
    };
    vi.spyOn(console, 'log').mockImplementation(capture);
    vi.spyOn(console, 'warn').mockImplementation(capture);
    vi.spyOn(console, 'error').mockImplementation(capture);
    return records;
  }

  function secretFailures(records: Record<string, unknown>[]) {
    return records.filter(record => record.logTag === LOG_TAG);
  }

  function streamTicket() {
    return jwt.sign(
      {
        type: 'stream_ticket',
        purpose: 'preview',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
        nonce: 'nonce-secret-failure',
      },
      STREAM_SECRET,
      { algorithm: 'HS384', expiresIn: 3600, audience: 'cloud-agent-preview' }
    );
  }

  function dedicatedSessionToken() {
    return mintPreviewSessionToken(
      {
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
        ...FENCE,
      } as unknown as PreviewClaims,
      DEDICATED_PREVIEW_SECRET
    );
  }

  function throwingSecret(error: unknown) {
    return {
      get: vi.fn(async () => {
        throw error;
      }),
    };
  }

  it.each([
    [
      'typed',
      () =>
        new SecretUnavailableError('unavailable', {
          secretName: 'NEXTAUTH_SECRET',
          cause: new Error(RAW_ERROR),
        }),
      'unavailable',
      true,
    ],
    ['unclassified', () => new Error(RAW_ERROR), 'unclassified', false],
  ] as const)(
    'logs a %s entry secret read failure without exposing credentials and still returns 401',
    async (_kind, failureFactory, secretReason, retryable) => {
      const logs = captureLogs();
      const { deps, validateAccess } = fixture();
      const ticket = streamTicket();
      const failingEnv = {
        NEXTAUTH_SECRET: throwingSecret(failureFactory()),
        CLOUD_AGENT_STREAM_TICKET_SECRET: STREAM_SECRET,
        PREVIEW_HOST_SUFFIX: SUFFIX,
      } as unknown as Env;

      const response = await handlePreviewRequest(entryRequest(ticket), failingEnv, deps);

      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe('Preview ticket is missing or invalid');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(validateAccess).not.toHaveBeenCalled();
      expect(secretFailures(logs)).toEqual([
        expect.objectContaining({
          route: 'entry',
          stage: 'secret_read',
          secretReason,
          retryable,
        }),
      ]);
      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain(RAW_ERROR);
      expect(serialized).not.toContain(ticket);
      expect(serialized).not.toContain(STREAM_SECRET);
      expect(serialized).not.toContain(SECRET);
    }
  );

  it.each([
    [
      'typed',
      () =>
        new SecretUnavailableError('unavailable', {
          secretName: 'NEXTAUTH_SECRET',
          cause: new Error(RAW_ERROR),
        }),
      'unavailable',
      true,
    ],
    ['unclassified', () => new Error(RAW_ERROR), 'unclassified', false],
  ] as const)(
    'logs a %s proxy secret read failure without exposing credentials and still returns 401',
    async (_kind, failureFactory, secretReason, retryable) => {
      const logs = captureLogs();
      const { deps, fetchUpstream } = fixture();
      const token = sessionToken();
      const failingEnv = {
        NEXTAUTH_SECRET: throwingSecret(failureFactory()),
        PREVIEW_HOST_SUFFIX: SUFFIX,
      } as unknown as Env;

      const response = await handlePreviewRequest(proxyRequest(token), failingEnv, deps);

      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
      expect(fetchUpstream).not.toHaveBeenCalled();
      expect(secretFailures(logs)).toEqual([
        expect.objectContaining({
          route: 'proxy',
          stage: 'secret_read',
          secretReason,
          retryable,
        }),
      ]);
      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain(RAW_ERROR);
      expect(serialized).not.toContain(token);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain(`${HOST}/page`);
    }
  );

  it('prefers the dedicated entry session secret without reading the failing legacy binding', async () => {
    const logs = captureLogs();
    const { deps } = fixture();
    const legacyGet = vi.fn(async () => {
      throw new Error(RAW_ERROR);
    });
    const dedicatedEnv = {
      NEXTAUTH_SECRET: { get: legacyGet },
      CLOUD_AGENT_STREAM_TICKET_SECRET: STREAM_SECRET,
      CLOUD_AGENT_PREVIEW_SESSION_SECRET: DEDICATED_PREVIEW_SECRET,
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;

    const response = await handlePreviewRequest(entryRequest(streamTicket()), dedicatedEnv, deps);

    expect(response.status).toBe(303);
    expect(response.headers.get('set-cookie')).toContain(PREVIEW_HOST_COOKIE_NAME);
    expect(legacyGet).not.toHaveBeenCalled();
    expect(secretFailures(logs)).toEqual([]);
  });

  it('uses the dedicated proxy session key when the legacy read fails', async () => {
    const logs = captureLogs();
    const { deps, fetchUpstream } = fixture();
    const token = dedicatedSessionToken();
    const failingLegacyEnv = {
      NEXTAUTH_SECRET: throwingSecret(new Error(RAW_ERROR)),
      CLOUD_AGENT_PREVIEW_SESSION_SECRET: DEDICATED_PREVIEW_SECRET,
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;

    const response = await handlePreviewRequest(proxyRequest(token), failingLegacyEnv, deps);

    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(secretFailures(logs)).toEqual([
      expect.objectContaining({
        route: 'proxy',
        stage: 'secret_read',
        secretReason: 'unclassified',
        retryable: false,
      }),
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(RAW_ERROR);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(DEDICATED_PREVIEW_SECRET);
  });

  it('fails closed when the optional dedicated proxy secret binding rejects', async () => {
    const logs = captureLogs();
    const { deps, fetchUpstream } = fixture();
    const token = sessionToken();
    const failingDedicatedEnv = {
      NEXTAUTH_SECRET: SECRET,
      CLOUD_AGENT_PREVIEW_SESSION_SECRET: throwingSecret(new Error(RAW_ERROR)),
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;

    const response = await handlePreviewRequest(proxyRequest(token), failingDedicatedEnv, deps);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(secretFailures(logs)).toEqual([
      expect.objectContaining({
        route: 'proxy',
        stage: 'secret_read',
        secretReason: 'unclassified',
        retryable: false,
      }),
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(RAW_ERROR);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(SECRET);
  });

  it('fails closed at entry when the dedicated preview session secret binding rejects', async () => {
    const logs = captureLogs();
    const { deps, validateAccess } = fixture();
    const ticket = streamTicket();
    const failingEnv = {
      NEXTAUTH_SECRET: SECRET,
      CLOUD_AGENT_STREAM_TICKET_SECRET: STREAM_SECRET,
      CLOUD_AGENT_PREVIEW_SESSION_SECRET: throwingSecret(new Error(RAW_ERROR)),
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;

    const response = await handlePreviewRequest(entryRequest(ticket), failingEnv, deps);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview ticket is missing or invalid');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(validateAccess).not.toHaveBeenCalled();
    expect(secretFailures(logs)).toEqual([
      expect.objectContaining({
        route: 'entry',
        stage: 'secret_read',
        secretReason: 'unclassified',
        retryable: false,
      }),
    ]);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(RAW_ERROR);
    expect(serialized).not.toContain(ticket);
    expect(serialized).not.toContain(STREAM_SECRET);
    expect(serialized).not.toContain(SECRET);
  });

  function stsEnvFor(result: unknown) {
    const getBundle = vi.fn(async () => result);
    const stsEnv = {
      ENVIRONMENT: 'development',
      SECRETS_SOURCE: 'sts',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;
    return { getBundle, stsEnv };
  }

  function stsBundle(secrets: Record<string, string>, missing: string[] = []) {
    return {
      status: 'ok' as const,
      workload: 'cloud-agent-next',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-12-23T00:00:00.000Z',
      secrets: Object.fromEntries(
        Object.entries(secrets).map(([name, value]) => [name, { value, version: 1 }])
      ),
      missing,
    };
  }

  const STS_BASE_SECRETS = {
    CLOUD_AGENT_STREAM_TICKET_SECRET: STREAM_SECRET,
    NEXTAUTH_SECRET: SECRET,
  };

  it('falls back to the legacy entry secret when STS marks the dedicated preview secret missing', async () => {
    const logs = captureLogs();
    const { deps, validateAccess } = fixture();
    const { stsEnv } = stsEnvFor(
      stsBundle(STS_BASE_SECRETS, ['CLOUD_AGENT_PREVIEW_SESSION_SECRET'])
    );

    const response = await handlePreviewRequest(entryRequest(streamTicket()), stsEnv, deps);

    expect(response.status).toBe(303);
    expect(response.headers.get('set-cookie')).toContain(PREVIEW_HOST_COOKIE_NAME);
    expect(validateAccess).toHaveBeenCalled();
    expect(secretFailures(logs)).toEqual([]);
  });

  it('fails closed at entry when STS refuses to grant the dedicated preview secret', async () => {
    const logs = captureLogs();
    const { deps, validateAccess } = fixture();
    const { stsEnv } = stsEnvFor(stsBundle(STS_BASE_SECRETS));

    const response = await handlePreviewRequest(entryRequest(streamTicket()), stsEnv, deps);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview ticket is missing or invalid');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(validateAccess).not.toHaveBeenCalled();
    expect(secretFailures(logs)).toEqual([
      expect.objectContaining({
        route: 'entry',
        stage: 'secret_read',
        secretReason: 'not_granted',
        retryable: false,
      }),
    ]);
  });

  it.each([
    ['denied', { status: 'denied', reason: 'unknown_workload' }],
    ['unavailable', { status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 }],
  ] as const)('fails closed at entry when STS answers %s', async (_kind, result) => {
    const { deps, validateAccess } = fixture();
    const { stsEnv } = stsEnvFor(result);

    const response = await handlePreviewRequest(entryRequest(streamTicket()), stsEnv, deps);

    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('falls back to the legacy proxy secret when STS marks the dedicated preview secret missing', async () => {
    const logs = captureLogs();
    const { deps, fetchUpstream } = fixture();
    const { stsEnv } = stsEnvFor(
      stsBundle(STS_BASE_SECRETS, ['CLOUD_AGENT_PREVIEW_SESSION_SECRET'])
    );

    const response = await handlePreviewRequest(proxyRequest(sessionToken()), stsEnv, deps);

    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(secretFailures(logs)).toEqual([]);
  });

  it('fails closed at proxy when STS refuses to grant the dedicated preview secret', async () => {
    const logs = captureLogs();
    const { deps, fetchUpstream } = fixture();
    const { stsEnv } = stsEnvFor(stsBundle(STS_BASE_SECRETS));

    const response = await handlePreviewRequest(proxyRequest(sessionToken()), stsEnv, deps);

    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(fetchUpstream).not.toHaveBeenCalled();
    expect(secretFailures(logs)).toEqual([
      expect.objectContaining({
        route: 'proxy',
        stage: 'secret_read',
        secretReason: 'not_granted',
        retryable: false,
      }),
    ]);
  });

  it.each([
    ['denied', { status: 'denied', reason: 'unknown_workload' }, 'denied', false],
    [
      'unavailable',
      { status: 'unavailable', reason: 'internal', retryAfterSeconds: 30 },
      'unavailable',
      true,
    ],
  ] as const)(
    'fails closed at proxy when STS answers %s',
    async (_kind, result, secretReason, retryable) => {
      const logs = captureLogs();
      const { deps, fetchUpstream } = fixture();
      const { stsEnv } = stsEnvFor(result);

      const response = await handlePreviewRequest(proxyRequest(sessionToken()), stsEnv, deps);

      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
      expect(fetchUpstream).not.toHaveBeenCalled();
      expect(secretFailures(logs)).toContainEqual(
        expect.objectContaining({
          route: 'proxy',
          stage: 'secret_read',
          secretReason,
          retryable,
        })
      );
      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain(SECRET);
      expect(serialized).not.toContain(STREAM_SECRET);
    }
  );

  it('emits no secret read failure diagnostic for ordinary invalid credentials', async () => {
    const logs = captureLogs();
    const { deps } = fixture();
    const validEnv = {
      NEXTAUTH_SECRET: SECRET,
      CLOUD_AGENT_STREAM_TICKET_SECRET: STREAM_SECRET,
      PREVIEW_HOST_SUFFIX: SUFFIX,
    } as unknown as Env;

    const entryResponse = await handlePreviewRequest(entryRequest('not-a-ticket'), validEnv, deps);
    expect(entryResponse.status).toBe(401);
    const proxyResponse = await handlePreviewRequest(proxyRequest('not-a-cookie'), validEnv, deps);
    expect(proxyResponse.status).toBe(401);
    expect(secretFailures(logs)).toEqual([]);
  });
});

describe('preview proxy denials that never reach the resolver or stub', () => {
  it('rejects TRACE and CONNECT with 405', async () => {
    const { deps, resolvePreviewTarget } = fixture();
    for (const method of ['TRACE', 'CONNECT']) {
      const response = await handlePreviewRequest(
        withMethod(proxyRequest(sessionToken()), method),
        env,
        deps
      );
      expect(response.status).toBe(405);
    }
    expect(resolvePreviewTarget).not.toHaveBeenCalled();
  });

  it('rejects oversized headers with 431 before any RPC', async () => {
    const { deps, validateAccess } = fixture();
    const headers = new Headers();
    for (let i = 0; i < 41; i += 1) headers.set(`x-h-${i}`, 'v');
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), { headers }),
      env,
      deps
    );
    expect(response.status).toBe(431);
    expect(validateAccess).not.toHaveBeenCalled();
  });

  it('does not count dropped platform headers toward the cap', async () => {
    const { deps, fetchUpstream } = fixture();
    const headers = new Headers();
    for (let i = 0; i < 60; i += 1) headers.set(`cf-client-${i}`, 'v');
    headers.set('x-forwarded-for', '1.2.3.4');
    headers.set('x-kilo-preview-port', '9999');
    for (let i = 0; i < 20; i += 1) headers.set(`x-h-${i}`, 'v');
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), { headers }),
      env,
      deps
    );
    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it('maps an access denial on a proxied request to 403 and an outage to 503 before upstream', async () => {
    const denied = fixture({ accessError: new TRPCError({ code: 'FORBIDDEN' }) });
    const deniedResponse = await handlePreviewRequest(
      proxyRequest(sessionToken()),
      env,
      denied.deps
    );
    expect(deniedResponse.status).toBe(403);
    await expect(deniedResponse.text()).resolves.toBe('Session access denied');
    expect(denied.fetchUpstream).not.toHaveBeenCalled();

    const outage = fixture({ accessError: new TRPCError({ code: 'SERVICE_UNAVAILABLE' }) });
    const outageResponse = await handlePreviewRequest(
      proxyRequest(sessionToken()),
      env,
      outage.deps
    );
    expect(outageResponse.status).toBe(503);
    await expect(outageResponse.text()).resolves.toBe('Session access is temporarily unavailable');
    expect(outage.fetchUpstream).not.toHaveBeenCalled();
  });

  it('answers 404 under the reserved preview path', async () => {
    const { deps } = fixture();
    const response = await handlePreviewRequest(
      new Request(`${ORIGIN}/.kilo-preview/other`, {
        headers: { Cookie: `${PREVIEW_COOKIE_NAME}=${sessionToken()}` },
      }),
      env,
      deps
    );
    expect(response.status).toBe(404);
  });

  it('requires a valid session cookie and rejects an entry ticket as the cookie', async () => {
    const { deps } = fixture();
    expect((await handlePreviewRequest(proxyRequest(null), env, deps)).status).toBe(401);
    expect((await handlePreviewRequest(proxyRequest(entryTicket()), env, deps)).status).toBe(401);
    expect((await handlePreviewRequest(proxyRequest('not-a-jwt'), env, deps)).status).toBe(401);
  });

  it('tells a visitor without the cookie to open the preview from the chat', async () => {
    const { deps } = fixture();
    const response = await handlePreviewRequest(proxyRequest(null), env, deps);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
  });

  it('rejects a cookie whose label does not match the host', async () => {
    const { deps } = fixture();
    const token = sessionToken({ port: 9999 });
    expect((await handlePreviewRequest(proxyRequest(token), env, deps)).status).toBe(401);
  });

  it.each([
    ['ineligible', { status: 'ineligible' } as const, 409],
    ['unsupported_provider', { status: 'unsupported_provider' } as const, 409],
    ['not_ready', { status: 'not_ready' } as const, 503],
    ['not_running', { status: 'not_running' } as const, 503],
  ])('maps resolver %s to %i and never fetches upstream', async (_name, target, status) => {
    const { deps, fetchUpstream } = fixture({ target });
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.status).toBe(status);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('maps a resolver RPC failure to a retryable 503', async () => {
    const { deps, resolvePreviewTarget, fetchUpstream } = fixture();
    resolvePreviewTarget.mockRejectedValueOnce(new Error('rpc down'));
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('answers 503 after one retryable resolver error without an application retry', async () => {
    const { deps, resolvePreviewTarget, getSessionStub, fetchUpstream } = fixture();
    resolvePreviewTarget.mockRejectedValueOnce(
      Object.assign(new Error('DO reset'), { retryable: true })
    );
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.status).toBe(503);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(1);
    expect(getSessionStub).toHaveBeenCalledTimes(1);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('answers 503 once a retryable resolver error is reported', async () => {
    const { deps, resolvePreviewTarget, fetchUpstream } = fixture();
    resolvePreviewTarget.mockRejectedValue(
      Object.assign(new Error('DO reset'), { retryable: true })
    );
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.status).toBe(503);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(1);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('leaves the reserved-port refusal to the physical DO', async () => {
    const { deps, fetchUpstream } = fixture();
    const host = `p3000-${HEX}.${SUFFIX}`;
    await handlePreviewRequest(
      new Request(`https://${host}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${sessionToken({ port: 3000 })}` },
      }),
      env,
      deps
    );
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(upstreamRequestOf(fetchUpstream).headers.get('x-kilo-preview-port')).toBe('3000');
  });
});

describe('preview cookie allocation fence', () => {
  it('proxies a workspace cookie when the current allocation fence matches', async () => {
    const { deps, resolveWorkspaceTarget, fetchUpstream } = fixture();
    const response = await handlePreviewRequest(workspaceProxyRequest(workspaceToken()), env, deps);
    expect(response.status).toBe(200);
    expect(resolveWorkspaceTarget).toHaveBeenCalledWith(
      expect.objectContaining({ userId: 'user-1', worktreeId: WORKTREE_ID })
    );
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    expect(coordinatesOf(fetchUpstream)).toEqual(CONTAINERS_TARGET.coordinates);
  });

  it.each([
    ['allocationRef', { allocationRef: 'stale-allocation' }],
    ['logicalSandboxId', { logicalSandboxId: 'stale-container' }],
    ['provider', { provider: 'vercel' }],
  ])(
    'fails closed when the cookie %s does not match the current target',
    async (_name, overrides) => {
      const { deps, fetchUpstream } = fixture();
      const response = await handlePreviewRequest(proxyRequest(sessionToken(overrides)), env, deps);
      expect(response.status).toBe(401);
      await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  );

  it('fails closed for a workspace cookie minted for a replaced allocation', async () => {
    const { deps, fetchUpstream } = fixture();
    const response = await handlePreviewRequest(
      workspaceProxyRequest(workspaceToken({ allocationRef: 'stale-allocation' })),
      env,
      deps
    );
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('fails closed for a legacy cookie without allocation fence claims', async () => {
    const { deps, fetchUpstream } = fixture();
    const legacy = jwt.sign(
      {
        type: 'preview_session',
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
      },
      SECRET,
      { algorithm: 'HS256', expiresIn: 3600, audience: 'cloud-agent-preview-session' }
    );
    const response = await handlePreviewRequest(proxyRequest(legacy), env, deps);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('fails closed for an expired allocation-bound cookie', async () => {
    const { deps, fetchUpstream } = fixture();
    const expired = mintPreviewSessionToken(
      {
        userId: 'user-1',
        cloudAgentSessionId: SESSION_ID,
        port: PORT,
        ...FENCE,
      },
      SECRET,
      Math.floor(Date.now() / 1000) - 7200
    );
    const response = await handlePreviewRequest(proxyRequest(expired), env, deps);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe('preview workspace resolution errors', () => {
  const forbidden = new TRPCError({ code: 'FORBIDDEN' });
  const unavailable = new TRPCError({ code: 'SERVICE_UNAVAILABLE' });

  it('maps a workspace resolution FORBIDDEN to 403 on entry without minting', async () => {
    const { deps, consumeTicketNonce } = fixture({ workspaceAccessError: forbidden });
    const response = await handlePreviewRequest(
      new Request(`${WORKTREE_ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${workspaceEntryTicket()}`),
      env,
      deps
    );
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Session access denied');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(consumeTicketNonce).not.toHaveBeenCalled();
  });

  it('maps a workspace resolution SERVICE_UNAVAILABLE to a retryable 503 on entry', async () => {
    const { deps, consumeTicketNonce } = fixture({ workspaceAccessError: unavailable });
    const response = await handlePreviewRequest(
      new Request(`${WORKTREE_ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${workspaceEntryTicket()}`),
      env,
      deps
    );
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(consumeTicketNonce).not.toHaveBeenCalled();
  });

  it('maps a workspace resolution FORBIDDEN to 403 on proxy without fetching', async () => {
    const { deps, fetchUpstream } = fixture({ workspaceAccessError: forbidden });
    const response = await handlePreviewRequest(workspaceProxyRequest(workspaceToken()), env, deps);
    expect(response.status).toBe(403);
    await expect(response.text()).resolves.toBe('Session access denied');
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('maps a workspace resolution SERVICE_UNAVAILABLE to a retryable 503 on proxy', async () => {
    const { deps, fetchUpstream } = fixture({ workspaceAccessError: unavailable });
    const response = await handlePreviewRequest(workspaceProxyRequest(workspaceToken()), env, deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe('sandbox v1 preview entry', () => {
  const generation = 'allocation-1';
  const credential = { kind: 'pat', patId: 'pat-1', exp: Math.floor(Date.now() / 1000) + 300 };
  const entry = (organizationId?: string) => {
    const ticket = workspaceEntryTicket({
      allocationGeneration: generation,
      credential,
      organizationId,
    });
    return new Request(`${WORKTREE_ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${ticket}`);
  };
  const target: ResolvedPreviewTarget = {
    status: 'ok',
    coordinates: FENCE,
    allocationGeneration: generation,
  };

  it.each([undefined, crypto.randomUUID()])(
    'opens a workspace without consulting a chat for organization %s',
    async organizationId => {
      const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(true);
      const { deps, getSessionStub, resolveWorkspaceTarget } = fixture({ workspaceTarget: target });
      try {
        const response = await handlePreviewRequest(entry(organizationId), env, deps);
        expect(response.status).toBe(303);
        const cookie = response.headers.get('set-cookie') ?? '';
        expect(cookie).toContain(`${PREVIEW_HOST_COOKIE_NAME}=`);
        expect(cookie).toContain('Secure');
        expect(proof).toHaveBeenCalledWith(
          env,
          { userId: 'user-1', orgId: organizationId ?? null },
          credential,
          undefined
        );
        expect(resolveWorkspaceTarget).toHaveBeenCalledWith(
          expect.objectContaining({
            worktreeId: WORKTREE_ID,
            expectedOrganizationId: organizationId ?? null,
          })
        );
        expect(getSessionStub).not.toHaveBeenCalled();
      } finally {
        proof.mockRestore();
      }
    }
  );

  it.each([
    ['stopped', { status: 'not_running' }, true, 409],
    ['replaced', { ...target, allocationGeneration: 'allocation-2' }, true, 409],
    ['revoked', target, false, 401],
  ] as const)(
    'refuses a %s entry without consuming its ticket',
    async (_name, workspaceTarget, live, status) => {
      const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(live);
      const { deps, consumeTicketNonce } = fixture({ workspaceTarget });
      try {
        const response = await handlePreviewRequest(entry(), env, deps);
        expect(response.status).toBe(status);
        expect(response.headers.get('set-cookie')).toBeNull();
        expect(consumeTicketNonce).not.toHaveBeenCalled();
      } finally {
        proof.mockRestore();
      }
    }
  );

  it('revalidates credentials independently across concurrent entry tickets', async () => {
    const gate = deferred<boolean>();
    const proof = vi
      .spyOn(sandboxAuth, 'revalidatePreviewCredential')
      .mockImplementation(() => gate.promise);
    const { deps } = fixture({ workspaceTarget: target });
    try {
      const tickets = ['nonce-entry-1', 'nonce-entry-2'].map(nonce =>
        workspaceEntryTicket({ allocationGeneration: generation, credential, nonce })
      );
      const requests = tickets.map(ticket =>
        handlePreviewRequest(
          new Request(`${WORKTREE_ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${ticket}`),
          env,
          deps
        )
      );
      await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(2));
      gate.resolve(true);
      const responses = await Promise.all(requests);
      expect(responses.map(response => response.status)).toEqual([303, 303]);
      expect(proof).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve(true);
      proof.mockRestore();
    }
  });

  it('refuses an unfurl HEAD on the open hop', async () => {
    const ticket = workspaceEntryTicket({ allocationGeneration: generation, credential });
    const request = new Request(`https://worker.example.test/preview/open?ticket=${ticket}`, {
      method: 'HEAD',
    });
    expect((await handlePreviewOpen(request, env)).status).toBe(405);
  });

  it('caps PAT preview cookie lifetime at parent expiry and revalidates parent revocation on subsequent requests and upgrades', async () => {
    const shortPat = {
      kind: 'pat' as const,
      patId: 'pat-short-1',
      exp: Math.floor(Date.now() / 1000) + 120,
      ssoOrg: 'org_workos_acme',
    };
    const orgId = crypto.randomUUID();
    const ticket = workspaceEntryTicket({
      allocationGeneration: generation,
      credential: shortPat,
      organizationId: orgId,
    });
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(true);
    const { deps, fetchUpstream } = fixture({ workspaceTarget: target });
    try {
      const entered = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}${PREVIEW_ENTER_PATH}?ticket=${ticket}`),
        env,
        deps
      );
      expect(entered.status).toBe(303);
      const setCookie = entered.headers.get('set-cookie') ?? '';
      const maxAgeMatch = /Max-Age=(\d+)/.exec(setCookie);
      expect(Number(maxAgeMatch?.[1])).toBeGreaterThan(0);
      expect(Number(maxAgeMatch?.[1])).toBeLessThanOrEqual(120);
      const cookiePair = setCookie.split(';')[0] ?? '';

      // Live PAT: subsequent proxied request succeeds and revalidates parent credential.
      const liveRes = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/app`, { headers: { cookie: cookiePair } }),
        env,
        deps
      );
      expect(liveRes.status).toBe(200);
      expect(proof).toHaveBeenLastCalledWith(
        env,
        { userId: 'user-1', orgId },
        shortPat,
        undefined,
        { fresh: false }
      );

      // Revoked PAT: subsequent HTTP request and WebSocket upgrade fail closed with 401.
      proof.mockResolvedValue(false);
      fetchUpstream.mockClear();
      const revokedHttp = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/app`, { headers: { cookie: cookiePair } }),
        env,
        deps
      );
      expect(revokedHttp.status).toBe(401);
      const revokedWs = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            cookie: cookiePair,
            origin: WORKTREE_ORIGIN,
            upgrade: 'websocket',
            connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      expect(revokedWs.status).toBe(401);

      // Lost org SSO / membership denial: revalidatePreviewCredential throws V1Failure(403) -> 403.
      proof.mockRejectedValueOnce(new V1Failure(403, 'sso_required', 'SSO required'));
      const ssoDeniedHttp = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/app`, { headers: { cookie: cookiePair } }),
        env,
        deps
      );
      expect(ssoDeniedHttp.status).toBe(403);
      expect(fetchUpstream).not.toHaveBeenCalled();
    } finally {
      proof.mockRestore();
    }
  });

  it('rejects pre-rollout v1 preview cookies carrying allocationGeneration without a parent credential', async () => {
    const legacyV1Cookie = mintPreviewSessionToken(
      {
        userId: 'user-1',
        worktreeId: WORKTREE_ID,
        port: 5173,
        allocationGeneration: generation,
        ...FENCE,
      },
      SECRET
    );
    const cookiePair = `${PREVIEW_HOST_COOKIE_NAME}=${legacyV1Cookie}`;
    const { deps, fetchUpstream } = fixture({ workspaceTarget: target });
    const httpRes = await handlePreviewRequest(
      new Request(`${WORKTREE_ORIGIN}/app`, { headers: { cookie: cookiePair } }),
      env,
      deps
    );
    expect(httpRes.status).toBe(401);
    const wsRes = await handlePreviewRequest(
      new Request(`${WORKTREE_ORIGIN}/ws`, {
        headers: {
          cookie: cookiePair,
          origin: WORKTREE_ORIGIN,
          upgrade: 'websocket',
          connection: 'Upgrade',
        },
      }),
      env,
      deps
    );
    expect(wsRes.status).toBe(401);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe('preview open hop on the worker host', () => {
  function openRequest(ticket: string | null, base = 'http://localhost:8794'): Request {
    const query = ticket === null ? '' : `?ticket=${encodeURIComponent(ticket)}`;
    return new Request(`${base}/preview/open${query}`);
  }

  it('redirects to the preview entry on the same scheme and port', async () => {
    const ticket = entryTicket();
    const response = await handlePreviewOpen(openRequest(ticket), {
      ...env,
      ENVIRONMENT: 'development',
      PREVIEW_HOST_SUFFIX: 'localhost',
    } as Env);
    expect(response.status).toBe(303);
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('cache-control')).toBe('no-store');
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(`http://${LABEL}.localhost:8794`);
    expect(location.pathname).toBe(PREVIEW_ENTER_PATH);
    expect(location.searchParams.get('ticket')).toBe(ticket);
  });

  it('redirects a workspace ticket to its own w label', async () => {
    const ticket = workspaceEntryTicket();
    const response = await handlePreviewOpen(openRequest(ticket), {
      ...env,
      ENVIRONMENT: 'development',
      PREVIEW_HOST_SUFFIX: 'localhost',
    } as Env);
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.origin).toBe(`http://${WORKTREE_LABEL}.localhost:8794`);
    expect(location.searchParams.get('ticket')).toBe(ticket);
  });

  it('passes the requested path on to the entry unchanged', async () => {
    const ticket = entryTicket();
    const path = '/app page?q=a&b=c#top';
    const query = new URLSearchParams({ ticket, path });
    const response = await handlePreviewOpen(
      new Request(`http://localhost:8794/preview/open?${query.toString()}`),
      { ...env, ENVIRONMENT: 'development', PREVIEW_HOST_SUFFIX: 'localhost' } as Env
    );
    expect(response.status).toBe(303);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.searchParams.get('ticket')).toBe(ticket);
    expect(location.searchParams.get('path')).toBe(path);
  });

  it('adds no path to the entry when none is requested', async () => {
    const response = await handlePreviewOpen(openRequest(entryTicket()), {
      ...env,
      ENVIRONMENT: 'development',
      PREVIEW_HOST_SUFFIX: 'localhost',
    } as Env);
    const location = new URL(response.headers.get('location') ?? '');
    expect(location.searchParams.has('path')).toBe(false);
  });

  it('keeps https and the default port on a hosted worker', async () => {
    const response = await handlePreviewOpen(
      openRequest(entryTicket(), 'https://cloud-agent-next.example.test'),
      env
    );
    expect(response.status).toBe(303);
    expect(new URL(response.headers.get('location') ?? '').origin).toBe(`https://${HOST}`);
  });

  it.each([
    ['missing ticket', null],
    ['session token instead of ticket', sessionToken()],
    ['non-workspace session', entryTicket({ cloudAgentSessionId: 'agent_x' })],
    ['port out of range', entryTicket({ port: 80 })],
  ])('rejects a %s with 401', async (_label, ticket) => {
    const response = await handlePreviewOpen(openRequest(ticket), {
      ...env,
      ENVIRONMENT: 'development',
      PREVIEW_HOST_SUFFIX: 'localhost',
    } as Env);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe('Preview ticket is missing or invalid');
    expect(response.headers.get('location')).toBeNull();
  });

  it('answers 404 when preview is not configured', async () => {
    const response = await handlePreviewOpen(openRequest(entryTicket()), {
      ...env,
      PREVIEW_HOST_SUFFIX: '',
    } as Env);
    expect(response.status).toBe(404);
    await expect(response.text()).resolves.toBe('Preview is not configured');
  });

  it('rejects a non-GET method with 405', async () => {
    const response = await handlePreviewOpen(
      new Request(`http://localhost:8794/preview/open?ticket=${entryTicket()}`, { method: 'POST' }),
      env
    );
    expect(response.status).toBe(405);
  });

  it('accepts a canonical selected target but rejects an uppercase target id', async () => {
    const ticket = 'a'.repeat(43);
    const selected = new URLSearchParams({ ticket, target: WORKTREE_ID, port: String(PORT) });
    const ok = await handlePreviewOpen(
      new Request(`https://example.test/preview/open?${selected.toString()}`),
      env
    );
    expect(ok.status).toBe(303);
    const location = new URL(ok.headers.get('location') ?? '');
    expect(location.origin).toBe(WORKTREE_ORIGIN);
    expect(location.searchParams.get('issuer')).toBe('uts');
    expect(location.searchParams.get('ticket')).toBe(ticket);

    const uppercase = new URLSearchParams({
      ticket,
      target: 'worktree_BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB',
      port: String(PORT),
    });
    const rejected = await handlePreviewOpen(
      new Request(`https://example.test/preview/open?${uppercase.toString()}`),
      env
    );
    expect(rejected.status).toBe(401);
  });

  it('rejects a malformed opaque ticket on the selected form', async () => {
    const selected = new URLSearchParams({
      ticket: 'short',
      target: WORKTREE_ID,
      port: String(PORT),
    });
    const response = await handlePreviewOpen(
      new Request(`https://example.test/preview/open?${selected.toString()}`),
      env
    );
    expect(response.status).toBe(401);
  });

  it('rejects a non-HTTPS preview open hop on a non-loopback host', async () => {
    const response = await handlePreviewOpen(
      openRequest(entryTicket(), 'http://worker.example.test'),
      { ...env, ENVIRONMENT: 'production' } as Env
    );
    expect(response.status).toBe(401);
    expect(response.headers.get('location')).toBeNull();
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
  });

  it('rejects a loopback HTTP open hop derived to a non-loopback preview host', async () => {
    const response = await handlePreviewOpen(openRequest(entryTicket()), {
      ...env,
      ENVIRONMENT: 'development',
    } as Env);
    expect(response.status).toBe(401);
    expect(response.headers.get('location')).toBeNull();
  });
});

describe('preview Origin policy', () => {
  it('rejects a WebSocket upgrade with a missing or foreign Origin before RPC', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    for (const origin of [undefined, 'https://evil.test', 'null']) {
      const headers: Record<string, string> = { Upgrade: 'websocket', Connection: 'Upgrade' };
      if (origin !== undefined) headers.Origin = origin;
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), { headers }),
        env,
        deps
      );
      expect(response.status).toBe(403);
    }
    expect(validateAccess).not.toHaveBeenCalled();
    expect(resolvePreviewTarget).not.toHaveBeenCalled();
  });

  it('rejects a non-GET request with a missing or foreign Origin using the cross-origin text', async () => {
    const { deps } = fixture();
    for (const headers of [{}, { Origin: 'https://evil.test' }] as Record<string, string>[]) {
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), { method: 'POST', body: 'x', headers }),
        env,
        deps
      );
      expect(response.status).toBe(403);
      await expect(response.text()).resolves.toBe('Cross-origin preview request rejected');
    }
  });

  it('admits a same-origin WebSocket upgrade and forwards the upgrade headers', async () => {
    const { deps, fetchUpstream } = fixture();
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), {
        headers: { Upgrade: 'websocket', Connection: 'Upgrade', Origin: ORIGIN },
      }),
      env,
      deps
    );
    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
    const upstream = upstreamRequestOf(fetchUpstream);
    expect(upstream.headers.get('Upgrade')).toBe('websocket');
    expect(upstream.headers.get('Connection')).toBe('Upgrade');
  });

  it('passes a same-origin WebSocket upgrade 101 and its socket through from the stub', async () => {
    const { deps, fetchUpstream } = fixture();
    const socket = {} as WebSocket;
    const upstream = new Response(null, { status: 200 });
    Object.defineProperty(upstream, 'status', { value: 101 });
    Object.defineProperty(upstream, 'webSocket', { value: socket });
    fetchUpstream.mockResolvedValueOnce(upstream);

    const RealResponse = globalThis.Response;
    type PreviewResponseInit = ResponseInit & { webSocket?: WebSocket | null };
    class PreviewResponse extends RealResponse {
      constructor(body?: BodyInit | null, init?: PreviewResponseInit) {
        super(body, init?.status === 101 ? { ...init, status: 200 } : init);
        if (init?.status === 101) Object.defineProperty(this, 'status', { value: 101 });
        if (init?.webSocket != null) {
          Object.defineProperty(this, 'webSocket', { value: init.webSocket });
        }
      }
    }
    vi.stubGlobal('Response', PreviewResponse);
    try {
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), {
          headers: { Upgrade: 'websocket', Connection: 'Upgrade', Origin: ORIGIN },
        }),
        env,
        deps
      );
      expect(response.status).toBe(101);
      expect(response.webSocket).toBe(socket);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('allows a same-origin non-GET request', async () => {
    const { deps, fetchUpstream } = fixture();
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), {
        method: 'POST',
        body: 'x',
        headers: { Origin: ORIGIN },
      }),
      env,
      deps
    );
    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it.each(['GET', 'HEAD'] as const)(
    'rejects a %s with a foreign or null Origin before cookie validation or RPC',
    async method => {
      for (const origin of ['https://evil.test', 'null', ORIGIN.replace('https:', 'http:')]) {
        const { deps, validateAccess, resolvePreviewTarget, fetchUpstream } = fixture();
        const response = await handlePreviewRequest(
          proxyRequest(null, { method, headers: { Origin: origin } }),
          env,
          deps
        );
        expect(response.status).toBe(403);
        await expect(response.text()).resolves.toBe('Cross-origin preview request rejected');
        expect(validateAccess).not.toHaveBeenCalled();
        expect(resolvePreviewTarget).not.toHaveBeenCalled();
        expect(fetchUpstream).not.toHaveBeenCalled();
      }
    }
  );

  it.each(['same-site', 'cross-site', 'unknown', ''])(
    'rejects a GET with Sec-Fetch-Site %j unless it is a top-level document navigation',
    async site => {
      const { deps, validateAccess, fetchUpstream } = fixture();
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), { headers: { 'Sec-Fetch-Site': site } }),
        env,
        deps
      );
      expect(response.status).toBe(403);
      await expect(response.text()).resolves.toBe('Cross-origin preview request rejected');
      expect(validateAccess).not.toHaveBeenCalled();
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  );

  it.each(['same-site', 'cross-site'])(
    'admits a top-level GET document navigation with Sec-Fetch-Site %s and no Origin',
    async site => {
      const { deps, fetchUpstream } = fixture();
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), {
          headers: {
            'Sec-Fetch-Site': site,
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Dest': 'document',
          },
        }),
        env,
        deps
      );
      expect(response.status).toBe(200);
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects a cross-site navigation carrying a foreign Origin', async () => {
    const { deps, fetchUpstream } = fixture();
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), {
        headers: {
          Origin: 'https://other.preview.test',
          'Sec-Fetch-Site': 'cross-site',
          'Sec-Fetch-Mode': 'navigate',
          'Sec-Fetch-Dest': 'document',
        },
      }),
      env,
      deps
    );
    expect(response.status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it.each(['HEAD', 'GET'])(
    'rejects %s embedded frame navigations with a cross-site Sec-Fetch-Site',
    async method => {
      for (const dest of ['iframe', 'object', 'embed']) {
        const { deps, fetchUpstream } = fixture();
        const response = await handlePreviewRequest(
          proxyRequest(sessionToken(), {
            method,
            headers: {
              'Sec-Fetch-Site': 'same-site',
              'Sec-Fetch-Mode': 'navigate',
              'Sec-Fetch-Dest': dest,
            },
          }),
          env,
          deps
        );
        expect(response.status).toBe(403);
        expect(fetchUpstream).not.toHaveBeenCalled();
      }
    }
  );

  it('rejects HEAD with same-site or cross-site Sec-Fetch-Site even as a document navigation', async () => {
    for (const site of ['same-site', 'cross-site']) {
      const { deps, fetchUpstream } = fixture();
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), {
          method: 'HEAD',
          headers: {
            'Sec-Fetch-Site': site,
            'Sec-Fetch-Mode': 'navigate',
            'Sec-Fetch-Dest': 'document',
          },
        }),
        env,
        deps
      );
      expect(response.status).toBe(403);
      expect(fetchUpstream).not.toHaveBeenCalled();
    }
  });

  it.each(['GET', 'HEAD'] as const)(
    'permits a non-browser %s without Origin or Sec-Fetch-Site',
    async method => {
      const { deps, fetchUpstream } = fixture();
      const response = await handlePreviewRequest(
        proxyRequest(sessionToken(), { method }),
        env,
        deps
      );
      expect(response.status).toBe(200);
      expect(fetchUpstream).toHaveBeenCalledTimes(1);
    }
  );

  it('rejects non-GET and WebSocket requests with a non-same-origin Sec-Fetch-Site', async () => {
    for (const site of ['same-site', 'cross-site', 'none', '']) {
      const { deps: postDeps, fetchUpstream: postFetch } = fixture();
      const post = await handlePreviewRequest(
        proxyRequest(sessionToken(), {
          method: 'POST',
          body: 'x',
          headers: { Origin: ORIGIN, 'Sec-Fetch-Site': site },
        }),
        env,
        postDeps
      );
      expect(post.status).toBe(403);
      expect(postFetch).not.toHaveBeenCalled();

      const { deps: wsDeps, fetchUpstream: wsFetch } = fixture();
      const ws = await handlePreviewRequest(
        proxyRequest(sessionToken(), {
          headers: {
            Upgrade: 'websocket',
            Connection: 'Upgrade',
            Origin: ORIGIN,
            'Sec-Fetch-Site': site,
          },
        }),
        env,
        wsDeps
      );
      expect(ws.status).toBe(403);
      expect(wsFetch).not.toHaveBeenCalled();
    }
  });

  it('allows a same-origin non-GET request with Sec-Fetch-Site same-origin', async () => {
    const { deps, fetchUpstream } = fixture();
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), {
        method: 'POST',
        body: 'x',
        headers: { Origin: ORIGIN, 'Sec-Fetch-Site': 'same-origin' },
      }),
      env,
      deps
    );
    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });

  it('rewrites the upstream Origin to the loopback port only after admission', async () => {
    const { deps, fetchUpstream } = fixture();
    await handlePreviewRequest(
      proxyRequest(sessionToken(), { headers: { Origin: ORIGIN } }),
      env,
      deps
    );
    const upstream = upstreamRequestOf(fetchUpstream);
    expect(upstream.headers.get('Origin')).toBe(`http://localhost:${PORT}`);
    expect(upstream.headers.get('Host')).toBe(`localhost:${PORT}`);
    expect(upstream.url).toBe(`http://localhost:${PORT}/page?q=1`);
  });

  it('sets Cross-Origin-Resource-Policy same-origin on proxied and fixed responses', async () => {
    const { deps, fetchUpstream } = fixture();
    fetchUpstream.mockResolvedValueOnce(
      new Response('ok', {
        status: 200,
        headers: {
          'Cross-Origin-Resource-Policy': 'cross-origin',
          'Access-Control-Allow-Origin': 'https://evil.test',
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Expose-Headers': 'x-secret',
        },
      })
    );
    const proxied = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(proxied.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(proxied.headers.get('x-frame-options')).toBe('DENY');
    expect(proxied.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(proxied.headers.get('access-control-allow-origin')).toBeNull();
    expect(proxied.headers.get('access-control-allow-credentials')).toBeNull();
    expect(proxied.headers.get('access-control-expose-headers')).toBeNull();

    const missingCookie = await handlePreviewRequest(proxyRequest(null), env, deps);
    expect(missingCookie.status).toBe(401);
    expect(missingCookie.headers.get('cross-origin-resource-policy')).toBe('same-origin');
    expect(missingCookie.headers.get('cache-control')).toBeNull();
  });
});

describe('preview upstream forwarding', () => {
  it('ignores a client allocation marker and sends the owned allocation', async () => {
    const { deps, fetchUpstream } = fixture();
    await handlePreviewRequest(
      proxyRequest(sessionToken(), {
        headers: { 'x-kilo-preview-port': '9999', 'x-kilo-preview-allocation': 'evil' },
      }),
      env,
      deps
    );
    const upstream = upstreamRequestOf(fetchUpstream);
    expect(upstream.headers.get('x-kilo-preview-port')).toBe(String(PORT));
    expect(upstream.headers.get('x-kilo-preview-allocation')).toBe('allocation-ref');
    expect(coordinatesOf(fetchUpstream)).toEqual(CONTAINERS_TARGET.coordinates);
  });

  it('adds the allocation marker for a cloudflare-containers target', async () => {
    const { deps, fetchUpstream } = fixture({ target: CONTAINERS_TARGET });
    await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    const upstream = upstreamRequestOf(fetchUpstream);
    expect(upstream.headers.get('x-kilo-preview-allocation')).toBe('allocation-ref');
    expect(coordinatesOf(fetchUpstream)).toEqual(CONTAINERS_TARGET.coordinates);
  });

  it('streams a large body without a cap', async () => {
    const { deps, fetchUpstream } = fixture();
    const bytes = new Uint8Array(3 * 1024 * 1024);
    fetchUpstream.mockResolvedValueOnce(new Response(bytes, { status: 200 }));
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    const body = new Uint8Array(await response.arrayBuffer());
    expect(body.byteLength).toBe(bytes.byteLength);
  });

  it('forwards a request body larger than 2 MiB intact', async () => {
    const { deps, fetchUpstream } = fixture();
    const bytes = new Uint8Array(3 * 1024 * 1024);
    const response = await handlePreviewRequest(
      proxyRequest(sessionToken(), {
        method: 'POST',
        body: bytes,
        headers: { Origin: ORIGIN },
      }),
      env,
      deps
    );
    expect(response.status).toBe(200);
    const upstream = upstreamRequestOf(fetchUpstream);
    const forwarded = new Uint8Array(await upstream.arrayBuffer());
    expect(forwarded.byteLength).toBe(bytes.byteLength);
  });

  it('rewrites Location and adds frame headers while dropping hop-by-hop headers', async () => {
    const { deps, fetchUpstream } = fixture();
    fetchUpstream.mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: {
          Location: `http://localhost:${PORT}/login`,
          Connection: 'close',
          'Content-Length': '5',
          'Set-Cookie': `a=1; Domain=example.com; Secure; Path=/`,
        },
      })
    );
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.headers.get('location')).toBe(`${ORIGIN}/login`);
    expect(response.headers.get('connection')).toBeNull();
    expect(response.headers.get('content-length')).toBeNull();
    expect(response.headers.get('content-security-policy')).toContain("frame-ancestors 'none'");
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('set-cookie')).toBe('a=1; Secure; Path=/');
  });

  it.each(['127.0.0.2', '127.255.255.254', '[::ffff:7f00:1]', 'localhost.', 'app.localhost'])(
    'rewrites a same-port %s redirect to the preview origin through the preview route',
    async host => {
      const { deps, fetchUpstream } = fixture();
      fetchUpstream.mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { Location: `http://${host}:${PORT}/login` },
        })
      );
      const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      expect(response.status).toBe(302);
      expect(response.headers.get('location')).toBe(`${ORIGIN}/login`);
    }
  );

  it('drops the preview cookie the app tries to set', async () => {
    const { deps, fetchUpstream } = fixture();
    fetchUpstream.mockResolvedValueOnce(
      new Response('ok', {
        status: 200,
        headers: { 'Set-Cookie': `${PREVIEW_COOKIE_NAME}=stolen; Path=/` },
      })
    );
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.headers.get('set-cookie')).toBeNull();
  });

  it('passes through a fixed upstream refusal status unchanged', async () => {
    const { deps, fetchUpstream } = fixture();
    fetchUpstream.mockResolvedValueOnce(
      new Response('Nothing is listening on that port', { status: 502 })
    );
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.status).toBe(502);
  });

  it('maps a thrown upstream fetch to a retryable 503', async () => {
    const { deps, fetchUpstream } = fixture();
    fetchUpstream.mockRejectedValueOnce(new Error('boom'));
    const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(response.status).toBe(503);
    expect(response.headers.get('retry-after')).toBe('1');
    await expect(response.text()).resolves.toBe('Preview is temporarily unavailable');
  });

  it('reads the scheme-appropriate cookie name on https', async () => {
    const { deps, fetchUpstream } = fixture();
    const token = sessionToken();
    const response = await handlePreviewRequest(
      new Request(`https://${HOST}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token}` },
      }),
      env,
      deps
    );
    expect(response.status).toBe(200);
    expect(fetchUpstream).toHaveBeenCalledTimes(1);
  });
});

describe('preview through the wrapper tunnel', () => {
  const TUNNEL = {
    transport: 'wrapper-tunnel',
    provider: 'vercel',
    logicalSandboxId: 'sbx_vercel',
    allocationRef: 'allocation-2',
  } as const;
  const TUNNEL_TARGET: ResolvedPreviewTarget = { status: 'ok', coordinates: TUNNEL };

  it('mints a cookie bound to the tunnel allocation on entry', async () => {
    const { deps } = fixture({ target: TUNNEL_TARGET });
    const response = await handlePreviewRequest(entryRequest(entryTicket()), env, deps);
    expect(response.status).toBe(303);
    const cookie = response.headers.get('set-cookie') ?? '';
    const token = cookie.slice(cookie.indexOf('=') + 1, cookie.indexOf(';'));
    expect(validatePreviewSessionToken(token, SECRET)).toMatchObject({
      success: true,
      claims: { provider: 'vercel', logicalSandboxId: 'sbx_vercel', allocationRef: 'allocation-2' },
    });
  });

  it('sends a matching cookie to the tunnel upstream with the allocation marker', async () => {
    const { deps, fetchUpstream } = fixture({ target: TUNNEL_TARGET });
    const response = await handlePreviewRequest(proxyRequest(sessionToken(TUNNEL)), env, deps);
    expect(response.status).toBe(200);
    expect(coordinatesOf(fetchUpstream)).toEqual(TUNNEL);
    const upstream = upstreamRequestOf(fetchUpstream);
    expect(upstream.headers.get('x-kilo-preview-allocation')).toBe('allocation-2');
    expect(upstream.headers.get('x-kilo-preview-port')).toBe(String(PORT));
  });

  it.each([
    ['a replaced allocation', { ...TUNNEL, allocationRef: 'allocation-1' }],
    ['the Containers fence', FENCE],
  ])('fails closed for a cookie minted for %s', async (_name, fence) => {
    const { deps, fetchUpstream } = fixture({ target: TUNNEL_TARGET });
    const response = await handlePreviewRequest(proxyRequest(sessionToken(fence)), env, deps);
    expect(response.status).toBe(401);
    await expect(response.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });
});

describe('preview target from a Sandbox DO on the previous release', () => {
  it('sends Containers coordinates without a transport to the Containers upstream', async () => {
    const { transport: _transport, ...legacy } = FENCE;
    const target = { status: 'ok', coordinates: legacy } as unknown as ResolvedPreviewTarget;
    const { deps, fetchUpstream } = fixture({ target });
    const response = await handlePreviewRequest(proxyRequest(sessionToken(FENCE)), env, deps);
    expect(response.status).toBe(200);
    expect(coordinatesOf(fetchUpstream)).toEqual(FENCE);
  });
});

describe('preview proxy lookup parallelization and coalescing', () => {
  it('starts session access validation and target resolution concurrently', async () => {
    const { deps } = fixture();
    let accessStarted!: () => void;
    let targetStarted!: () => void;
    const accessReady = new Promise<void>(resolve => {
      accessStarted = resolve;
    });
    const targetReady = new Promise<void>(resolve => {
      targetStarted = resolve;
    });
    deps.validateAccess = vi.fn(async () => {
      accessStarted();
      await targetReady;
    });
    const resolvePreviewTarget = vi.fn(async () => {
      targetStarted();
      await accessReady;
      return CONTAINERS_TARGET;
    });
    deps.getSessionStub = vi.fn(() => ({ resolvePreviewTarget }));
    const response = await Promise.race([
      handlePreviewRequest(proxyRequest(sessionToken()), env, deps),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('access and target resolution were serialized')), 500)
      ),
    ]);
    expect(response.status).toBe(200);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(1);
  });

  it('does not share concurrent access and target lookup promises across requests', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const gate = deferred<void>();
    validateAccess.mockImplementation(async () => {
      await gate.promise;
    });
    try {
      const first = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      const second = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      await vi.waitFor(() => expect(validateAccess).toHaveBeenCalledTimes(2));
      gate.resolve();
      const responses = await Promise.all([first, second]);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      expect(validateAccess).toHaveBeenCalledTimes(2);
      expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
    } finally {
      gate.resolve();
    }
  });

  it('reuses a successful lookup across sequential requests within the TTL', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    for (let i = 0; i < 3; i += 1) {
      const response = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      expect(response.status).toBe(200);
    }
    expect(validateAccess).toHaveBeenCalledTimes(1);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(1);
  });

  it('bypasses the TTL cache for WebSocket upgrades', async () => {
    const { deps, resolvePreviewTarget } = fixture();
    const http = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(http.status).toBe(200);
    const ws = await handlePreviewRequest(
      new Request(`${ORIGIN}/ws`, {
        headers: {
          Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${sessionToken()}`,
          Origin: ORIGIN,
          Upgrade: 'websocket',
        },
      }),
      env,
      deps
    );
    expect(ws.status).toBe(200);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
  });

  it('re-resolves live on a cached allocation-fence mismatch and still fails closed on stale cookies', async () => {
    const { deps, resolvePreviewTarget } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    const replacement: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: { ...FENCE, allocationRef: 'allocation-ref-2' },
    };
    resolvePreviewTarget.mockResolvedValue(replacement);
    const refreshed = await handlePreviewRequest(
      proxyRequest(sessionToken({ allocationRef: 'allocation-ref-2' })),
      env,
      deps
    );
    expect(refreshed.status).toBe(200);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);

    const stale = await handlePreviewRequest(
      proxyRequest(sessionToken({ allocationRef: 'stale-allocation' })),
      env,
      deps
    );
    expect(stale.status).toBe(401);
    await expect(stale.text()).resolves.toBe(PREVIEW_SESSION_MISSING_TEXT);
  });

  it('drops cached lookups when invalidated explicitly or after an upstream 503', async () => {
    const { deps, resolvePreviewTarget, fetchUpstream } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    invalidatePreviewProxyLookup(SESSION_ID, deps);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);

    fetchUpstream.mockResolvedValueOnce(new Response('unavailable', { status: 503 }));
    const unavailable = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(unavailable.status).toBe(503);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(3);
  });

  it('revalidates concurrent credentials independently and never TTL-caches them', async () => {
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const target: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: FENCE,
      allocationGeneration: 'allocation-1',
    };
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(true);
    const gate = deferred<void>();
    try {
      const { deps } = fixture({ workspaceTarget: target });
      const token = workspaceToken({ allocationGeneration: 'allocation-1', credential });
      proof.mockImplementationOnce(async () => {
        await gate.promise;
        return true;
      });
      const first = handlePreviewRequest(workspaceProxyRequest(token), env, deps);
      const second = handlePreviewRequest(workspaceProxyRequest(token), env, deps);
      await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(2));
      gate.resolve();
      const responses = await Promise.all([first, second]);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      expect(proof).toHaveBeenCalledTimes(2);

      const sequential = await handlePreviewRequest(workspaceProxyRequest(token), env, deps);
      expect(sequential.status).toBe(200);
      expect(proof).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve();
      proof.mockRestore();
    }
  });

  it('coalesces concurrent UTS session verifications and denies the next request after a revocation', async () => {
    const { deps } = fixture();
    const gate = deferred<void>();
    const verify = vi
      .spyOn(utsLocalCredentials, 'requestUtsLocalCredential')
      .mockImplementation(async () => {
        await gate.promise;
        return {
          status: 'ok',
          body: {
            provider: FENCE.provider,
            logicalSandboxId: FENCE.logicalSandboxId,
            allocationRef: FENCE.allocationRef,
            userId: 'user-1',
            targetId: SESSION_ID,
            host: HOST,
            port: PORT,
            expiresAt: Math.floor(Date.now() / 1000) + 60,
          },
        };
      });
    const selected = { ...env, ENVIRONMENT: 'production' };
    const request = () =>
      new Request(`https://${HOST}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=kilo_pvs_${'a'.repeat(43)}` },
      });
    try {
      const first = handlePreviewRequest(request(), selected, deps);
      const second = handlePreviewRequest(request(), selected, deps);
      await Promise.resolve();
      gate.resolve();
      const responses = await Promise.all([first, second]);
      expect(responses.map(response => response.status)).toEqual([200, 200]);
      expect(verify).toHaveBeenCalledTimes(1);

      const websocket = await handlePreviewRequest(
        new Request(`https://${HOST}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=kilo_pvs_${'a'.repeat(43)}`,
            Origin: `https://${HOST}`,
            Upgrade: 'websocket',
          },
        }),
        selected,
        deps
      );
      expect(websocket.status).toBe(200);
      expect(verify).toHaveBeenCalledTimes(2);

      verify.mockResolvedValue({ status: 'denied', error: null, description: null });
      const revoked = await handlePreviewRequest(request(), selected, deps);
      expect(revoked.status).toBe(401);
      expect(verify).toHaveBeenCalledTimes(3);
    } finally {
      verify.mockRestore();
    }
  });

  it('preserves a newer lookup sequence token when an older concurrent lookup finishes first', async () => {
    const { deps, validateAccess, resolvePreviewTarget, fetchUpstream } = fixture();
    const newTarget: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: { ...FENCE, allocationRef: 'allocation-ref-2' },
    };
    const oldStarted = deferred<void>();
    const newStarted = deferred<void>();
    const oldGate = deferred<void>();
    const newGate = deferred<void>();
    resolvePreviewTarget
      .mockImplementationOnce(async () => {
        oldStarted.resolve();
        await oldGate.promise;
        return CONTAINERS_TARGET;
      })
      .mockImplementationOnce(async () => {
        newStarted.resolve();
        await newGate.promise;
        return newTarget;
      });
    try {
      const oldRequest = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      await oldStarted.promise;
      const newToken = sessionToken({ allocationRef: 'allocation-ref-2' });
      const newRequest = handlePreviewRequest(proxyRequest(newToken), env, deps);
      await newStarted.promise;

      oldGate.resolve();
      expect((await oldRequest).status).toBe(200);

      newGate.resolve();
      expect((await newRequest).status).toBe(200);

      const cachedResponse = await handlePreviewRequest(proxyRequest(newToken), env, deps);
      expect(cachedResponse.status).toBe(200);
      expect(validateAccess).toHaveBeenCalledTimes(2);
      expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
      expect(coordinatesOf(fetchUpstream, 2)).toEqual(newTarget.coordinates);
    } finally {
      oldGate.resolve();
      newGate.resolve();
    }
  });

  it('does not let an older concurrent lookup overwrite a newer cached target', async () => {
    const { deps, validateAccess, resolvePreviewTarget, fetchUpstream } = fixture();
    const newTarget: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: { ...FENCE, allocationRef: 'allocation-ref-2' },
    };
    const started = deferred<void>();
    const gate = deferred<void>();
    resolvePreviewTarget
      .mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return CONTAINERS_TARGET;
      })
      .mockResolvedValueOnce(newTarget);
    const oldRequest = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    await started.promise;
    const newToken = sessionToken({ allocationRef: 'allocation-ref-2' });
    const newResponse = await handlePreviewRequest(
      new Request(`${ORIGIN}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${newToken}` },
      }),
      env,
      deps
    );
    expect(newResponse.status).toBe(200);
    gate.resolve();
    expect((await oldRequest).status).toBe(200);

    const cachedResponse = await handlePreviewRequest(
      new Request(`${ORIGIN}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${newToken}` },
      }),
      env,
      deps
    );
    expect(cachedResponse.status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(2);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
    expect(coordinatesOf(fetchUpstream, 2)).toEqual(newTarget.coordinates);
  });

  it('does not join a stale in-flight lookup after invalidation', async () => {
    const { deps, validateAccess } = fixture();
    const gate = deferred<void>();
    const started = deferred<void>();
    validateAccess.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
    });
    const first = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    await started.promise;
    invalidatePreviewProxyLookup(SESSION_ID, deps);
    const second = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    gate.resolve();
    const responses = await Promise.all([first, second]);
    expect(responses.map(response => response.status)).toEqual([200, 200]);
    expect(validateAccess).toHaveBeenCalledTimes(2);
  });

  it('prevents an invalidated in-flight lookup from repopulating the cache', async () => {
    const { deps, resolvePreviewTarget } = fixture();
    const gate = deferred<void>();
    const started = deferred<void>();
    resolvePreviewTarget.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return CONTAINERS_TARGET;
    });
    const first = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    await started.promise;
    invalidatePreviewProxyLookup(SESSION_ID, deps);
    gate.resolve();
    expect((await first).status).toBe(200);

    resolvePreviewTarget.mockResolvedValue(CONTAINERS_TARGET);
    const second = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
    expect(second.status).toBe(200);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
  });

  it('blocks an older cacheable lookup from repopulating the cache after a newer concurrent denial', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const started = deferred<void>();
    const gate = deferred<void>();
    let deny = false;
    validateAccess.mockImplementation(async () => {
      if (deny) throw new TRPCError({ code: 'FORBIDDEN', message: 'denied' });
    });
    resolvePreviewTarget.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return CONTAINERS_TARGET;
    });
    try {
      const older = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      await started.promise;
      deny = true;
      const denied = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      expect(denied.status).toBe(403);
      gate.resolve();
      expect((await older).status).toBe(200);

      // Stale write-back must not hide the denial from a later request.
      const fresh = await handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      expect(fresh.status).toBe(403);
      expect(validateAccess).toHaveBeenCalledTimes(3);
      expect(resolvePreviewTarget).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve();
    }
  });

  it('blocks an older cacheable lookup from repopulating the cache after a newer concurrent WebSocket lookup', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const token = sessionToken();
    const started = deferred<void>();
    const gate = deferred<void>();
    resolvePreviewTarget.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return CONTAINERS_TARGET;
    });
    try {
      const older = handlePreviewRequest(proxyRequest(token), env, deps);
      await started.promise;
      const websocket = await handlePreviewRequest(
        new Request(`${ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token}`,
            Origin: ORIGIN,
            Upgrade: 'websocket',
          },
        }),
        env,
        deps
      );
      expect(websocket.status).toBe(200);
      gate.resolve();
      expect((await older).status).toBe(200);

      // The cache-bypass lookup invalidated the older lookup's sequence, so a
      // later cacheable request must resolve live instead of reusing stale data.
      const fresh = await handlePreviewRequest(proxyRequest(token), env, deps);
      expect(fresh.status).toBe(200);
      expect(validateAccess).toHaveBeenCalledTimes(3);
      expect(resolvePreviewTarget).toHaveBeenCalledTimes(3);
    } finally {
      gate.resolve();
    }
  });

  it('does not invalidate cached lookups for unauthenticated entry requests', async () => {
    const { deps, validateAccess } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    const rejected = await handlePreviewRequest(
      new Request(`${ORIGIN}${PREVIEW_ENTER_PATH}`, { method: 'HEAD' }),
      env,
      deps
    );
    expect(rejected.status).toBe(405);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(1);
  });

  it('runs access and target checks together and prefers access errors', async () => {
    const { deps, fetchUpstream } = fixture();
    let accessStarted!: () => void;
    let targetStarted!: () => void;
    const accessReady = new Promise<void>(resolve => {
      accessStarted = resolve;
    });
    const targetReady = new Promise<void>(resolve => {
      targetStarted = resolve;
    });
    deps.validateAccess = vi.fn(async () => {
      accessStarted();
      await targetReady;
      throw new TRPCError({ code: 'FORBIDDEN', message: 'denied' });
    });
    const resolvePreviewTarget = vi.fn(async () => {
      targetStarted();
      await accessReady;
      throw new Error('target down');
    });
    deps.getSessionStub = vi.fn(() => ({ resolvePreviewTarget }));
    const response = await Promise.race([
      handlePreviewRequest(proxyRequest(sessionToken()), env, deps),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('access and target resolution were serialized')), 500)
      ),
    ]);
    expect(response.status).toBe(403);
    expect(fetchUpstream).not.toHaveBeenCalled();
  });

  it('awaits in-flight lookups on credential failure and never caches them', async () => {
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(false);
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const token = sessionToken({ credential });
    const started = deferred<void>();
    const gate = deferred<void>();
    resolvePreviewTarget.mockImplementationOnce(async () => {
      started.resolve();
      await gate.promise;
      return CONTAINERS_TARGET;
    });
    try {
      proof.mockRejectedValueOnce(new Error('auth down'));
      const first = handlePreviewRequest(proxyRequest(token), env, deps);
      await started.promise;
      let settled = false;
      void first.then(() => {
        settled = true;
      });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      gate.resolve();
      expect((await first).status).toBe(503);

      proof.mockResolvedValue(true);
      const second = await handlePreviewRequest(proxyRequest(token), env, deps);
      expect(second.status).toBe(200);
      expect(validateAccess).toHaveBeenCalledTimes(2);
      expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
    } finally {
      proof.mockRestore();
    }
  });

  it('revalidates credentials concurrently and prefers credential denial over access errors', async () => {
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential');
    const { deps, fetchUpstream } = fixture();
    let accessStarted!: () => void;
    let credentialStarted!: () => void;
    const accessReady = new Promise<void>(resolve => {
      accessStarted = resolve;
    });
    const credentialReady = new Promise<void>(resolve => {
      credentialStarted = resolve;
    });
    proof.mockImplementation(async () => {
      credentialStarted();
      await accessReady;
      return false;
    });
    deps.validateAccess = vi.fn(async () => {
      accessStarted();
      await credentialReady;
      throw new TRPCError({ code: 'FORBIDDEN', message: 'denied' });
    });
    try {
      const response = await Promise.race([
        handlePreviewRequest(proxyRequest(sessionToken({ credential })), env, deps),
        new Promise<never>((_, reject) =>
          setTimeout(
            () => reject(new Error('credential revalidation and lookup were serialized')),
            500
          )
        ),
      ]);
      expect(response.status).toBe(401);
      expect(fetchUpstream).not.toHaveBeenCalled();
    } finally {
      proof.mockRestore();
    }
  });

  it('bounds per-target invalidation epochs at exact capacity and only resets on overflow', async () => {
    const { deps, validateAccess } = fixture();
    try {
      // Start from a clean global epoch map so the capacity boundary is exact.
      invalidatePreviewProxyLookup();
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(1);
      for (let i = 0; i < PREVIEW_PROXY_LOOKUP_MAX_ENTRIES; i += 1) {
        invalidatePreviewProxyLookup(`global_boundary_target_${i}`);
      }
      // Exactly the maximum number of distinct targets must not overflow.
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(1);
      // Re-invalidating an already tracked target at capacity must not overflow.
      invalidatePreviewProxyLookup('global_boundary_target_0');
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(1);
      // One additional distinct target overflows and invalidates the cache.
      invalidatePreviewProxyLookup('global_boundary_target_overflow');
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(2);
    } finally {
      invalidatePreviewProxyLookup();
    }
  });

  it('bounds per-state invalidation epochs at exact capacity and only resets on overflow', async () => {
    const { deps, validateAccess } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(1);
    for (let i = 0; i < PREVIEW_PROXY_LOOKUP_MAX_ENTRIES; i += 1) {
      invalidatePreviewProxyLookup(`state_boundary_target_${i}`, deps);
    }
    // Exactly the maximum number of distinct targets must not overflow.
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(1);
    // Re-invalidating an already tracked target at capacity must not overflow.
    invalidatePreviewProxyLookup('state_boundary_target_0', deps);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(1);
    // One additional distinct target overflows and invalidates the cache.
    invalidatePreviewProxyLookup('state_boundary_target_overflow', deps);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(2);
  });

  it('bounds per-target invalidation epochs and keeps invalidation effective after overflow', async () => {
    const { deps, validateAccess } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(1);
    for (let i = 0; i < PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 1; i += 1) {
      invalidatePreviewProxyLookup(`overflow_target_${i}`);
    }
    // Overflowing the epoch map resets it under a new global epoch, so the
    // previously cached lookup must not be reused.
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(2);
    invalidatePreviewProxyLookup(SESSION_ID);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(3);
  });

  it('bounds per-state invalidation epochs and keeps state invalidation effective after overflow', async () => {
    const { deps, validateAccess } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(1);
    for (let i = 0; i < PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 1; i += 1) {
      invalidatePreviewProxyLookup(`state_overflow_target_${i}`, deps);
    }
    // Overflowing the per-state epoch map resets it under a new state epoch,
    // so the previously cached lookup must not be reused.
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(2);
    invalidatePreviewProxyLookup(undefined, deps);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(3);
  });

  it.each(['state epoch overflow', 'deps-wide invalidation'] as const)(
    'blocks an in-flight lookup from repopulating the cache after %s',
    async mode => {
      const { deps, validateAccess, resolvePreviewTarget } = fixture();
      const started = deferred<void>();
      const gate = deferred<void>();
      resolvePreviewTarget.mockImplementationOnce(async () => {
        started.resolve();
        await gate.promise;
        return CONTAINERS_TARGET;
      });
      const first = handlePreviewRequest(proxyRequest(sessionToken()), env, deps);
      await started.promise;
      if (mode === 'state epoch overflow') {
        for (let i = 0; i < PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 1; i += 1) {
          invalidatePreviewProxyLookup(`state_inflight_overflow_target_${i}`, deps);
        }
      } else {
        invalidatePreviewProxyLookup(undefined, deps);
      }
      gate.resolve();
      expect((await first).status).toBe(200);
      expect(validateAccess).toHaveBeenCalledTimes(1);

      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(2);
      expect(resolvePreviewTarget).toHaveBeenCalledTimes(2);
    }
  );

  it('invalidates only the requested target when deps are omitted', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const hex2 = '33333333333343338333333333333333';
    const session2 = 'workspace_33333333-3333-4333-8333-333333333333';
    const token2 = sessionToken({ cloudAgentSessionId: session2 });
    const request2 = () =>
      new Request(`https://p${PORT}-${hex2}.${SUFFIX}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token2}` },
      });
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect((await handlePreviewRequest(request2(), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(2);

    invalidatePreviewProxyLookup(SESSION_ID);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect((await handlePreviewRequest(request2(), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(3);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(3);
  });

  it('expires cached lookups after the lookup TTL', async () => {
    const start = Date.now();
    const now = vi.spyOn(Date, 'now').mockReturnValue(start);
    try {
      const { deps, validateAccess } = fixture();
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      now.mockReturnValue(start + PREVIEW_PROXY_LOOKUP_TTL_MS - 1);
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(1);
      now.mockReturnValue(start + PREVIEW_PROXY_LOOKUP_TTL_MS);
      expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(
        200
      );
      expect(validateAccess).toHaveBeenCalledTimes(2);
    } finally {
      now.mockRestore();
    }
  });

  it('bounds the lookup cache with LRU eviction', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    const request = (index: number) => {
      const hex = `${index.toString(16).padStart(8, '0')}000040008000${index
        .toString(16)
        .padStart(12, '0')}`;
      const sessionId = `workspace_${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(
        12,
        16
      )}-${hex.slice(16, 20)}-${hex.slice(20)}`;
      const token = sessionToken({ cloudAgentSessionId: sessionId });
      return new Request(`https://p${PORT}-${hex}.${SUFFIX}/page`, {
        headers: { Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token}` },
      });
    };
    for (let i = 1; i <= PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 1; i += 1) {
      expect((await handlePreviewRequest(request(i), env, deps)).status).toBe(200);
    }
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 1);

    expect((await handlePreviewRequest(request(1), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 2);

    expect(
      (await handlePreviewRequest(request(PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 1), env, deps)).status
    ).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(PREVIEW_PROXY_LOOKUP_MAX_ENTRIES + 2);
  });

  it('invalidates cached lookups after a successful entry', async () => {
    const { deps, validateAccess, resolvePreviewTarget } = fixture();
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect((await handlePreviewRequest(entryRequest(entryTicket()), env, deps)).status).toBe(303);
    expect((await handlePreviewRequest(proxyRequest(sessionToken()), env, deps)).status).toBe(200);
    expect(validateAccess).toHaveBeenCalledTimes(3);
    expect(resolvePreviewTarget).toHaveBeenCalledTimes(3);
  });
});

describe('upgraded preview WebSocket revalidation', () => {
  const utsOrigin = `https://${HOST}`;
  const utsEnv = { ...env, ENVIRONMENT: 'development' };
  const utsCookie = `${PREVIEW_HOST_COOKIE_NAME}=kilo_pvs_${'a'.repeat(43)}`;

  function utsUpgradeRequest(): Request {
    return new Request(`${utsOrigin}/ws`, {
      headers: {
        Cookie: utsCookie,
        Origin: utsOrigin,
        Upgrade: 'websocket',
        Connection: 'Upgrade',
      },
    });
  }

  function utsBody(overrides: Record<string, unknown> = {}) {
    return {
      provider: FENCE.provider,
      logicalSandboxId: FENCE.logicalSandboxId,
      allocationRef: FENCE.allocationRef,
      userId: 'user-1',
      targetId: SESSION_ID,
      host: HOST,
      port: PORT,
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
      ...overrides,
    };
  }

  it('revalidates an upgraded UTS socket while idle and closes both on org denial', async () => {
    vi.useFakeTimers();
    const pairs = stubPreviewUpgradeRuntime();
    const { deps, fetchUpstream } = fixture();
    const upstreamSocket = new FakePreviewSocket();
    const verify = vi
      .spyOn(utsLocalCredentials, 'requestUtsLocalCredential')
      .mockResolvedValueOnce({ status: 'ok', body: utsBody() })
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null });
    try {
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      const response = await handlePreviewRequest(utsUpgradeRequest(), utsEnv, deps);
      expect(response.status).toBe(101);
      expect(pairs).toHaveLength(1);
      expect(upstreamRequestOf(fetchUpstream).headers.get('cookie')).toBeNull();

      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(pairs[0]?.server.closes).toEqual([expect.objectContaining({ code: 1008 })]);
      expect(upstreamSocket.closes).toEqual(pairs[0]?.server.closes);
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      verify.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('errors an active HTTP preview stream when its UTS session is revoked', async () => {
    vi.useFakeTimers();
    const { deps, fetchUpstream } = fixture();
    const verify = vi
      .spyOn(utsLocalCredentials, 'requestUtsLocalCredential')
      .mockResolvedValueOnce({ status: 'ok', body: utsBody() })
      .mockResolvedValueOnce({ status: 'denied', error: null, description: null });
    try {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('first'));
        },
      });
      fetchUpstream.mockResolvedValueOnce(
        new Response(body, { status: 200, headers: { 'Content-Type': 'text/event-stream' } })
      );
      const response = await handlePreviewRequest(
        new Request(`${utsOrigin}/events`, { headers: { Cookie: utsCookie } }),
        utsEnv,
        deps
      );
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe('first');
      expect(verify).toHaveBeenCalledTimes(1);

      const next = reader.read();
      const rejection = expect(next).rejects.toThrow('Preview session revoked');
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      await rejection;
      expect(verify).toHaveBeenCalledTimes(2);
    } finally {
      verify.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('closes an upgraded UTS socket with 1008 when the live target binding changes', async () => {
    vi.useFakeTimers();
    const pairs = stubPreviewUpgradeRuntime();
    const { deps, fetchUpstream } = fixture();
    const upstreamSocket = new FakePreviewSocket();
    const verify = vi
      .spyOn(utsLocalCredentials, 'requestUtsLocalCredential')
      .mockResolvedValueOnce({ status: 'ok', body: utsBody() })
      .mockResolvedValueOnce({
        status: 'ok',
        body: utsBody({ allocationRef: 'other-allocation' }),
      });
    try {
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      await handlePreviewRequest(utsUpgradeRequest(), utsEnv, deps);
      expect(pairs).toHaveLength(1);
      vi.setSystemTime(Date.now() + UTS_SOCKET_RECHECK_INTERVAL_MS);
      pairs[0]?.server.emit('message', { data: 'must not relay' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstreamSocket.sent).toEqual([]);
      expect(pairs[0]?.server.closes).toEqual([expect.objectContaining({ code: 1008 })]);
      expect(upstreamSocket.closes).toEqual(pairs[0]?.server.closes);
    } finally {
      verify.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('closes an upgraded UTS socket with 1013 before relaying when verification is unavailable', async () => {
    vi.useFakeTimers();
    const pairs = stubPreviewUpgradeRuntime();
    const { deps, fetchUpstream } = fixture();
    const upstreamSocket = new FakePreviewSocket();
    const verify = vi
      .spyOn(utsLocalCredentials, 'requestUtsLocalCredential')
      .mockResolvedValueOnce({ status: 'ok', body: utsBody() })
      .mockResolvedValueOnce({ status: 'unavailable' });
    try {
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      await handlePreviewRequest(utsUpgradeRequest(), utsEnv, deps);
      expect(pairs).toHaveLength(1);
      vi.setSystemTime(Date.now() + UTS_SOCKET_RECHECK_INTERVAL_MS);
      pairs[0]?.server.emit('message', { data: 'must not relay' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstreamSocket.sent).toEqual([]);
      expect(pairs[0]?.server.closes).toEqual([expect.objectContaining({ code: 1013 })]);
    } finally {
      verify.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('closes an upgraded V1 PAT socket before relaying when mandatory org SSO is denied', async () => {
    vi.useFakeTimers();
    const pairs = stubPreviewUpgradeRuntime();
    const generation = 'allocation-1';
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const target: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: FENCE,
      allocationGeneration: generation,
    };
    const { deps, fetchUpstream } = fixture({ workspaceTarget: target });
    const upstreamSocket = new FakePreviewSocket();
    const proof = vi
      .spyOn(sandboxAuth, 'revalidatePreviewCredential')
      .mockResolvedValueOnce(true)
      .mockRejectedValueOnce(new V1Failure(403, 'sso_required', 'SSO required'));
    try {
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      const response = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${workspaceToken({
              allocationGeneration: generation,
              credential,
              organizationId: 'org-1',
            })}`,
            Origin: WORKTREE_ORIGIN,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      expect(response.status).toBe(101);
      expect(pairs).toHaveLength(1);
      vi.setSystemTime(Date.now() + UTS_SOCKET_RECHECK_INTERVAL_MS);
      pairs[0]?.server.emit('message', { data: 'must not relay' });
      await vi.advanceTimersByTimeAsync(0);
      expect(upstreamSocket.sent).toEqual([]);
      expect(pairs[0]?.server.closes).toEqual([expect.objectContaining({ code: 1008 })]);
      expect(upstreamSocket.closes).toEqual(pairs[0]?.server.closes);
      expect(proof).toHaveBeenCalledTimes(2);
    } finally {
      proof.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('does not share credential revalidation between a socket recheck and an overlapping HTTP request', async () => {
    vi.useFakeTimers();
    const pairs = stubPreviewUpgradeRuntime();
    const generation = 'allocation-1';
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const target: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: FENCE,
      allocationGeneration: generation,
    };
    const { deps, fetchUpstream, resolveWorkspaceTarget } = fixture({ workspaceTarget: target });
    const upstreamSocket = new FakePreviewSocket();
    let resolveSecond!: (valid: boolean) => void;
    let calls = 0;
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockImplementation(() => {
      calls += 1;
      if (calls === 2) {
        return new Promise<boolean>(resolve => {
          resolveSecond = resolve;
        });
      }
      return Promise.resolve(true);
    });
    const token = workspaceToken({ allocationGeneration: generation, credential });
    try {
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      const upgrade = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token}`,
            Origin: WORKTREE_ORIGIN,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      expect(upgrade.status).toBe(101);
      expect(pairs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(proof).toHaveBeenCalledTimes(2);

      const http = handlePreviewRequest(workspaceProxyRequest(token), env, deps);
      await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(3));
      expect(resolveWorkspaceTarget).toHaveBeenCalledTimes(2);
      expect((await http).status).toBe(200);
      expect(proof).toHaveBeenCalledTimes(3);
      resolveSecond(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(proof).toHaveBeenCalledTimes(3);
    } finally {
      resolveSecond?.(true);
      proof.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('rechecks a legacy organization-scoped socket and closes when access is revoked', async () => {
    vi.useFakeTimers();
    const pairs = stubPreviewUpgradeRuntime();
    const { deps, fetchUpstream, resolveWorkspaceTarget } = fixture();
    const upstreamSocket = new FakePreviewSocket();
    resolveWorkspaceTarget
      .mockResolvedValueOnce(CONTAINERS_TARGET)
      .mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN', message: 'Workspace denied' }));
    try {
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      const response = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${workspaceToken({ organizationId: 'org-1' })}`,
            Origin: WORKTREE_ORIGIN,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      expect(response.status).toBe(101);
      expect(pairs).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(UTS_SOCKET_RECHECK_INTERVAL_MS);
      expect(pairs[0]?.server.closes).toEqual([expect.objectContaining({ code: 1008 })]);
      expect(upstreamSocket.closes).toEqual(pairs[0]?.server.closes);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('preserves upgraded status, protocol, sanitized headers, and forwards access_token kid and org markers', async () => {
    vi.useFakeTimers();
    const organizationId = '33333333-3333-4333-8333-33333333333a';
    const generation = 'allocation-1';
    const nowSeconds = Math.floor(Date.now() / 1000);
    const credential = {
      kind: 'access_token' as const,
      sid: '22222222-2222-4222-8222-222222222222',
      issuedAt: nowSeconds - 10,
      kid: 'kid-1',
      exp: nowSeconds + 300,
    };
    const target: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: FENCE,
      allocationGeneration: generation,
    };
    const pairs = stubPreviewUpgradeRuntime();
    const { deps, fetchUpstream } = fixture({ workspaceTarget: target });
    const upstreamSocket = new FakePreviewSocket();
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(true);
    try {
      fetchUpstream.mockResolvedValueOnce(
        upgradedResponse(upstreamSocket, {
          'Sec-WebSocket-Protocol': 'chat',
          'X-App': '1',
          'Set-Cookie': `${PREVIEW_COOKIE_NAME}=leak`,
        })
      );
      const response = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${workspaceToken({
              organizationId,
              allocationGeneration: generation,
              credential,
            })}`,
            Origin: WORKTREE_ORIGIN,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      expect(response.status).toBe(101);
      expect(response.headers.get('sec-websocket-protocol')).toBe('chat');
      expect(response.headers.get('x-app')).toBe('1');
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(response.headers.get('x-frame-options')).toBe('DENY');
      expect(pairs).toHaveLength(1);
      const upstream = upstreamRequestOf(fetchUpstream);
      expect(upstream.headers.get('x-kilo-preview-parent-sub')).toBe('user-1');
      expect(upstream.headers.get('x-kilo-preview-parent-sid')).toBe(credential.sid);
      expect(upstream.headers.get('x-kilo-preview-parent-issued-at')).toBe(
        String(credential.issuedAt)
      );
      expect(upstream.headers.get('x-kilo-preview-parent-kid')).toBe('kid-1');
      expect(upstream.headers.get('x-kilo-preview-parent-org')).toBe(organizationId);
      expect(upstream.headers.get('cookie')).toBeNull();
    } finally {
      proof.mockRestore();
      vi.unstubAllGlobals();
      vi.useRealTimers();
    }
  });

  it('revalidates proxied HTTP subresources non-fresh and WebSocket upgrades fresh', async () => {
    const generation = 'allocation-1';
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-fresh-1',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const target: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: FENCE,
      allocationGeneration: generation,
    };
    const pairs = stubPreviewUpgradeRuntime();
    const { deps, fetchUpstream } = fixture({ workspaceTarget: target });
    const upstreamSocket = new FakePreviewSocket();
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockResolvedValue(true);
    try {
      const token = workspaceToken({ allocationGeneration: generation, credential });
      expect((await handlePreviewRequest(workspaceProxyRequest(token), env, deps)).status).toBe(
        200
      );
      expect(proof).toHaveBeenLastCalledWith(
        env,
        { userId: 'user-1', orgId: null },
        credential,
        undefined,
        { fresh: false }
      );
      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      const upgrade = await handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token}`,
            Origin: WORKTREE_ORIGIN,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      expect(upgrade.status).toBe(101);
      expect(pairs).toHaveLength(1);
      expect(proof).toHaveBeenLastCalledWith(
        env,
        { userId: 'user-1', orgId: null },
        credential,
        undefined
      );
    } finally {
      proof.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('does not share an in-flight non-fresh HTTP revalidation with a fresh WebSocket upgrade', async () => {
    const pairs = stubPreviewUpgradeRuntime();
    const generation = 'allocation-1';
    const credential = {
      kind: 'pat' as const,
      patId: 'pat-fresh-isolation',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const target: ResolvedPreviewTarget = {
      status: 'ok',
      coordinates: FENCE,
      allocationGeneration: generation,
    };
    const { deps, fetchUpstream } = fixture({ workspaceTarget: target });
    const upstreamSocket = new FakePreviewSocket();
    const first = deferred<boolean>();
    const second = deferred<boolean>();
    let calls = 0;
    const proof = vi.spyOn(sandboxAuth, 'revalidatePreviewCredential').mockImplementation(() => {
      calls += 1;
      return calls === 1 ? first.promise : second.promise;
    });
    const token = workspaceToken({ allocationGeneration: generation, credential });
    try {
      const http = handlePreviewRequest(workspaceProxyRequest(token), env, deps);
      await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(1));
      expect(proof.mock.calls[0]?.[4]).toEqual({ fresh: false });

      fetchUpstream.mockResolvedValueOnce(upgradedResponse(upstreamSocket));
      const upgrade = handlePreviewRequest(
        new Request(`${WORKTREE_ORIGIN}/ws`, {
          headers: {
            Cookie: `${PREVIEW_HOST_COOKIE_NAME}=${token}`,
            Origin: WORKTREE_ORIGIN,
            Upgrade: 'websocket',
            Connection: 'Upgrade',
          },
        }),
        env,
        deps
      );
      await vi.waitFor(() => expect(proof).toHaveBeenCalledTimes(2));
      expect(proof.mock.calls[1]).toHaveLength(4);

      second.resolve(true);
      expect((await upgrade).status).toBe(101);
      expect(pairs).toHaveLength(1);
      first.resolve(true);
      expect((await http).status).toBe(200);
    } finally {
      proof.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
