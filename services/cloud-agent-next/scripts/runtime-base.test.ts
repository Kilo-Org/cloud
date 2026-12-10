import { it, expect, vi } from 'vitest';
import type * as RuntimeReleaseModule from '../src/sandbox-control/runtime-release.js';
import fs from 'node:fs/promises';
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
    const saved = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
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
        path.join(bin, 'pnpm'),
        '#!' +
          process.execPath +
          '\nconsole.log(JSON.stringify({username:"temporary-user",password:"temporary-password"}));',
        { mode: 0o755 }
      );
      await fs.writeFile(
        path.join(bin, 'docker'),
        '#!' +
          process.execPath +
          '\nconst fs=require("node:fs");fs.writeFileSync(require("node:path").join(process.env.DOCKER_CONFIG,"config.json"),JSON.stringify({auths:{"registry.cloudflare.com":{auth:fs.readFileSync(0,"utf8")}}}));',
        { mode: 0o755 }
      );
      process.env.PATH = bin + path.delimiter + saved.PATH;
      process.env.DOCKER_CONFIG = original;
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
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await fs.rm(root, { recursive: true, force: true });
    }
  });

it('retries transient registry login failures and surfaces sanitized status after exhaustion', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-retry-'));
  const saved = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
  try {
    const bin = path.join(root, 'bin');
    const countFile = path.join(root, 'attempts');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'pnpm'),
      '#!' +
        process.execPath +
        '\nconsole.log(JSON.stringify({username:"temporary-user",password:"secret-registry-pw"}));',
      { mode: 0o755 }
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
  const saved = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
  try {
    const bin = path.join(root, 'bin');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'pnpm'),
      '#!' +
        process.execPath +
        '\nprocess.stdout.write("{\\"password\\":\\"secret-parse-pw\\",broken");',
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + saved.PATH;
    const failure = await withRuntimeRegistry(root, async () => 'unreachable', {
      maxLoginAttempts: 1,
      retryDelayMs: 0,
    }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe('Runtime registry credentials response was invalid');
    expect((failure as Error).message).not.toContain('secret-parse-pw');
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('terminates grandchild credential processes when a registry credential attempt times out', async () => {
  // Exercises real process-group SIGKILL timeout behavior against the OS process table.
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-timeout-'));
  const saved = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
  try {
    const bin = path.join(root, 'bin');
    const pidFile = path.join(root, 'grandchild.pid');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'pnpm'),
      '#!' +
        process.execPath +
        `\nconst { spawn } = require("node:child_process");` +
        `const fs = require("node:fs");` +
        `const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));` +
        `setTimeout(() => {}, 60000);`,
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + saved.PATH;
    await expect(
      withRuntimeRegistry(root, async () => 'unreachable', {
        maxLoginAttempts: 1,
        retryDelayMs: 0,
        commandTimeoutMs: 250,
        authDeadlineMs: 1_000,
      })
    ).rejects.toThrow('pnpm runtime publication command failed');
    const grandchildPid = Number(await fs.readFile(pidFile, 'utf8'));
    expect(Number.isSafeInteger(grandchildPid) && grandchildPid > 0).toBe(true);
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise(resolve => setTimeout(resolve, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});

it('terminates detached credential children and cleans up DOCKER_CONFIG when interrupted by SIGTERM', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'runtime-registry-sigterm-'));
  const saved = { PATH: process.env.PATH, DOCKER_CONFIG: process.env.DOCKER_CONFIG };
  try {
    const bin = path.join(root, 'bin');
    const pidFile = path.join(root, 'grandchild.pid');
    await fs.mkdir(bin);
    await fs.writeFile(
      path.join(bin, 'pnpm'),
      '#!' +
        process.execPath +
        `\nconst { spawn } = require("node:child_process");` +
        `const fs = require("node:fs");` +
        `const c = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore" });` +
        `fs.writeFileSync(${JSON.stringify(pidFile)}, String(c.pid));` +
        `setTimeout(() => {}, 60000);`,
      { mode: 0o755 }
    );
    process.env.PATH = bin + path.delimiter + saved.PATH;
    const pending = withRuntimeRegistry(root, async () => 'unreachable', {
      maxLoginAttempts: 3,
      retryDelayMs: 5_000,
      commandTimeoutMs: 10_000,
      authDeadlineMs: 30_000,
    });
    let grandchildPid = 0;
    for (let i = 0; i < 40; i += 1) {
      try {
        grandchildPid = Number(await fs.readFile(pidFile, 'utf8'));
        if (grandchildPid > 0) break;
      } catch {
        // Wait until the fake pnpm writes the grandchild PID file.
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    expect(grandchildPid).toBeGreaterThan(0);
    const isolatedDir = process.env.DOCKER_CONFIG;
    expect(isolatedDir).toBeDefined();
    process.emit('SIGTERM', 'SIGTERM');
    await expect(pending).rejects.toThrow(
      'Runtime registry credential command interrupted by SIGTERM'
    );
    expect(process.env.DOCKER_CONFIG).toBe(saved.DOCKER_CONFIG);
    if (isolatedDir) {
      await expect(fs.stat(isolatedDir)).rejects.toHaveProperty('code', 'ENOENT');
    }
    let alive = true;
    for (let i = 0; i < 20; i += 1) {
      try {
        process.kill(grandchildPid, 0);
        await new Promise(resolve => setTimeout(resolve, 25));
      } catch {
        alive = false;
        break;
      }
    }
    expect(alive).toBe(false);
  } finally {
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
      expect(calls.includes(`${directory} pull --platform linux/amd64 ${first.image}`)).toBe(true);
  } finally {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
    await fs.rm(root, { recursive: true, force: true });
  }
});
