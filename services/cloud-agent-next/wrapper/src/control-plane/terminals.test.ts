import { afterAll, beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import type { Duplex } from 'node:stream';
import type { WrapperPty, WrapperPtySize } from '../kilo-api.js';
import type { Harness } from './harness.js';
import { createKiloHarness } from './kilo-harness.js';
import type { KiloRuntime, KiloRuntimes } from './kilo-runtime.js';
import { createControlPlaneTerminals } from './terminals.js';
import {
  directoryForSession,
  forgetAttachedRoot,
  rememberAttachedRoot,
  resetSessionDirectoryState,
  rootForSession,
} from '../control/session-directories.js';

const session = {
  sessionId: 'workspace_terminal',
  kiloSessionId: 'kilo_terminal',
  directory: '/workspace/terminal',
};
const ptyId = 'pty_1';
const KILO_AUTHORIZATION = 'Basic a2lsbzp0ZXN0';
const ptyCreateEnvs: Array<Record<string, string>> = [];

async function waitFor(assertion: () => boolean): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    if (assertion()) return;
    await new Promise(resolve => setTimeout(resolve, 5));
  }
  throw new Error('condition was not met');
}

function fakeClient(serverUrl: string): Harness {
  const harness = createKiloHarness({
    server: { url: serverUrl, authorization: KILO_AUTHORIZATION },
    directory: session.directory,
  });
  return {
    ...harness,
    terminals: {
      ...harness.terminals,
      createPty: async (input: {
        cwd: string;
        env: Record<string, string>;
      }): Promise<WrapperPty> => {
        ptyCreateEnvs.push(input.env);
        return {
          id: ptyId,
          title: 'Terminal',
          command: '/bin/sh',
          args: [],
          cwd: input.cwd,
          status: 'running',
          pid: 73,
        };
      },
      resizePty: async (
        id: string,
        _size: WrapperPtySize,
        directory?: string
      ): Promise<WrapperPty> => ({
        id,
        title: 'Terminal',
        command: '/bin/sh',
        args: [],
        cwd: directory ?? session.directory,
        status: 'running',
        pid: 73,
      }),
      deletePty: async () => true,
    },
  };
}

function livenessClient(serverUrl: string) {
  const harness = createKiloHarness({
    server: { url: serverUrl, authorization: KILO_AUTHORIZATION },
    directory: session.directory,
  });
  const state: {
    status: 'running' | 'exited' | undefined;
    marked: string[];
    socket?: WebSocket;
  } = { status: 'running', marked: [] };
  const client: Harness = {
    ...harness,
    terminals: {
      ...harness.terminals,
      createPty: async (input: {
        cwd: string;
        env: Record<string, string>;
      }): Promise<WrapperPty> => {
        ptyCreateEnvs.push(input.env);
        state.status = 'running';
        return {
          id: ptyId,
          title: 'Terminal',
          command: '/bin/sh',
          args: [],
          cwd: input.cwd,
          status: 'running',
          pid: 73,
        };
      },
      deletePty: async () => true,
      connectPty: async (id: string, directory: string) => {
        const connection = await harness.terminals.connectPty(id, directory, 'attachment');
        state.socket = connection.socket;
        return connection;
      },
      getPtyStatus: async () => state.status,
      markPtyExited: (id: string) => {
        state.marked.push(id);
        state.status = 'exited';
      },
    },
  };
  return { client, state };
}

function fakeRuntime(
  client: Harness,
  env: Record<string, string> = { TERMINAL: '1' }
): KiloRuntime {
  return {
    nativeRuntimeId: 'rt',
    directory: session.directory,
    env,
    client,
    ensure: async () => client,
    installCredentials: async () => undefined,
    applyPendingCredentials: async () => false,
    restartIdleCatalog: async () => false,
    sessionState: () => undefined,
    hasLiveTreeExecutions: () => undefined,
    liveTreeExecutions: () => undefined,
    refreshActivity: async () => undefined,
    needsCompute: () => false,
    isRetiredClient: () => false,
    phase: () => 'running',
    isSuspected: () => false,
    isRestarting: () => false,
    isUnavailable: () => false,
    serverPort: () => undefined,
    shutdown: async () => undefined,
  };
}

function fakeRuntimes(runtime: KiloRuntime | undefined): KiloRuntimes {
  return {
    async ensure() {
      throw new Error('unused');
    },
    get: () => runtime,
    remove: () => undefined,
    needsCompute: () => false,
    suspected: () => false,
    unavailable: () => false,
    summary: () => ({
      runtimeCount: runtime ? 1 : 0,
      suspectedCount: 0,
      restartingCount: 0,
      unavailableCount: 0,
    }),
    runtimesForDirectory: () => (runtime ? [runtime] : []),
    serverPorts: () => [],
    async retireDirectory() {},
    async shutdown() {},
  };
}

let server: Bun.Server<{ path: string }>;
let serverUrl: string;
const sockets: { reverse?: Bun.ServerWebSocket<{ path: string }> } = {};
/** Messages the fake Cloud side received from the wrapper, in order. */
const reverseMessages: string[] = [];
/** The `Authorization` header of each PTY upgrade that reached the fake Kilo. */
const ptyAuthorizations: Array<string | null> = [];

beforeAll(() => {
  server = Bun.serve<{ path: string }>({
    port: 0,
    fetch(request, instance) {
      const path = new URL(request.url).pathname;
      if (path.startsWith('/pty/')) ptyAuthorizations.push(request.headers.get('Authorization'));
      if (instance.upgrade(request, { data: { path } })) return undefined;
      return new Response('upgrade failed', { status: 400 });
    },
    websocket: {
      open(socket) {
        if (socket.data.path.startsWith('/sandbox-terminal/')) sockets.reverse = socket;
        else if (socket.data.path.endsWith('/greeted/connect')) socket.send('live output');
      },
      message(socket, message) {
        if (socket.data.path.startsWith('/sandbox-terminal/'))
          reverseMessages.push(typeof message === 'string' ? message : message.toString());
      },
      close() {},
    },
  });
  serverUrl = `ws://127.0.0.1:${server.port}`;
});

afterAll(async () => {
  await server.stop(true);
});

function attachedTerminals(client: Harness, env?: Record<string, string>) {
  const terminals = createControlPlaneTerminals({
    controlUrl: serverUrl,
    wrapperId: 'wrapper_test',
    runtimes: fakeRuntimes(fakeRuntime(client, env)),
  });
  terminals.rememberAttachedSession(session, session.sessionId);
  return terminals;
}

describe('control-plane terminal adapter (B10)', () => {
  it('scrubs Kilo server credentials from workspace terminal environments', async () => {
    ptyCreateEnvs.length = 0;
    const terminals = attachedTerminals(fakeClient(serverUrl), {
      TERMINAL: '1',
      KILO_SERVER_USERNAME: 'inherited',
      KILO_SERVER_PASSWORD: 'inherited',
      OPENCODE_SERVER_USERNAME: 'inherited',
      OPENCODE_SERVER_PASSWORD: 'inherited',
      KILO_CLOUD_WAKEUP_SECRET: 'inherited',
    });
    try {
      const created = await terminals.handle({
        type: 'terminal.create',
        requestId: 'scrub_auth_env',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(created).toMatchObject({ ok: true, result: { pty: { id: ptyId } } });
      expect(ptyCreateEnvs).toHaveLength(1);
      expect(ptyCreateEnvs[0]).toMatchObject({
        TERMINAL: '1',
        KILO_SERVER_USERNAME: '',
        KILO_SERVER_PASSWORD: '',
        OPENCODE_SERVER_USERNAME: '',
        OPENCODE_SERVER_PASSWORD: '',
        KILO_CLOUD_WAKEUP_SECRET: '',
        BASH_ENV: '',
        ENV: '',
      });
    } finally {
      terminals.shutdown();
    }
  });

  it('preserves runtime-configured shell startup files in workspace terminals', async () => {
    ptyCreateEnvs.length = 0;
    const terminals = attachedTerminals(fakeClient(serverUrl), {
      TERMINAL: '1',
      BASH_ENV: '/workspace/bash-env.sh',
      ENV: '/workspace/env.sh',
    });
    try {
      const created = await terminals.handle({
        type: 'terminal.create',
        requestId: 'preserve_shell_startup_env',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(created).toMatchObject({ ok: true, result: { pty: { id: ptyId } } });
      expect(ptyCreateEnvs[0]).toMatchObject({
        BASH_ENV: '/workspace/bash-env.sh',
        ENV: '/workspace/env.sh',
      });
    } finally {
      terminals.shutdown();
    }
  });

  it('rolls back the global root when attachment reads a restarting runtime client', () => {
    const runtime = fakeRuntime(fakeClient(serverUrl));
    Object.defineProperty(runtime, 'client', {
      get() {
        throw new Error('not started');
      },
    });
    const terminals = createControlPlaneTerminals({
      controlUrl: serverUrl,
      wrapperId: 'wrapper_test',
      runtimes: fakeRuntimes(runtime),
    });
    expect(() => terminals.rememberAttachedSession(session, session.sessionId)).toThrow(
      'not started'
    );
    expect(rootForSession(session.kiloSessionId)).toBeUndefined();
    terminals.shutdown();
  });

  it('forgets an attached root only for the matching directory', () => {
    try {
      rememberAttachedRoot('ses_root', '/workspace/a');
      expect(rootForSession('ses_root', '/workspace/b')).toBeUndefined();
      expect(rootForSession(undefined, '/workspace/a')).toBe('ses_root');
      expect(directoryForSession('ses_root')).toBe('/workspace/a');
      forgetAttachedRoot('ses_root', '/workspace/b');
      expect(rootForSession('ses_root', '/workspace/a')).toBe('ses_root');
      forgetAttachedRoot('ses_root', '/workspace/a');
      expect(rootForSession('ses_root')).toBeUndefined();
      expect(directoryForSession('ses_root')).toBeUndefined();
      expect(rootForSession(undefined, '/workspace/a')).toBeUndefined();

      rememberAttachedRoot('ses_root', '/workspace/a');
      forgetAttachedRoot('ses_root');
      expect(rootForSession('ses_root')).toBeUndefined();
    } finally {
      resetSessionDirectoryState();
    }
  });

  it('rejects an ambiguous directory-only lookup', () => {
    try {
      rememberAttachedRoot('ses_one', '/workspace/shared');
      rememberAttachedRoot('ses_two', '/workspace/shared');
      expect(rootForSession(undefined, '/workspace/shared')).toBeUndefined();
      forgetAttachedRoot('ses_two', '/workspace/shared');
      expect(rootForSession(undefined, '/workspace/shared')).toBe('ses_one');
    } finally {
      resetSessionDirectoryState();
    }
  });

  it('preserves an existing root when re-attachment fails', () => {
    const runtime = fakeRuntime(fakeClient(serverUrl));
    const terminals = createControlPlaneTerminals({
      controlUrl: serverUrl,
      wrapperId: 'wrapper_test',
      runtimes: fakeRuntimes(runtime),
    });
    terminals.rememberAttachedSession(session, session.sessionId);
    Object.defineProperty(runtime, 'client', {
      get() {
        throw new Error('not started');
      },
    });
    expect(() => terminals.rememberAttachedSession(session, session.sessionId)).toThrow(
      'not started'
    );
    expect(rootForSession(session.kiloSessionId)).toBe(session.kiloSessionId);
    forgetAttachedRoot(session.kiloSessionId, session.directory);
    terminals.shutdown();
  });

  it('detaches without reading the client of a restarting runtime', async () => {
    for (const detachDirectory of [false, true]) {
      const runtime = fakeRuntime(fakeClient(serverUrl));
      const terminals = createControlPlaneTerminals({
        controlUrl: serverUrl,
        wrapperId: 'wrapper_test',
        runtimes: fakeRuntimes(runtime),
      });
      terminals.rememberAttachedSession(session, session.sessionId);
      const created = await terminals.handle({
        type: 'terminal.create',
        requestId: 'restart_detach',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(created).toMatchObject({ ok: true, result: { pty: { id: ptyId } } });
      Object.defineProperty(runtime, 'client', {
        get() {
          throw new Error('not started');
        },
      });
      if (detachDirectory) await terminals.detachDirectory(session.directory);
      else await terminals.forgetSession(session.sessionId);
      if (!detachDirectory) expect(rootForSession(session.kiloSessionId)).toBeUndefined();
      forgetAttachedRoot(session.kiloSessionId, session.directory);
      terminals.shutdown();
    }
  });
  it('answers an unattached terminal request with a mapped not_ready result', async () => {
    const terminals = createControlPlaneTerminals({
      controlUrl: serverUrl,
      wrapperId: 'wrapper_test',
      runtimes: fakeRuntimes(undefined),
    });

    const result = await terminals.handle({
      type: 'terminal.create',
      requestId: 'request_1',
      session,
      payload: { operationId: '00000000-0000-4000-8000-000000000001' },
    });

    expect(result).toMatchObject({
      type: 'terminal.result',
      requestId: 'request_1',
      ok: false,
      error: { code: 'not_ready', retryable: true },
    });
    terminals.shutdown();
  });

  it('reconciles disconnected persistent PTY exits and rejects later resize/connect', async () => {
    sockets.reverse = undefined;
    const { client, state } = livenessClient(serverUrl);
    const terminals = attachedTerminals(client);
    try {
      await terminals.handle({
        type: 'terminal.create',
        requestId: 'liveness_create',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(terminals.hasActivePty()).toBe(true);
      state.status = 'exited';
      await waitFor(() => !terminals.hasActivePty());
      const resized = await terminals.handle({
        type: 'terminal.resize',
        requestId: 'liveness_resize',
        session,
        payload: { ptyId, cols: 80, rows: 24 },
      });
      expect(resized).toMatchObject({
        ok: false,
        error: { code: 'not_ready' },
      });
      const connected = await terminals.handle({
        type: 'terminal.connect',
        requestId: 'liveness_connect',
        session,
        payload: {
          ownerId: 'user_1',
          ptyId,
          bridgeGeneration: crypto.randomUUID(),
          capability: 'a'.repeat(64),
        },
      });
      expect(connected).toMatchObject({ ok: false, error: { code: 'not_ready' } });
      const closed = await terminals.handle({
        type: 'terminal.close',
        requestId: 'liveness_close',
        session,
        payload: { ptyId },
      });
      expect(closed).toMatchObject({ ok: true, result: { success: true } });
    } finally {
      terminals.shutdown();
    }
  });

  it('marks canonical PTY status ended on a clean local socket exit', async () => {
    sockets.reverse = undefined;
    const { client, state } = livenessClient(serverUrl);
    const terminals = attachedTerminals(client);
    try {
      await terminals.handle({
        type: 'terminal.create',
        requestId: 'clean_create',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      const connected = await terminals.handle({
        type: 'terminal.connect',
        requestId: 'clean_connect',
        session,
        payload: {
          ownerId: 'user_1',
          ptyId,
          bridgeGeneration: crypto.randomUUID(),
          capability: 'a'.repeat(64),
        },
      });
      expect(connected).toMatchObject({ ok: true, result: { connected: true } });
      state.socket?.close(1000);
      await waitFor(() => state.marked.includes(ptyId));
      expect(terminals.hasActivePty()).toBe(false);
    } finally {
      terminals.shutdown();
    }
  });

  it('rejects a concurrent connect for a different owner after liveness recheck', async () => {
    sockets.reverse = undefined;
    const client = fakeClient(serverUrl);
    const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
    const bothChecksStarted = Promise.withResolvers<void>();
    let checks = 0;
    client.terminals.getPtyStatus = async () => {
      const index = checks++;
      if (checks === 2) bothChecksStarted.resolve();
      await gates[index]?.promise;
      return 'running';
    };
    const terminals = attachedTerminals(client);
    try {
      const created = await terminals.handle({
        type: 'terminal.create',
        requestId: 'race_create',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(created).toMatchObject({ ok: true });
      const first = terminals.handle({
        type: 'terminal.connect',
        requestId: 'race_first',
        session,
        payload: {
          ownerId: 'user_1',
          ptyId,
          bridgeGeneration: crypto.randomUUID(),
          capability: 'a'.repeat(64),
        },
      });
      const second = terminals.handle({
        type: 'terminal.connect',
        requestId: 'race_second',
        session,
        payload: {
          ownerId: 'user_2',
          ptyId,
          bridgeGeneration: crypto.randomUUID(),
          capability: 'b'.repeat(64),
        },
      });
      await bothChecksStarted.promise;
      gates[0]?.resolve();
      expect(await first).toMatchObject({ ok: true, result: { connected: true } });
      gates[1]?.resolve();
      expect(await second).toMatchObject({
        ok: false,
        error: { code: 'unauthorized' },
      });
    } finally {
      gates[0]?.resolve();
      gates[1]?.resolve();
      terminals.shutdown();
    }
  });

  it('clears retired-process PTYs without throwing when the runtime restarts', async () => {
    const { client } = livenessClient(serverUrl);
    const runtime = fakeRuntime(client);
    const terminals = createControlPlaneTerminals({
      controlUrl: serverUrl,
      wrapperId: 'wrapper_test',
      runtimes: fakeRuntimes(runtime),
    });
    try {
      terminals.rememberAttachedSession(session, session.sessionId);
      await terminals.handle({
        type: 'terminal.create',
        requestId: 'restart_create',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(terminals.hasActivePty()).toBe(true);
      Object.defineProperty(runtime, 'client', {
        get() {
          throw new Error('not started');
        },
      });
      expect(() => terminals.hasActivePty()).not.toThrow();
      expect(terminals.hasActivePty()).toBe(false);
    } finally {
      terminals.shutdown();
    }
  });

  it('routes create, resize, close and connect to their own runtime operation', async () => {
    sockets.reverse = undefined;
    ptyAuthorizations.length = 0;
    const terminals = attachedTerminals(fakeClient(serverUrl));

    const created = await terminals.handle({
      type: 'terminal.create',
      requestId: 'request_create',
      session,
      payload: { operationId: '00000000-0000-4000-8000-000000000002' },
    });
    expect(created).toMatchObject({
      type: 'terminal.result',
      requestId: 'request_create',
      ok: true,
      result: { pty: { id: ptyId, cwd: session.directory } },
    });

    const resized = await terminals.handle({
      type: 'terminal.resize',
      requestId: 'request_resize',
      session,
      payload: { ptyId, cols: 80, rows: 24 },
    });
    expect(resized).toMatchObject({
      type: 'terminal.result',
      requestId: 'request_resize',
      ok: true,
      result: { pty: { id: ptyId } },
    });

    const connected = terminals.handle({
      type: 'terminal.connect',
      requestId: 'request_connect',
      session,
      payload: {
        ownerId: 'user_1',
        ptyId,
        bridgeGeneration: crypto.randomUUID(),
        capability: 'a'.repeat(64),
      },
    });
    await waitFor(() => sockets.reverse !== undefined);
    const connectResult = await connected;
    expect(connectResult).toMatchObject({
      type: 'terminal.result',
      requestId: 'request_connect',
      ok: true,
      result: { connected: true },
    });
    // The local PTY socket authenticates to Kilo, which requires a password.
    expect(ptyAuthorizations).toEqual([KILO_AUTHORIZATION]);

    const closed = await terminals.handle({
      type: 'terminal.close',
      requestId: 'request_close',
      session,
      payload: { ptyId },
    });
    expect(closed).toMatchObject({
      type: 'terminal.result',
      requestId: 'request_close',
      ok: true,
      result: { success: true },
    });

    terminals.shutdown();
  });

  it('uses the configured proxy for the reverse Worker socket while the local PTY stays direct', async () => {
    sockets.reverse = undefined;
    ptyAuthorizations.length = 0;
    const workerPort = server.port;
    if (workerPort === undefined) throw new Error('Worker fixture did not bind a port');
    const destinations: string[] = [];
    const connections = new Set<Duplex>();
    const proxy = createServer((_request, response) => response.writeHead(502).end());
    const track = (socket: Duplex) => {
      connections.add(socket);
      socket.on('close', () => connections.delete(socket));
      return socket;
    };
    proxy.on('connection', track);
    proxy.on('connect', (request, downstream, head) => {
      destinations.push(request.url ?? '');
      const upstream = track(
        createConnection(workerPort, '127.0.0.1', () => {
          downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
          if (head.length) upstream.write(head);
          downstream.pipe(upstream).pipe(downstream);
        })
      );
      upstream.on('error', () => downstream.destroy());
      downstream.on('error', () => upstream.destroy());
    });
    proxy.on('upgrade', (request, downstream, head) => {
      const url = new URL(request.url ?? '/', `http://${request.headers.host}`);
      destinations.push(url.host);
      const upstream = track(
        createConnection(workerPort, '127.0.0.1', () => {
          const headers = Object.entries(request.headers)
            .filter(([key]) => !key.startsWith('proxy-'))
            .map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(', ') : value}`);
          upstream.write(
            `GET ${url.pathname}${url.search} HTTP/1.1\r\n${headers.join('\r\n')}\r\n\r\n`
          );
          if (head.length) upstream.write(head);
          downstream.pipe(upstream).pipe(downstream);
        })
      );
      upstream.on('error', () => downstream.destroy());
      downstream.on('error', () => upstream.destroy());
    });
    await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
    const address = proxy.address();
    if (!address || typeof address === 'string') throw new Error('Proxy did not bind a port');
    const terminals = createControlPlaneTerminals({
      controlUrl: `ws://worker.invalid:${workerPort}`,
      proxyUrl: `http://127.0.0.1:${address.port}`,
      wrapperId: 'wrapper_proxy_test',
      runtimes: fakeRuntimes(fakeRuntime(fakeClient(serverUrl))),
    });
    try {
      terminals.rememberAttachedSession(session, session.sessionId);
      await terminals.handle({
        type: 'terminal.create',
        requestId: 'proxy_create',
        session,
        payload: { operationId: '00000000-0000-4000-8000-000000000099' },
      });
      const connected = await terminals.handle({
        type: 'terminal.connect',
        requestId: 'proxy_connect',
        session,
        payload: {
          ownerId: 'user_1',
          ptyId,
          bridgeGeneration: crypto.randomUUID(),
          capability: 'p'.repeat(64),
        },
      });
      expect(connected).toMatchObject({ ok: true, result: { connected: true } });
      expect(destinations).toHaveLength(1);
      expect(destinations[0]).toBe(`worker.invalid:${workerPort}`);
      expect(ptyAuthorizations).toEqual([KILO_AUTHORIZATION]);
    } finally {
      terminals.shutdown();
      for (const socket of connections) socket.destroy();
      await new Promise<void>((resolve, reject) =>
        proxy.close(error => (error ? reject(error) : resolve()))
      );
    }
  });

  it('tracks recent browser-to-PTY input for diagnostics', async () => {
    sockets.reverse = undefined;
    const terminals = attachedTerminals(fakeClient(serverUrl));
    expect(terminals.recentInputCount()).toBe(0);

    await terminals.handle({
      type: 'terminal.create',
      requestId: 'request_create',
      session,
      payload: { operationId: '00000000-0000-4000-8000-000000000003' },
    });
    const connected = terminals.handle({
      type: 'terminal.connect',
      requestId: 'request_connect',
      session,
      payload: {
        ownerId: 'user_1',
        ptyId,
        bridgeGeneration: crypto.randomUUID(),
        capability: 'a'.repeat(64),
      },
    });
    await waitFor(() => sockets.reverse !== undefined);
    await connected;

    expect(terminals.recentInputCount()).toBe(0);
    const reverse = sockets.reverse as Bun.ServerWebSocket<{ path: string }> | undefined;
    if (!reverse) throw new Error('reverse socket was not opened');
    reverse.send('keystroke');
    await waitFor(() => terminals.recentInputCount() === 1);
    expect(terminals.recentInputCount()).toBe(1);

    await terminals.forgetSession(session.sessionId);
    expect(terminals.recentInputCount()).toBe(0);
    terminals.shutdown();
  });

  it('counts recent input only inside the 30 s window', async () => {
    sockets.reverse = undefined;
    const terminals = attachedTerminals(fakeClient(serverUrl));
    await terminals.handle({
      type: 'terminal.create',
      requestId: 'request_create',
      session,
      payload: { operationId: '00000000-0000-4000-8000-000000000004' },
    });
    const connected = terminals.handle({
      type: 'terminal.connect',
      requestId: 'request_connect',
      session,
      payload: {
        ownerId: 'user_1',
        ptyId,
        bridgeGeneration: crypto.randomUUID(),
        capability: 'a'.repeat(64),
      },
    });
    await waitFor(() => sockets.reverse !== undefined);
    await connected;
    const reverse = sockets.reverse as Bun.ServerWebSocket<{ path: string }> | undefined;
    if (!reverse) throw new Error('reverse socket was not opened');
    reverse.send('keystroke');
    await waitFor(() => terminals.recentInputCount() === 1);

    try {
      setSystemTime(new Date(Date.now() + 31_000));
      expect(terminals.recentInputCount()).toBe(0);
    } finally {
      setSystemTime();
    }
    terminals.shutdown();
  });

  it('sends the harness greeting to the browser before any PTY output', async () => {
    sockets.reverse = undefined;
    reverseMessages.length = 0;
    const client = fakeClient(serverUrl);
    const attachments: string[] = [];
    client.terminals.connectPty = async (_id, _directory, attachmentId) => {
      attachments.push(attachmentId);
      const url = new URL('/greeted/connect', serverUrl);
      return { socket: new WebSocket(url), greeting: '{"type":"snapshot"}' };
    };
    const terminals = attachedTerminals(client);
    await terminals.handle({
      type: 'terminal.create',
      requestId: 'request_create',
      session,
      payload: { operationId: '00000000-0000-4000-8000-000000000005' },
    });
    const bridgeGeneration = crypto.randomUUID();
    const connected = await terminals.handle({
      type: 'terminal.connect',
      requestId: 'request_connect',
      session,
      payload: { ownerId: 'user_1', ptyId, bridgeGeneration, capability: 'a'.repeat(64) },
    });
    expect(connected).toMatchObject({ ok: true, result: { connected: true } });
    await waitFor(() => reverseMessages.length === 2);
    expect(reverseMessages).toEqual(['{"type":"snapshot"}', 'live output']);
    expect(attachments).toEqual([bridgeGeneration]);
    terminals.shutdown();
  });
});
