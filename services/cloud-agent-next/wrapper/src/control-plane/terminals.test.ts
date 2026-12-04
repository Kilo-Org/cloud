import { afterAll, beforeAll, describe, expect, it, setSystemTime } from 'bun:test';
import { createServer } from 'node:http';
import { createConnection } from 'node:net';
import type { Duplex } from 'node:stream';
import type { WrapperPty, WrapperPtySize } from '../kilo-api.js';
import type { Harness } from './harness.js';
import { createKiloHarness } from './kilo-harness.js';
import type { KiloRuntime, KiloRuntimes } from './kilo-runtime.js';
import { createControlPlaneTerminals } from './terminals.js';
import { forgetAttachedRoot, rootForSession } from '../control/session-directories.js';

const session = {
  sessionId: 'workspace_terminal',
  kiloSessionId: 'kilo_terminal',
  directory: '/workspace/terminal',
};
const ptyId = 'pty_1';
const KILO_AUTHORIZATION = 'Basic a2lsbzp0ZXN0';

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
      createPty: async (input: { cwd: string }): Promise<WrapperPty> => ({
        id: ptyId,
        title: 'Terminal',
        command: '/bin/sh',
        args: [],
        cwd: input.cwd,
        status: 'running',
        pid: 73,
      }),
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

function fakeRuntime(client: Harness): KiloRuntime {
  return {
    nativeRuntimeId: 'rt',
    directory: session.directory,
    env: { TERMINAL: '1' },
    client,
    ensure: async () => client,
    installCredentials: async () => undefined,
    applyPendingCredentials: async () => false,
    sessionState: () => undefined,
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

function attachedTerminals(client: Harness) {
  const terminals = createControlPlaneTerminals({
    controlUrl: serverUrl,
    wrapperId: 'wrapper_test',
    runtimes: fakeRuntimes(fakeRuntime(client)),
  });
  terminals.rememberAttachedSession(session, session.sessionId);
  return terminals;
}

function createPty(terminals: ReturnType<typeof createControlPlaneTerminals>) {
  return terminals.handle({
    type: 'terminal.create',
    requestId: crypto.randomUUID(),
    session,
    payload: { operationId: crypto.randomUUID() },
  });
}

function closePty(
  terminals: ReturnType<typeof createControlPlaneTerminals>,
  identity = session,
  target = ptyId
) {
  return terminals.handle({
    type: 'terminal.close',
    requestId: crypto.randomUUID(),
    session: identity,
    payload: { ptyId: target },
  });
}

describe('control-plane terminal adapter (B10)', () => {
  it('acknowledges a repeated close after the first request finishes and still checks session ownership', async () => {
    const client = fakeClient(serverUrl);
    const deletion = Promise.withResolvers<boolean>();
    let deletions = 0;
    client.terminals.deletePty = async () => {
      deletions++;
      return deletion.promise;
    };
    const terminals = attachedTerminals(client);
    try {
      await terminals.handle({
        type: 'terminal.create',
        requestId: 'create_before_retry',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      const close = (identity = session) =>
        terminals.handle({
          type: 'terminal.close',
          requestId: crypto.randomUUID(),
          session: identity,
          payload: { ptyId },
        });
      const forged = { ...session, kiloSessionId: 'another_session' };
      expect(await close(forged)).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      const other = {
        sessionId: 'workspace_other',
        kiloSessionId: 'kilo_other',
        directory: '/workspace/other',
      };
      terminals.rememberAttachedSession(other, other.sessionId);
      expect(await close(other)).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      expect(deletions).toBe(0);

      const pending = close();
      deletion.resolve(true);
      expect(await pending).toMatchObject({ ok: true, result: { success: true } });
      expect(await close()).toMatchObject({ ok: true, result: { success: true } });
      expect(deletions).toBe(1);
      expect(await close(forged)).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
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

  it('deletes the PTY when a session is detached from a surviving shared runtime', async () => {
    const client = fakeClient(serverUrl);
    const deleted: string[] = [];
    client.terminals.deletePty = async id => {
      deleted.push(id);
      return true;
    };
    const terminals = createControlPlaneTerminals({
      controlUrl: serverUrl,
      wrapperId: 'wrapper_test',
      runtimes: fakeRuntimes(fakeRuntime(client)),
    });
    try {
      terminals.rememberAttachedSession(session, session.directory);
      const created = await terminals.handle({
        type: 'terminal.create',
        requestId: 'shared_detach',
        session,
        payload: { operationId: crypto.randomUUID() },
      });
      expect(created).toMatchObject({ ok: true, result: { pty: { id: ptyId } } });
      await terminals.forgetSession(session.sessionId);
      expect(deleted).toEqual([ptyId]);
      expect(rootForSession(session.kiloSessionId)).toBeUndefined();
      expect(await closePty(terminals)).toMatchObject({ ok: true, result: { success: true } });
      expect(
        await closePty(terminals, { ...session, directory: '/workspace/other' })
      ).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
      expect(await closePty(terminals, session, 'unknown_pty')).toMatchObject({ ok: false });
      expect(deleted).toEqual([ptyId]);
    } finally {
      terminals.shutdown();
    }
  });

  it.each(['false', 'reject'] as const)(
    'retries detached cleanup after the delete returns %s without restoring terminal access',
    async failure => {
      const client = fakeClient(serverUrl);
      const deletion = Promise.withResolvers<boolean>();
      const deleted: Array<[string, string | undefined]> = [];
      client.terminals.deletePty = async (id, directory) => {
        deleted.push([id, directory]);
        return deleted.length === 1 ? deletion.promise : true;
      };
      const terminals = attachedTerminals(client);
      try {
        expect(await createPty(terminals)).toMatchObject({ ok: true });
        const detach = terminals.forgetSession(session.sessionId);
        expect(rootForSession(session.kiloSessionId)).toBeUndefined();
        expect(terminals.hasActivePty()).toBe(false);
        expect(await createPty(terminals)).toMatchObject({ ok: false });
        expect(
          await terminals.handle({
            type: 'terminal.resize',
            requestId: crypto.randomUUID(),
            session,
            payload: { ptyId, cols: 80, rows: 24 },
          })
        ).toMatchObject({ ok: false });
        expect(
          await terminals.handle({
            type: 'terminal.connect',
            requestId: crypto.randomUUID(),
            session,
            payload: {
              ptyId,
              ownerId: 'user_1',
              bridgeGeneration: crypto.randomUUID(),
              capability: 'a'.repeat(64),
            },
          })
        ).toMatchObject({ ok: false });
        const concurrentClose = closePty(terminals);
        if (failure === 'false') deletion.resolve(false);
        else deletion.reject(new Error('fetch failed'));
        await detach;
        expect(await concurrentClose).toMatchObject(
          failure === 'false'
            ? { ok: true, result: { success: false } }
            : { ok: false, error: { code: 'not_ready', retryable: true } }
        );

        for (const foreign of [
          { ...session, sessionId: 'workspace_other' },
          { ...session, kiloSessionId: 'kilo_other' },
          { ...session, directory: '/workspace/other' },
        ]) {
          expect(await closePty(terminals, foreign)).toMatchObject({
            ok: false,
            error: { code: 'unauthorized' },
          });
        }

        expect(deleted).toEqual([[ptyId, session.directory]]);

        expect(await closePty(terminals)).toMatchObject({ ok: true, result: { success: true } });
        expect(await closePty(terminals)).toMatchObject({ ok: true, result: { success: true } });
        expect(deleted).toEqual([
          [ptyId, session.directory],
          [ptyId, session.directory],
        ]);
      } finally {
        deletion.resolve(false);
        terminals.shutdown();
      }
    }
  );

  it('bounds confirmed close acknowledgements without losing the most recent identity', async () => {
    const client = fakeClient(serverUrl);
    const create = client.terminals.createPty;
    let created = 0;
    client.terminals.createPty = async input => ({
      ...(await create(input)),
      id: `pty_${++created}`,
    });
    const terminals = attachedTerminals(client);
    try {
      for (let i = 1; i <= 1_025; i++) {
        expect(await createPty(terminals)).toMatchObject({ ok: true });
        expect(await closePty(terminals, session, `pty_${i}`)).toMatchObject({
          ok: true,
          result: { success: true },
        });
      }
      await terminals.forgetSession(session.sessionId);
      expect(await closePty(terminals, session, 'pty_1')).toMatchObject({ ok: false });
      expect(await closePty(terminals, session, 'pty_1025')).toMatchObject({
        ok: true,
        result: { success: true },
      });
    } finally {
      terminals.shutdown();
    }
  });

  it('uses the original client when the runtime lookup cannot return a client at detach', async () => {
    for (const detachDirectory of [false, true]) {
      const client = fakeClient(serverUrl);
      const deleted: string[] = [];
      client.terminals.deletePty = async id => {
        deleted.push(id);
        return true;
      };
      const runtime = fakeRuntime(client);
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
      expect(deleted).toEqual([ptyId]);
      expect(await closePty(terminals)).toMatchObject({ ok: true, result: { success: true } });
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
