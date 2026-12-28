import { afterEach, describe, expect, it } from 'bun:test';
import { createKilo2Api, Kilo2HttpError, type Kilo2Api } from './kilo2-api.js';
import { createKilo2Terminals, TERMINAL_CLEANUP_CONCURRENCY } from './kilo2-terminals.js';
import { createControlDiagnostics } from '../control/diagnostics.js';
import { createSandboxTransferClient } from '../control/sandbox-transfer-client.js';

const directory = '/workspace/terminals';
const sessionId = 'ses_terminal';
const authorization = 'Basic terminals-test';

type Recorded = { method: string; path: string; search: string; body: unknown };

const servers: ReturnType<typeof Bun.serve>[] = [];

afterEach(async () => {
  await Promise.all(servers.splice(0).map(server => server.stop(true)));
});

function info(
  id: string,
  status: 'running' | 'exited' = 'running',
  owner: string = sessionId,
  cwd: string = directory
) {
  return {
    id,
    title: 'Workspace terminal',
    command: '/bin/bash',
    args: [],
    cwd,
    status,
    pid: 41,
    sessionID: owner,
    userTitle: null,
    foregroundProcess: null,
    size: { cols: 100, rows: 30 },
    output: { head: 0, tail: 1234 },
  };
}

function startKilo(state: {
  ptys: Map<string, 'running' | 'exited'>;
  owners?: Map<string, string>;
  cwds?: Map<string, string>;
  knownSessions?: string[];
  listedPtys?: string[];
  listedPtysFor?: (sessionId: string) => string[];
  beforePtyRead?: () => Promise<void>;
  beforePtyResize?: () => Promise<void>;
  beforePtySnapshot?: () => Promise<void>;
  beforeSessionList?: (sessionId: string) => Promise<void>;
  beforePtyDelete?: (id: string) => Promise<void>;
  failDelete?: (id: string) => number | undefined;
}) {
  const requests: Recorded[] = [];
  const upgrades: { search: URLSearchParams; authorization: string | null }[] = [];
  const owners = state.owners ?? new Map<string, string>();
  const cwds = state.cwds ?? new Map<string, string>();
  const ownerOf = (id: string) => owners.get(id) ?? sessionId;
  const cwdOf = (id: string) => cwds.get(id) ?? directory;
  const knownSessions = state.knownSessions ?? [sessionId];
  const server = Bun.serve({
    port: 0,
    async fetch(request, instance) {
      const url = new URL(request.url);
      if (request.headers.get('authorization') !== authorization)
        return new Response('unauthorized', { status: 401 });
      if (url.pathname.endsWith('/connect')) {
        upgrades.push({
          search: url.searchParams,
          authorization: request.headers.get('authorization'),
        });
        return instance.upgrade(request, { data: undefined })
          ? undefined
          : new Response('upgrade failed', { status: 400 });
      }
      const body = request.body ? await request.json() : undefined;
      requests.push({
        method: request.method,
        path: url.pathname,
        search: url.search,
        body,
      });
      const persistent = /^\/api\/experimental\/persistent-pty\/([^/]+)(\/snapshot)?$/.exec(
        url.pathname
      );
      const sessionTerminals = /^\/api\/experimental\/session\/([^/]+)\/terminal$/.exec(
        url.pathname
      );
      if (
        sessionTerminals &&
        knownSessions.includes(decodeURIComponent(sessionTerminals[1] ?? ''))
      ) {
        const owner = decodeURIComponent(sessionTerminals[1] ?? '');
        if (request.method === 'POST') {
          const id = `pty_persistent_${state.ptys.size + 1}`;
          state.ptys.set(id, 'running');
          owners.set(id, owner);
          if (typeof body === 'object' && body !== null && 'cwd' in body) {
            cwds.set(id, String(body.cwd));
          }
          return Response.json({ data: info(id, 'running', owner, cwdOf(id)) });
        }
        await state.beforeSessionList?.(owner);
        const ids = state.listedPtysFor
          ? state.listedPtysFor(owner)
          : state.listedPtys && owner === sessionId
            ? state.listedPtys
            : [...state.ptys.keys()].filter(id => ownerOf(id) === owner);
        return Response.json({
          data: ids.map(id => info(id, state.ptys.get(id) ?? 'running', ownerOf(id), cwdOf(id))),
        });
      }
      if (persistent) {
        const id = decodeURIComponent(persistent[1] ?? '');
        const status = state.ptys.get(id);
        if (!status) return new Response('missing', { status: 404 });
        if (persistent[2]) {
          await state.beforePtySnapshot?.();
          return Response.json({
            data: {
              info: info(id, status, ownerOf(id), cwdOf(id)),
              text: '',
              checkpoint: 'c2NyZWVu',
              cursor: { x: 0, y: 0 },
            },
          });
        }
        if (request.method === 'DELETE') {
          await state.beforePtyDelete?.(id);
          const failure = state.failDelete?.(id);
          if (failure !== undefined) return new Response('failed', { status: failure });
          state.ptys.delete(id);
          return new Response(null, { status: 204 });
        }
        if (request.method === 'GET') await state.beforePtyRead?.();
        if (request.method === 'PUT') await state.beforePtyResize?.();
        return Response.json({ data: info(id, status, ownerOf(id), cwdOf(id)) });
      }
      return new Response('unexpected route', { status: 500 });
    },
    websocket: { message() {} },
  });
  servers.push(server);
  return { url: server.url.toString(), requests, upgrades };
}

function terminalsFor(
  url: string,
  sessions: string[] = [sessionId],
  onDiagnostic?: Parameters<typeof createKilo2Terminals>[0]['onDiagnostic']
) {
  const server = { url, authorization };
  return createKilo2Terminals({
    api: createKilo2Api(server),
    server,
    listSessionIds: async () => sessions,
    onDiagnostic,
  });
}

type FakePty = { owner: string; cwd: string; status: 'running' | 'exited' };

async function expectRejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error('Expected promise to reject');
}

function concurrencyBarrier(limit: number, fallbackMs = 250) {
  let active = 0;
  let peak = 0;
  const gate = Promise.withResolvers<void>();
  const timer = setTimeout(() => gate.resolve(), fallbackMs);
  const release = () => {
    clearTimeout(timer);
    gate.resolve();
  };
  return {
    async wait() {
      active += 1;
      peak = Math.max(peak, active);
      if (active >= limit) release();
      try {
        await gate.promise;
      } finally {
        active -= 1;
      }
    },
    get peak() {
      return peak;
    },
    release,
  };
}

function fakeApi(state: {
  ptys: Map<string, FakePty>;
  beforeSessionList?: (sessionId: string) => Promise<void>;
  beforePtyDelete?: (id: string) => Promise<void>;
  listedPtysFor?: (sessionId: string) => string[];
}): Kilo2Api {
  let nextId = 0;
  const infoFor = (id: string) => {
    const pty = state.ptys.get(id);
    if (!pty) throw new Kilo2HttpError(404, id);
    return {
      id,
      title: 'Workspace terminal',
      command: '/bin/bash',
      args: [],
      cwd: pty.cwd,
      status: pty.status,
      pid: 41,
      sessionID: pty.owner,
      size: { cols: 100, rows: 30 },
      output: { head: 0, tail: 0 },
    };
  };
  return {
    async data(path, options) {
      const match = /^\/api\/experimental\/session\/([^/]+)\/terminal$/.exec(path);
      if (!match) throw new Kilo2HttpError(404, path);
      const owner = decodeURIComponent(match[1] ?? '');
      if (options?.method === 'POST') {
        const body = options.body as { cwd?: string };
        nextId += 1;
        const id = `pty_fake_${nextId}`;
        state.ptys.set(id, { owner, cwd: body.cwd ?? directory, status: 'running' });
        return infoFor(id);
      }
      await state.beforeSessionList?.(owner);
      const ids = state.listedPtysFor
        ? state.listedPtysFor(owner)
        : [...state.ptys].filter(([, pty]) => pty.owner === owner).map(([id]) => id);
      return ids.map(id => ({ id, sessionID: state.ptys.get(id)?.owner ?? owner }));
    },
    async request(path, options) {
      if (options?.method !== 'DELETE') throw new Kilo2HttpError(404, path);
      const id = decodeURIComponent(path.slice(path.lastIndexOf('/') + 1));
      if (!state.ptys.has(id)) throw new Kilo2HttpError(404, path);
      await state.beforePtyDelete?.(id);
      state.ptys.delete(id);
      return undefined;
    },
  };
}

function terminalsForApi(
  api: Kilo2Api,
  sessions: string[] = [sessionId],
  onDiagnostic?: Parameters<typeof createKilo2Terminals>[0]['onDiagnostic']
) {
  return createKilo2Terminals({
    api,
    server: { url: 'https://example.test', authorization },
    listSessionIds: async () => sessions,
    onDiagnostic,
  });
}

describe('Kilo v2 persistent terminals', () => {
  it('uploads fixed failure codes through the wrapper diagnostic sink', async () => {
    const batches: unknown[] = [];
    const diagnostics = createControlDiagnostics({
      client: createSandboxTransferClient({
        baseUrl: 'https://example.com',
        grant: 'test-grant',
        expiresAt: Date.now() + 10_000,
        fetch: async (_url, init) => {
          if (typeof init.body !== 'string') throw new Error('Expected JSON');
          batches.push(JSON.parse(init.body));
          return new Response(null, { status: 204 });
        },
      }),
    });
    const kilo = startKilo({ ptys: new Map() });
    const { terminals, closeDirectory } = terminalsFor(
      kilo.url,
      ['session-1'],
      diagnostics.onDiagnostic
    );
    expect(
      await terminals.connectPty('pty_missing', directory, 'bridge-1').catch(() => 'rejected')
    ).toBe('rejected');
    expect(await closeDirectory(directory)).toBeUndefined();
    await diagnostics.flush();
    expect(batches).toEqual([
      {
        version: 1,
        sequence: 0,
        droppedRecords: 0,
        droppedTerminalRecords: 0,
        records: [
          {
            timestamp: expect.any(Number),
            event: 'control.terminal',
            fields: { terminalFailureCode: 'snapshot_failed', statusCode: 404 },
          },
          {
            timestamp: expect.any(Number),
            event: 'control.terminal',
            fields: { terminalFailureCode: 'cleanup_list_failed', statusCode: 500 },
          },
        ],
      },
    ]);
  });

  it('creates, resizes and removes terminals through the persistent PTY API', async () => {
    const state = { ptys: new Map<string, 'running' | 'exited'>() };
    const kilo = startKilo(state);
    const { terminals } = terminalsFor(kilo.url);

    const pty = await terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'Workspace terminal',
      env: { TERM_PROGRAM: 'cloud' },
    });
    expect(pty).toEqual({
      id: 'pty_persistent_1',
      title: 'Workspace terminal',
      command: '/bin/bash',
      args: [],
      cwd: directory,
      status: 'running',
      pid: 41,
    });
    await terminals.resizePty(pty.id, { cols: 120, rows: 40 });
    expect(await terminals.deletePty(pty.id)).toBe(true);
    // A terminal already gone counts as removed.
    expect(await terminals.deletePty(pty.id)).toBe(true);

    expect(kilo.requests.map(({ method, path, body }) => ({ method, path, body }))).toEqual([
      {
        method: 'POST',
        path: `/api/experimental/session/${sessionId}/terminal`,
        body: {
          args: [],
          cwd: directory,
          title: 'Workspace terminal',
          env: { TERM_PROGRAM: 'cloud' },
        },
      },
      {
        method: 'PUT',
        path: '/api/experimental/persistent-pty/pty_persistent_1',
        body: { size: { cols: 120, rows: 40 } },
      },
      {
        method: 'DELETE',
        path: '/api/experimental/persistent-pty/pty_persistent_1',
        body: undefined,
      },
      {
        method: 'DELETE',
        path: '/api/experimental/persistent-pty/pty_persistent_1',
        body: undefined,
      },
    ]);
    expect(kilo.requests.some(request => request.path.startsWith('/api/pty'))).toBe(false);
  });

  it('greets each connection with the snapshot and streams from where it ends', async () => {
    const state = { ptys: new Map<string, 'running' | 'exited'>() };
    const kilo = startKilo(state);
    const { terminals } = terminalsFor(kilo.url);
    const pty = await terminals.createPty({ sessionId, cwd: directory, title: 't', env: {} });

    const connection = await terminals.connectPty(pty.id, directory, 'bridge-generation-1');
    await new Promise((resolve, reject) => {
      connection.socket.onopen = resolve;
      connection.socket.onerror = reject;
    });
    connection.socket.close(1000);

    expect(JSON.parse(connection.greeting ?? '')).toEqual({
      type: 'snapshot',
      size: { cols: 100, rows: 30 },
      checkpoint: 'c2NyZWVu',
    });
    const [upgrade] = kilo.upgrades;
    expect(upgrade?.authorization).toBe(authorization);
    expect(Object.fromEntries(upgrade?.search ?? [])).toEqual({
      cursor: '1234',
      attachment_id: 'bridge-generation-1',
      takeover: 'true',
      input_protocol: '1',
    });
  });

  it('reports busy while a created terminal runs in the directory', async () => {
    const state = { ptys: new Map<string, 'running' | 'exited'>() };
    const kilo = startKilo(state);
    const { terminals } = terminalsFor(kilo.url);
    const signal = AbortSignal.timeout(5000);

    expect(await terminals.isIdle(directory, signal)).toBe(true);
    const pty = await terminals.createPty({ sessionId, cwd: directory, title: 't', env: {} });
    expect(await terminals.isIdle(directory, signal)).toBe(false);
    expect(await terminals.isIdle('/workspace/other', signal)).toBe(true);
    state.ptys.set(pty.id, 'exited');
    expect(await terminals.isIdle(directory, signal)).toBe(true);

    const gone = await terminals.createPty({ sessionId, cwd: directory, title: 'gone', env: {} });
    state.ptys.delete(gone.id);
    const beforeProbe = kilo.requests.length;
    expect(await terminals.isIdle(directory, signal)).toBe(true);
    expect(await terminals.isIdle(directory, signal)).toBe(true);
    expect(kilo.requests.slice(beforeProbe).map(({ path }) => path)).toEqual([
      `/api/experimental/persistent-pty/${gone.id}`,
    ]);
  });

  it('keeps persistent PTY liveness synchronized across reads and observations', async () => {
    const state = { ptys: new Map<string, 'running' | 'exited'>() };
    const kilo = startKilo(state);
    const { terminals } = terminalsFor(kilo.url);
    const signal = AbortSignal.timeout(5000);

    const first = await terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'first',
      env: {},
    });
    expect(await terminals.getPtyStatus(first.id, directory)).toBe('running');
    terminals.markPtyExited(first.id, directory);
    expect(await terminals.getPtyStatus(first.id, directory)).toBe('exited');
    expect(await terminals.isIdle(directory, signal)).toBe(true);

    const second = await terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'second',
      env: {},
    });
    state.ptys.set(second.id, 'exited');
    const resized = await terminals.resizePty(second.id, { cols: 80, rows: 24 });
    expect(resized.status).toBe('exited');
    expect(await terminals.getPtyStatus(second.id, directory)).toBe('exited');
    expect(await terminals.isIdle(directory, signal)).toBe(true);

    const third = await terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'third',
      env: {},
    });
    state.ptys.delete(third.id);
    expect(await terminals.getPtyStatus(third.id, directory)).toBeUndefined();
    expect(await terminals.isIdle(directory, signal)).toBe(true);
  });

  it('keeps an observed exit monotonic when a delayed running response arrives', async () => {
    const state: {
      ptys: Map<string, 'running' | 'exited'>;
      beforePtyRead?: () => Promise<void>;
      beforePtyResize?: () => Promise<void>;
      beforePtySnapshot?: () => Promise<void>;
    } = { ptys: new Map() };
    const kilo = startKilo(state);
    const { terminals } = terminalsFor(kilo.url);
    const signal = AbortSignal.timeout(5000);

    const first = await terminals.createPty({ sessionId, cwd: directory, title: 'first', env: {} });
    const readStarted = Promise.withResolvers<void>();
    const readGate = Promise.withResolvers<void>();
    state.beforePtyRead = async () => {
      readStarted.resolve();
      await readGate.promise;
    };
    const pendingStatus = terminals.getPtyStatus(first.id, directory);
    await readStarted.promise;
    terminals.markPtyExited(first.id, directory);
    readGate.resolve();
    expect(await pendingStatus).toBe('exited');
    expect(terminals.peekPtyStatus(first.id, directory)).toBe('exited');
    expect(await terminals.isIdle(directory, signal)).toBe(true);

    const second = await terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'second',
      env: {},
    });
    const resizeStarted = Promise.withResolvers<void>();
    const resizeGate = Promise.withResolvers<void>();
    state.beforePtyResize = async () => {
      resizeStarted.resolve();
      await resizeGate.promise;
    };
    const pendingResize = terminals.resizePty(second.id, { cols: 80, rows: 24 });
    await resizeStarted.promise;
    terminals.markPtyExited(second.id, directory);
    resizeGate.resolve();
    expect((await pendingResize).status).toBe('exited');
    expect(terminals.peekPtyStatus(second.id, directory)).toBe('exited');

    const third = await terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'third',
      env: {},
    });
    const snapshotStarted = Promise.withResolvers<void>();
    const snapshotGate = Promise.withResolvers<void>();
    state.beforePtySnapshot = async () => {
      snapshotStarted.resolve();
      await snapshotGate.promise;
    };
    const pendingConnect = terminals.connectPty(third.id, directory, 'delayed-exit');
    await snapshotStarted.promise;
    terminals.markPtyExited(third.id, directory);
    snapshotGate.resolve();
    const connection = await pendingConnect;
    expect(connection.status).toBe('exited');
    expect(terminals.peekPtyStatus(third.id, directory)).toBe('exited');
    await new Promise((resolve, reject) => {
      connection.socket.onopen = resolve;
      connection.socket.onerror = reject;
    });
    connection.socket.close(1000);
  });

  it('checks live terminal statuses concurrently', async () => {
    const bothReadsStarted = Promise.withResolvers<void>();
    let reads = 0;
    const ptys = new Map<string, 'running' | 'exited'>();
    const kilo = startKilo({
      ptys,
      beforePtyRead: async () => {
        if (++reads === 2) bothReadsStarted.resolve();
        await bothReadsStarted.promise;
      },
    });
    const { terminals } = terminalsFor(kilo.url);
    const first = await terminals.createPty({ sessionId, cwd: directory, title: 'a', env: {} });
    await terminals.createPty({ sessionId, cwd: directory, title: 'b', env: {} });
    ptys.set(first.id, 'exited');

    try {
      expect(await terminals.isIdle(directory, AbortSignal.timeout(1000))).toBe(false);
      expect(reads).toBe(2);
    } finally {
      bothReadsStarted.resolve();
    }
  });

  it('closes every session terminal in a directory', async () => {
    const state = { ptys: new Map<string, 'running' | 'exited'>() };
    const kilo = startKilo(state);
    const kilo2 = terminalsFor(kilo.url);
    await kilo2.terminals.createPty({ sessionId, cwd: directory, title: 'a', env: {} });
    await kilo2.terminals.createPty({ sessionId, cwd: directory, title: 'b', env: {} });

    await kilo2.closeDirectory(directory);

    expect(state.ptys.size).toBe(0);
    expect(await kilo2.terminals.isIdle(directory, AbortSignal.timeout(5000))).toBe(true);
  });

  it('deletes session terminals with bounded concurrency', async () => {
    const ptys = new Map<string, FakePty>();
    const barrier = concurrencyBarrier(TERMINAL_CLEANUP_CONCURRENCY);
    const api = fakeApi({ ptys, beforePtyDelete: () => barrier.wait() });
    const kilo2 = terminalsForApi(api);
    for (let index = 0; index < 6; index += 1) {
      await kilo2.terminals.createPty({ sessionId, cwd: directory, title: `t${index}`, env: {} });
    }

    try {
      await kilo2.removeSessionTerminals(sessionId);
    } finally {
      barrier.release();
    }

    expect(TERMINAL_CLEANUP_CONCURRENCY).toBe(4);
    expect(barrier.peak).toBe(TERMINAL_CLEANUP_CONCURRENCY);
    expect(ptys.size).toBe(0);
  });

  it('closes sessions with bounded concurrency', async () => {
    const sessions = ['ses_1', 'ses_2', 'ses_3', 'ses_4', 'ses_5', 'ses_6'];
    const ptys = new Map<string, FakePty>();
    const listBarrier = concurrencyBarrier(TERMINAL_CLEANUP_CONCURRENCY);
    const deleteBarrier = concurrencyBarrier(TERMINAL_CLEANUP_CONCURRENCY);
    const api = fakeApi({
      ptys,
      beforeSessionList: () => listBarrier.wait(),
      beforePtyDelete: () => deleteBarrier.wait(),
    });
    const kilo2 = terminalsForApi(api, sessions);
    for (const owner of sessions) {
      for (let index = 0; index < 2; index += 1) {
        await kilo2.terminals.createPty({
          sessionId: owner,
          cwd: directory,
          title: `${owner}-${index}`,
          env: {},
        });
      }
    }

    try {
      await kilo2.closeDirectory(directory);
    } finally {
      listBarrier.release();
      deleteBarrier.release();
    }

    expect(TERMINAL_CLEANUP_CONCURRENCY).toBe(4);
    expect(listBarrier.peak).toBe(TERMINAL_CLEANUP_CONCURRENCY);
    expect(deleteBarrier.peak).toBe(TERMINAL_CLEANUP_CONCURRENCY);
    expect(ptys.size).toBe(0);
  });

  it('removes only fallback tracked terminals in the directory with bounded concurrency', async () => {
    const ptys = new Map<string, FakePty>();
    const barrier = concurrencyBarrier(TERMINAL_CLEANUP_CONCURRENCY);
    const api = fakeApi({ ptys, beforePtyDelete: () => barrier.wait() });
    const kilo2 = terminalsForApi(api, []);
    for (let index = 0; index < 6; index += 1) {
      await kilo2.terminals.createPty({
        sessionId,
        cwd: directory,
        title: `tracked-${index}`,
        env: {},
      });
    }
    const other = await kilo2.terminals.createPty({
      sessionId,
      cwd: '/workspace/other',
      title: 'other',
      env: {},
    });

    try {
      await kilo2.closeDirectory(directory);
    } finally {
      barrier.release();
    }

    expect(TERMINAL_CLEANUP_CONCURRENCY).toBe(4);
    expect(barrier.peak).toBe(TERMINAL_CLEANUP_CONCURRENCY);
    expect([...ptys.keys()]).toEqual([other.id]);
  });

  it('rejects owner mismatches before deleting any session terminals', async () => {
    const ptys = new Map<string, 'running' | 'exited'>([
      ['pty_owned', 'running'],
      ['pty_foreign', 'running'],
    ]);
    const owners = new Map<string, string>([['pty_foreign', 'ses_other']]);
    const diagnostics: unknown[] = [];
    const kilo = startKilo({
      ptys,
      owners,
      listedPtysFor: () => ['pty_owned', 'pty_foreign'],
    });
    const kilo2 = terminalsFor(kilo.url, [sessionId], (_event, fields) => {
      diagnostics.push(fields.terminalFailureCode);
    });

    const failure = await expectRejection(kilo2.removeSessionTerminals(sessionId));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('belongs to another session');

    expect(diagnostics).toEqual(['cleanup_owner_mismatch']);
    expect(ptys.size).toBe(2);
    expect(kilo.requests.some(request => request.method === 'DELETE')).toBe(false);
  });

  it('rejects oversized session terminal lists before deleting any terminals', async () => {
    const ids = Array.from({ length: 65 }, (_, index) => `pty_${index}`);
    const ptys = new Map<string, 'running' | 'exited'>(ids.map(id => [id, 'running']));
    const diagnostics: unknown[] = [];
    const kilo = startKilo({ ptys, listedPtysFor: () => ids });
    const kilo2 = terminalsFor(kilo.url, [sessionId], (_event, fields) => {
      diagnostics.push(fields.terminalFailureCode);
    });

    const failure = await expectRejection(kilo2.removeSessionTerminals(sessionId));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('bounded window');

    expect(diagnostics).toEqual(['cleanup_limit_exceeded']);
    expect(ptys.size).toBe(65);
    expect(kilo.requests.some(request => request.method === 'DELETE')).toBe(false);
  });

  it('isolates session cleanup failures and keeps directory-scoped fallback cleanup', async () => {
    const ptys = new Map<string, 'running' | 'exited'>([
      ['pty_failing', 'running'],
      ['pty_healthy', 'running'],
    ]);
    const owners = new Map<string, string>([
      ['pty_failing', 'ses_failing'],
      ['pty_healthy', 'ses_healthy'],
    ]);
    const diagnostics: unknown[] = [];
    const kilo = startKilo({
      ptys,
      owners,
      knownSessions: [sessionId, 'ses_failing', 'ses_healthy'],
      listedPtysFor: owner =>
        owner === 'ses_failing' ? ['pty_failing'] : owner === 'ses_healthy' ? ['pty_healthy'] : [],
      failDelete: id => (id === 'pty_failing' ? 500 : undefined),
    });
    const kilo2 = terminalsFor(kilo.url, ['ses_failing', 'ses_healthy'], (_event, fields) => {
      diagnostics.push(fields.terminalFailureCode);
    });
    const fallback = await kilo2.terminals.createPty({
      sessionId,
      cwd: directory,
      title: 'fallback',
      env: {},
    });
    const foreign = await kilo2.terminals.createPty({
      sessionId,
      cwd: '/workspace/other',
      title: 'foreign',
      env: {},
    });

    await kilo2.closeDirectory(directory);

    expect(diagnostics).toEqual(['cleanup_delete_failed']);
    expect(ptys.has('pty_failing')).toBe(true);
    expect(ptys.has('pty_healthy')).toBe(false);
    expect(ptys.has(fallback.id)).toBe(false);
    expect(ptys.has(foreign.id)).toBe(true);
  });

  it('does not abort sibling deletions when one terminal delete fails', async () => {
    const ptys = new Map<string, 'running' | 'exited'>([
      ['pty_failing', 'running'],
      ['pty_sibling', 'running'],
    ]);
    let deleteStarts = 0;
    const bothStarted = Promise.withResolvers<void>();
    const diagnostics: unknown[] = [];
    const kilo = startKilo({
      ptys,
      listedPtysFor: () => ['pty_failing', 'pty_sibling'],
      beforePtyDelete: async id => {
        deleteStarts += 1;
        if (deleteStarts === 2) bothStarted.resolve();
        await bothStarted.promise;
        if (id === 'pty_sibling') await new Promise(resolve => setTimeout(resolve, 25));
      },
      failDelete: id => (id === 'pty_failing' ? 500 : undefined),
    });
    const kilo2 = terminalsFor(kilo.url, [sessionId], (_event, fields) => {
      diagnostics.push(fields.terminalFailureCode);
    });

    expect(await expectRejection(kilo2.removeSessionTerminals(sessionId))).toBeInstanceOf(Error);

    expect(ptys.has('pty_sibling')).toBe(false);
    expect(ptys.has('pty_failing')).toBe(true);
    expect(diagnostics).toEqual(['cleanup_delete_failed']);
  });

  it('continues session cleanup and removes unlisted exited PTYs after a session list fails', async () => {
    const ptys = new Map<string, 'running' | 'exited'>([['pty_untracked', 'running']]);
    const kilo = startKilo({ ptys, listedPtys: ['pty_untracked'] });
    const kilo2 = terminalsFor(kilo.url, ['ses_unavailable', sessionId]);
    const pty = await kilo2.terminals.createPty({ sessionId, cwd: directory, title: 't', env: {} });
    ptys.set(pty.id, 'exited');
    expect(await kilo2.terminals.isIdle(directory, AbortSignal.timeout(5000))).toBe(true);

    await kilo2.closeDirectory(directory);

    expect(ptys.size).toBe(0);
  });
});
