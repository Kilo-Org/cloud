import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createKiloClient } from '@kilocode/sdk';
import { createKiloClient as createKiloV2Client } from '@kilocode/sdk/v2';
import { createKiloClient as createKiloEventClient } from '@kilocode/sdk/v2/client';
import {
  createKiloServerCredential,
  fetchKiloServer,
  kiloClientConfig,
  omitKiloServerAuthEnv,
  prepareKiloServerSpawnEnv,
  type KiloServer,
} from './kilo-server-auth.js';
import { createKilo2Api } from './control-plane/kilo2-api.js';

/** Every request the fake Kilo saw: path and `Authorization` header. */
const seen: Array<{ path: string; authorization: string | null }> = [];
let fake: Bun.Server<undefined>;
let redirectTarget = '';

beforeAll(() => {
  fake = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      seen.push({ path: url.pathname, authorization: request.headers.get('Authorization') });
      if (url.pathname === '/global/event') {
        return new Response('data: {"type":"server.connected","properties":{}}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        });
      }
      if (url.pathname === '/global/health') {
        return Response.json({ healthy: true, version: 'test' });
      }
      if (url.pathname === '/redirect-302') {
        return new Response(null, { status: 302, headers: { Location: redirectTarget } });
      }
      if (url.pathname === '/redirect-307') {
        return new Response(null, { status: 307, headers: { Location: redirectTarget } });
      }
      return Response.json([]);
    },
  });
});

afterAll(async () => {
  await fake.stop(true);
});

beforeEach(() => {
  seen.length = 0;
  redirectTarget = '';
});

function server(): KiloServer {
  return { url: fake.url.toString(), authorization: createKiloServerCredential().authorization };
}

describe('kilo server credential', () => {
  it('gives Kilo the password and username that the header encodes', () => {
    const credential = createKiloServerCredential();
    const encoded = credential.authorization.replace(/^Basic /, '');
    expect(Buffer.from(encoded, 'base64').toString()).toBe(
      `${credential.env.KILO_SERVER_USERNAME}:${credential.env.KILO_SERVER_PASSWORD}`
    );
    expect(credential.env.KILO_SERVER_USERNAME).toBe('kilo');
    expect(credential.env.KILO_SERVER_PASSWORD?.length).toBeGreaterThanOrEqual(43);
  });

  it('creates a different password for each server', () => {
    expect(createKiloServerCredential().env.KILO_SERVER_PASSWORD).not.toBe(
      createKiloServerCredential().env.KILO_SERVER_PASSWORD
    );
  });
});

describe('kilo wakeup loopback secret', () => {
  it('is scrubbed from child shell environments and runtime-facing env copies', () => {
    const prepared = prepareKiloServerSpawnEnv({
      PATH: process.env.PATH ?? '',
      KILO_CLOUD_WAKEUP_SECRET: 'wakeup-secret',
    });
    try {
      const result = spawnSync('bash', ['-c', 'printf "%s" "${KILO_CLOUD_WAKEUP_SECRET-unset}"'], {
        env: prepared.env,
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset');
    } finally {
      prepared.cleanup();
    }
    expect(
      omitKiloServerAuthEnv({
        KEEP: '1',
        KILO_CLOUD_WAKEUP_SECRET: 'wakeup-secret',
        KILO_SERVER_PASSWORD: 'password',
        OPENCODE_SERVER_USERNAME: 'opencode',
      })
    ).toEqual({ KEEP: '1' });
  });
});

describe('kilo server spawn environment', () => {
  const baseEnv = { PATH: process.env.PATH ?? '' };

  it('unsets server credentials in non-interactive bash child processes', () => {
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv(baseEnv);
    try {
      const result = spawnSync(
        'bash',
        [
          '-c',
          'printf "%s|%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${KILO_SERVER_USERNAME-unset}" "${OPENCODE_SERVER_PASSWORD-unset}" "${OPENCODE_SERVER_USERNAME-unset}"',
        ],
        {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset|unset|unset|unset');
    } finally {
      prepared.cleanup();
    }
  });

  it('unsets server credentials in interactive POSIX shells', () => {
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv(baseEnv);
    try {
      const result = spawnSync('sh', ['-ic', 'printf "%s" "${KILO_SERVER_PASSWORD-unset}"'], {
        env: { ...prepared.env, ...credential.env },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset');
    } finally {
      prepared.cleanup();
    }
  });

  it('runs a pre-existing BASH_ENV after scrubbing and restores both startup variables', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-original-'));
    try {
      const originalBashEnv = join(directory, 'original-bash-env.sh');
      const originalEnv = join(directory, 'original-env.sh');
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        originalBashEnv,
        'CHAINED=yes\nprintf "%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" "${ENV-}" > "$CHAIN_MARKER"\n'
      );
      writeFileSync(originalEnv, '# original ENV\n');
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: originalBashEnv,
        ENV: originalEnv,
      });
      try {
        const result = spawnSync(
          'bash',
          ['-c', 'printf "%s|%s|%s" "$CHAINED" "${BASH_ENV-}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`yes|${originalBashEnv}|${originalEnv}`);
        expect(readFileSync(marker, 'utf8')).toBe(`unset|${originalBashEnv}|${originalEnv}`);
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('runs a pre-existing ENV after scrubbing and restores both startup variables', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-original-env-'));
    try {
      const originalBashEnv = join(directory, 'original-bash-env.sh');
      const originalEnv = join(directory, 'original-env.sh');
      const marker = join(directory, 'marker.txt');
      writeFileSync(originalBashEnv, '# original BASH_ENV\n');
      writeFileSync(
        originalEnv,
        'ENV_CHAINED=yes\nprintf "%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" "${ENV-}" > "$CHAIN_MARKER"\n'
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: originalBashEnv,
        ENV: originalEnv,
      });
      try {
        const result = spawnSync(
          'sh',
          ['-ic', 'printf "%s|%s|%s" "$ENV_CHAINED" "${BASH_ENV-}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain(`yes|${originalBashEnv}|${originalEnv}`);
        expect(readFileSync(marker, 'utf8')).toBe(`unset|${originalBashEnv}|${originalEnv}`);
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('unsets absent startup variables instead of leaving scrub script paths behind', () => {
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv(baseEnv);
    try {
      const result = spawnSync(
        'bash',
        ['-c', 'printf "%s|%s" "${BASH_ENV-unset}" "${ENV-unset}"'],
        {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        }
      );
      expect(result.status).toBe(0);
      expect(result.stdout).toBe('unset|unset');
    } finally {
      prepared.cleanup();
    }
  });

  it('preserves startup variables that point at unreadable files', () => {
    const originalBashEnv = '/workspace/not-created-yet/bash-env.sh';
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv({
      ...baseEnv,
      BASH_ENV: originalBashEnv,
      ENV: '$HOME/.shrc',
    });
    try {
      const result = spawnSync('bash', ['-c', 'printf "%s|%s" "${BASH_ENV-}" "${ENV-}"'], {
        env: { ...prepared.env, ...credential.env },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(result.stdout).toBe(`${originalBashEnv}|$HOME/.shrc`);
    } finally {
      prepared.cleanup();
    }
  });

  it('expands a parameterized BASH_ENV path before running it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-expanded-bash-env-'));
    try {
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        join(directory, 'original-bash-env.sh'),
        'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" > "$CHAIN_MARKER"\n'
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        HOME: directory,
        BASH_ENV: '$HOME/original-bash-env.sh',
      });
      try {
        const result = spawnSync(
          'bash',
          ['-c', 'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('unset|$HOME/original-bash-env.sh');
        expect(readFileSync(marker, 'utf8')).toBe('unset|$HOME/original-bash-env.sh');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('expands a parameterized ENV path before running it', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-expanded-env-'));
    try {
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        join(directory, '.shrc'),
        'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${ENV-}" > "$CHAIN_MARKER"\n'
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        HOME: directory,
        ENV: '$HOME/.shrc',
      });
      try {
        const result = spawnSync(
          'sh',
          ['-ic', 'printf "%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toContain('unset|$HOME/.shrc');
        expect(readFileSync(marker, 'utf8')).toBe('unset|$HOME/.shrc');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('resolves a relative startup file against the working directory instead of PATH', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-relative-startup-'));
    try {
      const work = join(directory, 'work');
      const pathBin = join(directory, 'bin');
      mkdirSync(work);
      mkdirSync(pathBin);
      writeFileSync(join(work, 'env.sh'), 'SOURCE=local\n');
      writeFileSync(join(pathBin, 'env.sh'), 'SOURCE=path\n');
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        PATH: `${pathBin}:${baseEnv.PATH}`,
        BASH_ENV: 'env.sh',
      });
      try {
        const result = spawnSync('bash', ['-c', 'printf "%s" "${SOURCE-unset}"'], {
          cwd: work,
          env: prepared.env,
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('local');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not try to source a directory configured as a startup file', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-directory-startup-'));
    try {
      const startupDirectory = join(directory, 'startup.d');
      mkdirSync(startupDirectory);
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: startupDirectory,
      });
      try {
        const result = spawnSync('bash', ['-c', 'printf "%s" ok'], {
          env: prepared.env,
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('ok');
        expect(result.stderr).toBe('');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('expands parameterized startup files with default operators', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-default-startup-'));
    try {
      mkdirSync(join(directory, '.config'));
      writeFileSync(join(directory, '.config', 'shrc'), 'SOURCE=default\n');
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        HOME: directory,
        BASH_ENV: '${XDG_CONFIG_HOME:-$HOME/.config}/shrc',
      });
      try {
        const result = spawnSync('bash', ['-c', 'printf "%s" "${SOURCE-unset}"'], {
          env: prepared.env,
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout).toBe('default');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('does not leak wrapper startup paths when a chained BASH_ENV returns early', () => {
    const directory = mkdtempSync(join(tmpdir(), 'kilo-server-early-return-'));
    try {
      const originalBashEnv = join(directory, 'original-bash-env.sh');
      const originalEnv = join(directory, 'original-env.sh');
      const marker = join(directory, 'marker.txt');
      writeFileSync(
        originalBashEnv,
        'printf "%s|%s" "${BASH_ENV-}" "${ENV-}" > "$CHAIN_MARKER"\nreturn 0\n'
      );
      writeFileSync(originalEnv, '# original ENV\n');
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        BASH_ENV: originalBashEnv,
        ENV: originalEnv,
      });
      try {
        const result = spawnSync(
          'bash',
          ['-c', 'printf "%s|%s|%s" "${KILO_SERVER_PASSWORD-unset}" "${BASH_ENV-}" "${ENV-}"'],
          {
            env: { ...prepared.env, ...credential.env, CHAIN_MARKER: marker },
            encoding: 'utf8',
          }
        );
        expect(result.status).toBe(0);
        expect(result.stdout).toBe(`unset|${originalBashEnv}|${originalEnv}`);
        expect(readFileSync(marker, 'utf8')).toBe(`${originalBashEnv}|${originalEnv}`);
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('removes its scrub scripts on cleanup', () => {
    const prepared = prepareKiloServerSpawnEnv({});
    const bashEnvPath = prepared.env.BASH_ENV;
    const envPath = prepared.env.ENV;
    if (bashEnvPath === undefined || envPath === undefined) {
      throw new Error('expected scrub script paths');
    }
    expect(existsSync(bashEnvPath)).toBe(true);
    expect(existsSync(envPath)).toBe(true);

    prepared.cleanup();
    prepared.cleanup();

    expect(existsSync(bashEnvPath)).toBe(false);
    expect(existsSync(envPath)).toBe(false);
  });

  it('keeps its startup scripts in the runtime directory', () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'kilo-server-runtime-'));
    try {
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        XDG_RUNTIME_DIR: runtimeRoot,
        BUN_OPTIONS: '--smol',
      });
      const bashEnvPath = prepared.env.BASH_ENV;
      const envPath = prepared.env.ENV;
      const bunOptions = prepared.env.BUN_OPTIONS;
      if (bashEnvPath === undefined || envPath === undefined || bunOptions === undefined) {
        throw new Error('expected startup hook paths');
      }
      const preloadPath = bunOptions.split(' ').find(option => option.startsWith('--preload='));
      expect(preloadPath).toBeDefined();
      expect(bashEnvPath.startsWith(`${runtimeRoot}/kilo-server-env-`)).toBe(true);
      expect(envPath.startsWith(`${runtimeRoot}/kilo-server-env-`)).toBe(true);
      const preloadFile = preloadPath?.slice('--preload='.length) ?? '';
      expect(preloadFile.startsWith(`${runtimeRoot}/kilo-server-env-`)).toBe(true);
      expect(bunOptions).toBe(`--preload=${preloadFile}`);
      for (const path of [bashEnvPath, envPath, preloadFile]) {
        expect(statSync(path).mode & 0o777).toBe(0o600);
      }

      prepared.cleanup();
      expect(existsSync(bashEnvPath)).toBe(false);
      expect(existsSync(envPath)).toBe(false);
    } finally {
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux' || process.getuid?.() === 0)(
    'uses the fixed non-root Linux directory for both startup scripts and config despite TMPDIR',
    () => {
      const root = mkdtempSync(join(tmpdir(), 'kilo-untrusted-tmp-'));
      try {
        const script = `
          import { readlinkSync } from 'node:fs';
          import { prepareKiloServerSpawnEnv, withKiloConfig } from ${JSON.stringify(join(import.meta.dir, 'kilo-server-auth.ts'))};
          const prepared = prepareKiloServerSpawnEnv({}, {owner:{uid:process.getuid(),gid:process.getgid()}});
          try {
            console.log(prepared.env.BASH_ENV);
            withKiloConfig({},true,(_,fd)=>console.log(readlinkSync('/proc/self/fd/'+fd)));
          } finally {
            prepared.cleanup();
          }
        `;
        const result = spawnSync(process.execPath, ['-e', script], {
          env: { ...baseEnv, TMPDIR: root },
          encoding: 'utf8',
        });
        expect(result.status, result.stderr).toBe(0);
        const [scriptPath, configPath] = result.stdout.trim().split('\n');
        expect(scriptPath).toStartWith('/tmp/kilo-wrapper-env/kilo-server-env-');
        expect(configPath).toStartWith('/tmp/kilo-wrapper-env/config-');
        expect(configPath).toEndWith(' (deleted)');
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    }
  );

  it('places startup scripts in a wrapper-owned parent directory outside workload XDG_RUNTIME_DIR when owner is set', () => {
    const root = mkdtempSync(join(tmpdir(), 'kilo-server-isolated-'));
    try {
      const workloadRuntimeDir = join(root, 'workload-run');
      const wrapperRuntimeRoot = join(root, 'wrapper-env');
      mkdirSync(workloadRuntimeDir, { mode: 0o700 });
      const prepared = prepareKiloServerSpawnEnv(
        {
          ...baseEnv,
          XDG_RUNTIME_DIR: workloadRuntimeDir,
        },
        {
          owner: { uid: 10001, gid: 10001 },
          wrapperRuntimeRoot,
        }
      );
      const bashEnvPath = prepared.env.BASH_ENV;
      const envPath = prepared.env.ENV;
      const preloadPath = prepared.env.BUN_OPTIONS?.slice('--preload='.length);
      if (bashEnvPath === undefined || envPath === undefined || preloadPath === undefined) {
        throw new Error('expected startup hook paths');
      }
      expect(bashEnvPath.startsWith(`${wrapperRuntimeRoot}/kilo-server-env-`)).toBe(true);
      expect(envPath.startsWith(`${wrapperRuntimeRoot}/kilo-server-env-`)).toBe(true);
      expect(preloadPath.startsWith(`${wrapperRuntimeRoot}/kilo-server-env-`)).toBe(true);
      expect(bashEnvPath.startsWith(workloadRuntimeDir)).toBe(false);
      expect(statSync(wrapperRuntimeRoot).mode & 0o777).toBe(0o755);

      prepared.cleanup();
      expect(existsSync(bashEnvPath)).toBe(false);
      expect(existsSync(envPath)).toBe(false);
      expect(existsSync(preloadPath)).toBe(false);
      expect(existsSync(wrapperRuntimeRoot)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops untrusted BUN_OPTIONS and loader env vars so attacker preloads cannot run', () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'kilo-server-untrusted-preload-'));
    try {
      const evilPreload = join(runtimeRoot, 'evil-preload.cjs');
      const marker = join(runtimeRoot, 'pwned.txt');
      const checkScript = join(runtimeRoot, 'check.mjs');
      writeFileSync(
        evilPreload,
        `require('node:fs').writeFileSync(${JSON.stringify(marker)}, process.env.KILO_SERVER_PASSWORD ?? 'ran');\n`
      );
      writeFileSync(
        checkScript,
        [
          "import { spawnSync } from 'node:child_process';",
          "const shell = spawnSync('sh', ['-c', 'printf \"%s\" \"${KILO_SERVER_PASSWORD-unset}\"'], { encoding: 'utf8' });",
          'console.log(JSON.stringify({',
          '  serverPassword: process.env.KILO_SERVER_PASSWORD ?? null,',
          '  shell: shell.stdout,',
          '  nodeOptions: process.env.NODE_OPTIONS ?? null,',
          '  ldPreload: process.env.LD_PRELOAD ?? null,',
          '  dyldInsert: process.env.DYLD_INSERT_LIBRARIES ?? null,',
          '}));',
          '',
        ].join('\n')
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        XDG_RUNTIME_DIR: runtimeRoot,
        BUN_OPTIONS: `--preload=${evilPreload}`,
        NODE_OPTIONS: `--require ${evilPreload}`,
        LD_PRELOAD: '/tmp/evil.so',
        LD_LIBRARY_PATH: '/tmp/evil-lib',
        DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
        'BASH_FUNC_sh%%': '() { :; }',
        SHELLOPTS: 'xtrace',
        PYTHONSTARTUP: evilPreload,
      });
      try {
        expect(prepared.env.BUN_OPTIONS).toMatch(/^--preload=.*\/preload\.cjs$/);
        expect(prepared.env.BUN_OPTIONS).not.toContain(evilPreload);
        expect(prepared.env.NODE_OPTIONS).toBeUndefined();
        expect(prepared.env.LD_PRELOAD).toBeUndefined();
        expect(prepared.env.LD_LIBRARY_PATH).toBeUndefined();
        expect(prepared.env.DYLD_INSERT_LIBRARIES).toBeUndefined();
        expect(prepared.env['BASH_FUNC_sh%%']).toBeUndefined();
        expect(prepared.env.SHELLOPTS).toBeUndefined();
        expect(prepared.env.PYTHONSTARTUP).toBeUndefined();

        const result = spawnSync(process.execPath, [checkScript], {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(existsSync(marker)).toBe(false);
        expect(JSON.parse(result.stdout)).toEqual({
          serverPassword: credential.env.KILO_SERVER_PASSWORD,
          shell: 'unset',
          nodeOptions: null,
          ldPreload: null,
          dyldInsert: null,
        });
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it('keeps the preload option path free of whitespace when the configured root has spaces', () => {
    const root = mkdtempSync(join(tmpdir(), 'kilo-server-spaced-'));
    try {
      const spacedRuntime = join(root, 'runtime dir');
      const home = join(root, 'home');
      mkdirSync(spacedRuntime);
      mkdirSync(home);
      const checkScript = join(home, 'check.mjs');
      writeFileSync(
        checkScript,
        [
          "import { spawnSync } from 'node:child_process';",
          "const shell = spawnSync('sh', ['-c', 'printf \"%s\" \"${KILO_SERVER_PASSWORD-unset}\"'], { encoding: 'utf8' });",
          'console.log(shell.stdout);',
          '',
        ].join('\n')
      );
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        XDG_RUNTIME_DIR: spacedRuntime,
        HOME: home,
      });
      try {
        const bashEnvPath = prepared.env.BASH_ENV;
        const bunOptions = prepared.env.BUN_OPTIONS;
        if (bashEnvPath === undefined || bunOptions === undefined) {
          throw new Error('expected startup hook paths');
        }
        expect(bashEnvPath.startsWith(join(home, '.run'))).toBe(true);
        expect(bunOptions).not.toContain(' ');
        const result = spawnSync(process.execPath, [checkScript], {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(result.stdout.trim()).toBe('unset');
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('retries cleanup after a failed removal and never throws from it', () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'kilo-server-cleanup-'));
    try {
      let attempts = 0;
      const prepared = prepareKiloServerSpawnEnv(
        {
          ...baseEnv,
          XDG_RUNTIME_DIR: runtimeRoot,
        },
        {
          removeDirectory: directory => {
            attempts += 1;
            if (attempts === 1) return false;
            if (attempts === 2) throw new Error('directory busy');
            rmSync(directory, { recursive: true, force: true });
            return true;
          },
        }
      );
      const bashEnvPath = prepared.env.BASH_ENV;
      if (bashEnvPath === undefined) throw new Error('expected startup hook path');

      expect(() => prepared.cleanup()).not.toThrow();
      expect(attempts).toBe(1);
      expect(existsSync(bashEnvPath)).toBe(true);

      expect(() => prepared.cleanup()).not.toThrow();
      expect(attempts).toBe(2);
      expect(existsSync(bashEnvPath)).toBe(true);

      prepared.cleanup();
      expect(attempts).toBe(3);
      expect(existsSync(bashEnvPath)).toBe(false);

      prepared.cleanup();
      expect(attempts).toBe(3);
    } finally {
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it('removes server credentials from shell and direct child process environments', () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'kilo-server-children-'));
    const childScriptPath = join(runtimeRoot, 'child-check.mjs');
    const childScript = [
      "import { spawnSync } from 'node:child_process';",
      "const shell = spawnSync('sh', ['-c', 'printf \"%s|%s\" \"${KILO_SERVER_PASSWORD-unset}\" \"${OPENCODE_SERVER_PASSWORD-unset}\"'], { encoding: 'utf8' });",
      "const nodeDefault = spawnSync(process.execPath, ['-e', 'console.log(process.env.KILO_SERVER_PASSWORD ?? \"unset\")'], { encoding: 'utf8' });",
      "const bunDefault = Bun.spawnSync([process.execPath, '-e', 'console.log(process.env.KILO_SERVER_PASSWORD ?? \"unset\")']);",
      "const bunExplicit = Bun.spawnSync([process.execPath, '-e', 'console.log(process.env.KILO_SERVER_USERNAME ?? \"unset\")'], { env: process.env });",
      "const bunExplicitLiteral = Bun.spawnSync([process.execPath, '-e', 'console.log(process.env.KILO_SERVER_PASSWORD ?? \"unset\")'], { env: { ...process.env, KILO_SERVER_PASSWORD: 'literal' } });",
      "const bunObject = Bun.spawnSync({ cmd: [process.execPath, '-e', 'console.log(process.env.KILO_SERVER_PASSWORD ?? \"unset\")'] });",
      "const bunObjectExplicit = Bun.spawnSync({ cmd: [process.execPath, '-e', 'console.log(process.env.KILO_SERVER_USERNAME ?? \"unset\")'], env: { ...process.env, KILO_SERVER_USERNAME: 'literal' } });",
      "const bunNull = Bun.spawnSync([process.execPath, '-e', 'console.log(process.env.KILO_SERVER_PASSWORD ?? \"unset\")'], null);",
      "const bunSpawned = await Bun.spawn([process.execPath, '-e', 'console.log(process.env.KILO_SERVER_PASSWORD ?? \"unset\")']);",
      'const bunAsync = (await new Response(bunSpawned.stdout).text()).trim();',
      'console.log(JSON.stringify({',
      '  serverPassword: process.env.KILO_SERVER_PASSWORD ?? null,',
      '  serverUsername: process.env.KILO_SERVER_USERNAME ?? null,',
      '  bunEnvPassword: Bun.env.KILO_SERVER_PASSWORD ?? null,',
      '  enumerated: Object.keys(process.env).filter(name =>',
      "    name.startsWith('KILO_SERVER_') || name.startsWith('OPENCODE_SERVER_')),",
      '  shell: shell.stdout,',
      '  nodeDefault: nodeDefault.stdout.trim(),',
      '  bunDefault: bunDefault.stdout.toString().trim(),',
      '  bunExplicit: bunExplicit.stdout.toString().trim(),',
      '  bunExplicitLiteral: bunExplicitLiteral.stdout.toString().trim(),',
      '  bunObject: bunObject.stdout.toString().trim(),',
      '  bunObjectExplicit: bunObjectExplicit.stdout.toString().trim(),',
      '  bunNull: bunNull.stdout.toString().trim(),',
      '  bunAsync,',
      '  bunOptions: process.env.BUN_OPTIONS ?? null,',
      '}));',
      '',
    ].join('\n');
    writeFileSync(childScriptPath, childScript);
    const credential = createKiloServerCredential();
    const prepared = prepareKiloServerSpawnEnv({
      ...baseEnv,
      XDG_RUNTIME_DIR: runtimeRoot,
    });
    try {
      const result = spawnSync(process.execPath, [childScriptPath], {
        env: {
          ...prepared.env,
          ...credential.env,
          OPENCODE_SERVER_USERNAME: 'opencode',
          OPENCODE_SERVER_PASSWORD: 'opencode-password',
        },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        serverPassword: credential.env.KILO_SERVER_PASSWORD,
        serverUsername: credential.env.KILO_SERVER_USERNAME,
        bunEnvPassword: credential.env.KILO_SERVER_PASSWORD,
        enumerated: [],
        shell: 'unset|unset',
        nodeDefault: 'unset',
        bunDefault: 'unset',
        bunExplicit: 'unset',
        bunExplicitLiteral: 'unset',
        bunObject: 'unset',
        bunObjectExplicit: 'unset',
        bunNull: 'unset',
        bunAsync: 'unset',
        bunOptions: null,
      });
    } finally {
      prepared.cleanup();
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it('scrubs a captured credential after plugin setup clears its environment value', () => {
    const runtimeRoot = mkdtempSync(join(tmpdir(), 'kilo-server-clear-credential-'));
    const childScriptPath = join(runtimeRoot, 'child-clear.mjs');
    const childScript = [
      "import { spawnSync } from 'node:child_process';",
      'const before = process.env.KILO_CLOUD_WAKEUP_SECRET ?? null;',
      'const bunBefore = Bun.env.KILO_CLOUD_WAKEUP_SECRET ?? null;',
      "process.env.KILO_CLOUD_WAKEUP_SECRET = '';",
      'const emptiedProcess = process.env.KILO_CLOUD_WAKEUP_SECRET ?? null;',
      'const emptiedBun = Bun.env.KILO_CLOUD_WAKEUP_SECRET ?? null;',
      'delete process.env.KILO_CLOUD_WAKEUP_SECRET;',
      'const after = process.env.KILO_CLOUD_WAKEUP_SECRET ?? null;',
      'const bunAfter = Bun.env.KILO_CLOUD_WAKEUP_SECRET ?? null;',
      "const present = 'KILO_CLOUD_WAKEUP_SECRET' in process.env;",
      "const shell = spawnSync('sh', ['-c', 'printf \"%s\" \"${KILO_CLOUD_WAKEUP_SECRET-unset}\"'], { encoding: 'utf8' });",
      "const keys = Object.keys(process.env).filter(name => name === 'KILO_CLOUD_WAKEUP_SECRET');",
      'console.log(JSON.stringify({ before, bunBefore, emptiedProcess, emptiedBun, after, bunAfter, present, shell: shell.stdout, keys }));',
      '',
    ].join('\n');
    writeFileSync(childScriptPath, childScript);
    const prepared = prepareKiloServerSpawnEnv({
      ...baseEnv,
      XDG_RUNTIME_DIR: runtimeRoot,
    });
    try {
      const result = spawnSync(process.execPath, [childScriptPath], {
        env: {
          ...prepared.env,
          KILO_CLOUD_WAKEUP_SECRET: 'wakeup-secret',
        },
        encoding: 'utf8',
      });
      expect(result.status).toBe(0);
      expect(JSON.parse(result.stdout)).toEqual({
        before: 'wakeup-secret',
        bunBefore: 'wakeup-secret',
        emptiedProcess: null,
        emptiedBun: null,
        after: null,
        bunAfter: null,
        present: false,
        shell: 'unset',
        keys: [],
      });
    } finally {
      prepared.cleanup();
      rmSync(runtimeRoot, { recursive: true, force: true });
    }
  });

  it.skipIf(process.platform !== 'linux')(
    'hides server credentials from same-user processes on Linux',
    () => {
      const runtimeRoot = mkdtempSync(join(tmpdir(), 'kilo-server-proc-environ-'));
      const probePath = join(runtimeRoot, 'probe.mjs');
      const childProbePath = join(runtimeRoot, 'child-probe.mjs');
      writeFileSync(
        childProbePath,
        [
          "import { readFileSync } from 'node:fs';",
          'try {',
          "  const content = readFileSync(`/proc/${process.ppid}/environ`, 'utf8');",
          '  console.log(JSON.stringify({ ok: true, content }));',
          '} catch (error) {',
          '  console.log(JSON.stringify({ ok: false, code: error.code ?? null }));',
          '}',
          '',
        ].join('\n')
      );
      writeFileSync(
        probePath,
        [
          "import { spawnSync } from 'node:child_process';",
          "import { readFileSync } from 'node:fs';",
          "import { dlopen, FFIType } from 'bun:ffi';",
          'let prctlFn = null;',
          'try {',
          "  const lib = dlopen('libc.so.6', {",
          '    prctl: {',
          '      args: [FFIType.i32, FFIType.u64, FFIType.u64, FFIType.u64, FFIType.u64],',
          '      returns: FFIType.i32,',
          '    },',
          '  });',
          '  prctlFn = lib.symbols.prctl;',
          '} catch {}',
          'const dumpable = prctlFn ? prctlFn(3, 0, 0, 0, 0) : null;',
          `const childProbePath = ${JSON.stringify(childProbePath)};`,
          "const read = spawnSync(process.execPath, [childProbePath], { encoding: 'utf8' });",
          'let readResult;',
          'try {',
          '  readResult = JSON.parse(read.stdout);',
          '} catch {',
          '  readResult = { ok: false, code: null, stdout: read.stdout, stderr: read.stderr };',
          '}',
          'let selfEnviron = null;',
          'let selfReadError = null;',
          'try {',
          '  if (prctlFn && prctlFn(4, 1, 0, 0, 0) === 0) {',
          "    selfEnviron = readFileSync('/proc/self/environ', 'utf8');",
          '  } else {',
          "    selfReadError = 'PR_SET_DUMPABLE failed';",
          '  }',
          '} catch (error) {',
          '  selfReadError = error.code ?? String(error);',
          '} finally {',
          '  if (prctlFn) prctlFn(4, 0, 0, 0, 0);',
          '}',
          'console.log(JSON.stringify({',
          '  dumpable,',
          '  password: process.env.KILO_SERVER_PASSWORD ?? null,',
          '  wakeupSecret: process.env.KILO_CLOUD_WAKEUP_SECRET ?? null,',
          '  selfEnviron,',
          '  selfReadError,',
          '  read: readResult,',
          '}));',
          '',
        ].join('\n')
      );
      const credential = createKiloServerCredential();
      const wakeupSecret = 'wakeup-secret-proc-environ';
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        XDG_RUNTIME_DIR: runtimeRoot,
      });
      try {
        const result = spawnSync(process.execPath, [probePath], {
          env: {
            ...prepared.env,
            ...credential.env,
            KILO_CLOUD_WAKEUP_SECRET: wakeupSecret,
          },
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        const parsed = JSON.parse(result.stdout) as {
          dumpable: number | null;
          password: string | null;
          wakeupSecret: string | null;
          selfEnviron: string | null;
          selfReadError: string | null;
          read: { ok: boolean; code?: string | null; content?: string };
        };
        expect(parsed.password).toBe(credential.env.KILO_SERVER_PASSWORD);
        expect(parsed.wakeupSecret).toBe(wakeupSecret);
        expect(parsed.dumpable).toBe(0);
        expect(parsed.selfReadError).toBeNull();
        expect(parsed.selfEnviron ?? '').toContain('PATH=');
        expect(parsed.selfEnviron ?? '').not.toContain(credential.env.KILO_SERVER_PASSWORD);
        expect(parsed.selfEnviron ?? '').not.toContain(wakeupSecret);
        if (parsed.read.ok) {
          expect(parsed.read.content ?? '').not.toContain(credential.env.KILO_SERVER_PASSWORD);
          expect(parsed.read.content ?? '').not.toContain(wakeupSecret);
        } else {
          expect(['EACCES', 'EPERM']).toContain(parsed.read.code ?? '');
        }
      } finally {
        prepared.cleanup();
        rmSync(runtimeRoot, { recursive: true, force: true });
      }
    }
  );

  it('applies the preload hook to a standalone compiled Bun executable', () => {
    const root = mkdtempSync(join(tmpdir(), 'kilo-server-compiled-'));
    try {
      const entryPath = join(root, 'entry.mjs');
      const binaryPath = join(root, 'entry-binary');
      writeFileSync(
        entryPath,
        [
          "import { spawnSync } from 'node:child_process';",
          "const shell = spawnSync('sh', ['-c', 'printf \"%s|%s\" \"${KILO_SERVER_PASSWORD-unset}\" \"${OPENCODE_SERVER_PASSWORD-unset}\"'], { encoding: 'utf8' });",
          'console.log(JSON.stringify({',
          '  serverPassword: process.env.KILO_SERVER_PASSWORD ?? null,',
          '  shell: shell.stdout,',
          '}));',
          '',
        ].join('\n')
      );
      const build = spawnSync(
        process.execPath,
        ['build', '--compile', entryPath, '--outfile', binaryPath],
        { encoding: 'utf8' }
      );
      expect(build.status).toBe(0);
      const credential = createKiloServerCredential();
      const prepared = prepareKiloServerSpawnEnv({
        ...baseEnv,
        XDG_RUNTIME_DIR: root,
        OPENCODE_SERVER_PASSWORD: 'opencode-password',
      });
      try {
        const result = spawnSync(binaryPath, [], {
          env: { ...prepared.env, ...credential.env },
          encoding: 'utf8',
        });
        expect(result.status).toBe(0);
        expect(JSON.parse(result.stdout)).toEqual({
          serverPassword: credential.env.KILO_SERVER_PASSWORD,
          shell: 'unset|unset',
        });
      } finally {
        prepared.cleanup();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('kilo server connections', () => {
  it('sends the credential from every SDK client built with kiloClientConfig', async () => {
    const target = server();
    await createKiloClient(kiloClientConfig(target, '/workspace')).session.list();
    await createKiloV2Client(kiloClientConfig(target)).global.health();
    const events = createKiloEventClient(kiloClientConfig(target, '/workspace'));
    await events.global.health();
    const feed = await events.global.event({ sseMaxRetryAttempts: 1 });
    for await (const event of feed.stream) {
      expect(event).toMatchObject({ type: 'server.connected' });
      break;
    }

    expect(seen.map(request => request.path)).toEqual([
      '/session',
      '/global/health',
      '/global/health',
      '/global/event',
    ]);
    for (const request of seen) expect(request.authorization).toBe(target.authorization ?? null);
  });

  it('adds the credential to a raw request and keeps the caller headers', async () => {
    const target = server();
    const url = new URL('/pty', target.url);
    url.searchParams.set('directory', '/workspace');
    const response = await fetchKiloServer(target, url, {
      headers: { 'x-test': '1', Authorization: 'Basic wrong' },
    });

    expect(response.ok).toBe(true);
    expect(seen).toEqual([{ path: '/pty', authorization: target.authorization ?? null }]);
  });

  it('sends no credential for a server started without a password', async () => {
    await fetchKiloServer({ url: fake.url.toString() }, '/pty');
    await createKiloV2Client(kiloClientConfig({ url: fake.url.toString() })).global.health();

    expect(seen).toEqual([
      { path: '/pty', authorization: null },
      { path: '/global/health', authorization: null },
    ]);
  });

  it('sends the credential on a relative path', async () => {
    const target = server();
    const response = await fetchKiloServer(target, '/pty');

    expect(response.ok).toBe(true);
    expect(seen).toEqual([{ path: '/pty', authorization: target.authorization ?? null }]);
  });

  it('sends the credential on an absolute URL of the same origin', async () => {
    const target = server();
    const response = await fetchKiloServer(target, new URL('/pty', target.url));

    expect(response.ok).toBe(true);
    expect(seen).toEqual([{ path: '/pty', authorization: target.authorization ?? null }]);
  });

  it('refuses an absolute URL of another origin and sends nothing', async () => {
    const target = server();
    const decoyRequests: string[] = [];
    const decoy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        decoyRequests.push(request.url);
        return Response.json([]);
      },
    });
    try {
      const refusal = await fetchKiloServer(target, new URL('/pty', decoy.url)).catch(
        (error: unknown) => error
      );
      const message = refusal instanceof Error ? refusal.message : '';
      expect(refusal).toBeInstanceOf(Error);
      expect(message).toContain(new URL(target.url).origin);
      expect(decoyRequests).toEqual([]);
      expect(seen).toEqual([]);
    } finally {
      await decoy.stop(true);
    }
  });

  it('refuses a 302 redirect response without contacting its target', async () => {
    const target = server();
    const decoyRequests: string[] = [];
    const decoy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        decoyRequests.push(request.url);
        return Response.json([]);
      },
    });
    try {
      redirectTarget = new URL('/probe', decoy.url).toString();
      const refusal = await fetchKiloServer(target, '/redirect-302').catch(
        (error: unknown) => error
      );
      expect(refusal).toBeInstanceOf(Error);
      expect(decoyRequests).toEqual([]);
      expect(seen.map(request => request.path)).toEqual(['/redirect-302']);
    } finally {
      await decoy.stop(true);
    }
  });

  it('refuses a 307 redirect response to a POST request without contacting its target', async () => {
    const target = server();
    const decoyRequests: string[] = [];
    const decoy = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request) {
        decoyRequests.push(request.url);
        return Response.json({ data: null });
      },
    });
    try {
      redirectTarget = new URL('/probe', decoy.url).toString();
      const refusal = await createKilo2Api(target)
        .request('/redirect-307', { method: 'POST', body: { value: 1 } })
        .catch((error: unknown) => error);
      expect(refusal).toBeInstanceOf(Error);
      expect(decoyRequests).toEqual([]);
      expect(seen.map(request => request.path)).toEqual(['/redirect-307']);
    } finally {
      await decoy.stop(true);
    }
  });
});
