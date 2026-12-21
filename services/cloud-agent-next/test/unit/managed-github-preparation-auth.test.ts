import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer as createHttpServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { connect, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';
import { createControlPlaneCredential } from '../../src/sandbox-control/managed-credential.js';
import { CONTROL_PLANE_TIMERS } from '../../src/shared/control-plane-timers.js';
import { createPreparationManager } from '../../wrapper/src/control-plane/prepare.js';
import { git } from '../../wrapper/src/utils.js';

// This Node test exercises Git authentication. Bun tests cover directory pinning.
vi.mock('../../wrapper/src/control-plane/sandbox-files.js', () => ({
  pinWorkspaceDirectory: (root: string, directory?: string) => ({
    cwd: path.resolve(root, directory ?? '.'),
    close: () => undefined,
  }),
}));

const exec = promisify(execFile);
const alias = createControlPlaneCredential('synthetic-sandbox', 'github');
const authorization = `Basic ${Buffer.from(`x-access-token:${alias}`).toString('base64')}`;
const url = 'https://github.com/synthetic/repo.git';
/** The helper the sandbox image installs and every platform process pins. */
const HELPER_PATH = fileURLToPath(new URL('../../scripts/kilo-git-credential', import.meta.url));
const requests: Array<{ url: string | undefined; authorization: string | undefined }> = [];
const connections: string[] = [];
let redirect: string | undefined;
let serveRepository = false;
let root: string;
let sessionHome: string;
let bareRepository: string;
let env: Record<string, string>;
let https: ReturnType<typeof createHttpsServer>;
let proxy: ReturnType<typeof createHttpServer>;

async function listen(server: Server): Promise<number> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing fixture port');
  return address.port;
}

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), 'managed-github-auth-'));
  sessionHome = path.join(root, 'session-home');
  const key = path.join(root, 'key.pem');
  const cert = path.join(root, 'cert.pem');
  await exec('openssl', [
    'req',
    '-x509',
    '-newkey',
    'rsa:2048',
    '-nodes',
    '-days',
    '1',
    '-subj',
    '/CN=github.com',
    '-addext',
    'subjectAltName=DNS:github.com',
    '-keyout',
    key,
    '-out',
    cert,
  ]);
  https = createHttpsServer(
    { key: await readFile(key), cert: await readFile(cert) },
    (req, res) => {
      requests.push({ url: req.url, authorization: req.headers.authorization });
      if (req.headers.authorization !== authorization) {
        // The challenge the helper answers. A managed session never sends git an
        // anonymous-only flow: the pinned helper supplies the alias.
        res
          .writeHead(401, { 'WWW-Authenticate': 'Basic realm="git"' })
          .end('Authentication required');
      } else if (redirect) {
        res.writeHead(302, { Location: redirect }).end();
      } else if (serveRepository) {
        const discovery = req.method === 'GET';
        const backend = execFile(
          'git',
          [
            'upload-pack',
            '--stateless-rpc',
            ...(discovery ? ['--advertise-refs'] : []),
            bareRepository,
          ],
          { env, encoding: 'buffer', timeout: 5_000 },
          (error, stdout, stderr) => {
            if (error) {
              res.writeHead(500).end(stderr);
              return;
            }
            res.writeHead(200, {
              'Content-Type': discovery
                ? 'application/x-git-upload-pack-advertisement'
                : 'application/x-git-upload-pack-result',
            });
            if (discovery) res.write('001e# service=git-upload-pack\n0000');
            res.end(stdout);
          }
        );
        if (backend.stdin) req.pipe(backend.stdin);
      } else {
        // An empty smart-HTTP repository is enough to complete discovery and clone.
        res.writeHead(200, { 'Content-Type': 'application/x-git-upload-pack-advertisement' });
        res.end('001e# service=git-upload-pack\n00000000');
      }
    }
  );
  const httpsPort = await listen(https);
  proxy = createHttpServer((req, res) => {
    connections.push(req.url ?? '');
    res.writeHead(502).end();
  });
  proxy.on('connect', (req, client, head) => {
    connections.push(req.url ?? '');
    if (req.url !== 'github.com:443') {
      client.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      return;
    }
    const upstream = connect(httpsPort, '127.0.0.1', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
    client.on('close', () => upstream.destroy());
  });
  const proxyPort = await listen(proxy);
  env = {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    HOME: sessionHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_SSL_CAINFO: cert,
    GIT_CONFIG_COUNT: '3',
    GIT_CONFIG_KEY_0: 'http.proxy',
    GIT_CONFIG_VALUE_0: `http://127.0.0.1:${proxyPort}`,
    GIT_CONFIG_KEY_1: 'credential.helper',
    GIT_CONFIG_VALUE_1: HELPER_PATH,
    GIT_CONFIG_KEY_2: 'credential.useHttpPath',
    GIT_CONFIG_VALUE_2: 'false',
  };
  // The platform credential record the helper reads. It lives in the runtime
  // home, never in a worktree.
  const recordPath = path.join(sessionHome, '.local/share/kilo/cloud-agent/git-credentials');
  await mkdir(path.dirname(recordPath), { recursive: true });
  await writeFile(
    recordPath,
    `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${alias}\n`
  );
  const source = path.join(root, 'source');
  bareRepository = path.join(root, 'repo.git');
  await exec('git', ['init', '-b', 'main', source], { env });
  await writeFile(path.join(source, 'review.txt'), 'Lazy review checkout contents\n');
  await exec('git', ['-C', source, 'add', 'review.txt'], { env });
  await exec(
    'git',
    [
      '-C',
      source,
      '-c',
      'user.name=Test',
      '-c',
      'user.email=test@example.com',
      'commit',
      '-m',
      'Review',
    ],
    { env }
  );
  await exec('git', ['clone', '--bare', source, bareRepository], { env });
  await exec('git', ['-C', bareRepository, 'config', 'uploadpack.allowFilter', 'true'], { env });
  await exec('git', ['-C', bareRepository, 'config', 'uploadpack.allowAnySHA1InWant', 'true'], {
    env,
  });
  await exec('git', ['-C', bareRepository, 'update-ref', 'refs/pull/12/head', 'HEAD'], { env });
});

afterAll(async () => {
  for (const server of [proxy, https]) {
    if (!server) continue;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
  if (root) await rm(root, { recursive: true, force: true });
});

beforeEach(() => {
  requests.length = 0;
  connections.length = 0;
  redirect = undefined;
  serveRepository = false;
});

async function preparationCommand(
  command: 'clone' | 'fetch' | 'checkout',
  directory: string,
  branch = 'refs/pull/12/head'
): Promise<string[]> {
  let captured: string[] | undefined;
  const manager = createPreparationManager({
    timers: CONTROL_PLANE_TIMERS,
    allocationId: 'allocation_synthetic',
    emit: () => undefined,
    inheritedEnv: {},
    homeRoots: { directory: path.join(root, 'homes'), legacy: path.join(root, 'legacy-homes') },
    mkdir: async () => undefined,
    hasGit: async () => command !== 'clone',
    readStamp: async () => null,
    runGit: async args => {
      if (args.includes(command)) {
        captured = args;
        return { exitCode: 128, stdout: '', stderr: 'fatal: Authentication failed' };
      }
      return { exitCode: 0, stdout: '', stderr: '' };
    },
    runtimes: {
      ensure: async () => {
        throw new Error('Only testing Git preparation');
      },
      installCredentials: async () => undefined,
      isUnavailable: () => false,
      getLiveClient: () => undefined,
      remove: () => undefined,
      release: () => undefined,
    },
  });
  await manager.prepare({
    sessionId: 'workspace_synthetic',
    kiloSessionId: 'ses_synthetic',
    attemptId: 'attempt',
    directory,
    branch,
    ...(command === 'checkout' ? { createdOnPlatform: 'code-review' as const } : {}),
    git: { url, token: alias, platform: 'github' },
    kilo: {
      scopeId: 'synthetic',
      token: 'synthetic-kilo',
      targets: {
        backendBaseUrl: 'http://127.0.0.1:1',
        providerBaseUrl: 'http://127.0.0.1:1',
        sessionIngestBaseUrl: 'http://127.0.0.1:1',
      },
    },
  });
  if (!captured) throw new Error(`Preparation did not invoke ${command}`);
  return captured;
}

async function bloblessReviewRepository(): Promise<string> {
  serveRepository = true;
  const directory = await mkdtemp(path.join(root, 'lazy-'));
  const result = await git(
    [
      '-c',
      'http.https://github.com/.proactiveAuth=basic',
      '-c',
      'http.https://github.com/.followRedirects=false',
      'clone',
      '--filter=blob:none',
      '--no-checkout',
      url,
      directory,
    ],
    { env, inheritEnv: false, hardTimeoutMs: 5_000 }
  );
  expect(result.exitCode, result.stderr).toBe(0);
  const missing = await exec(
    'git',
    ['-C', directory, 'rev-list', '--objects', '--missing=print', 'HEAD'],
    { env }
  );
  expect(missing.stdout).toMatch(/^\?[0-9a-f]{40}$/m);
  await expect(readFile(path.join(directory, 'review.txt'))).rejects.toMatchObject({
    code: 'ENOENT',
  });
  const fetched = await git(await preparationCommand('fetch', directory), {
    cwd: directory,
    env,
    inheritEnv: false,
    hardTimeoutMs: 5_000,
  });
  expect(fetched.exitCode, fetched.stderr).toBe(0);
  requests.length = 0;
  connections.length = 0;
  return directory;
}

/** The worktree may hold the reachable URL, never the credential. */
async function expectCredentialFreeOrigin(directory: string): Promise<void> {
  const config = await exec('git', ['-C', directory, 'config', '--get', 'remote.origin.url'], {
    env,
  });
  expect(config.stdout.trim()).toBe(url);
  const configFile = await readFile(path.join(directory, '.git/config'), 'utf8');
  expect(configFile).not.toMatch(/x-access-token|@github\.com/);
}

it('authenticates the clone through the pinned helper and stores no credential', async () => {
  const directory = path.join(root, 'clone');
  const args = await preparationCommand('clone', directory);
  const options = { env, inheritEnv: false, hardTimeoutMs: 5_000 };
  const anonymous = await git(
    ['-c', 'credential.helper=', 'clone', url, path.join(root, 'anonymous-clone')],
    options
  );
  expect(anonymous.exitCode).not.toBe(0);
  expect(requests).toEqual([
    { url: '/synthetic/repo.git/info/refs?service=git-upload-pack', authorization: undefined },
  ]);

  requests.length = 0;
  const authenticated = await git(args, options);
  expect(authenticated.exitCode, authenticated.stderr).toBe(0);
  expect(requests.at(-1)).toEqual({
    url: '/synthetic/repo.git/info/refs?service=git-upload-pack',
    authorization,
  });
  expect(requests.every(request => request.url === requests[0]?.url)).toBe(true);
  await expectCredentialFreeOrigin(directory);
});

it.each(['clone', 'fetch'] as const)(
  '%s refuses redirects without forwarding the alias',
  async command => {
    const directory = await mkdtemp(path.join(root, `${command}-`));
    if (command === 'fetch') {
      await exec('git', ['init', directory], { env });
      await exec('git', ['-C', directory, 'remote', 'add', 'origin', url], { env });
    }
    const args = await preparationCommand(command, directory);
    for (const target of [
      'https://github.com/renamed/repo.git',
      'https://other.example/repo.git',
      'https://github.com:8443/repo.git',
      'http://github.com/repo.git',
    ]) {
      requests.length = 0;
      connections.length = 0;
      redirect = `${target}/info/refs?service=git-upload-pack`;
      const result = await git(args, {
        cwd: directory,
        env,
        inheritEnv: false,
        hardTimeoutMs: 5_000,
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('302');
      expect(requests.at(-1)).toEqual({
        url: '/synthetic/repo.git/info/refs?service=git-upload-pack',
        authorization,
      });
      expect(requests.every(request => request.url === requests[0]?.url)).toBe(true);
      expect(connections).toEqual(['github.com:443']);
    }
  }
);

it.each(['refs/pull/12/head', 'main'])(
  '%s checkout authenticates the first implicit lazy blob fetch',
  async branch => {
    const directory = await bloblessReviewRepository();
    const args = await preparationCommand('checkout', directory, branch);
    const options = { cwd: directory, env, inheritEnv: false, hardTimeoutMs: 5_000 };
    const anonymous = await git(
      ['-c', 'credential.helper=', ...args.slice(args.indexOf('checkout'))],
      options
    );
    expect(anonymous.exitCode).not.toBe(0);
    expect(requests).toEqual([
      { url: '/synthetic/repo.git/info/refs?service=git-upload-pack', authorization: undefined },
    ]);

    requests.length = 0;
    const authenticated = await git(args, options);
    expect(authenticated.exitCode, authenticated.stderr).toBe(0);
    expect(requests.at(-2)?.url).toBe('/synthetic/repo.git/info/refs?service=git-upload-pack');
    expect(requests.at(-1)).toEqual({
      url: '/synthetic/repo.git/git-upload-pack',
      authorization,
    });
    expect(
      requests.filter(request => request.authorization !== authorization).length
    ).toBeLessThanOrEqual(1);
    expect([...new Set(connections)]).toEqual(['github.com:443']);
    expect(await readFile(path.join(directory, 'review.txt'), 'utf8')).toBe(
      'Lazy review checkout contents\n'
    );
    const configFile = await readFile(path.join(directory, '.git/config'), 'utf8');
    expect(configFile).not.toMatch(/proactiveAuth|followRedirects/i);
    await expectCredentialFreeOrigin(directory);
  }
);

it.each(['refs/pull/12/head', 'main'])(
  '%s checkout refuses redirects during implicit lazy blob fetch without forwarding the alias',
  async branch => {
    const directory = await bloblessReviewRepository();
    const args = await preparationCommand('checkout', directory, branch);
    for (const target of [
      'https://github.com/renamed/repo.git',
      'https://other.example/repo.git',
      'https://github.com:8443/repo.git',
      'http://github.com/repo.git',
    ]) {
      requests.length = 0;
      connections.length = 0;
      redirect = `${target}/info/refs?service=git-upload-pack`;
      const result = await git(args, {
        cwd: directory,
        env,
        inheritEnv: false,
        hardTimeoutMs: 5_000,
      });
      expect(result.exitCode).not.toBe(0);
      expect(result.stderr).toContain('302');
      expect(requests.at(-1)).toEqual({
        url: '/synthetic/repo.git/info/refs?service=git-upload-pack',
        authorization,
      });
      expect(connections).toEqual(['github.com:443']);
      await expect(readFile(path.join(directory, 'review.txt'))).rejects.toMatchObject({
        code: 'ENOENT',
      });
    }
  }
);
