import { it, expect, vi } from 'vitest';
import type * as RuntimeReleaseModule from '../src/sandbox-control/runtime-release.js';
import type * as RuntimeDistributionModule from '../src/shared/runtime-distribution.js';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { localDirectoryArtifactStore } from './publish-runtime.js';
import { baseBinaryCheckScript } from '../src/shared/runtime-toolchain.js';
import { RUNTIME_BASE_ABI } from '../src/sandbox-control/runtime-release.js';
import {
  RUNTIME_BASE_PLATFORM,
  ensureRuntimeBase,
  runtimeBaseCheckScript,
  runtimeBaseInputId,
  verifyRuntimeBase,
  withRuntimeRegistry,
} from './runtime-base.js';

it('changes the base identity when only the runtime base platform changes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-base-platform-'));
  try {
    await fs.writeFile(
      path.join(root, 'Dockerfile.containers.runtime-free'),
      'FROM debian:trixie-slim\n'
    );
    const initial = await runtimeBaseInputId(root);
    vi.resetModules();
    vi.doMock('../src/shared/runtime-distribution.js', async importOriginal => {
      const original = await importOriginal<typeof RuntimeDistributionModule>();
      return {
        ...original,
        RUNTIME_DISTRIBUTION: { ...original.RUNTIME_DISTRIBUTION, platform: 'linux/arm64' },
      };
    });
    const changed = await import('./runtime-base.js');
    expect(changed.RUNTIME_BASE_PLATFORM).toBe('linux/arm64');
    expect(await changed.runtimeBaseInputId(root)).not.toBe(initial);
  } finally {
    vi.doUnmock('../src/shared/runtime-distribution.js');
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('publication builds once across wrapper, CLI and Worker changes, then rebuilds for base changes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-base-matrix-'));
  const saved = {
    PATH: process.env.PATH,
    RUNTIME_TEST_BASE_INPUT: process.env.RUNTIME_TEST_BASE_INPUT,
    RUNTIME_TEST_TOOL_TRACE: process.env.RUNTIME_TEST_TOOL_TRACE,
  };
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const trace = path.join(root, 'trace');
    const account = 'c'.repeat(32);
    const tool = `#!/bin/sh
printf '%s\\n' "\${0##*/} $*" >> "$RUNTIME_TEST_TOOL_TRACE"
if [ "$1 $2" = 'image inspect' ]; then
  case "$*" in
    *RepoDigests*) printf '["registry.cloudflare.com/${account}/kilo-runtime-base@sha256:%s"]\\n' "$RUNTIME_TEST_BASE_INPUT" ;;
    *) printf '{"Os":"linux","Architecture":"amd64","Config":{"Labels":{"io.kilo.runtime-base-input":"%s"}}}\\n' "$RUNTIME_TEST_BASE_INPUT" ;;
  esac
fi
`;
    for (const command of ['docker', 'pnpm'])
      await fs.writeFile(path.join(bin, command), tool, { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + saved.PATH;
    process.env.RUNTIME_TEST_TOOL_TRACE = trace;
    const recipe = path.join(root, 'Dockerfile.containers.runtime-free');
    await fs.writeFile(recipe, 'FROM debian:trixie-slim\nRUN true\n');
    const store = localDirectoryArtifactStore(path.join(root, 'objects'));
    const publish = async () => {
      process.env.RUNTIME_TEST_BASE_INPUT = await runtimeBaseInputId(root);
      return ensureRuntimeBase(store, root, account);
    };
    const initial = await publish();
    for (const changed of ['wrapper.ts', 'kilo-cli-version.ts', 'worker.ts']) {
      await fs.writeFile(path.join(root, changed), 'changed');
      expect(await publish()).toEqual(initial);
    }
    await fs.appendFile(recipe, 'RUN echo base-update\n');
    const changed = await publish();
    expect(changed.inputId).not.toBe(initial.inputId);
    expect(changed.image).not.toBe(initial.image);
    const calls = (await fs.readFile(trace, 'utf8')).trim().split('\n');
    expect(calls.filter(call => call.startsWith('docker build '))).toHaveLength(2);
    expect(
      calls.filter(call => call.startsWith('pnpm exec wrangler containers push '))
    ).toHaveLength(2);
    expect(calls.filter(call => call.startsWith('docker pull '))).toHaveLength(5);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

for (const withPlugins of [true, false])
  it(`isolates registry credentials and cleans up with local plugins ${withPlugins ? 'present' : 'absent'}`, async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-isolation-'));
    const saved = {
      PATH: process.env.PATH,
      DOCKER_CONFIG: process.env.DOCKER_CONFIG,
      CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
      CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
    };
    const original = path.join(root, 'original');
    const originalConfig = JSON.stringify({
      auths: { 'unrelated.example': { auth: 'original-credential-sentinel' } },
    });
    let isolated: string | undefined;
    try {
      const bin = path.join(root, 'bin');
      await fs.mkdir(bin);
      await fs.mkdir(original);
      await fs.writeFile(path.join(original, 'config.json'), originalConfig);
      if (withPlugins) {
        await fs.mkdir(path.join(original, 'cli-plugins'));
        await fs.writeFile(path.join(original, 'cli-plugins/docker-buildx'), 'plugin-sentinel');
      }
      await fs.writeFile(
        path.join(bin, 'docker'),
        '#!' +
          process.execPath +
          '\nconst fs=require("node:fs");fs.writeFileSync(require("node:path").join(process.env.DOCKER_CONFIG,"config.json"),JSON.stringify({auths:{"registry.cloudflare.com":{auth:fs.readFileSync(0,"utf8")}}}));',
        { mode: 0o755 }
      );
      process.env.PATH = bin + path.delimiter + saved.PATH;
      process.env.DOCKER_CONFIG = original;
      process.env.CLOUDFLARE_ACCOUNT_ID = 'c'.repeat(32);
      process.env.CLOUDFLARE_API_TOKEN = 'test-api-token';
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => registryCredentialsResponse('temporary-password'))
      );
      const run = () =>
        withRuntimeRegistry(root, async () => {
          const directory = process.env.DOCKER_CONFIG;
          if (!directory) throw new Error('Missing isolated Docker configuration');
          isolated = directory;
          expect(isolated).not.toBe(original);
          const config = await fs.readFile(path.join(directory, 'config.json'), 'utf8');
          expect(config).toContain('temporary-password');
          expect(config).not.toContain('original-credential-sentinel');
          if (withPlugins) {
            expect(
              await fs.readFile(path.join(directory, 'cli-plugins/docker-buildx'), 'utf8')
            ).toBe('plugin-sentinel');
            throw new Error('callback failure');
          }
          return 'complete';
        });
      if (withPlugins) await expect(run()).rejects.toThrow('callback failure');
      else await expect(run()).resolves.toBe('complete');
      expect(process.env.DOCKER_CONFIG).toBe(original);
      expect(await fs.readFile(path.join(original, 'config.json'), 'utf8')).toBe(originalConfig);
      if (!isolated) throw new Error('The registry callback did not run');
      await expect(fs.stat(isolated)).rejects.toHaveProperty('code', 'ENOENT');
      if (withPlugins)
        expect(await fs.readFile(path.join(original, 'cli-plugins/docker-buildx'), 'utf8')).toBe(
          'plugin-sentinel'
        );
    } finally {
      vi.unstubAllGlobals();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

it('requests temporary registry credentials from the Cloudflare API contract used by containers push', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-api-'));
  const saved = {
    PATH: process.env.PATH,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  };
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const pnpmCalls = path.join(root, 'pnpm-calls');
    const loginPassword = path.join(root, 'login-password');
    await fs.writeFile(
      path.join(bin, 'pnpm'),
      '#!' +
        process.execPath +
        `\nrequire("node:fs").appendFileSync(${JSON.stringify(pnpmCalls)}, JSON.stringify(process.argv.slice(2)) + "\\n");` +
        `\nprocess.exit(1);`,
      { mode: 0o755 }
    );
    await fs.writeFile(
      path.join(bin, 'docker'),
      '#!' +
        process.execPath +
        `\nrequire("node:fs").writeFileSync(${JSON.stringify(loginPassword)}, require("node:fs").readFileSync(0, "utf8"));`,
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + saved.PATH;
    const account = 'c'.repeat(32);
    process.env.CLOUDFLARE_ACCOUNT_ID = account;
    process.env.CLOUDFLARE_API_TOKEN = 'contract-api-token';
    const requests: { url: string; init?: RequestInit }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url =
          typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
        requests.push({ url, init });
        return new Response(
          JSON.stringify({
            success: true,
            errors: [],
            messages: [],
            result: { username: 'contract-user', password: 'contract-password' },
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      })
    );
    await expect(
      withRuntimeRegistry(root, async () => 'authenticated', {
        maxLoginAttempts: 1,
        retryDelayMs: 0,
      })
    ).resolves.toBe('authenticated');
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${account}/containers/registries/registry.cloudflare.com/credentials`
    );
    expect(requests[0].init?.method).toBe('POST');
    expect(new Headers(requests[0].init?.headers).get('authorization')).toBe(
      'Bearer contract-api-token'
    );
    expect(new Headers(requests[0].init?.headers).get('content-type')).toBe('application/json');
    expect(requests[0].init?.body).toBe(
      JSON.stringify({ expiration_minutes: 15, permissions: ['pull'] })
    );
    expect(await fs.readFile(loginPassword, 'utf8')).toBe('contract-password');
    await expect(fs.stat(pnpmCalls)).rejects.toHaveProperty('code', 'ENOENT');
  } finally {
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('retries transient registry login failures and surfaces sanitized status after exhaustion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-retry-'));
  const saved = {
    PATH: process.env.PATH,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  };
  try {
    const bin = path.join(root, 'bin');
    const countFile = path.join(root, 'attempts');
    await fs.mkdir(bin);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => registryCredentialsResponse('secret-registry-pw'))
    );
    await fs.writeFile(
      path.join(bin, 'docker'),
      '#!' +
        process.execPath +
        `\nconst fs=require("node:fs");` +
        `const n=fs.existsSync(${JSON.stringify(countFile)})?Number(fs.readFileSync(${JSON.stringify(countFile)},"utf8"))+1:1;` +
        `fs.writeFileSync(${JSON.stringify(countFile)},String(n));` +
        `if(n<2){process.stderr.write("secret-registry-pw");process.exit(1);}` +
        `fs.writeFileSync(require("node:path").join(process.env.DOCKER_CONFIG,"config.json"),JSON.stringify({auths:{"registry.cloudflare.com":{auth:fs.readFileSync(0,"utf8")}}}));`,
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + saved.PATH;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'c'.repeat(32);
    process.env.CLOUDFLARE_API_TOKEN = 'test-api-token';
    await expect(
      withRuntimeRegistry(root, async () => 'recovered', { maxLoginAttempts: 3, retryDelayMs: 0 })
    ).resolves.toBe('recovered');
    expect(Number(await fs.readFile(countFile, 'utf8'))).toBe(2);

    await fs.writeFile(
      path.join(bin, 'docker'),
      '#!' + process.execPath + '\nprocess.stderr.write("secret-registry-pw");process.exit(17);',
      { mode: 0o755 }
    );
    const failure = await withRuntimeRegistry(root, async () => 'unreachable', {
      maxLoginAttempts: 2,
      retryDelayMs: 0,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Runtime registry authentication failed (status=17)');
    expect((failure as Error).message).not.toContain('secret-registry-pw');
  } finally {
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('rejects non-finite retry options and sanitizes malformed credential parse errors', async () => {
  await expect(
    withRuntimeRegistry(os.tmpdir(), async () => 'skipped', { maxLoginAttempts: Number.NaN })
  ).rejects.toThrow(RangeError);
  await expect(
    withRuntimeRegistry(os.tmpdir(), async () => 'skipped', {
      maxLoginAttempts: Number.POSITIVE_INFINITY,
    })
  ).rejects.toThrow(RangeError);

  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-parse-'));
  const saved = {
    PATH: process.env.PATH,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  };
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"password":"secret-parse-pw",broken', {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })
      )
    );
    process.env.PATH = bin + path.delimiter + saved.PATH;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'c'.repeat(32);
    process.env.CLOUDFLARE_API_TOKEN = 'test-api-token';
    const failure = await withRuntimeRegistry(root, async () => 'unreachable', {
      maxLoginAttempts: 1,
      retryDelayMs: 0,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Runtime registry credentials response was invalid');
    expect((failure as Error).message).not.toContain('secret-parse-pw');
  } finally {
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

function registryCredentialsResponse(password: string): Response {
  return new Response(
    JSON.stringify({
      success: true,
      errors: [],
      messages: [],
      result: { username: 'temporary-user', password },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } }
  );
}

async function withTestTimeout<T>(promise: Promise<T>, label: string, ms = 5_000): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error(`Timed out waiting for ${label}`)), ms);
  try {
    return await Promise.race([promise, timeout.promise]);
  } finally {
    clearTimeout(timer);
  }
}

async function createGrandchildSentinel(): Promise<{
  port: number;
  connected: Promise<void>;
  closed: Promise<void>;
  closeServer: () => Promise<void>;
}> {
  const connected = Promise.withResolvers<void>();
  const closed = Promise.withResolvers<void>();
  const sockets = new Set<net.Socket>();
  const server = net.createServer(socket => {
    sockets.add(socket);
    connected.resolve();
    socket.on('close', () => {
      sockets.delete(socket);
      closed.resolve();
    });
    socket.on('error', () => {});
  });
  const listening = Promise.withResolvers<void>();
  server.listen(0, '127.0.0.1', () => listening.resolve());
  await listening.promise;
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Expected TCP server address');
  return {
    port: address.port,
    connected: connected.promise,
    closed: closed.promise,
    closeServer: async () => {
      for (const socket of sockets) socket.destroy();
      const done = Promise.withResolvers<void>();
      server.close(() => done.resolve());
      await done.promise;
    },
  };
}

function fakeToolWithGrandchild(port: number): string {
  return (
    '#!' +
    process.execPath +
    `\nconst { spawn } = require("node:child_process");` +
    `const c = spawn(process.execPath, ["-e", "const net=require('node:net');const s=net.connect(${port},'127.0.0.1');s.on('close',()=>process.exit(0));s.on('error',()=>process.exit(0));setInterval(()=>{},60000);"], { stdio: "ignore" });` +
    `c.on("exit", () => process.exit(0));` +
    `setInterval(() => {}, 60000);`
  );
}

it('terminates grandchild credential processes when a registry credential attempt times out', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-timeout-'));
  const saved = {
    PATH: process.env.PATH,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  };
  const sentinel = await createGrandchildSentinel();
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'docker'), fakeToolWithGrandchild(sentinel.port), {
      mode: 0o755,
    });
    process.env.PATH = bin + path.delimiter + saved.PATH;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'c'.repeat(32);
    process.env.CLOUDFLARE_API_TOKEN = 'test-api-token';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => registryCredentialsResponse('temporary-password'))
    );
    const outcome = withRuntimeRegistry(root, async () => 'unreachable', {
      maxLoginAttempts: 1,
      retryDelayMs: 0,
      commandTimeoutMs: 1_000,
      authDeadlineMs: 3_000,
    }).then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    await withTestTimeout(sentinel.connected, 'grandchild connection');
    const result = await withTestTimeout(outcome, 'registry timeout');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toBe(
        'Runtime registry authentication failed (code=ETIMEDOUT, signal=SIGKILL)'
      );
    }
    await withTestTimeout(sentinel.closed, 'grandchild socket close');
  } finally {
    await sentinel.closeServer();
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('terminates detached credential children and cleans up DOCKER_CONFIG when interrupted by SIGTERM', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-sigterm-'));
  const saved = {
    PATH: process.env.PATH,
    DOCKER_CONFIG: process.env.DOCKER_CONFIG,
    CLOUDFLARE_ACCOUNT_ID: process.env.CLOUDFLARE_ACCOUNT_ID,
    CLOUDFLARE_API_TOKEN: process.env.CLOUDFLARE_API_TOKEN,
  };
  const sentinel = await createGrandchildSentinel();
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(path.join(bin, 'docker'), fakeToolWithGrandchild(sentinel.port), {
      mode: 0o755,
    });
    process.env.PATH = bin + path.delimiter + saved.PATH;
    process.env.CLOUDFLARE_ACCOUNT_ID = 'c'.repeat(32);
    process.env.CLOUDFLARE_API_TOKEN = 'test-api-token';
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => registryCredentialsResponse('temporary-password'))
    );
    const outcome = withRuntimeRegistry(root, async () => 'unreachable', {
      maxLoginAttempts: 3,
      retryDelayMs: 5_000,
      commandTimeoutMs: 10_000,
      authDeadlineMs: 30_000,
    }).then(
      value => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error })
    );
    await withTestTimeout(sentinel.connected, 'grandchild connection');
    const isolatedDir = process.env.DOCKER_CONFIG;
    expect(isolatedDir).toBeDefined();
    process.emit('SIGTERM', 'SIGTERM');
    const result = await withTestTimeout(outcome, 'SIGTERM interruption');
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toBeInstanceOf(Error);
      expect((result.error as Error).message).toBe(
        'Runtime registry credential command interrupted by SIGTERM'
      );
    }
    await withTestTimeout(sentinel.closed, 'grandchild socket close');
    expect(process.env.DOCKER_CONFIG).toBe(saved.DOCKER_CONFIG);
    if (isolatedDir) {
      await expect(fs.stat(isolatedDir)).rejects.toHaveProperty('code', 'ENOENT');
    }
  } finally {
    await sentinel.closeServer();
    vi.unstubAllGlobals();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('checks the published image for every required base command and no baked runtime', () => {
  const script = runtimeBaseCheckScript();
  expect(script).toContain(baseBinaryCheckScript());
  expect(script).toContain('test -x /usr/bin/flock');
  expect(script).toContain('test ! -e /usr/local/bin/kilo;');
  expect(script).toContain('test ! -e /opt/kilo-cloud/kilo-git-credential');
});

it('runs the base check in the published image before it accepts the base', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-base-verify-'));
  const previousPath = process.env.PATH;
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const inputId = 'b'.repeat(64);
    const calls = path.join(root, 'calls');
    // Records each docker argv as one JSON line, so a multi-line script stays one argument.
    await fs.writeFile(
      path.join(bin, 'docker'),
      '#!' +
        process.execPath +
        `\nconst args=process.argv.slice(2);require("node:fs").appendFileSync(${JSON.stringify(calls)},JSON.stringify(args)+"\\n");` +
        `if(args[0]==="image"&&args[1]==="inspect")process.stdout.write(${JSON.stringify(
          JSON.stringify({
            Os: 'linux',
            Architecture: 'amd64',
            Config: { Labels: { 'io.kilo.runtime-base-input': inputId } },
          })
        )});`,
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + previousPath;
    const image = `registry.cloudflare.com/${'c'.repeat(32)}/kilo-runtime-base@sha256:${'d'.repeat(64)}`;

    verifyRuntimeBase(
      { format: 1, inputId, platform: RUNTIME_BASE_PLATFORM, abi: RUNTIME_BASE_ABI, image },
      root
    );

    const argv = (await fs.readFile(calls, 'utf8'))
      .trim()
      .split('\n')
      .map(line => JSON.parse(line) as string[]);
    const run = argv.find(args => args[0] === 'run');
    expect(run).toBeDefined();
    expect(run?.slice(-3)).toEqual([image, '-ec', runtimeBaseCheckScript()]);
    expect(run?.at(-1)).toContain(baseBinaryCheckScript());
  } finally {
    process.env.PATH = previousPath;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('includes exit status and stderr tail when verifyRuntimeBase docker run fails', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-base-verify-fail-'));
  const previousPath = process.env.PATH;
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const inputId = 'a'.repeat(64);
    await fs.writeFile(
      path.join(bin, 'docker'),
      `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'pull') process.exit(0);
if (args[0] === 'image' && args[1] === 'inspect') {
  console.log(${JSON.stringify(
    JSON.stringify({
      Os: 'linux',
      Architecture: 'amd64',
      Config: { Labels: { 'io.kilo.runtime-base-input': inputId } },
    })
  )});
  process.exit(0);
}
if (args[0] === 'run') {
  console.error('base binary missing: gh');
  process.exit(127);
}
process.exit(1);`,
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + previousPath;
    const image = `registry.cloudflare.com/${'c'.repeat(32)}/kilo-runtime-base@sha256:${'d'.repeat(64)}`;

    expect(() =>
      verifyRuntimeBase(
        { format: 1, inputId, platform: RUNTIME_BASE_PLATFORM, abi: RUNTIME_BASE_ABI, image },
        root
      )
    ).toThrow(
      /docker runtime publication command failed \(status=127, stderr=base binary missing: gh\)/
    );
  } finally {
    process.env.PATH = previousPath;
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('changes the base identity when only the runtime ABI changes', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-base-abi-'));
  try {
    await fs.writeFile(
      path.join(root, 'Dockerfile.containers.runtime-free'),
      'FROM debian:trixie-slim\n'
    );
    const initial = await runtimeBaseInputId(root);
    vi.resetModules();
    vi.doMock('../src/sandbox-control/runtime-release.js', async importOriginal => ({
      ...(await importOriginal<typeof RuntimeReleaseModule>()),
      RUNTIME_BASE_ABI: 'fixture-next-abi',
    }));
    const changed = await import('./runtime-base.js');
    expect(await changed.runtimeBaseInputId(root)).not.toBe(initial);
  } finally {
    vi.doUnmock('../src/sandbox-control/runtime-release.js');
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('concurrent publishers retain and verify the first base digest for identical inputs', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-base-race-')));
  const previousPath = process.env.PATH;
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    const account = 'c'.repeat(32);
    const prefix = 'registry.cloudflare.com/' + account + '/kilo-runtime-base@sha256:';
    const tool = `#!/bin/sh
printf '%s\\n' "$PWD $*" >> ../trace
if [ "$1 $2" = 'image inspect' ]; then
  case "$*" in
    *RepoDigests*) read -r candidate < candidate || [ -n "$candidate" ]; printf '["${prefix}%s"]\\n' "$candidate" ;;
    *) read -r input < input || [ -n "$input" ]; printf '{"Os":"linux","Architecture":"amd64","Config":{"Labels":{"io.kilo.runtime-base-input":"%s"}}}\\n' "$input" ;;
  esac
fi
`;
    for (const command of ['docker', 'pnpm'])
      await fs.writeFile(path.join(bin, command), tool, { mode: 0o755 });
    process.env.PATH = bin + path.delimiter + previousPath;
    const roots = [path.join(root, 'first'), path.join(root, 'second')];
    for (let i = 0; i < roots.length; i++) {
      await fs.mkdir(roots[i]);
      await fs.writeFile(
        path.join(roots[i], 'Dockerfile.containers.runtime-free'),
        'FROM debian:trixie-slim\n'
      );
      await fs.writeFile(path.join(roots[i], 'input'), await runtimeBaseInputId(roots[i]));
      await fs.writeFile(path.join(roots[i], 'candidate'), String(i + 1).repeat(64));
    }
    const objects = new Map<string, Uint8Array>();
    let reads = 0;
    let release = () => {};
    const bothRead = new Promise<void>(resolve => {
      release = resolve;
    });
    const store = {
      async putIfAbsent(key: string, bytes: Uint8Array) {
        if (objects.has(key)) return false;
        objects.set(key, new Uint8Array(bytes));
        return true;
      },
      async getBytes(key: string) {
        const bytes = objects.get(key) ?? null;
        if (++reads <= 2) {
          if (reads === 2) release();
          await bothRead;
        }
        return bytes;
      },
    };
    const [first, second] = await Promise.all(
      roots.map(directory => ensureRuntimeBase(store, directory, account))
    );
    expect(second).toEqual(first);
    expect(JSON.parse(new TextDecoder().decode(objects.values().next().value))).toEqual(first);
    const calls = (await fs.readFile(path.join(root, 'trace'), 'utf8')).trim().split('\n');
    expect(calls.filter(call => call.includes(' build '))).toHaveLength(2);
    for (const directory of roots)
      expect(
        calls.includes(`${directory} pull --platform ${RUNTIME_BASE_PLATFORM} ${first.image}`)
      ).toBe(true);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(root, { recursive: true, force: true });
  }
});
