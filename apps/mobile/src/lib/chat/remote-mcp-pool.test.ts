/* eslint-disable max-lines -- one suite keeps the in-memory MCP server, bridge protocol and real session pool together. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  clearRemoteMcpSessions,
  invalidateRemoteMcpSessions,
  type RemoteMcpApp,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { place, server } from './remote-mcp.test-helpers';
import { type StoredRemoteMcpServer } from './remote-mcp-store';

/**
 * The real SDK connection pool over an in-memory MCP protocol responder.
 *
 * The stored list, auth epoch and OAuth provider are faked so one server can be
 * discovered, read and driven without a device or a socket, while every
 * discovery, resource read and bridge call still runs through the real remote
 * MCP client and its session pool. Initialized sessions are counted at the
 * protocol boundary, so a fresh connection is a visible extra `initialize`
 * rather than a timing difference.
 */

const world = vi.hoisted(() => ({
  servers: [] as StoredRemoteMcpServer[],
  epoch: 0,
  signOutActive: false,
  oauthToken: 'oauth-token-1',
  listeners: [] as (() => void)[],
  mutationListeners: [] as (() => void)[],
}));

vi.mock('./remote-mcp-store', () => ({
  listRemoteMcpServers: () => world.servers,
  subscribeRemoteMcpServers: (listener: () => void) => {
    world.listeners.push(listener);
    return () => {
      world.listeners = world.listeners.filter(current => current !== listener);
    };
  },
  subscribeRemoteMcpServerMutations: (listener: () => void) => {
    world.mutationListeners.push(listener);
    return () => {
      world.mutationListeners = world.mutationListeners.filter(current => current !== listener);
    };
  },
  getRemoteMcpServersHasLoaded: () => true,
  whenRemoteMcpServersLoaded: () => Promise.resolve(undefined),
}));

vi.mock('@/lib/auth/auth-epoch', () => ({ currentAuthEpoch: () => world.epoch }));
vi.mock('@/lib/auth/sign-out-state', () => ({ isSignOutActive: () => world.signOutActive }));
vi.mock('@/lib/hooks/use-offline-banner-state', () => ({
  getCommittedConnectivityStatus: () => 'online',
  connectionRefusesWrites: () => false,
}));

vi.mock('./remote-mcp-oauth-provider', () => ({
  remoteMcpOAuthProvider: () => ({
    redirectUrl: 'kiloapp:///remote-mcp',
    clientMetadata: {
      client_name: 'Kilo test',
      redirect_uris: ['kiloapp:///remote-mcp'],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    clientInformation: () => Promise.resolve({ client_id: 'client-1' }),
    saveClientInformation: () => Promise.resolve(undefined),
    tokens: () => Promise.resolve({ access_token: world.oauthToken, token_type: 'Bearer' }),
    saveTokens: () => Promise.resolve(undefined),
    saveCodeVerifier: () => Promise.resolve(undefined),
    codeVerifier: () => Promise.resolve(''),
    invalidateCredentials: () => Promise.resolve(undefined),
    redirectToAuthorization: () => Promise.resolve(undefined),
  }),
}));

// Loaded after the mocks above so the module's store subscription reads the
// in-memory list.
const { ensureRemoteMcp, forgetRemoteMcp, openRemoteMcpApp, readRemoteMcpView } =
  await import('./remote-mcp');
const { forgetViewDocumentsFor } = await import('./remote-mcp-views');
const { remoteServerView } = await import('./remote-mcp-surface');

type Wire = {
  readonly jsonrpc: '2.0';
  readonly id?: number;
  readonly method?: string;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string };
};

const isWire = (held: unknown): held is Wire =>
  typeof held === 'object' && held !== null && 'jsonrpc' in held;

/** One connected view-side end of the app bridge. */
type Bridge = {
  call(name: string): Promise<Wire>;
};

/** Connects a view's bridge and completes its protocol handshake. */
async function connectBridge(app: RemoteMcpApp): Promise<Bridge> {
  const waiting = new Map<number, (message: Wire) => void>();
  const transport = {
    send: (message: string) => {
      const held: unknown = JSON.parse(message);
      if (!isWire(held) || held.id === undefined || held.method !== undefined) {
        return;
      }
      const resolve = waiting.get(held.id);
      if (resolve !== undefined) {
        waiting.delete(held.id);
        resolve(held);
      }
    },
  };
  await app.connect(transport);
  let nextId = 0;
  const request = (method: string, params?: unknown): Promise<Wire> => {
    nextId += 1;
    const id = nextId;
    const answered = Promise.withResolvers<Wire>();
    waiting.set(id, answered.resolve);
    app.receive(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    return answered.promise;
  };
  await request('ui/initialize', {
    appInfo: { name: 'The view', version: '1.0.0' },
    appCapabilities: {},
    protocolVersion: '2025-06-18',
  });
  app.receive(
    JSON.stringify({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} })
  );
  return { call: name => request('tools/call', { name, arguments: {} }) };
}

type Responder = {
  readonly fetch: typeof globalThis.fetch;
  readonly methods: string[];
  readonly authorizations: (string | undefined)[];
  count(method: string): number;
  failNextCall(): void;
};

/**
 * An in-memory MCP server speaking the streamable transport's JSON half. It
 * counts every `initialize`, records each method and the authorization header
 * the request carried, and answers the chart tool, its resource and its call.
 */
function createResponder(): Responder {
  const methods: string[] = [];
  const authorizations: (string | undefined)[] = [];
  let sessions = 0;
  let failCall = false;

  const jsonResponse = (body: unknown, headers: Record<string, string> = {}): Response =>
    Response.json(body, {
      status: 200,
      headers: { 'content-type': 'application/json', ...headers },
    });

  const fetch: typeof globalThis.fetch = async (input, init) => {
    let url = '';
    if (typeof input === 'string') {
      url = input;
    } else if (input instanceof URL) {
      url = input.href;
    } else {
      url = input.url;
    }
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    if (method === 'DELETE') {
      return new Response(null, { status: 200 });
    }
    if (method !== 'POST') {
      return new Response(null, { status: 405 });
    }
    const headers = new Headers(init?.headers ?? undefined);
    if (input instanceof Request) {
      for (const [key, value] of input.headers.entries()) {
        if (!headers.has(key)) {
          headers.set(key, value);
        }
      }
    }
    authorizations.push(headers.get('authorization') ?? undefined);
    let text = '';
    if (typeof init?.body === 'string') {
      text = init.body;
    } else if (input instanceof Request) {
      text = await input.clone().text();
    }
    const parsed: unknown = JSON.parse(text);
    const message = (Array.isArray(parsed) ? parsed[0] : parsed) as Wire;
    const name = message.method ?? '';
    methods.push(name);
    const params = message.params as { readonly uri?: unknown } | undefined;
    if (name === 'initialize') {
      sessions += 1;
      return jsonResponse(
        {
          jsonrpc: '2.0',
          id: message.id,
          result: {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {}, resources: {} },
            serverInfo: { name: 'memory-server', version: '1.0.0' },
          },
        },
        { 'mcp-session-id': `session-${String(sessions)}` }
      );
    }
    if (name === 'notifications/initialized') {
      return new Response(null, { status: 202 });
    }
    if (name === 'tools/list') {
      const serverId = new URL(url).hostname.split('.')[0] ?? 'alpha';
      return jsonResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          tools: [
            {
              name: 'draw-chart',
              description: 'Draws a chart.',
              inputSchema: { type: 'object', properties: {} },
              _meta: { ui: { resourceUri: `ui://${serverId}/chart.html` } },
            },
          ],
        },
      });
    }
    if (name === 'tools/call') {
      if (failCall) {
        failCall = false;
        return new Response(null, { status: 500 });
      }
      return jsonResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text: 'chart drawn' }],
          structuredContent: { points: 3 },
        },
      });
    }
    if (name === 'resources/read') {
      const uri = typeof params?.uri === 'string' ? params.uri : '';
      return jsonResponse({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          contents: [
            {
              uri,
              mimeType: 'text/html;profile=mcp-app',
              text: `<html><head></head><body>chart at ${uri}</body></html>`,
              _meta: { ui: { csp: { connectDomains: [], resourceDomains: [] }, permissions: {} } },
            },
          ],
        },
      });
    }
    return jsonResponse({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32_601, message: `no such method: ${name}` },
    });
  };

  return {
    fetch,
    methods,
    authorizations,
    count: method => methods.filter(entry => entry === method).length,
    failNextCall: () => {
      failCall = true;
    },
  };
}

function emitServers(): void {
  for (const listener of world.listeners) {
    listener();
  }
}

function viewOf(toolName: string) {
  const view = remoteServerView(toolName);
  if (view === undefined) {
    throw new Error(`the tool ${toolName} carries no view`);
  }
  return view;
}

beforeEach(() => {
  world.servers = [];
  world.epoch = 0;
  world.signOutActive = false;
  world.oauthToken = 'oauth-token-1';
  forgetRemoteMcp();
  clearRemoteMcpSessions();
});

afterEach(() => {
  clearRemoteMcpSessions();
  vi.unstubAllGlobals();
});

const authCases = [
  { label: 'open', auth: { type: 'none' } as const, authorization: undefined },
  {
    label: 'bearer',
    auth: { type: 'bearer', token: 'bearer-token-1' } as const,
    authorization: 'Bearer bearer-token-1',
  },
  { label: 'OAuth', auth: { type: 'oauth' } as const, authorization: 'Bearer oauth-token-1' },
];

for (const { label, auth, authorization } of authCases) {
  it(`reuses one initialized session for discovery, views and bridges on ${label} servers`, async () => {
    world.servers = [server({ id: 'alpha', auth })];
    const responder = createResponder();
    vi.stubGlobal('fetch', responder.fetch);

    await ensureRemoteMcp(place);
    const view = viewOf('mcp_alpha_draw-chart');
    const first = await readRemoteMcpView(view);
    expect(first.kind).toBe('ready');
    expect(first.kind === 'ready' ? first.html : '').toContain('chart at ui://alpha/chart.html');
    forgetViewDocumentsFor('alpha');
    const second = await readRemoteMcpView(view);
    expect(second).toEqual(first);

    const app = openRemoteMcpApp(view, {});
    if (app === undefined) {
      throw new Error('the bridge was not opened');
    }
    const bridge = await connectBridge(app);
    const answered = await bridge.call('draw-chart');
    expect(answered.error).toBeUndefined();
    expect(answered.result).toMatchObject({
      content: [{ type: 'text', text: 'chart drawn' }],
      structuredContent: { points: 3 },
    });
    await app.close();

    expect(responder.count('initialize')).toBe(1);
    expect(responder.methods).toEqual([
      'initialize',
      'notifications/initialized',
      'tools/list',
      'resources/read',
      'resources/read',
      'tools/call',
    ]);
    if (authorization === undefined) {
      expect(responder.authorizations.every(header => header === undefined)).toBe(true);
    } else {
      expect(responder.authorizations.every(header => header === authorization)).toBe(true);
    }
  });
}

describe('credential rotation and invalidation', () => {
  it('reads the rotated bearer token and connects again after invalidation', async () => {
    const alpha = server({ id: 'alpha', auth: { type: 'bearer', token: 'token-1' } });
    world.servers = [alpha];
    const responder = createResponder();
    vi.stubGlobal('fetch', responder.fetch);
    await ensureRemoteMcp(place);
    const view = viewOf('mcp_alpha_draw-chart');

    const first = await readRemoteMcpView(view);
    expect(first.kind).toBe('ready');
    expect(responder.count('initialize')).toBe(1);
    expect(responder.authorizations.at(-1)).toBe('Bearer token-1');

    world.servers = [{ ...alpha, auth: { type: 'bearer', token: 'token-2' } }];
    emitServers();
    invalidateRemoteMcpSessions(alpha.url);
    forgetViewDocumentsFor('alpha');
    const second = await readRemoteMcpView(view);
    expect(second.kind).toBe('ready');
    expect(responder.count('initialize')).toBe(2);
    expect(responder.authorizations.at(-1)).toBe('Bearer token-2');

    invalidateRemoteMcpSessions(alpha.url);
    forgetViewDocumentsFor('alpha');
    const third = await readRemoteMcpView(view);
    expect(third.kind).toBe('ready');
    expect(responder.count('initialize')).toBe(3);
  });
});

describe('stale dependency fencing', () => {
  it('fences a bridge opened before a retry without reaching the server', async () => {
    world.servers = [server({ id: 'alpha' })];
    const responder = createResponder();
    vi.stubGlobal('fetch', responder.fetch);
    await ensureRemoteMcp(place);
    const app = openRemoteMcpApp(viewOf('mcp_alpha_draw-chart'), {});
    if (app === undefined) {
      throw new Error('the bridge was not opened');
    }
    const bridge = await connectBridge(app);
    const healthy = await bridge.call('draw-chart');
    expect(healthy.error).toBeUndefined();
    responder.failNextCall();
    const broken = await bridge.call('draw-chart');
    expect(broken.result).toMatchObject({ isError: true });
    const callsBefore = responder.count('tools/call');

    await ensureRemoteMcp(place, { retry: true });
    const fenced = await bridge.call('draw-chart');
    expect(fenced.result).toMatchObject({ isError: true });
    expect(responder.count('tools/call')).toBe(callsBefore);
    await app.close();
  });

  it('fences old view work and releases it on sign-out, removal and a place change', async () => {
    const alpha = server({ id: 'alpha' });
    world.servers = [alpha];
    const responder = createResponder();
    vi.stubGlobal('fetch', responder.fetch);
    await ensureRemoteMcp(place);
    const view = viewOf('mcp_alpha_draw-chart');
    const app = openRemoteMcpApp(view, {});
    if (app === undefined) {
      throw new Error('the bridge was not opened');
    }
    const bridge = await connectBridge(app);
    const healthy = await bridge.call('draw-chart');
    expect(healthy.error).toBeUndefined();
    const callsBefore = responder.count('tools/call');

    world.signOutActive = true;
    const fenced = await bridge.call('draw-chart');
    expect(fenced.result).toMatchObject({ isError: true });
    const signedOut = await readRemoteMcpView(view);
    expect(signedOut.kind).toBe('unavailable');
    expect(responder.count('tools/call')).toBe(callsBefore);
    world.signOutActive = false;
    forgetRemoteMcp();

    await ensureRemoteMcp(place);
    const live = openRemoteMcpApp(viewOf('mcp_alpha_draw-chart'), {});
    if (live === undefined) {
      throw new Error('the bridge was not opened');
    }
    const liveBridge = await connectBridge(live);
    const liveAnswer = await liveBridge.call('draw-chart');
    expect(liveAnswer.error).toBeUndefined();

    await ensureRemoteMcp({ chatScope: 'user-2:personal', org: { kind: 'personal' } });
    const moved = await liveBridge.call('draw-chart');
    expect(moved.result).toMatchObject({ isError: true });
    world.servers = [];
    emitServers();
    const removed = await readRemoteMcpView(view);
    expect(removed.kind).toBe('unavailable');
    expect(openRemoteMcpApp(view, {})).toBeUndefined();
    await app.close();
    await live.close();
  });
});

describe('unrelated server isolation', () => {
  it('keeps another server’s pooled session when one server changes', async () => {
    const alpha = server({ id: 'alpha' });
    const beta = server({ id: 'beta' });
    world.servers = [alpha, beta];
    const responder = createResponder();
    vi.stubGlobal('fetch', responder.fetch);
    await ensureRemoteMcp(place);
    expect(responder.count('initialize')).toBe(2);
    const alphaView = viewOf('mcp_alpha_draw-chart');
    const betaView = viewOf('mcp_beta_draw-chart');
    const alphaRead = await readRemoteMcpView(alphaView);
    expect(alphaRead.kind).toBe('ready');
    const betaRead = await readRemoteMcpView(betaView);
    expect(betaRead.kind).toBe('ready');
    const betaApp = openRemoteMcpApp(betaView, {});
    if (betaApp === undefined) {
      throw new Error('the beta bridge was not opened');
    }
    const betaBridge = await connectBridge(betaApp);
    const betaAnswer = await betaBridge.call('draw-chart');
    expect(betaAnswer.error).toBeUndefined();
    expect(responder.count('initialize')).toBe(2);

    world.servers = [alpha, { ...beta, url: 'https://beta.example/moved' }];
    emitServers();
    const betaCalls = responder.count('tools/call');
    const fenced = await betaBridge.call('draw-chart');
    expect(fenced.result).toMatchObject({ isError: true });
    const betaGone = await readRemoteMcpView(betaView);
    expect(betaGone.kind).toBe('unavailable');

    forgetViewDocumentsFor('alpha');
    const alphaAgain = await readRemoteMcpView(alphaView);
    expect(alphaAgain.kind).toBe('ready');
    const alphaApp = openRemoteMcpApp(alphaView, {});
    if (alphaApp === undefined) {
      throw new Error('the alpha bridge was not opened');
    }
    const alphaBridge = await connectBridge(alphaApp);
    const alphaAnswer = await alphaBridge.call('draw-chart');
    expect(alphaAnswer.error).toBeUndefined();
    expect(responder.count('initialize')).toBe(2);
    expect(responder.count('tools/call')).toBe(betaCalls + 1);
    await alphaApp.close();
    await betaApp.close();
  });
});
