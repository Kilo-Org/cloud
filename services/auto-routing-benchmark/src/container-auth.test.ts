import { EventEmitter } from 'node:events';
import type { ServerOptions } from 'node:http';
import { PassThrough, Readable, Writable } from 'node:stream';
import {
  BENCHMARK_ADMISSION_HEADER,
  BENCHMARK_CASE_INFERENCE_PATH,
  BENCHMARK_CASE_PROTOCOL_ENV,
  BENCHMARK_CASE_STOP_HEADER,
  BENCHMARK_CASE_TTL_MS,
  BENCHMARK_CASE_STOP_REASONS,
  BENCHMARK_INFERENCE_APIS,
  DEFAULT_BENCHMARK_ORG_ID,
  benchmarkCaseProtocolConfig,
} from '@kilocode/auto-routing-contracts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { deciderCliPrompt } from './cli-runner';
import { DECIDER_CASES, FRONTIER_CASES } from './datasets/decider-cases';

type ContainerChild = EventEmitter & {
  pid: number;
  stdout: EventEmitter;
  stderr: EventEmitter;
  stdin: { on: (event: string, listener: () => void) => void; end: (data: string) => void };
  kill: (signal: string) => void;
};

const mocks = vi.hoisted(() => ({
  handler: undefined as undefined | ((req: unknown, res: unknown) => void),
  // The case-inference reverse proxy starts its own server; tests drive it directly.
  proxyHandler: undefined as undefined | ((req: unknown, res: unknown) => void),
  proxyPort: 0,
  listen: vi.fn(),
  serverListen: vi.fn(),
  sigterm: undefined as undefined | (() => void),
  serverOptions: undefined as undefined | ServerOptions,
  spawn: vi.fn(),
  mkdtemp: vi.fn(),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
  rm: vi.fn(),
  chmod: vi.fn(),
  chown: vi.fn(),
  lstat: vi.fn(),
  readdir: vi.fn(),
  readFile: vi.fn(),
  close: vi.fn(),
  proxyClose: vi.fn(),
  proxyCloseAll: vi.fn(),
  exit: vi.fn<typeof process.exit>(),
  kill: vi.fn<typeof process.kill>(),
  children: [] as ContainerChild[],
}));

vi.mock('node:http', () => ({
  createServer: (
    optionsOrHandler: ServerOptions | ((req: unknown, res: unknown) => void),
    maybeHandler?: (req: unknown, res: unknown) => void
  ) => {
    // The runner's own server passes (options, handler); the case-inference proxy passes
    // only a handler and asks the OS for a port.
    if (typeof optionsOrHandler === 'function') {
      mocks.proxyHandler = optionsOrHandler;
      return {
        listen: (_port: number, _host: string, ready: () => void) => {
          mocks.proxyPort += 1;
          ready();
        },
        address: () => ({ port: mocks.proxyPort }),
        once: vi.fn(),
        close: (done: () => void) => {
          mocks.proxyClose();
          done();
        },
        closeAllConnections: mocks.proxyCloseAll,
      };
    }
    mocks.serverOptions = optionsOrHandler;
    mocks.handler = maybeHandler;
    return { listen: mocks.serverListen, close: mocks.close };
  },
}));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('node:fs/promises', () => ({
  mkdtemp: mocks.mkdtemp,
  mkdir: mocks.mkdir,
  writeFile: mocks.writeFile,
  rm: mocks.rm,
  chmod: mocks.chmod,
  chown: mocks.chown,
  lstat: mocks.lstat,
  readdir: mocks.readdir,
  readFile: mocks.readFile,
}));

function createChild() {
  const child = Object.assign(new EventEmitter(), {
    pid: 12345,
    stdout: new EventEmitter(),
    stderr: new EventEmitter(),
    stdin: { on: vi.fn(), end: vi.fn() },
    kill: vi.fn(),
  });
  mocks.children.push(child);
  return child;
}

const runBody = {
  model: 'test-model',
  prompt: 'test prompt',
  kiloToken: 'test-benchmark-token',
  kiloApiUrl: 'https://example.test',
  orgId: 'test-org',
  variant: 'high',
};

const resultCallback = {
  url: 'https://bench.test/container/case-result',
  authorization: 'Bearer case-result-capability',
  claim: 'case-result-claim',
  execution: {
    runId: 'test-run',
    model: runBody.model,
    variant: runBody.variant,
    rep: 0,
    caseId: 'test-case',
    token: 'test-claim-token',
  },
};

const caseContext = {
  runId: resultCallback.execution.runId,
  model: resultCallback.execution.model,
  variant: resultCallback.execution.variant,
  rep: resultCallback.execution.rep,
  caseId: resultCallback.execution.caseId,
  attemptStartedAt: null,
  retried: false,
};

type ContainerResponse = {
  status: number;
  body: {
    exitCode?: number;
    durationMs?: number;
    stderrTail?: string;
    stdoutLines?: string[];
    timedOut?: boolean;
    inferenceAttempted?: boolean;
    error?: string;
    stop?: { reason: string; status: number };
  };
};

const CONTROL_TOKEN_HEADER = 'x-kilo-benchmark-control-token';
const CONTROL_TOKEN = 'test-control-token';

function request(
  url: string,
  body?: unknown,
  stream?: Readable,
  {
    autoFinish = true,
    method = 'POST',
    headers = { [CONTROL_TOKEN_HEADER]: CONTROL_TOKEN },
  }: { autoFinish?: boolean; method?: string; headers?: Record<string, string> } = {}
) {
  const req = Object.assign(
    stream ?? Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]),
    { method, url, headers }
  );
  let status = 0;
  const res = Object.assign(new EventEmitter(), {
    headers: {} as Record<string, string>,
    writeHead: vi.fn((code: number, headers?: Record<string, string>) => {
      status = code;
      res.headers = headers ?? {};
    }),
    end: vi.fn((payload: string) => {
      res.emit('result', { status, body: JSON.parse(payload) });
      if (autoFinish) res.emit('finish');
    }),
    destroy: vi.fn((): void => {
      res.emit('close');
    }),
  });
  const done = new Promise<ContainerResponse>(resolve => res.once('result', resolve));
  if (!mocks.handler) throw new Error('Container handler was not installed');
  mocks.handler(req, res);
  return { req, res, done };
}

async function loadServer() {
  const serverPath = '../container/server.mjs';
  // Each test imports fresh module state to exercise process startup and shutdown.
  await import(serverPath);
}

function beginProxyRequest(
  method: string,
  url: string,
  reqBody: string | Readable = '',
  headers = {}
) {
  if (!mocks.proxyHandler) throw new Error('proxy server was not started');
  const stream = typeof reqBody === 'string' ? Readable.from([Buffer.from(reqBody)]) : reqBody;
  const req = Object.assign(stream, { method, url, headers });
  let status = 0;
  const chunks: Buffer[] = [];
  const res = Object.assign(
    new Writable({
      write(chunk: Buffer, _encoding, done) {
        chunks.push(chunk);
        done();
      },
    }),
    {
      headersSent: false,
      writeHead(code: number) {
        status = code;
        this.headersSent = true;
      },
    }
  );
  const done = Promise.withResolvers<{ status: number; body: string }>();
  res.once('finish', () => done.resolve({ status, body: Buffer.concat(chunks).toString('utf8') }));
  mocks.proxyHandler(req, res);
  return { res, done: done.promise };
}

function proxyRequest(method: string, url: string, body?: string) {
  return beginProxyRequest(method, url, body).done;
}

async function flushServer() {
  await new Promise<void>(resolve => setImmediate(resolve));
}

function stopServer() {
  if (!mocks.sigterm) throw new Error('SIGTERM handler was not installed');
  mocks.sigterm();
}

// Checks every four-character window of the case key across the returned text.
function expectNoKeyWindow(body: unknown) {
  const payload = JSON.stringify(body);
  const { kiloToken } = runBody;
  for (let index = 0; index + 4 <= kiloToken.length; index += 1) {
    expect(payload).not.toContain(kiloToken.slice(index, index + 4));
  }
}

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv('KILO_BENCHMARK_CONTROL_TOKEN', CONTROL_TOKEN);
  vi.stubEnv('KILO_BENCHMARK_CASE_TTL_MS', String(BENCHMARK_CASE_TTL_MS));
  vi.stubEnv('KILO_BENCHMARK_DEFAULT_ORG_ID', DEFAULT_BENCHMARK_ORG_ID);
  vi.stubEnv(BENCHMARK_CASE_PROTOCOL_ENV, JSON.stringify(benchmarkCaseProtocolConfig()));
  vi.stubEnv('KILO_BENCHMARK_CHILD_UID', '10001');
  vi.stubEnv('KILO_BENCHMARK_CHILD_GID', '10001');
  vi.stubEnv('PORT', '');
  mocks.handler = undefined;
  mocks.proxyHandler = undefined;
  mocks.proxyPort = 40999;
  mocks.sigterm = undefined;
  mocks.serverOptions = undefined;
  mocks.serverListen.mockReset();
  mocks.children = [];
  mocks.spawn.mockReset().mockImplementation(createChild);
  mocks.mkdtemp.mockReset().mockResolvedValue('/tmp/benchmark-auth-test');
  mocks.mkdir.mockReset().mockResolvedValue(undefined);
  mocks.writeFile.mockReset().mockResolvedValue(undefined);
  mocks.rm.mockReset().mockResolvedValue(undefined);
  mocks.chmod.mockReset().mockResolvedValue(undefined);
  mocks.chown.mockReset().mockResolvedValue(undefined);
  mocks.lstat.mockReset().mockResolvedValue({ uid: 0 });
  mocks.readdir.mockReset().mockResolvedValue([]);
  mocks.readFile.mockReset().mockRejectedValue(new Error('missing'));
  mocks.close.mockReset();
  mocks.proxyClose.mockClear();
  mocks.proxyCloseAll.mockClear();
  mocks.exit.mockReset();
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(process, 'exit').mockImplementation(mocks.exit);
  mocks.kill.mockReset().mockReturnValue(true);
  vi.spyOn(process, 'kill').mockImplementation(mocks.kill);
  const originalOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation((event, listener) => {
    if (event === 'SIGTERM') {
      mocks.sigterm = listener;
      return process;
    }
    return originalOn(event, listener);
  });
});

afterEach(async () => {
  mocks.spawn.mockImplementation(() => {
    throw new Error('test cleanup');
  });
  for (const child of mocks.children) child.emit('close', 0);
  await flushServer();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  ['unset', undefined],
  ['empty', ''],
])('defaults the runner port to 3000 when PORT is %s', async (_label, raw) => {
  if (raw === undefined) delete process.env.PORT;
  else vi.stubEnv('PORT', raw);
  await loadServer();
  expect(mocks.serverListen).toHaveBeenCalledWith(3000, expect.any(Function));
  expect(process.env.PORT).toBeUndefined();
});

it('uses a custom PORT and keeps it from the child environment', async () => {
  vi.stubEnv('PORT', '4321');
  await loadServer();
  expect(mocks.serverListen).toHaveBeenCalledWith(4321, expect.any(Function));
  expect(process.env.PORT).toBeUndefined();
  const pending = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn.mock.calls[0][2].env.PORT).toBeUndefined();
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
});

it.each(['0', '-1', '65536', 'not-a-number', '3000.5', ' 3000', '03000'])(
  'fails closed on an invalid PORT configuration %j',
  async raw => {
    vi.stubEnv('PORT', raw);
    await expect(loadServer()).rejects.toThrow('PORT must be an integer between 1 and 65535');
    expect(process.env.PORT).toBeUndefined();
    expect(mocks.serverListen).not.toHaveBeenCalled();
  }
);

it('/health answers without the control-plane token', async () => {
  await loadServer();
  const response = await request('/health', undefined, undefined, {
    method: 'GET',
    headers: {},
    autoFinish: false,
  }).done;
  expect(response).toEqual({ status: 200, body: { ok: true } });
});

it('rejects non-health requests without a matching control-plane token before running', async () => {
  await loadServer();
  const missing = await request('/run', runBody, undefined, { headers: {} }).done;
  expect(missing).toEqual({ status: 401, body: { error: 'unauthorized' } });
  const wrongLength = await request('/run', runBody, undefined, {
    headers: { [CONTROL_TOKEN_HEADER]: 'short' },
  }).done;
  expect(wrongLength).toEqual({ status: 401, body: { error: 'unauthorized' } });
  const wrong = await request('/run', runBody, undefined, {
    headers: { [CONTROL_TOKEN_HEADER]: 'x'.repeat(CONTROL_TOKEN.length) },
  }).done;
  expect(wrong).toEqual({ status: 401, body: { error: 'unauthorized' } });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('fails closed with 503 when the control-plane token is unconfigured', async () => {
  vi.stubEnv('KILO_BENCHMARK_CONTROL_TOKEN', '');
  await loadServer();
  const response = await request('/run', runBody).done;
  expect(response).toEqual({ status: 503, body: { error: 'control plane unconfigured' } });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('removes the control-plane token from process.env and never gives it to the child', async () => {
  vi.stubEnv('KILO_BENCHMARK_CONTROL_TOKEN', 'control-secret');
  await loadServer();
  expect(process.env.KILO_BENCHMARK_CONTROL_TOKEN).toBeUndefined();
  const pending = request('/run', runBody, undefined, {
    headers: { [CONTROL_TOKEN_HEADER]: 'control-secret' },
  });
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.spawn.mock.calls[0][2].env.KILO_BENCHMARK_CONTROL_TOKEN).toBeUndefined();
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
});

it('/run sends the prompt on stdin and disables automatic ingest while preserving authentication', async () => {
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.spawn.mock.calls[0][0]).toBe('kilo');
  expect(mocks.spawn.mock.calls[0][1]).toEqual([
    'run',
    '--format',
    'json',
    '--auto',
    '-m',
    'kilo/test-model',
    '--variant',
    'high',
  ]);
  const options = mocks.spawn.mock.calls[0][2];
  expect(options.stdio).toEqual(['pipe', 'pipe', 'pipe']);
  expect(mocks.children[0].stdin.end).toHaveBeenCalledWith('test prompt');
  expect(options.env.KILO_DISABLE_SESSION_INGEST).toBe('1');
  expect(options.env.KILO_API_URL).toBe('https://example.test');
  expect(options.env.KILO_ORG_ID).toBe('test-org');
  expect(JSON.parse(options.env.KILO_AUTH_CONTENT)).toEqual({
    kilo: { type: 'api', key: 'test-benchmark-token', organizationId: 'test-org' },
  });
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
});

it('drops privileges and gives each case a sanitized environment and private state directories', async () => {
  vi.stubEnv('INHERITED_SECRET', 'do-not-leak');
  vi.stubEnv('KILO_AUTH_CONTENT', 'inherited-auth');
  vi.stubEnv('KILO_DISABLE_AUTOUPDATE', '1');
  vi.stubEnv('PORT', '4321');
  await loadServer();
  expect(process.env.PORT).toBeUndefined();
  expect(mocks.serverListen).toHaveBeenCalledWith(4321, expect.any(Function));
  const pending = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  const options = mocks.spawn.mock.calls[0][2];
  expect(options.uid).toBe(10001);
  expect(options.gid).toBe(10001);
  expect(options.env.INHERITED_SECRET).toBeUndefined();
  expect(options.env.KILO_AUTH_CONTENT).not.toContain('inherited-auth');
  expect(options.env.KILO_DISABLE_AUTOUPDATE).toBe('1');
  const home = '/tmp/benchmark-auth-test/home';
  expect(options.env).toMatchObject({
    HOME: home,
    XDG_CONFIG_HOME: `${home}/.config`,
    XDG_DATA_HOME: `${home}/.local/share`,
    XDG_CACHE_HOME: `${home}/.cache`,
    XDG_STATE_HOME: `${home}/.local/state`,
    TMPDIR: `${home}/tmp`,
  });
  expect(options.env.PORT).toBeUndefined();
  for (const dir of [
    '/tmp/benchmark-auth-test',
    home,
    `${home}/.local`,
    `${home}/.config`,
    `${home}/.local/share`,
    `${home}/.cache`,
    `${home}/.local/state`,
    `${home}/tmp`,
  ]) {
    expect(mocks.chown).toHaveBeenCalledWith(dir, 10001, 10001);
    expect(mocks.chmod).toHaveBeenCalledWith(dir, 0o700);
  }
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
  expect(mocks.rm).toHaveBeenCalledWith('/tmp/benchmark-auth-test', {
    recursive: true,
    force: true,
  });
});

it('uses the image-configured bench uid/gid and removes the identity variables from the child environment', async () => {
  vi.stubEnv('KILO_BENCHMARK_CHILD_UID', '20002');
  vi.stubEnv('KILO_BENCHMARK_CHILD_GID', '20003');
  await loadServer();
  expect(process.env.KILO_BENCHMARK_CHILD_UID).toBeUndefined();
  expect(process.env.KILO_BENCHMARK_CHILD_GID).toBeUndefined();
  const pending = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  const options = mocks.spawn.mock.calls[0][2];
  expect(options.uid).toBe(20002);
  expect(options.gid).toBe(20003);
  expect(options.env.KILO_BENCHMARK_CHILD_UID).toBeUndefined();
  expect(options.env.KILO_BENCHMARK_CHILD_GID).toBeUndefined();
  expect(mocks.chown).toHaveBeenCalledWith('/tmp/benchmark-auth-test', 20002, 20003);
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
});

it.each([
  ['missing uid', undefined, '10001'],
  ['missing gid', '10001', undefined],
  ['zero uid', '0', '10001'],
  ['negative gid', '10001', '-1'],
  ['non-numeric uid', 'not-a-number', '10001'],
  ['leading-zero gid', '10001', '010001'],
  ['overflowing uid', '4294967296', '10001'],
])('fails closed on an invalid bench identity (%s)', async (_label, uid, gid) => {
  if (uid === undefined) {
    delete process.env.KILO_BENCHMARK_CHILD_UID;
  } else {
    vi.stubEnv('KILO_BENCHMARK_CHILD_UID', uid);
  }
  if (gid === undefined) {
    delete process.env.KILO_BENCHMARK_CHILD_GID;
  } else {
    vi.stubEnv('KILO_BENCHMARK_CHILD_GID', gid);
  }
  await expect(loadServer()).rejects.toThrow('must be a positive 32-bit integer');
  expect(process.env.KILO_BENCHMARK_CHILD_UID).toBeUndefined();
  expect(process.env.KILO_BENCHMARK_CHILD_GID).toBeUndefined();
});

it('reaps surviving child-user processes and purges shared temp state after a case settles', async () => {
  let processReaped = false;
  mocks.readdir.mockImplementation(async path => {
    if (path === '/proc') {
      return processReaped ? ['1', '201', '202', '300'] : ['1', '200', '201', '202', '300'];
    }
    if (path === '/tmp') return ['leftover', 'root-dir', 'link'];
    if (path === '/tmp/root-dir') return ['nested'];
    if (path === '/dev/shm') return ['shared-leftover'];
    if (path === '/run/lock') return ['lock-leftover'];
    if (path === '/dev/mqueue') return ['queue-leftover'];
    return [];
  });
  mocks.readFile.mockImplementation(async path => {
    if (path === '/proc/200/status') {
      return 'Name:\tkilo\nUid:\t10001\t10001\t10001\t10001\nState:\tS (sleeping)\n';
    }
    if (path === '/proc/201/status') {
      return 'Name:\tkilo-helper\nUid:\t0\t0\t0\t0\nState:\tS (sleeping)\n';
    }
    if (path === '/proc/202/status') {
      return 'Name:\tkilo-zombie\nUid:\t10001\t10001\t10001\t10001\nState:\tZ (zombie)\n';
    }
    if (path === '/proc/1/status') {
      return 'Name:\tinit\nUid:\t0\t0\t0\t0\nState:\tS (sleeping)\n';
    }
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  });
  mocks.lstat.mockImplementation(async path => {
    if (
      path === '/tmp/leftover' ||
      path === '/tmp/root-dir/nested' ||
      path === '/dev/shm/shared-leftover' ||
      path === '/run/lock/lock-leftover' ||
      path === '/dev/mqueue/queue-leftover'
    ) {
      return { uid: 10001 };
    }
    if (path === '/tmp/root-dir') return { uid: 0, isDirectory: () => true };
    if (path === '/tmp/link') return { uid: 10001, isSymbolicLink: () => true };
    return { uid: 0 };
  });
  mocks.kill.mockImplementation((pid, signal) => {
    if (pid === 200 && signal === 'SIGKILL') processReaped = true;
    return true;
  });
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
  expect(mocks.kill).toHaveBeenCalledWith(200, 'SIGSTOP');
  expect(mocks.kill).toHaveBeenCalledWith(200, 'SIGKILL');
  expect(mocks.kill).not.toHaveBeenCalledWith(201, 'SIGKILL');
  expect(mocks.kill).not.toHaveBeenCalledWith(202, 'SIGKILL');
  expect(mocks.kill).not.toHaveBeenCalledWith(1, 'SIGKILL');
  expect(mocks.rm).toHaveBeenCalledWith('/tmp/leftover', { recursive: true, force: true });
  expect(mocks.rm).toHaveBeenCalledWith('/tmp/root-dir/nested', {
    recursive: true,
    force: true,
  });
  expect(mocks.rm).toHaveBeenCalledWith('/tmp/link', { recursive: true, force: true });
  expect(mocks.rm).toHaveBeenCalledWith('/dev/shm/shared-leftover', {
    recursive: true,
    force: true,
  });
  expect(mocks.rm).toHaveBeenCalledWith('/run/lock/lock-leftover', {
    recursive: true,
    force: true,
  });
  expect(mocks.rm).toHaveBeenCalledWith('/dev/mqueue/queue-leftover', {
    recursive: true,
    force: true,
  });
  expect(mocks.rm).not.toHaveBeenCalledWith('/tmp/root-dir', expect.anything());
});

it('retires the slot, drains after the completed case, and never starts a queued CLI when a child-user process survives cleanup', async () => {
  mocks.readdir.mockImplementation(async path => {
    if (path === '/proc') return ['1', '200'];
    return [];
  });
  mocks.readFile.mockImplementation(async path => {
    if (path === '/proc/200/status') {
      return 'Name:\tkilo\nUid:\t10001\t10001\t10001\t10001\nState:\tS (sleeping)\n';
    }
    if (path === '/proc/1/status') {
      return 'Name:\tinit\nUid:\t0\t0\t0\t0\nState:\tS (sleeping)\n';
    }
    throw Object.assign(new Error('gone'), { code: 'ENOENT' });
  });
  await loadServer();
  const first = request('/run', runBody);
  const second = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  // The queued case must stay behind cleanup while the surviving process is reaped.
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(await first.done).toEqual({
    status: 200,
    body: {
      exitCode: 0,
      durationMs: expect.any(Number),
      stdoutLines: [],
      stderrTail: '',
      timedOut: false,
    },
  });
  expect(await second.done).toEqual({
    status: 503,
    body: { error: 'container is stopping' },
  });
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.mkdtemp).toHaveBeenCalledOnce();
});

it('retires the slot and refuses a queued case when case workspace removal fails', async () => {
  mocks.rm.mockImplementation(async path => {
    if (path === '/tmp/benchmark-auth-test') {
      throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    }
  });
  await loadServer();
  const first = request('/run', runBody);
  const second = request('/run', runBody);
  await flushServer();
  mocks.children[0].emit('close', 0);
  expect(await first.done).toEqual({
    status: 200,
    body: {
      exitCode: 0,
      durationMs: expect.any(Number),
      stdoutLines: [],
      stderrTail: '',
      timedOut: false,
    },
  });
  expect(await second.done).toEqual({
    status: 503,
    body: { error: 'container is stopping' },
  });
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.mkdtemp).toHaveBeenCalledOnce();
});

it('delivers a completed paid result and drains when post-case cleanup fails', async () => {
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(null, { status: 204 })
  );
  vi.stubGlobal('fetch', fetch);
  mocks.rm.mockImplementation(async path => {
    if (path === '/tmp/benchmark-auth-test') {
      throw Object.assign(new Error('permission denied'), { code: 'EPERM' });
    }
  });
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback });
  await flushServer();
  mocks.children[0].emit('close', 0);
  expect(await pending.done).toMatchObject({
    status: 200,
    body: { exitCode: 0, timedOut: false },
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
    execution: resultCallback.execution,
    outcome: {
      kind: 'completed',
      response: {
        exitCode: 0,
        durationMs: expect.any(Number),
        stdoutLines: [],
        stderrTail: '',
        timedOut: false,
      },
    },
  });
  await flushServer();
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('treats an already-absent workspace as cleaned and still runs the queued case', async () => {
  mocks.rm.mockRejectedValueOnce(Object.assign(new Error('not found'), { code: 'ENOENT' }));
  await loadServer();
  const first = request('/run', runBody);
  const second = request('/run', runBody);
  await flushServer();
  mocks.children[0].emit('close', 0);
  expect((await first.done).status).toBe(200);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  mocks.children[1].emit('close', 0);
  expect((await second.done).status).toBe(200);
});

it.each([
  ['an ordinary case keeps the inherited working directory', {}, '/app'],
  ['an isolated case runs in its own workspace', { isolated: true }, '/tmp/benchmark-auth-test'],
])('/run: %s', async (_kind, isolation, pwd) => {
  vi.stubEnv('PWD', '/app');
  await loadServer();
  const pending = request('/run', { ...runBody, ...isolation });
  await flushServer();
  const options = mocks.spawn.mock.calls[0][2];
  expect(options.cwd).toBe('/tmp/benchmark-auth-test');
  expect(options.env.PWD).toBe(pwd);
  mocks.children[0].emit('close', 0);
  expect((await pending.done).status).toBe(200);
});

it('/run rejects a non-boolean isolation flag', async () => {
  await loadServer();
  expect(await request('/run', { ...runBody, isolated: 'yes' }).done).toEqual({
    status: 400,
    body: { error: 'isolated must be a boolean when provided' },
  });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it.each([
  [
    'an ordinary case with spaces and quotes',
    DECIDER_CASES.find(c => !c.longContext && c.userPrompt.includes('"')),
  ],
  ['a long-context case over 128 KiB', FRONTIER_CASES.find(c => c.longContext)],
])('/run passes %s to the CLI byte for byte on stdin', async (_kind, benchCase) => {
  if (!benchCase) throw new Error('dataset needs the case');
  const prompt = deciderCliPrompt(benchCase);
  if (benchCase.longContext) expect(Buffer.byteLength(prompt)).toBeGreaterThan(128 * 1024);
  else expect(prompt).toMatch(/ .*"/s);
  await loadServer();
  const pending = request('/run', { ...runBody, prompt });
  await flushServer();
  const child = mocks.children[0];
  if (!child) throw new Error('CLI was not spawned');
  expect(child.stdin.end).toHaveBeenCalledExactlyOnceWith(prompt);
  expect(mocks.spawn.mock.calls[0][1]).not.toContain(prompt);
  child.emit('close', 0);
  expect((await pending.done).status).toBe(200);
});

it('/warmup only initializes the local database once, including concurrent callers', async () => {
  vi.stubEnv('KILO_AUTH_CONTENT', 'inherited-auth');
  vi.stubEnv('KILO_API_URL', 'https://inherited-provider.test');
  vi.stubEnv('KILO_ORG_ID', 'inherited-org');
  await loadServer();
  const first = request('/warmup', runBody);
  const second = request('/warmup');
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.spawn.mock.calls[0][0]).toBe('kilo');
  expect(mocks.spawn.mock.calls[0][1]).toEqual(['db', 'path']);
  const { env, stdio } = mocks.spawn.mock.calls[0][2];
  expect(stdio).toEqual(['ignore', 'pipe', 'pipe']);
  expect(env.KILO_DISABLE_SESSION_INGEST).toBe('1');
  expect(env.KILO_AUTH_CONTENT).toBeUndefined();
  expect(env.KILO_API_URL).toBeUndefined();
  expect(env.KILO_ORG_ID).toBeUndefined();
  mocks.children[0].emit('close', 0);
  const result = await first.done;
  expect(result).toEqual({
    status: 200,
    body: { exitCode: 0, durationMs: expect.any(Number) },
  });
  expect(await second.done).toEqual(result);
  expect(await request('/warmup').done).toEqual(result);
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it('retries a failed database initialization instead of caching its failure', async () => {
  await loadServer();
  const first = request('/warmup');
  await flushServer();
  mocks.children[0].emit('close', 1);
  expect((await first.done).body.exitCode).toBe(1);
  const retry = request('/warmup');
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  mocks.children[1].emit('close', 0);
  expect((await retry.done).body.exitCode).toBe(0);
  expect((await request('/warmup').done).body.exitCode).toBe(0);
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
});

it.each(['mkdtemp', 'spawn'] as const)(
  'settles a warmup %s rejection and lets the next request retry',
  async failure => {
    await loadServer();
    if (failure === 'mkdtemp') {
      mocks.mkdtemp.mockRejectedValueOnce(new Error('initialization failed'));
    } else {
      mocks.spawn.mockImplementationOnce(() => {
        throw new Error('initialization failed');
      });
    }
    expect(await request('/warmup').done).toEqual({
      status: 500,
      body: { error: 'initialization failed' },
    });
    if (failure === 'spawn') {
      expect(mocks.rm).toHaveBeenCalledWith('/tmp/benchmark-auth-test', {
        recursive: true,
        force: true,
      });
    }
    const retry = request('/warmup');
    await flushServer();
    expect(mocks.children).toHaveLength(1);
    mocks.children[0].emit('close', 0);
    expect((await retry.done).body.exitCode).toBe(0);
  }
);

it.each(['mkdtemp', 'spawn'] as const)(
  'settles a case %s rejection and refuses a queued case once shutdown begins',
  async failure => {
    await loadServer();
    if (failure === 'mkdtemp') {
      mocks.mkdtemp.mockRejectedValueOnce(new Error('case startup failed'));
    } else {
      mocks.spawn.mockImplementationOnce(() => {
        throw new Error('case startup failed');
      });
    }
    const first = request('/run', runBody);
    const second = request('/run', runBody);
    const third = request('/run', runBody);
    expect(await first.done).toEqual({
      status: 500,
      body: { error: 'case startup failed' },
    });
    await flushServer();
    expect(mocks.children).toHaveLength(1);
    stopServer();
    expect(mocks.exit).not.toHaveBeenCalled();
    mocks.children[0].emit('close', 0);
    expect((await second.done).body.exitCode).toBe(0);
    expect(await third.done).toEqual({ status: 503, body: { error: 'container is stopping' } });
    await flushServer();
    expect(mocks.children).toHaveLength(1);
    expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  }
);

it('settles an asynchronous spawn error once and redacts case authentication', async () => {
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  mocks.children[0].emit('error', new Error(`cannot spawn: ${runBody.kiloToken}`));
  mocks.children[0].emit('close', -1);
  expect(await pending.done).toMatchObject({
    status: 200,
    body: {
      exitCode: -1,
      stderrTail: '\nspawn error: cannot spawn: [redacted]',
      timedOut: false,
    },
  });
  expect(pending.res.end).toHaveBeenCalledOnce();
  expect(mocks.rm).toHaveBeenCalledOnce();
});

it('replaces the case credential in every captured stream it returns', async () => {
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  const eventLine = JSON.stringify({
    type: 'text',
    part: { text: `auth ${runBody.kiloToken}`, time: { end: 1 } },
  });
  const diagnosticLine = `diagnostic: ${runBody.kiloToken}`;
  const stderrText = `warning: ${runBody.kiloToken} rejected`;
  mocks.children[0].stdout.emit('data', Buffer.from(`${eventLine}\n${diagnosticLine}\n`));
  mocks.children[0].stderr.emit('data', Buffer.from(stderrText));
  mocks.children[0].emit('close', 0);
  const response = await pending.done;
  expect(response).toMatchObject({ status: 200 });
  expect(response.body).toMatchObject({
    exitCode: 0,
    timedOut: false,
    stdoutLines: [
      eventLine.replace(runBody.kiloToken, '[redacted]'),
      diagnosticLine.replace(runBody.kiloToken, '[redacted]'),
    ],
    stderrTail: stderrText.replace(runBody.kiloToken, '[redacted]'),
  });
  expect(JSON.stringify(response.body)).not.toContain(runBody.kiloToken);
});

it('keeps whole stdout lines at the 2 MB capture cap', async () => {
  // The container server keeps at most 2 MB of stdout; the retained text ends inside a line.
  const stdoutCap = 2 * 1024 * 1024;
  const { kiloToken } = runBody;
  const completeLines = 2045;
  const line = `${'x'.repeat(1024)}\n`;
  const retainedTailBytes = stdoutCap - completeLines * line.length;
  const tailLine = `${'x'.repeat(retainedTailBytes - 6)}${kiloToken.slice(0, 6)}${'y'.repeat(10)}`;
  // The cap keeps this line's first bytes only.
  expect(tailLine.slice(0, retainedTailBytes).endsWith(kiloToken.slice(0, 6))).toBe(true);
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  const child = mocks.children[0];
  if (!child) throw new Error('CLI was not spawned');
  child.stdout.emit('data', Buffer.from(`${line.repeat(completeLines)}${tailLine}`));
  child.stderr.emit('data', Buffer.from('warning: truncated case\n'));
  child.emit('close', 0);
  const response = await pending.done;
  expect(response).toMatchObject({ status: 200 });
  const stdoutLines = response.body.stdoutLines ?? [];
  expect(stdoutLines).toHaveLength(completeLines);
  for (const value of stdoutLines) expect(value).toMatch(/^x+$/u);
  expectNoKeyWindow(response.body);
});

it('keeps only whole lines before the stdout cap', async () => {
  // The key spans the whole tail line, which the cap cuts.
  const stdoutCap = 2 * 1024 * 1024;
  const { kiloToken } = runBody;
  const completeLines = 2045;
  const line = `${'x'.repeat(1024)}\n`;
  const retainedTailBytes = stdoutCap - completeLines * line.length;
  const prefixBytes = retainedTailBytes - kiloToken.length - 9;
  const tailLine = `${'x'.repeat(prefixBytes)}${kiloToken}${'x'.repeat(10)}`;
  expect(completeLines * line.length + tailLine.length).toBe(stdoutCap + 1);
  // The tail line that holds the key is the line the cap cuts.
  expect(tailLine.slice(0, retainedTailBytes - 9).endsWith(kiloToken)).toBe(true);
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  const child = mocks.children[0];
  if (!child) throw new Error('CLI was not spawned');
  child.stdout.emit('data', Buffer.from(`${line.repeat(completeLines)}${tailLine}`));
  child.stderr.emit('data', Buffer.from('warning: truncated case\n'));
  child.emit('close', 0);
  const response = await pending.done;
  expect(response).toMatchObject({ status: 200 });
  const stdoutLines = response.body.stdoutLines ?? [];
  expect(stdoutLines).toHaveLength(completeLines);
  for (const value of stdoutLines) expect(value).toMatch(/^x+$/u);
  expect(stdoutLines.join('\n')).not.toContain(kiloToken);
  expectNoKeyWindow(response.body);
});

it('keeps only whole lines at the start of the stderr tail', async () => {
  // The stderr cap keeps the last 4 KB, whose first line is partial.
  const stderrCap = 4 * 1024;
  const { kiloToken } = runBody;
  const suffix = kiloToken.slice(10);
  const retainedTail = `${suffix}\n${'z'.repeat(stderrCap - suffix.length - 1)}`;
  expect(retainedTail).toHaveLength(stderrCap);
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  const child = mocks.children[0];
  if (!child) throw new Error('CLI was not spawned');
  child.stderr.emit(
    'data',
    Buffer.from(`${'q'.repeat(10)}${kiloToken}${retainedTail.slice(suffix.length)}`)
  );
  child.emit('close', 0);
  const response = await pending.done;
  expect(response).toMatchObject({ status: 200 });
  expect(response.body.stderrTail).toBe('z'.repeat(stderrCap - suffix.length - 1));
  expect(response.body.stderrTail).not.toContain('q');
  expectNoKeyWindow(response.body);
});

it('keeps only whole lines after the stderr tail start', async () => {
  // The retained tail starts 9 characters before a whole line that must not survive.
  const stderrCap = 4 * 1024;
  const { kiloToken } = runBody;
  const padding = 9;
  const retainedTail = `${'q'.repeat(padding)}${kiloToken}\n${'z'.repeat(
    stderrCap - padding - kiloToken.length - 1
  )}`;
  expect(retainedTail).toHaveLength(stderrCap);
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  const child = mocks.children[0];
  if (!child) throw new Error('CLI was not spawned');
  child.stderr.emit('data', Buffer.from(`w${retainedTail}`));
  child.emit('close', 0);
  const response = await pending.done;
  expect(response).toMatchObject({ status: 200 });
  expect(response.body.stderrTail).toBe('z'.repeat(stderrCap - padding - kiloToken.length - 1));
  expect(response.body.stderrTail).not.toContain('q');
  expect(response.body.stderrTail).not.toContain(kiloToken);
  expectNoKeyWindow(response.body);
});

it('returns no captured text when a truncated stream holds no whole line', async () => {
  // A stream with no newline is one partial line, so both capped edges keep nothing.
  const { kiloToken } = runBody;
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  const child = mocks.children[0];
  if (!child) throw new Error('CLI was not spawned');
  child.stdout.emit('data', Buffer.from(`${'x'.repeat(2 * 1024 * 1024)}${kiloToken}`));
  child.stderr.emit('data', Buffer.from(`${kiloToken}${'y'.repeat(4 * 1024)}`));
  child.emit('close', 0);
  const response = await pending.done;
  expect(response).toMatchObject({ status: 200 });
  expect(response.body).toMatchObject({ stdoutLines: [], stderrTail: '' });
  expectNoKeyWindow(response.body);
});

it('keeps local warmup and real cases in the same serialized CLI lane', async () => {
  await loadServer();
  const warmup = request('/warmup');
  const run = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.spawn.mock.calls[0][1]).toEqual(['db', 'path']);
  mocks.children[0].emit('close', 0);
  await warmup.done;
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledTimes(2);
  expect(mocks.spawn.mock.calls[1][1][0]).toBe('run');
  mocks.children[1].emit('close', 0);
  await run.done;
});

it('exits cleanly on idle SIGTERM without registering a real signal listener', async () => {
  const listeners = process.listeners('SIGTERM');
  await loadServer();
  expect(process.listeners('SIGTERM')).toEqual(listeners);
  stopServer();
  expect(mocks.close).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(await request('/warmup').done).toEqual({
    status: 503,
    body: { error: 'container is stopping' },
  });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('finishes the running case after SIGTERM and never starts a queued one', async () => {
  await loadServer();
  const first = request('/run', runBody);
  const second = request('/run', runBody);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  first.res.emit('close');
  second.res.emit('close');
  stopServer();
  expect(mocks.exit).not.toHaveBeenCalled();
  expect((await request('/run', runBody).done).status).toBe(503);
  expect((await request('/warmup').done).status).toBe(503);
  mocks.children[0].emit('close', 0);
  await first.done;
  expect((await second.done).status).toBe(503);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('delivers rollout-orphaned outcomes to the worker before exiting', async () => {
  const delivered: unknown[] = [];
  let releaseDelivery = () => {};
  const deliveryGate = new Promise<void>(resolve => {
    releaseDelivery = resolve;
  });
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      delivered.push(JSON.parse(init.body as string));
      await deliveryGate;
      return new Response(null, { status: 204 });
    })
  );
  const callback = (caseId: string) => ({
    url: 'https://bench.test/container/case-result',
    execution: { runId: 'run', model: 'm', variant: 'high', rep: 0, caseId, token: 't' },
  });
  await loadServer();
  const running = request('/run', { ...runBody, resultCallback: callback('running') });
  const queued = request('/run', { ...runBody, resultCallback: callback('queued') });
  await flushServer();
  running.res.emit('close');
  queued.res.emit('close');
  stopServer();
  mocks.children[0].stdout.emit(
    'data',
    Buffer.from('{"type":"text","part":{"text":"42","time":{"end":1}}}\n')
  );
  mocks.children[0].emit('close', 0);
  await flushServer();
  expect(running.res.end).not.toHaveBeenCalled();
  expect(queued.res.end).not.toHaveBeenCalled();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(delivered).toEqual([
    {
      execution: callback('running').execution,
      outcome: {
        kind: 'completed',
        response: {
          exitCode: 0,
          durationMs: expect.any(Number),
          stdoutLines: ['{"type":"text","part":{"text":"42","time":{"end":1}}}'],
          stderrTail: '',
          timedOut: false,
        },
      },
    },
    { execution: callback('queued').execution, outcome: { kind: 'not_started' } },
  ]);
  expect(mocks.exit).not.toHaveBeenCalled();
  releaseDelivery();
  await Promise.all([running.done, queued.done]);
  await flushServer();
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('marks a synchronous run answered after callback delivery as settled', async () => {
  const fetch = vi.fn(async () => new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await pending.done;
  expect(pending.res.headers['x-kilo-benchmark-delivery-state']).toBe('settled');
  stopServer();
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('marks a run answered early while callback delivery retries as retrying', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('callback unavailable'))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await flushServer();
  const result = await pending.done;
  expect(result.status).toBe(200);
  expect(pending.res.headers['x-kilo-benchmark-delivery-state']).toBe('retrying');
  stopServer();
  await vi.advanceTimersByTimeAsync(1_000);
  await flushServer();
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('marks a later run retrying while an earlier background delivery is still pending', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new TypeError('callback unavailable'))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const first = request('/run', { ...runBody, resultCallback });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await flushServer();
  expect((await first.done).status).toBe(200);
  expect(first.res.headers['x-kilo-benchmark-delivery-state']).toBe('retrying');

  const second = request('/run', {
    ...runBody,
    resultCallback: paidCallback(2_000, 'other-case'),
  });
  await flushServer();
  mocks.children[1].emit('close', 0);
  const secondResult = await second.done;
  expect(secondResult.status).toBe(200);
  expect(second.res.headers['x-kilo-benchmark-delivery-state']).toBe('retrying');

  stopServer();
  await vi.advanceTimersByTimeAsync(1_000);
  await flushServer();
  expect(fetch).toHaveBeenCalledTimes(3);
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('persists completed output before answering a connected caller', async () => {
  let acknowledge = () => {};
  const acknowledgement = new Promise<void>(resolve => {
    acknowledge = resolve;
  });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    await acknowledgement;
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await flushServer();
  expect(fetch).toHaveBeenCalledOnce();
  expect(pending.res.end).not.toHaveBeenCalled();
  expect(fetch.mock.calls[0][1].redirect).toBe('manual');
  expect(fetch.mock.calls[0][1].headers).toEqual({
    'content-type': 'application/json',
    authorization: resultCallback.authorization,
    'x-kilo-benchmark-case-result': resultCallback.claim,
  });
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toMatchObject({
    execution: resultCallback.execution,
    outcome: { kind: 'completed', response: { exitCode: 0 } },
  });
  acknowledge();
  expect((await pending.done).status).toBe(200);
  pending.res.emit('close');
  await flushServer();
  expect(fetch).toHaveBeenCalledOnce();
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'benchmark_container_case_accepted',
      ...caseContext,
      outcome: 'pending',
      category: 'queued',
    })
  );
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'benchmark_container_case_started',
      ...caseContext,
      outcome: 'running',
      category: 'spawned',
    })
  );
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'benchmark_container_case_settled',
      ...caseContext,
      outcome: 'completed',
      category: 'success',
    })
  );
  expect(console.log).toHaveBeenCalledWith(
    JSON.stringify({
      event: 'benchmark_container_result_delivered',
      ...caseContext,
      attempt: 1,
      outcome: 'completed',
      category: 'accepted',
    })
  );
  expect(mocks.spawn).toHaveBeenCalledOnce();
  stopServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it.each(['close', 'error', 'throw'] as const)(
  'delivers completed output despite response %s without another inference',
  async failure => {
    let acknowledge = () => {};
    const acknowledgement = new Promise<void>(resolve => {
      acknowledge = resolve;
    });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
      await acknowledgement;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetch);
    await loadServer();
    const pending = request('/run', { ...runBody, resultCallback }, undefined, {
      autoFinish: false,
    });
    const end = pending.res.end.getMockImplementation();
    if (!end) throw new Error('Response writer was not installed');
    if (failure === 'throw') {
      pending.res.end.mockImplementationOnce(payload => {
        end(payload);
        throw new Error('response write failed');
      });
    } else {
      pending.res.emit(failure, new Error('response disconnected'));
    }
    await flushServer();
    mocks.children[0].emit('close', 0);
    await flushServer();
    expect(pending.res.end).not.toHaveBeenCalled();
    await flushServer();
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toMatchObject({
      execution: resultCallback.execution,
      outcome: { kind: 'completed', response: { exitCode: 0 } },
    });
    expect(mocks.spawn).toHaveBeenCalledOnce();
    stopServer();
    expect(mocks.exit).not.toHaveBeenCalled();
    acknowledge();
    expect((await pending.done).status).toBe(200);
    await flushServer();
    expect(pending.res.end).toHaveBeenCalledOnce();
    expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  }
);

it('drains an in-flight callback before answering and exiting on shutdown', async () => {
  let acknowledge = () => {};
  const acknowledgement = new Promise<void>(resolve => {
    acknowledge = resolve;
  });
  const fetch = vi.fn(async () => {
    await acknowledgement;
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback }, undefined, {
    autoFinish: false,
  });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await flushServer();
  expect(pending.res.end).not.toHaveBeenCalled();
  stopServer();
  expect(fetch).toHaveBeenCalledOnce();
  expect(mocks.exit).not.toHaveBeenCalled();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  acknowledge();
  await pending.done;
  expect(mocks.exit).not.toHaveBeenCalled();
  pending.res.emit('finish');
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it('bounds response completion after persisting output without blocking shutdown', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback }, undefined, { autoFinish: false });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await pending.done;
  await flushServer();
  stopServer();
  expect(mocks.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(10_000);
  expect(pending.res.destroy).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledOnce();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it.each(['http_error', 'network_error', 'timeout'] as const)(
  'answers after a transient callback %s and keeps delivering without rerunning the CLI',
  async category => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const fetch = vi
      .fn()
      .mockImplementationOnce(async () => {
        if (category === 'http_error') return new Response(null, { status: 503 });
        throw Object.assign(new Error('callback unavailable'), {
          name: category === 'timeout' ? 'TimeoutError' : 'TypeError',
        });
      })
      .mockResolvedValue(new Response(null, { status: 204 }));
    vi.stubGlobal('fetch', fetch);
    await loadServer();
    const pending = request('/run', { ...runBody, resultCallback });
    await flushServer();
    mocks.children[0].emit('close', 0);
    await flushServer();
    expect(fetch).toHaveBeenCalledOnce();
    expect((await pending.done).status).toBe(200);
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_container_result_delivery_failed',
        ...caseContext,
        attempt: 1,
        outcome: 'completed',
        category,
      })
    );
    stopServer();
    expect(mocks.exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[1][1].body).toBe(fetch.mock.calls[0][1].body);
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_container_result_delivery_attempt',
        ...caseContext,
        attempt: 2,
        outcome: 'completed',
        category: 'pending',
      })
    );
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_container_result_delivered',
        ...caseContext,
        attempt: 2,
        outcome: 'completed',
        category: 'accepted',
      })
    );
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  }
);

it.each(['http_error', 'network_error', 'timeout'] as const)(
  'retries callback %s delivery for about five minutes and logs safe execution correlation',
  async category => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const privateValues = [
      runBody.kiloToken,
      runBody.prompt,
      resultCallback.url,
      resultCallback.execution.token,
      resultCallback.authorization,
      resultCallback.claim,
      'private model output',
      'private raw stderr',
    ];
    const privateDetail = privateValues.join(' ');
    const fetch = vi.fn(async () => {
      if (category === 'http_error') return new Response(privateDetail, { status: 503 });
      throw Object.assign(new Error(privateDetail), {
        name: category === 'timeout' ? 'TimeoutError' : 'TypeError',
      });
    });
    vi.stubGlobal('fetch', fetch);
    await loadServer();
    const pending = request('/run', { ...runBody, resultCallback });
    await flushServer();
    mocks.children[0].stdout.emit('data', Buffer.from(`${privateDetail}\n`));
    mocks.children[0].stderr.emit('data', Buffer.from(privateDetail));
    mocks.children[0].emit('close', 0);
    await flushServer();
    stopServer();
    expect(fetch).toHaveBeenCalledOnce();
    expect((await pending.done).status).toBe(200);
    const retryDelaysMs = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 45_000, 60_000, 60_000];
    for (const [index, delayMs] of retryDelaysMs.entries()) {
      expect(mocks.exit).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(delayMs - 1);
      expect(fetch).toHaveBeenCalledTimes(index + 1);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetch).toHaveBeenCalledTimes(index + 2);
    }
    expect(timeout).toHaveBeenCalledTimes(10);
    expect(timeout).toHaveBeenCalledWith(10_000);
    expect(error).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        event: 'benchmark_container_result_delivery_exhausted',
        ...caseContext,
        category,
        outcome: 'completed',
        attempt: 10,
        attempts: 10,
      })
    );
    const logged = [...vi.mocked(console.log).mock.calls, ...error.mock.calls].flat().join('\n');
    for (const value of privateValues) expect(logged).not.toContain(value);
    expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
    await vi.advanceTimersByTimeAsync(600_000);
    expect(fetch).toHaveBeenCalledTimes(10);
    expect(mocks.spawn).toHaveBeenCalledOnce();
  }
);

it('uses the injected result delivery schedule and attempt timeout', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  vi.stubEnv(
    BENCHMARK_CASE_PROTOCOL_ENV,
    JSON.stringify({
      ...benchmarkCaseProtocolConfig(),
      resultDelivery: { retryDelaysMs: [5, 7], attemptTimeoutMs: 25 },
    })
  );
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback });
  await flushServer();
  mocks.children[0].emit('close', 0);
  await flushServer();
  expect((await pending.done).status).toBe(200);
  stopServer();
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(4);
  expect(fetch).toHaveBeenCalledOnce();
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(2);
  await flushServer();
  await vi.advanceTimersByTimeAsync(6);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  await flushServer();
  expect(timeout).toHaveBeenCalledTimes(3);
  expect(timeout.mock.calls.every(([ms]) => ms === 25)).toBe(true);
  expect(error).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify({
      event: 'benchmark_container_result_delivery_exhausted',
      ...caseContext,
      category: 'http_error',
      outcome: 'completed',
      attempt: 3,
      attempts: 3,
    })
  );
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  await vi.advanceTimersByTimeAsync(600_000);
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('accepts a v1 snapshot without resultDelivery and falls back to legacy result delivery timing', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const legacySnapshot = { ...benchmarkCaseProtocolConfig() } as Record<string, unknown>;
  delete legacySnapshot.resultDelivery;
  vi.stubEnv(BENCHMARK_CASE_PROTOCOL_ENV, JSON.stringify(legacySnapshot));
  const timeout = vi.spyOn(AbortSignal, 'timeout');
  let callbackAttempts = 0;
  const fetch = vi.fn(async (url: string | URL) => {
    if (String(url).startsWith('https://worker.test/case-inference')) {
      return new Response('{}', { status: 200 });
    }
    callbackAttempts += 1;
    return callbackAttempts === 1
      ? new Response(null, { status: 503 })
      : new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', {
    ...runBody,
    inferenceProxy: { ...caseInferenceProxy, invocation: caseInvocation(Date.now()) },
    resultCallback,
  });
  await flushServer();
  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 200,
    body: '{}',
  });
  expect(fetch).toHaveBeenCalledOnce();
  expect(String((fetch.mock.calls[0] as unknown as [URL])[0])).toBe(
    'https://worker.test/case-inference/chat/completions'
  );
  mocks.children[0].emit('close', 0);
  await flushServer();
  expect((await pending.done).status).toBe(200);
  stopServer();
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(999);
  expect(fetch).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(fetch).toHaveBeenCalledTimes(3);
  await flushServer();
  expect(timeout).toHaveBeenCalledTimes(2);
  expect(timeout.mock.calls.every(([ms]) => ms === 10_000)).toBe(true);
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('stops callback retries on a stale execution without reporting exhaustion', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const error = vi.spyOn(console, 'error').mockImplementation(() => {});
  const fetch = vi.fn().mockResolvedValue(new Response(null, { status: 404 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const pending = request('/run', { ...runBody, resultCallback });
  await flushServer();
  pending.res.emit('close');
  mocks.children[0].emit('close', 0);
  await pending.done;
  await flushServer();
  expect(fetch).toHaveBeenCalledOnce();
  expect(warning).toHaveBeenCalledExactlyOnceWith(
    JSON.stringify({
      event: 'benchmark_container_result_rejected',
      ...caseContext,
      attempt: 1,
      outcome: 'completed',
      category: 'not_found',
    })
  );
  expect(error).not.toHaveBeenCalled();
  stopServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  await vi.advanceTimersByTimeAsync(6_000);
  expect(fetch).toHaveBeenCalledOnce();
  expect(mocks.spawn).toHaveBeenCalledOnce();
});

it.each([302, 307, 400, 401, 403, 413])(
  'stops callback retries on a permanent %s rejection without reporting exhaustion',
  async status => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const fetch = vi.fn().mockResolvedValue(new Response(null, { status }));
    vi.stubGlobal('fetch', fetch);
    await loadServer();
    const pending = request('/run', { ...runBody, resultCallback });
    await flushServer();
    pending.res.emit('close');
    mocks.children[0].emit('close', 0);
    await pending.done;
    await flushServer();
    expect(fetch).toHaveBeenCalledOnce();
    expect(warning).toHaveBeenCalledExactlyOnceWith(
      JSON.stringify({
        event: 'benchmark_container_result_rejected',
        ...caseContext,
        attempt: 1,
        outcome: 'completed',
        category: 'rejected',
      })
    );
    expect(error).not.toHaveBeenCalled();
    stopServer();
    expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fetch).toHaveBeenCalledOnce();
    expect(mocks.spawn).toHaveBeenCalledOnce();
  }
);

it.each(['mkdtemp', 'spawn'] as const)(
  'persists not_started proof for a %s failure before returning its error',
  async failure => {
    let acknowledge = () => {};
    const acknowledgement = new Promise<void>(resolve => {
      acknowledge = resolve;
    });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
      await acknowledgement;
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', fetch);
    if (failure === 'mkdtemp') {
      mocks.mkdtemp.mockRejectedValueOnce(new Error('case startup failed'));
    } else {
      mocks.spawn.mockImplementationOnce(() => {
        throw new Error('case startup failed');
      });
    }
    await loadServer();
    const pending = request('/run', { ...runBody, resultCallback });
    await flushServer();
    expect(pending.res.end).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
      execution: resultCallback.execution,
      outcome: { kind: 'not_started' },
    });
    expect(console.log).toHaveBeenCalledWith(
      JSON.stringify({
        event: 'benchmark_container_case_settled',
        ...caseContext,
        outcome: 'not_started',
        category: failure === 'mkdtemp' ? 'workspace_error' : 'spawn_error',
      })
    );
    expect(mocks.children).toHaveLength(0);
    acknowledge();
    expect(await pending.done).toEqual({
      status: 500,
      body: { error: 'case startup failed' },
    });
    await flushServer();
    stopServer();
    expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  }
);

it('never reports a failure after the case started as not_started', async () => {
  const delivered: unknown[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (_url: string, init: RequestInit) => {
      delivered.push(JSON.parse(init.body as string));
      return new Response(null, { status: 204 });
    })
  );
  await loadServer();
  mocks.spawn.mockImplementationOnce(() => {
    const child = createChild();
    return Object.defineProperty(child, 'stdout', {
      value: {
        on: () => {
          throw new Error('pipe unavailable');
        },
      },
    });
  });
  const pending = request('/run', {
    ...runBody,
    resultCallback: {
      url: 'https://bench.test/container/case-result',
      execution: { runId: 'run', model: 'm', variant: 'high', rep: 0, caseId: 'lost', token: 't' },
    },
  });
  pending.res.emit('close');
  await flushServer();
  expect(await pending.done).toMatchObject({ status: 500, body: { error: 'pipe unavailable' } });
  await flushServer();
  expect(delivered).toEqual([]);
});

it('waits for the shared local warmup during SIGTERM', async () => {
  await loadServer();
  const first = request('/warmup');
  const second = request('/warmup');
  await flushServer();
  stopServer();
  expect(mocks.exit).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await Promise.all([first.done, second.done]);
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('finishes a late-body shutdown response before exiting with no CLI work', async () => {
  await loadServer();
  expect(mocks.serverOptions).toMatchObject({
    requestTimeout: 30_000,
    headersTimeout: 10_000,
    connectionsCheckingInterval: 1_000,
  });
  const stream = new Readable({ read() {} });
  const pending = request('/run', undefined, stream, { autoFinish: false });
  stopServer();
  expect(mocks.exit).not.toHaveBeenCalled();
  stream.push(Buffer.from(JSON.stringify(runBody)));
  stream.push(null);
  expect(await pending.done).toEqual({
    status: 503,
    body: { error: 'container is stopping' },
  });
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(mocks.exit).not.toHaveBeenCalled();
  pending.res.emit('finish');
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  pending.res.emit('close');
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('releases a disconnected HTTP request without waiting for its pending body', async () => {
  await loadServer();
  const stream = new Readable({ read() {} });
  const pending = request('/run', undefined, stream);
  stopServer();
  expect(mocks.exit).not.toHaveBeenCalled();
  pending.res.emit('close');
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
  stream.push(null);
  await pending.done;
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('persists not_started proof when an accepted request body arrives during shutdown', async () => {
  let acknowledge = () => {};
  const acknowledgement = new Promise<void>(resolve => {
    acknowledge = resolve;
  });
  const fetch = vi.fn(async (_url: string, _init: RequestInit) => {
    await acknowledgement;
    return new Response(null, { status: 204 });
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const stream = new Readable({ read() {} });
  const pending = request('/run', undefined, stream);
  stopServer();
  expect(mocks.exit).not.toHaveBeenCalled();
  stream.push(Buffer.from(JSON.stringify({ ...runBody, resultCallback })));
  stream.push(null);
  await flushServer();
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
    execution: resultCallback.execution,
    outcome: { kind: 'not_started' },
  });
  expect(pending.res.end).not.toHaveBeenCalled();
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(mocks.exit).not.toHaveBeenCalled();
  acknowledge();
  expect(await pending.done).toEqual({
    status: 503,
    body: { error: 'container is stopping' },
  });
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('rejects a request whose body finishes after shutdown begins', async () => {
  await loadServer();
  const active = request('/run', runBody);
  await flushServer();
  const stream = new Readable({ read() {} });
  const pending = request('/run', undefined, stream);
  stopServer();
  stream.push(Buffer.from(JSON.stringify(runBody)));
  stream.push(null);
  expect((await pending.done).status).toBe(503);
  expect(mocks.spawn).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  await active.done;
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

it('keeps the case timeout and bounds shutdown if the child never closes its pipes', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  await loadServer();
  const pending = request('/run', runBody);
  await flushServer();
  stopServer();
  await vi.advanceTimersByTimeAsync(179_999);
  expect(mocks.kill).not.toHaveBeenCalled();
  expect(mocks.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(-12345, 'SIGKILL');
  expect(mocks.exit).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(5_000);
  expect(await pending.done).toMatchObject({
    status: 200,
    body: { exitCode: -1, timedOut: true },
  });
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

const PARTIAL_EVENT = '{"type":"text","part":{"text":"partial","time":{"end":1}}}';

function paidCallback(attemptStartedAt: number, caseId = resultCallback.execution.caseId) {
  return {
    ...resultCallback,
    execution: { ...resultCallback.execution, caseId, attemptStartedAt },
  };
}

function stubResultDelivery() {
  const fetch = vi.fn(
    async (_url: string, _init: RequestInit) => new Response(null, { status: 204 })
  );
  vi.stubGlobal('fetch', fetch);
  return fetch;
}

it('cancels the running paid case and keeps the output it already produced', async () => {
  const fetch = stubResultDelivery();
  await loadServer();
  const callback = paidCallback(1_000);
  const running = request('/run', { ...runBody, resultCallback: callback });
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  mocks.children[0].stdout.emit('data', Buffer.from(`${PARTIAL_EVENT}\n`));

  const cancellation = request('/cancel', { execution: callback.execution });
  expect(await cancellation.done).toEqual({
    status: 200,
    body: { cancelled: true, state: 'killed' },
  });
  expect(cancellation.res.headers['x-kilo-benchmark-delivery-state']).toBe('retrying');
  expect(mocks.kill).toHaveBeenCalledExactlyOnceWith(-12345, 'SIGKILL');
  expect(mocks.children[0].kill).not.toHaveBeenCalled();

  mocks.children[0].emit('close', -1);
  expect(await running.done).toEqual({
    status: 409,
    body: { error: 'case cancelled', cancelled: true },
  });
  expect(running.res.headers['x-kilo-benchmark-delivery-state']).toBe('settled');
  expect(fetch).toHaveBeenCalledOnce();
  const delivered = JSON.parse(fetch.mock.calls[0][1].body as string);
  expect(delivered.execution).toEqual(callback.execution);
  expect(delivered.outcome).toMatchObject({
    kind: 'cancelled',
    spawned: true,
    response: { exitCode: -1, stdoutLines: [PARTIAL_EVENT], cancelled: true },
  });
});

it('never starts a case cancelled before it reached the CLI and leaves another generation alone', async () => {
  const fetch = stubResultDelivery();
  await loadServer();
  const runningCallback = paidCallback(1_000);
  const queuedCallback = paidCallback(1_001, 'queued-case');
  const running = request('/run', { ...runBody, resultCallback: runningCallback });
  const queued = request('/run', { ...runBody, resultCallback: queuedCallback });
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();

  // A stale generation of the running case's slot must not kill the new one.
  expect(
    await request('/cancel', {
      execution: { ...runningCallback.execution, attemptStartedAt: 999 },
    }).done
  ).toEqual({ status: 200, body: { cancelled: false, state: 'not_running' } });
  expect(mocks.kill).not.toHaveBeenCalled();

  expect(await request('/cancel', { execution: queuedCallback.execution }).done).toEqual({
    status: 200,
    body: { cancelled: true, state: 'dequeued' },
  });

  // The cancelled case still waits behind the running one; it settles without spawning.
  expect(mocks.spawn).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  expect((await running.done).status).toBe(200);
  expect(await queued.done).toEqual({
    status: 409,
    body: { error: 'case cancelled', cancelled: true },
  });
  expect(mocks.spawn).toHaveBeenCalledOnce();
  const delivered = new Map(
    fetch.mock.calls.map(([, init]) => {
      const body = JSON.parse(init.body as string);
      return [body.execution.caseId, body] as const;
    })
  );
  expect(delivered.get(queuedCallback.execution.caseId)).toEqual({
    execution: queuedCallback.execution,
    outcome: { kind: 'not_started' },
  });
  expect(delivered.get(runningCallback.execution.caseId)?.outcome.kind).toBe('completed');
});

it('refuses to start a generation whose cancel arrived first', async () => {
  const fetch = stubResultDelivery();
  await loadServer();
  const callback = paidCallback(2_000);

  const cancellation = request('/cancel', { execution: callback.execution });
  expect(await cancellation.done).toEqual({
    status: 200,
    body: { cancelled: false, state: 'not_running' },
  });
  expect(cancellation.res.headers['x-kilo-benchmark-delivery-state']).toBe('settled');
  expect(await request('/run', { ...runBody, resultCallback: callback }).done).toEqual({
    status: 409,
    body: { error: 'case cancelled', cancelled: true },
  });

  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
    execution: callback.execution,
    outcome: { kind: 'not_started' },
  });
});

it('refuses a second subprocess for the same paid generation without reporting it', async () => {
  const fetch = stubResultDelivery();
  await loadServer();
  const callback = paidCallback(4_000);
  const first = request('/run', { ...runBody, resultCallback: callback });
  const duplicate = request('/run', { ...runBody, resultCallback: callback });
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();

  mocks.children[0].emit('close', 0);
  expect((await first.done).status).toBe(200);
  expect(await duplicate.done).toEqual({
    status: 409,
    body: { error: 'case already running', cancelled: true },
  });
  expect(mocks.spawn).toHaveBeenCalledOnce();
  // The duplicate must not report to the callback: a not_started report would clear the
  // ledger row of the call that is actually running.
  expect(fetch).toHaveBeenCalledOnce();
  expect(JSON.parse(fetch.mock.calls[0][1].body as string).outcome.kind).toBe('completed');
});

it('rejects a malformed inferenceProxy without consuming the generation', async () => {
  // The regression: validation used to run after `createCaseRunJob`, which registers the
  // generation in `activeCases`. The early return then left that entry behind with no
  // release, so the case looked active forever: every later cancel reported 'dequeued' and
  // a legitimate retry was refused as a duplicate. Nothing below may touch job state.
  const deliverResult = stubResultDelivery();
  await loadServer();
  const callback = paidCallback(4_000);

  const malformed = request('/run', {
    ...runBody,
    resultCallback: callback,
    inferenceProxy: { url: 'not a url', authorization: '', invocation: '' },
  });
  await flushServer();

  expect(await malformed.done).toEqual({
    status: 400,
    body: { error: 'inferenceProxy is malformed' },
  });
  // No subprocess started and nothing was reported for this generation.
  expect(mocks.spawn).not.toHaveBeenCalled();
  expect(deliverResult).not.toHaveBeenCalled();

  // The valid replay of the SAME generation must run, which is only possible if the failed
  // envelope left no active entry behind.
  mocks.spawn.mockClear();
  const valid = request('/run', { ...runBody, resultCallback: callback });
  await flushServer();
  expect(mocks.spawn).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  expect((await valid.done).status).toBe(200);
  expect(deliverResult).toHaveBeenCalledOnce();
});

it('leaves the generation cancellable after a malformed inferenceProxy', async () => {
  // The second half of the leak: a stranded `activeCases` entry with no `stop` made
  // `cancelCase` answer 'dequeued' for a case that never ran, so a pause looked applied
  // while nothing was there to stop.
  await loadServer();
  const callback = paidCallback(4_000);
  const malformed = request('/run', {
    ...runBody,
    resultCallback: callback,
    inferenceProxy: { url: 'not a url', authorization: '', invocation: '' },
  });
  await flushServer();
  await malformed.done;

  const cancel = request('/cancel', { execution: callback.execution });
  await flushServer();
  // Nothing of this generation was ever active, so the cancel is stale, not 'dequeued'.
  // With the leak, the stranded entry would have reported 'dequeued' here.
  expect(await cancel.done).toEqual({
    status: 200,
    body: { state: 'not_running', cancelled: false },
  });
});

it('refuses a cancel without the ledger generation', async () => {
  await loadServer();

  expect(await request('/cancel', { execution: resultCallback.execution }).done).toEqual({
    status: 400,
    body: {
      error: 'execution with runId, model, variant, rep, caseId and attemptStartedAt is required',
    },
  });
});

it('still cancels a running case while the container drains', async () => {
  const fetch = stubResultDelivery();
  await loadServer();
  const callback = paidCallback(3_000);
  const running = request('/run', { ...runBody, resultCallback: callback });
  await flushServer();
  stopServer();

  expect(await request('/cancel', { execution: callback.execution }).done).toEqual({
    status: 200,
    body: { cancelled: true, state: 'killed' },
  });
  mocks.children[0].emit('close', -1);
  // Nothing reached an event, but a child did spawn: the report is a terminal cancellation
  // marker, never not_started, so the worker cannot turn it into a fresh paid attempt.
  expect(await running.done).toEqual({
    status: 409,
    body: { error: 'case cancelled', cancelled: true },
  });
  expect(JSON.parse(fetch.mock.calls[0][1].body as string)).toEqual({
    execution: callback.execution,
    outcome: { kind: 'cancelled', spawned: true },
  });
  await flushServer();
  expect(mocks.exit).toHaveBeenCalledExactlyOnceWith(0);
});

const caseInferenceProxy = {
  url: 'https://worker.test/case-inference',
  authorization: 'Bearer capability-token',
  invocation: Buffer.from(
    JSON.stringify({
      engineIdentity: 'engine-1',
      runId: 'test-run',
      model: 'test-model',
      variant: 'high',
      caseId: 'test-case',
      repetition: 0,
      generation: 3,
      startedAt: Date.now(),
    })
  )
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, ''),
  invocationHeader: 'x-kilo-benchmark-case',
  catalog: { url: 'https://catalog.test', authorization: 'Bearer bot-token' },
};

function caseInvocation(startedAt: number): string {
  return Buffer.from(
    JSON.stringify({
      engineIdentity: 'engine-1',
      runId: 'test-run',
      model: 'test-model',
      variant: 'high',
      caseId: 'test-case',
      repetition: 0,
      generation: 3,
      startedAt,
    })
  )
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

it('honors the configured legacy case TTL by refusing an expired proxy grant', async () => {
  vi.resetModules();
  delete process.env[BENCHMARK_CASE_PROTOCOL_ENV];
  vi.stubEnv('KILO_BENCHMARK_CASE_TTL_MS', '1000');
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: {
      ...caseInferenceProxy,
      invocation: caseInvocation(Date.now() - 1_001),
    },
  });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant expired' }),
  });
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('honors the injected protocol case TTL by refusing an expired proxy grant', async () => {
  const canonical = benchmarkCaseProtocolConfig();
  vi.stubEnv(
    BENCHMARK_CASE_PROTOCOL_ENV,
    JSON.stringify({ ...canonical, caseCapabilityTtlMs: 1_000 })
  );
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: {
      ...caseInferenceProxy,
      invocation: caseInvocation(Date.now() - 1_001),
    },
  });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant expired' }),
  });
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('accepts the legacy TTL env without the injected protocol during rollout', async () => {
  delete process.env[BENCHMARK_CASE_PROTOCOL_ENV];
  vi.stubEnv('KILO_BENCHMARK_CASE_TTL_MS', String(BENCHMARK_CASE_TTL_MS));
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>(
    async () => new Response('{}', { status: 200 })
  );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: { ...caseInferenceProxy, invocation: caseInvocation(Date.now()) },
  });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 200,
    body: '{}',
  });
  expect(fetch).toHaveBeenCalledOnce();

  warn.mockClear();
  const stoppedReasons = (): string[] =>
    warn.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('"event":"benchmark_case_stopped"'))
      .map(line => (JSON.parse(line) as { reason: string }).reason);
  const expected: string[] = [];
  for (const reason of BENCHMARK_CASE_STOP_REASONS) {
    fetch.mockResolvedValueOnce(
      new Response('{}', {
        status: 409,
        headers: {
          'content-type': 'application/json',
          [BENCHMARK_ADMISSION_HEADER]: 'refused',
          [BENCHMARK_CASE_STOP_HEADER]: reason,
        },
      })
    );
    expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
      status: 409,
      body: '{}',
    });
    expected.push(reason);
    expect(stoppedReasons()).toEqual(expected);
  }

  mocks.children[0].emit('close', 0);
  await running.done;
});

it('honors the injected protocol config for path, body cap, headers and stop vocabulary', async () => {
  const canonical = benchmarkCaseProtocolConfig();
  const legacyStopReason = canonical.stopReasons[0];
  if (legacyStopReason === undefined) throw new Error('canonical stop reasons must not be empty');
  const injectedStopReason = 'custom_stop_reason';
  vi.stubEnv(
    BENCHMARK_CASE_PROTOCOL_ENV,
    JSON.stringify({
      ...canonical,
      inferencePath: '/custom-case-inference',
      bodyMaxBytes: 2,
      headers: { ...canonical.headers, admission: 'x-custom-admission', stop: 'x-custom-stop' },
      stopReasons: [injectedStopReason],
    })
  );
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const refused = (reason: string) =>
    new Response('{}', {
      status: 409,
      headers: {
        'content-type': 'application/json',
        'x-custom-admission': 'refused',
        'x-custom-stop': reason,
      },
    });
  const stoppedReasons = (): string[] =>
    warn.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('"event":"benchmark_case_stopped"'))
      .map(line => (JSON.parse(line) as { reason: string }).reason);
  const fetch = vi
    .fn<(url: string | URL, init?: RequestInit) => Promise<Response>>()
    .mockResolvedValueOnce(refused(legacyStopReason))
    .mockResolvedValueOnce(refused(injectedStopReason));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: { ...caseInferenceProxy, invocation: caseInvocation(Date.now()) },
  });
  await flushServer();

  // A legacy reason omitted from the injected vocabulary must not be trusted.
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 409,
    body: '{}',
  });
  expect(String(fetch.mock.calls[0]?.[0])).toBe(
    'https://worker.test/custom-case-inference/responses'
  );
  expect(stoppedReasons()).toEqual([]);

  // A non-legacy reason present only in the injected vocabulary must be trusted.
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 409,
    body: '{}',
  });
  expect(String(fetch.mock.calls[1]?.[0])).toBe(
    'https://worker.test/custom-case-inference/responses'
  );
  expect(stoppedReasons()).toEqual([injectedStopReason]);

  fetch.mockClear();
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{} ')).toEqual({
    status: 413,
    body: JSON.stringify({ error: 'request body too large' }),
  });
  expect(fetch).not.toHaveBeenCalled();

  mocks.children[0].emit('close', 0);
  const result = await running.done;
  expect(result.body).toMatchObject({ stop: { reason: injectedStopReason, status: 409 } });
});

it('fails closed when the injected protocol configuration is malformed', async () => {
  vi.stubEnv(BENCHMARK_CASE_PROTOCOL_ENV, '{not-json');
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: { ...caseInferenceProxy, invocation: caseInvocation(Date.now()) },
  });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant expired' }),
  });
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
});

async function expectInjectedProtocolRejected(protocol: unknown) {
  vi.stubEnv(BENCHMARK_CASE_PROTOCOL_ENV, JSON.stringify(protocol));
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: { ...caseInferenceProxy, invocation: caseInvocation(Date.now()) },
  });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant expired' }),
  });
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
}

const unsafeProtocolPaths: Array<[string, string]> = [
  ['protocol-relative', '//evil.test'],
  ['backslash', '/\\evil.test'],
  ['root', '/'],
  ['trailing slash', '/case-inference/'],
  ['query', '/case-inference?x=1'],
  ['fragment', '/case-inference#x'],
  ['parent segment', '/case-inference/../elsewhere'],
  ['encoded parent segment', '/case-inference/%2e%2e/elsewhere'],
];

it.each(unsafeProtocolPaths)(
  'fails closed on an unsafe injected inferencePath (%s)',
  async (_label, inferencePath) => {
    const canonical = benchmarkCaseProtocolConfig();
    await expectInjectedProtocolRejected({ ...canonical, inferencePath });
  }
);

const invalidProtocolHeaders: Array<[string, Record<string, string>]> = [
  [
    'duplicate role target',
    { admission: 'x-shared-benchmark-header', stop: 'x-shared-benchmark-header' },
  ],
  ['authorization', { modelRequestId: 'authorization' }],
  ['host', { usageId: 'host' }],
  ['content-length', { caseResult: 'content-length' }],
  ['forwarded prefix', { deliveryState: 'x-forwarded-for' }],
];

it.each(invalidProtocolHeaders)(
  'fails closed on an invalid injected protocol header mapping (%s)',
  async (_label, overrides) => {
    const canonical = benchmarkCaseProtocolConfig();
    await expectInjectedProtocolRejected({
      ...canonical,
      headers: { ...canonical.headers, ...overrides },
    });
  }
);

const invalidResultDelivery: Array<[string, unknown]> = [
  ['missing retry schedule', { attemptTimeoutMs: 10_000 }],
  ['missing attempt timeout', { retryDelaysMs: [1_000] }],
  ['zero attempt timeout', { retryDelaysMs: [1_000], attemptTimeoutMs: 0 }],
  ['negative retry delay', { retryDelaysMs: [-1], attemptTimeoutMs: 10_000 }],
  ['fractional retry delay', { retryDelaysMs: [1.5], attemptTimeoutMs: 10_000 }],
  ['non-array result delivery', []],
];

it.each(invalidResultDelivery)(
  'fails closed on an invalid injected resultDelivery (%s)',
  async (_label, resultDelivery) => {
    const canonical = benchmarkCaseProtocolConfig();
    await expectInjectedProtocolRejected({ ...canonical, resultDelivery });
  }
);

it('strips configured protocol headers from CLI requests outside the x-kilo prefix', async () => {
  const canonical = benchmarkCaseProtocolConfig();
  const headers = {
    ...canonical.headers,
    admission: 'x-custom-admission',
    usageId: 'x-custom-usage-id',
    modelRequestId: 'x-custom-model-request-id',
    case: 'x-custom-case',
    caseResult: 'x-custom-case-result',
    controlToken: 'x-custom-control-token',
    deliveryState: 'x-custom-delivery-state',
    stop: 'x-custom-stop',
  };
  vi.stubEnv(BENCHMARK_CASE_PROTOCOL_ENV, JSON.stringify({ ...canonical, headers }));
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy }, undefined, {
    headers: { [headers.controlToken]: CONTROL_TOKEN },
  });
  await flushServer();

  const inbound = Object.fromEntries(Object.values(headers).map(name => [name, 'cli-supplied']));
  expect(
    await beginProxyRequest('POST', '/api/gateway/v1/responses', '{}', {
      accept: 'application/json',
      ...inbound,
    }).done
  ).toEqual({ status: 200, body: '{}' });

  const [, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  const sent = init.headers as Record<string, string>;
  for (const name of Object.values(headers)) {
    if (name === headers.modelRequestId) continue;
    expect(sent).not.toHaveProperty(name);
  }
  expect(sent).toMatchObject({
    authorization: caseInferenceProxy.authorization,
    accept: 'application/json',
  });
  expect(sent[headers.modelRequestId]).not.toBe('cli-supplied');
  expect(sent[headers.modelRequestId]).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );

  mocks.children[0].emit('close', 0);
  await running.done;
});

it.each(['', 'not-a-number', '0', '-1'])(
  'fails closed on an invalid case TTL configuration %j',
  async ttl => {
    vi.resetModules();
    delete process.env[BENCHMARK_CASE_PROTOCOL_ENV];
    vi.stubEnv('KILO_BENCHMARK_CASE_TTL_MS', ttl);
    const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
    vi.stubGlobal('fetch', fetch);
    await loadServer();
    const running = request('/run', {
      ...runBody,
      inferenceProxy: { ...caseInferenceProxy, invocation: caseInvocation(Date.now()) },
    });
    await flushServer();

    expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
      status: 503,
      body: JSON.stringify({ error: 'benchmark case grant expired' }),
    });
    expect(fetch).not.toHaveBeenCalled();
    mocks.children[0].emit('close', 0);
    await running.done;
  }
);

it('marks inferenceAttempted on proxied inference responses and callbacks', async () => {
  const fetch = vi.fn(async (url: unknown, _init: RequestInit) =>
    String(url).startsWith('https://worker.test/case-inference')
      ? new Response('{}', { status: 200 })
      : new Response(null, { status: 204 })
  );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: caseInferenceProxy,
    resultCallback,
  });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
    status: 200,
    body: '{}',
  });
  mocks.children[0].emit('close', 0);
  const result = await running.done;

  expect(result.body.inferenceAttempted).toBe(true);
  expect(JSON.parse(fetch.mock.calls[1][1].body as string)).toMatchObject({
    outcome: { kind: 'completed', response: { inferenceAttempted: true } },
  });
});

it('omits inferenceAttempted when a proxied run only reads the catalog', async () => {
  const fetch = vi.fn(
    async (_url: unknown, _init: RequestInit) => new Response('{}', { status: 200 })
  );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: caseInferenceProxy,
    resultCallback,
  });
  await flushServer();

  expect(await proxyRequest('GET', '/api/gateway/v1/models')).toEqual({
    status: 200,
    body: '{}',
  });
  mocks.children[0].emit('close', 0);
  const result = await running.done;

  expect(result.body).not.toHaveProperty('inferenceAttempted');
  expect(JSON.parse(fetch.mock.calls[1][1].body as string)).toMatchObject({
    outcome: { kind: 'completed', response: {} },
  });
});

it('sends inference to the worker case route with the capability and never the CLI token', async () => {
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();
  const env = mocks.spawn.mock.calls[0][2].env;
  expect(env.KILO_API_URL).toBe('http://127.0.0.1:41000');
  expect(JSON.parse(env.KILO_AUTH_CONTENT).kilo.key).toBe('benchmark-proxy');
  expect(env.KILO_AUTH_CONTENT).not.toContain(runBody.kiloToken);

  const inference = proxyRequest(
    'POST',
    '/api/gateway/v1/chat/completions',
    '{"model":"test-model"}'
  );
  await flushServer();
  const [target, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(String(target)).toBe('https://worker.test/case-inference/chat/completions');
  expect(init.headers).toMatchObject({
    authorization: 'Bearer capability-token',
    'x-kilo-benchmark-case': caseInferenceProxy.invocation,
  });
  const modelRequestId = (init.headers as Record<string, string>)[
    'x-kilo-benchmark-model-request-id'
  ];
  expect(modelRequestId).toMatch(
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
  );
  expect(init.redirect).toBe('manual');
  expect(JSON.stringify(init.headers)).not.toContain('test-benchmark-token');

  expect(await inference).toEqual({ status: 200, body: '{}' });
  mocks.children[0].emit('close', 0);
  await running.done;
});

const splitDebug = {
  ...runBody,
  orgId: DEFAULT_BENCHMARK_ORG_ID,
  kiloApiToken: 'debug-api-fixture',
  debugCatalogToken: 'debug-catalog-fixture',
  debugOrganizationCatalogToken: 'debug-organization-catalog-fixture',
};
const organizationCatalogPath = `/api/gateway/v1/organizations/${DEFAULT_BENCHMARK_ORG_ID}/models`;

it('sends only the route-specific debug credential to the pinned origin', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', splitDebug);
  await flushServer();

  const cases = [
    [
      'POST',
      '/api/gateway/v1/responses?fixture=1',
      '/api/gateway/v1/responses?fixture=1',
      splitDebug.kiloToken,
    ],
    ['GET', '/api/gateway/v1/models', '/api/gateway/v1/models', splitDebug.debugCatalogToken],
    ['GET', '/api/openrouter/models', '/api/openrouter/models', splitDebug.debugCatalogToken],
    [
      'GET',
      organizationCatalogPath,
      organizationCatalogPath,
      splitDebug.debugOrganizationCatalogToken,
    ],
    [
      'GET',
      '/api/auto-routing/custom-routers',
      `/api/auto-routing/custom-routers?organizationId=${DEFAULT_BENCHMARK_ORG_ID}`,
      splitDebug.kiloApiToken,
    ],
  ];
  for (const [method, path, destination, token] of cases) {
    const result = await beginProxyRequest(method, path, '{}', {
      authorization: 'Bearer placeholder',
      'x-api-key': 'placeholder',
      host: 'other.invalid',
    }).done;
    expect(result).toEqual({ status: 200, body: '{}' });
    const [target, init] = fetch.mock.lastCall ?? [];
    expect(target instanceof URL ? target.href : target).toBe(`https://example.test${destination}`);
    expect(init).toMatchObject({ method, redirect: 'manual' });
    expect(init?.headers).toEqual({ authorization: `Bearer ${token}` });
  }
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('refuses unknown methods, unlisted rewrites and noncanonical debug paths before any fetch', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', splitDebug);
  await flushServer();
  for (const [method, path] of [
    ['GET', '/api/gateway/v1/chat/completions'],
    ['POST', '/api/gateway/v1/models'],
    ['POST', '/api/auto-routing/custom-routers'],
    ['POST', '/api/fim/completions'],
    ['GET', '/api/organizations/example/models'],
    ['GET', '/api/gateway/v1/organizations/fake-org/models'],
    ['GET', `${organizationCatalogPath}/validate`],
    ['POST', organizationCatalogPath],
    ['POST', '/api/gateway/v1/embeddings'],
    ['GET', '//example.test/api/gateway/v1/models'],
    ['GET', '/api/gateway/v1/%2fmodels'],
    ['GET', '/api/gateway/v1/\\models'],
    ['GET', '/api/gateway/v1/./models'],
    ['GET', '/api/gateway/v1/models/'],
  ]) {
    const response = await proxyRequest(method, path);
    expect({ path, status: response.status }).toEqual({ path, status: 404 });
  }
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
});

const caseOrganizationCatalogProxy = {
  ...caseInferenceProxy,
  catalog: {
    ...caseInferenceProxy.catalog,
    organizationId: DEFAULT_BENCHMARK_ORG_ID,
    organizationAuthorization: 'Bearer organization-token',
  },
};

it('forwards the exact organization catalog read with the organization credential', async () => {
  const fetch = vi.fn(async () => new Response('{"data":[]}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseOrganizationCatalogProxy });
  await flushServer();

  const catalog = proxyRequest('GET', `${organizationCatalogPath}?output_modalities=text`);
  await flushServer();
  const [target, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(String(target)).toBe(
    `https://catalog.test${organizationCatalogPath}?output_modalities=text`
  );
  // Only the organization bearer: never the gateway catalog token, never the capability.
  expect(init.headers).toEqual({ authorization: 'Bearer organization-token' });
  expect(await catalog).toEqual({ status: 200, body: '{"data":[]}' });

  const inference = proxyRequest('POST', '/api/gateway/v1/responses', '{}');
  await flushServer();
  const [inferenceTarget, inferenceInit] = fetch.mock.calls[1] as unknown as [URL, RequestInit];
  expect(String(inferenceTarget)).toBe('https://worker.test/case-inference/responses');
  expect(inferenceInit.headers).toMatchObject({ authorization: 'Bearer capability-token' });
  expect(JSON.stringify(inferenceInit.headers)).not.toContain('organization-token');
  expect(await inference).toEqual({ status: 200, body: '{"data":[]}' });

  mocks.children[0].emit('close', 0);
  await running.done;
});

it('keeps gateway catalog reads on the gateway bearer with an org pair', async () => {
  const fetch = vi.fn(async () => new Response('{"data":[]}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseOrganizationCatalogProxy });
  await flushServer();

  const catalog = proxyRequest('GET', '/api/gateway/v1/models');
  await flushServer();
  const [target, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(String(target)).toBe('https://catalog.test/api/gateway/v1/models');
  expect(init.headers).toEqual({ authorization: 'Bearer bot-token' });
  expect(await catalog).toEqual({ status: 200, body: '{"data":[]}' });

  mocks.children[0].emit('close', 0);
  await running.done;
});

it('refuses every organization catalog spelling it did not authorize', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseOrganizationCatalogProxy });
  await flushServer();

  for (const [method, path] of [
    ['GET', '/api/gateway/v1/organizations/other-org/models'],
    ['GET', `${organizationCatalogPath}/../other/models`],
    ['GET', `${organizationCatalogPath}#fragment`],
    ['GET', `${organizationCatalogPath}?foo=bar`],
    ['GET', `${organizationCatalogPath}/extra`],
    ['POST', organizationCatalogPath],
  ]) {
    const response = await proxyRequest(method, path);
    expect({ path, status: response.status }).toEqual({ path, status: 404 });
  }
  expect(fetch).not.toHaveBeenCalled();
  const refusals = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
  for (const entry of refusals) {
    expect(Object.keys(entry).sort()).toEqual(['event', 'method', 'reason']);
  }
  // Each refusal is classified by a fixed reason, never by echoing the request target.
  expect(refusals.map(entry => entry.reason)).toEqual([
    'org_catalog_unconfigured',
    'route_not_allowed',
    'fragment',
    'query',
    'route_not_allowed',
    'method',
  ]);
  const logged = JSON.stringify(refusals);
  expect(logged).not.toContain('other-org');
  expect(logged).not.toContain('foo=bar');
  expect(logged).not.toContain('organization-token');
  expect(logged).not.toContain(organizationCatalogPath);
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('logs a failed catalog read with its route class and status only', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn(async () => new Response('{"error":"upstream"}', { status: 503 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseOrganizationCatalogProxy });
  await flushServer();

  expect(await proxyRequest('GET', organizationCatalogPath)).toEqual({
    status: 503,
    body: '{"error":"upstream"}',
  });
  expect(warn.mock.calls.map(([line]) => JSON.parse(String(line)))).toContainEqual({
    event: 'benchmark_case_proxy_catalog_error',
    route: 'organization_catalog',
    status: 503,
  });
  const logged = JSON.stringify(warn.mock.calls);
  expect(logged).not.toContain('organization-token');
  expect(logged).not.toContain(organizationCatalogPath);
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('never logs an untrusted request target in a refusal', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  const untrusted = 'http://attacker.test/private-segment-value/api/gateway/v1/models';
  expect((await proxyRequest('GET', untrusted)).status).toBe(404);
  expect((await proxyRequest('BREW', '/api/gateway/v1/models')).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();

  const refusals = warn.mock.calls.map(([line]) => JSON.parse(String(line)));
  expect(refusals).toContainEqual({
    event: 'benchmark_case_proxy_route_refused',
    method: 'GET',
    reason: 'route_not_allowed',
  });
  expect(refusals).toContainEqual({
    event: 'benchmark_case_proxy_route_refused',
    method: 'other',
    reason: 'method',
  });
  const logged = JSON.stringify(refusals);
  expect(logged).not.toContain('private-segment-value');
  expect(logged).not.toContain('attacker.test');
  expect(logged).not.toContain(untrusted);
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('refuses the organization catalog route without the organization credential', async () => {
  const fetch = vi.fn(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  expect((await proxyRequest('GET', organizationCatalogPath)).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it.each([
  ['only the organization id', { organizationId: DEFAULT_BENCHMARK_ORG_ID }],
  ['only the organization bearer', { organizationAuthorization: 'Bearer organization-token' }],
  [
    'an organization id with a slash',
    { organizationId: 'org/other', organizationAuthorization: 'Bearer organization-token' },
  ],
  [
    'a traversal organization id',
    { organizationId: '..', organizationAuthorization: 'Bearer organization-token' },
  ],
  [
    'a non-bearer organization credential',
    { organizationId: DEFAULT_BENCHMARK_ORG_ID, organizationAuthorization: 'organization-token' },
  ],
])('rejects malformed org catalog pair: %s', async (_name, organizationCatalog) => {
  await loadServer();
  const response = await request('/run', {
    ...runBody,
    inferenceProxy: {
      ...caseInferenceProxy,
      catalog: { ...caseInferenceProxy.catalog, ...organizationCatalog },
    },
  }).done;
  expect(response).toEqual({ status: 400, body: { error: 'inferenceProxy is malformed' } });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('keeps real credentials out of the split child and refuses its decision transport locally', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  vi.stubEnv('KILO_AI_GATEWAY_URL', 'https://remote-gateway.invalid');
  vi.stubEnv('KILO_AUTO_ROUTING_URL', 'https://remote-worker.invalid');
  await loadServer();
  const running = request('/run', splitDebug);
  await flushServer();
  const { env } = mocks.spawn.mock.calls[0][2];
  expect(env.KILO_API_URL).toBe('http://127.0.0.1:41000');
  expect(env.KILO_AI_GATEWAY_URL).toBe(`${env.KILO_API_URL}/api/gateway/v1`);
  expect(env.KILO_AUTO_ROUTING_URL).toBe(env.KILO_API_URL);
  expect(JSON.parse(env.KILO_AUTH_CONTENT).kilo.key).toBe('benchmark-proxy');
  for (const token of [
    splitDebug.kiloToken,
    splitDebug.kiloApiToken,
    splitDebug.debugCatalogToken,
    splitDebug.debugOrganizationCatalogToken,
  ]) {
    expect(JSON.stringify(env)).not.toContain(token);
  }
  expect((await proxyRequest('POST', '/v1/decide', '{}')).status).toBe(404);
  expect(fetch).not.toHaveBeenCalled();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('aborts pending request bodies and active upstream work and closes each debug listener', async () => {
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const fetch = vi.fn<typeof globalThis.fetch>(async (_target, init) => {
    started.resolve(init?.signal);
    return new Response(new ReadableStream());
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const first = request('/run', splitDebug);
  await flushServer();
  const upload = new PassThrough();
  beginProxyRequest('POST', '/api/gateway/v1/chat/completions', upload);
  const upstream = beginProxyRequest('POST', '/api/gateway/v1/responses', '{}');
  const signal = await started.promise;
  expect(signal?.aborted).toBe(false);
  mocks.children[0].emit('close', 0);
  await first.done;
  expect(signal?.aborted).toBe(true);
  expect(upload.destroyed).toBe(true);
  expect(upstream.res.destroyed).toBe(true);
  expect(mocks.proxyClose).toHaveBeenCalledTimes(1);
  expect(mocks.proxyCloseAll).toHaveBeenCalledTimes(1);
  expect(fetch).toHaveBeenCalledTimes(1);

  const second = request('/run', splitDebug);
  await flushServer();
  expect(mocks.spawn.mock.calls[1][2].env.KILO_API_URL).toBe('http://127.0.0.1:41001');
  mocks.children[1].emit('close', 0);
  await second.done;
  expect(mocks.proxyClose).toHaveBeenCalledTimes(2);
});

it('cancels an upstream stream when the debug downstream disconnects under backpressure', async () => {
  const cancel = vi.fn();
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.enqueue(Buffer.alloc(64 * 1024));
          },
          cancel,
        })
      )
  );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', splitDebug);
  await flushServer();
  const downstream = beginProxyRequest('POST', '/api/gateway/v1/chat/completions', '{}');
  downstream.res.cork();
  await vi.waitFor(() => expect(downstream.res.writableNeedDrain).toBe(true));
  downstream.res.destroy();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(fetch.mock.lastCall?.[1]?.signal?.aborted).toBe(true);
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('aborts an in-flight case inference and revokes the generation when the downstream disconnects', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const fetch = vi.fn<typeof globalThis.fetch>((_target, init) => {
    started.resolve(init?.signal);
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')));
    });
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  const downstream = beginProxyRequest('POST', '/api/gateway/v1/responses', '{}');
  const signal = await started.promise;
  expect(signal).toBeDefined();
  expect(signal?.aborted).toBe(false);
  downstream.res.destroy();
  await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  await vi.waitFor(() =>
    expect(warn.mock.calls.some(([line]) => String(line).includes('ambiguous_transport'))).toBe(
      true
    )
  );
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant revoked' }),
  });
  expect(fetch).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('aborts a case request upload without contacting upstream when the downstream disconnects', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  const upload = new PassThrough();
  const pending = beginProxyRequest('POST', '/api/gateway/v1/responses', upload);
  pending.res.destroy();
  await vi.waitFor(() => expect(upload.destroyed).toBe(true));
  expect(fetch).not.toHaveBeenCalled();
  expect(
    warn.mock.calls.some(([line]) => String(line).includes('benchmark_case_proxy_revoked'))
  ).toBe(false);
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 200,
    body: '{}',
  });
  expect(fetch).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('cancels a case upstream stream when the downstream disconnects under backpressure', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const cancel = vi.fn();
  const started = Promise.withResolvers<AbortSignal | null | undefined>();
  const fetch = vi.fn<typeof globalThis.fetch>(async (_target, init) => {
    started.resolve(init?.signal);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.alloc(64 * 1024));
        },
        cancel,
      })
    );
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  const downstream = beginProxyRequest('POST', '/api/gateway/v1/responses', '{}');
  const signal = await started.promise;
  downstream.res.cork();
  await vi.waitFor(() => expect(downstream.res.writableNeedDrain).toBe(true));
  downstream.res.destroy();
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(signal?.aborted).toBe(true);
  await vi.waitFor(() =>
    expect(warn.mock.calls.some(([line]) => String(line).includes('ambiguous_stream'))).toBe(true)
  );
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant revoked' }),
  });
  expect(fetch).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  await running.done;
});

it('revokes and cancels the response body when downstream closes as fetch resolves', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const cancel = vi.fn();
  const pending = Promise.withResolvers<Response>();
  const fetch = vi.fn<typeof globalThis.fetch>(async () => pending.promise);
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  const downstream = beginProxyRequest('POST', '/api/gateway/v1/responses', '{}');
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  const closed = new Promise<void>(resolve => downstream.res.once('close', () => resolve()));
  downstream.res.destroy();
  await closed;
  pending.resolve(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(Buffer.from('{}'));
        },
        cancel,
      }),
      {
        status: 409,
        headers: {
          'x-kilo-benchmark-admission': 'refused',
          'x-kilo-benchmark-stop': 'paused',
        },
      }
    )
  );
  await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  expect(warn.mock.calls.some(([line]) => String(line).includes('ambiguous_stream'))).toBe(true);
  expect(warn.mock.calls.some(([line]) => String(line).includes('benchmark_case_stopped'))).toBe(
    true
  );
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant revoked' }),
  });
  expect(fetch).toHaveBeenCalledOnce();
  mocks.children[0].emit('close', 0);
  const result = await running.done;
  expect(result.body).toMatchObject({ stop: { reason: 'paused', status: 409 } });
});

it('honors an injected benchmark organization id and rejects the default literal', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => new Response('{}'));
  vi.stubGlobal('fetch', fetch);
  const customOrg = '00000000-0000-4000-8000-000000000001';
  vi.stubEnv('KILO_BENCHMARK_DEFAULT_ORG_ID', customOrg);
  await loadServer();
  expect(process.env.KILO_BENCHMARK_DEFAULT_ORG_ID).toBeUndefined();

  const oldDefault = await request('/run', splitDebug).done;
  expect(oldDefault.status).toBe(400);
  expect(oldDefault.body).toEqual({ error: 'split debug credentials are malformed' });
  expect(mocks.spawn).not.toHaveBeenCalled();

  const running = request('/run', { ...splitDebug, orgId: customOrg });
  await flushServer();
  const customCatalogPath = `/api/gateway/v1/organizations/${customOrg}/models`;
  const catalog = await proxyRequest('GET', customCatalogPath);
  expect(catalog).toEqual({ status: 200, body: '{}' });
  const [catalogTarget] = fetch.mock.lastCall ?? [];
  expect(catalogTarget instanceof URL ? catalogTarget.href : catalogTarget).toBe(
    `https://example.test${customCatalogPath}`
  );

  expect(await proxyRequest('GET', organizationCatalogPath)).toEqual({
    status: 404,
    body: JSON.stringify({ error: 'benchmark debug route not allowed' }),
  });

  const routers = await proxyRequest('GET', '/api/auto-routing/custom-routers');
  expect(routers).toEqual({ status: 200, body: '{}' });
  const [routerTarget, routerInit] = fetch.mock.lastCall ?? [];
  expect(routerTarget instanceof URL ? routerTarget.href : routerTarget).toBe(
    `https://example.test/api/auto-routing/custom-routers?organizationId=${customOrg}`
  );
  expect(routerInit?.headers).toEqual({ authorization: `Bearer ${splitDebug.kiloApiToken}` });

  mocks.children[0].emit('close', 0);
  await running.done;
});

it.each([
  ['unset', undefined],
  ['empty', ''],
  ['dot', '.'],
  ['dotdot', '..'],
  ['slash', 'org/other'],
])(
  'starts without a usable benchmark org (%s) but fails closed on split debug /run',
  async (_label, raw) => {
    if (raw === undefined) delete process.env.KILO_BENCHMARK_DEFAULT_ORG_ID;
    else vi.stubEnv('KILO_BENCHMARK_DEFAULT_ORG_ID', raw);
    await loadServer();
    expect(mocks.serverListen).toHaveBeenCalled();
    const response = await request('/run', splitDebug).done;
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: 'split debug credentials are malformed' });
    expect(mocks.spawn).not.toHaveBeenCalled();
  }
);

it('refuses a malformed or combined split credential without starting a CLI', async () => {
  await loadServer();
  const malformed = await request('/run', { ...runBody, kiloApiToken: '' }).done;
  expect(malformed.status).toBe(400);
  expect(malformed.body).toEqual({ error: 'split debug credentials are malformed' });
  const wrongOrg = await request('/run', { ...splitDebug, orgId: runBody.orgId }).done;
  expect(wrongOrg.status).toBe(400);
  const combined = await request('/run', {
    ...splitDebug,
    inferenceProxy: caseInferenceProxy,
  }).done;
  expect(combined.status).toBe(400);
  expect(combined.body).toEqual({
    error: 'kiloApiToken cannot be combined with inferenceProxy',
  });
  expect(mocks.spawn).not.toHaveBeenCalled();
});

it('strips a CLI-supplied model request id and mints one per outbound call', async () => {
  const ids: string[] = [];
  const fetch = vi.fn(async (_url: URL, init: RequestInit) => {
    ids.push((init.headers as Record<string, string>)['x-kilo-benchmark-model-request-id']);
    return new Response('{}', { status: 200 });
  });
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  await beginProxyRequest('POST', '/api/gateway/v1/responses', '{}', {
    'x-kilo-benchmark-model-request-id': '11111111-1111-4111-8111-111111111111',
  }).done;
  await flushServer();

  expect(ids[0]).not.toBe('11111111-1111-4111-8111-111111111111');
  expect(ids[0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

  mocks.children[0].emit('close', 0);
  await running.done;
});

it('strips untrusted routing and auth headers from proxied requests while preserving protocol headers', async () => {
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();

  const untrusted = {
    cookie: 'session=secret',
    'x-internal-api-key': 'internal-secret',
    'proxy-authorization': 'Basic secret',
    forwarded: 'for=untrusted',
    'x-forwarded-for': '203.0.113.9',
    'x-kilocode-organizationid': 'org-secret',
    'x-kilo-session': 'session-secret',
  };
  const protocol = {
    'content-type': 'application/json',
    accept: 'application/json',
    'anthropic-version': '2023-06-01',
    'anthropic-beta': 'tools-2024',
    'openai-beta': 'assistants=v2',
  };

  const runningCase = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();
  expect(
    await beginProxyRequest('POST', '/api/gateway/v1/responses', '{}', {
      ...untrusted,
      ...protocol,
    }).done
  ).toEqual({ status: 200, body: '{}' });
  expect(
    await beginProxyRequest('GET', '/api/openrouter/models', '', {
      ...untrusted,
      ...protocol,
    }).done
  ).toEqual({ status: 200, body: '{}' });
  for (const [, init] of fetch.mock.calls as unknown as [URL, RequestInit][]) {
    const headers = init.headers as Record<string, string>;
    for (const name of Object.keys(untrusted)) {
      expect(headers).not.toHaveProperty(name);
    }
    expect(headers).toMatchObject(protocol);
  }
  const [inferenceTarget, inferenceInit] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(String(inferenceTarget)).toBe('https://worker.test/case-inference/responses');
  expect((inferenceInit.headers as Record<string, string>).authorization).toBe(
    'Bearer capability-token'
  );
  expect(
    (inferenceInit.headers as Record<string, string>)['x-kilo-benchmark-model-request-id']
  ).toBeDefined();
  const [catalogTarget, catalogInit] = fetch.mock.calls[1] as unknown as [URL, RequestInit];
  expect(String(catalogTarget)).toBe('https://catalog.test/api/openrouter/models');
  expect((catalogInit.headers as Record<string, string>).authorization).toBe('Bearer bot-token');

  mocks.children[0].emit('close', 0);
  await runningCase.done;

  const runningDebug = request('/run', splitDebug);
  await flushServer();
  expect(
    await beginProxyRequest('GET', '/api/gateway/v1/models', '', {
      ...untrusted,
      ...protocol,
    }).done
  ).toEqual({ status: 200, body: '{}' });
  const [, debugInit] = fetch.mock.calls[2] as unknown as [URL, RequestInit];
  const debugHeaders = debugInit.headers as Record<string, string>;
  for (const name of Object.keys(untrusted)) {
    expect(debugHeaders).not.toHaveProperty(name);
  }
  expect(debugHeaders).toEqual({
    ...protocol,
    authorization: `Bearer ${splitDebug.debugCatalogToken}`,
  });

  mocks.children[1].emit('close', 0);
  await runningDebug.done;
});

it('revokes only that case generation after an ambiguous transport failure', async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(new Error('network lost'))
    .mockResolvedValue(new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const first = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 502,
    body: JSON.stringify({ error: 'benchmark upstream unreachable' }),
  });
  // The CLI retries the request itself; the next attempt must not open a second paid
  // attempt for the same case, so the proxy refuses it locally.
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 503,
    body: JSON.stringify({ error: 'benchmark case grant revoked' }),
  });
  expect(fetch).toHaveBeenCalledOnce();

  mocks.children[0].emit('close', 0);
  await first.done;

  // A later case on the same slot installs its own envelope and is served normally.
  const second = request('/run', {
    ...runBody,
    inferenceProxy: { ...caseInferenceProxy, authorization: 'Bearer next-capability' },
  });
  await flushServer();
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 200,
    body: '{}',
  });
  expect(fetch).toHaveBeenCalledTimes(2);
  mocks.children[1].emit('close', 0);
  await second.done;
});

it('forwards only the exact catalog read route and never inference with the bot token', async () => {
  const fetch = vi.fn(async () => new Response('{"data":[]}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  const catalog = proxyRequest('GET', '/api/openrouter/models');
  await flushServer();
  const [target, init] = fetch.mock.calls[0] as unknown as [URL, RequestInit];
  expect(String(target)).toBe('https://catalog.test/api/openrouter/models');
  expect(init.headers).toMatchObject({ authorization: 'Bearer bot-token' });
  expect(await catalog).toEqual({ status: 200, body: '{"data":[]}' });

  mocks.children[0].emit('close', 0);
  await running.done;
});

it('reports a Worker stop after a valid billed call as a trusted stop, not from text', async () => {
  const fetch = vi
    .fn()
    // A normal admitted call the CLI billed and used.
    .mockResolvedValueOnce(
      new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-kilo-benchmark-admission': 'admitted' },
      })
    )
    // Then the Worker refuses the next call because the payer paused: the marker is the only
    // trusted signal, and the provider text in the body is irrelevant.
    .mockResolvedValueOnce(
      new Response('{"error":"paused earlier","stop":"no_payer","error":{"reason":"paused"}}', {
        status: 409,
        headers: {
          'content-type': 'application/json',
          'x-kilo-benchmark-admission': 'refused',
          'x-kilo-benchmark-stop': 'paused',
        },
      })
    );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 200,
    body: 'data: {"type":"response.completed"}\n\n',
  });
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 409,
    body: '{"error":"paused earlier","stop":"no_payer","error":{"reason":"paused"}}',
  });

  mocks.children[0].emit('close', 0);
  const result = await running.done;
  expect(result.body).toMatchObject({ stop: { reason: 'paused', status: 409 } });
  expect(result.body).not.toHaveProperty('cancelled');
});

it('never trusts a stop marker carried by an admitted upstream reply', async () => {
  const fetch = vi.fn(
    async () =>
      new Response('{"error":{"reason":"paused"}}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          'x-kilo-benchmark-admission': 'admitted',
          'x-kilo-benchmark-stop': 'no_payer',
        },
      })
  );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  await proxyRequest('POST', '/api/gateway/v1/responses', '{}');
  mocks.children[0].emit('close', 0);

  const result = await running.done;
  expect(result.body).not.toHaveProperty('stop');
  expect(result.body).toMatchObject({ exitCode: 0 });
});

it.each([
  ['infra_unavailable', 503],
  ['server_misconfigured', 500],
  ['model_permanently_failed', 402],
] as const)('delivers the %s stop even after an earlier billed turn', async (reason, status) => {
  const fetch = vi
    .fn<(url: string | URL, init?: RequestInit) => Promise<Response>>()
    // The CLI billed an admitted call before the Worker refused its next call.
    // Both deliveries must preserve the usage and stop together.
    .mockResolvedValueOnce(
      new Response('data: {"type":"response.completed"}\n\n', {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'x-kilo-benchmark-admission': 'admitted' },
      })
    )
    .mockResolvedValueOnce(
      new Response(`{"error":{"code":"${reason}"}}`, {
        status,
        headers: {
          'content-type': 'application/json',
          'x-kilo-benchmark-admission': 'refused',
          'x-kilo-benchmark-stop': reason,
        },
      })
    )
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', {
    ...runBody,
    inferenceProxy: caseInferenceProxy,
    resultCallback,
  });
  await flushServer();

  await proxyRequest('POST', '/api/gateway/v1/responses', '{}');
  const billedTurn = '{"type":"step_finish","part":{"cost":0.03}}';
  mocks.children[0].stdout.emit('data', Buffer.from(`${billedTurn}\n`));
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toMatchObject({ status });
  mocks.children[0].emit('close', 0);

  const result = await running.done;
  expect(result.body).toMatchObject({ stop: { reason, status }, stdoutLines: [billedTurn] });
  const [callbackUrl, callbackInit] = fetch.mock.calls[2] ?? [];
  expect(callbackUrl).toBe(resultCallback.url);
  const callbackBody = callbackInit?.body;
  if (typeof callbackBody !== 'string') throw new Error('Missing callback body');
  expect(JSON.parse(callbackBody)).toEqual({
    execution: resultCallback.execution,
    outcome: { kind: 'completed', response: result.body },
  });
});

it.each([
  ['an alternate inference spelling', 'POST', '/api/gateway/v1/chat/completions/'],
  ['an unknown setup path', 'POST', '/api/setup/keys'],
  [
    'a catalog path with a foreign query',
    'GET',
    '/api/openrouter/models?redirect=https://evil.test',
  ],
  ['a catalog path with a write method', 'POST', '/api/openrouter/models'],
])('refuses %s locally, so no credential can reach it', async (_kind, method, url) => {
  const fetch = vi.fn(async () => new Response('{}', { status: 200 }));
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  expect(await proxyRequest(method, url, '{}')).toEqual({
    status: 404,
    body: JSON.stringify({ error: 'benchmark proxy route not allowed' }),
  });
  expect(fetch).not.toHaveBeenCalled();

  mocks.children[0].emit('close', 0);
  await running.done;
});

it('keeps the standalone container proxy aligned with the canonical wire contract', async () => {
  const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
  const fetch = vi.fn<(url: string | URL, init?: RequestInit) => Promise<Response>>(
    async () =>
      new Response('{}', {
        status: 200,
        headers: {
          'content-type': 'application/json',
          [BENCHMARK_ADMISSION_HEADER]: 'admitted',
        },
      })
  );
  vi.stubGlobal('fetch', fetch);
  await loadServer();
  const running = request('/run', { ...runBody, inferenceProxy: caseInferenceProxy });
  await flushServer();

  for (const api of BENCHMARK_INFERENCE_APIS) {
    expect(await proxyRequest('POST', `/api/gateway/v1/${api}`, '{}')).toEqual({
      status: 200,
      body: '{}',
    });
    const [target] = fetch.mock.lastCall ?? [];
    expect(String(target)).toBe(`https://worker.test${BENCHMARK_CASE_INFERENCE_PATH}/${api}`);
  }

  warn.mockClear();
  const stoppedReasons = (): string[] =>
    warn.mock.calls
      .map(([line]) => String(line))
      .filter(line => line.includes('"event":"benchmark_case_stopped"'))
      .map(line => (JSON.parse(line) as { reason: string }).reason);

  fetch.mockResolvedValueOnce(
    new Response('{}', {
      status: 200,
      headers: {
        'content-type': 'application/json',
        [BENCHMARK_ADMISSION_HEADER]: 'admitted',
        [BENCHMARK_CASE_STOP_HEADER]: BENCHMARK_CASE_STOP_REASONS[0],
      },
    })
  );
  expect(await proxyRequest('POST', '/api/gateway/v1/responses', '{}')).toEqual({
    status: 200,
    body: '{}',
  });
  expect(stoppedReasons()).toEqual([]);

  const expected: string[] = [];
  for (const reason of BENCHMARK_CASE_STOP_REASONS) {
    fetch.mockResolvedValueOnce(
      new Response('{}', {
        status: 409,
        headers: {
          'content-type': 'application/json',
          [BENCHMARK_ADMISSION_HEADER]: 'refused',
          [BENCHMARK_CASE_STOP_HEADER]: reason,
        },
      })
    );
    expect(await proxyRequest('POST', '/api/gateway/v1/chat/completions', '{}')).toEqual({
      status: 409,
      body: '{}',
    });
    expected.push(reason);
    expect(stoppedReasons()).toEqual(expected);
  }

  mocks.children[0].emit('close', 0);
  const result = await running.done;
  const lastReason = BENCHMARK_CASE_STOP_REASONS[BENCHMARK_CASE_STOP_REASONS.length - 1];
  expect(result.body).toMatchObject({ stop: { reason: lastReason, status: 409 } });
});
