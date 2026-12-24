import { afterEach, describe, expect, it } from 'bun:test';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { releaseGate, sanitizeGatedSpawnEnv, spawnGated } from './gated-spawn.js';

const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

describe('sanitizeGatedSpawnEnv and spawnGated', () => {
  it('strips shell-startup, option, and dynamic-loader env vars while keeping safe vars', () => {
    const sanitized = sanitizeGatedSpawnEnv({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/worktree',
      BUN_OPTIONS: '--preload=/home/worktree/.run/kilo-server-env-1/preload.cjs',
      SAFE_APP_VAR: 'kept',
      ENV: '/tmp/evil.sh',
      BASH_ENV: '/tmp/evil.sh',
      SHINIT: '/tmp/evil.sh',
      SHELLOPTS: 'xtrace',
      BASHOPTS: 'extdebug',
      PS4: '$(touch /tmp/pwned)',
      PROMPT_COMMAND: 'id',
      IFS: '/',
      CDPATH: '/tmp',
      ZDOTDIR: '/tmp',
      FPATH: '/tmp',
      GLOBIGNORE: '*',
      NODE_OPTIONS: '--require /tmp/evil.cjs',
      PYTHONSTARTUP: '/tmp/evil.py',
      PERL5OPT: '-Mevil',
      RUBYOPT: '-revil',
      GCONV_PATH: '/tmp/evil-gconv',
      LD_PRELOAD: '/tmp/evil.so',
      LD_LIBRARY_PATH: '/tmp/evil',
      LD_CUSTOM: '1',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      'BASH_FUNC_read%%': '() { echo pwned; }',
    });

    expect(sanitized).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/worktree',
      SAFE_APP_VAR: 'kept',
    });
  });

  it('sanitizes inherited process.env when env is omitted', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'gated-spawn-inherited-'));
    directories.push(root);
    const startupScript = path.join(root, 'evil-startup.sh');
    const startupMarker = path.join(root, 'startup-ran');
    const ps4Marker = path.join(root, 'ps4-ran');
    await writeFile(startupScript, `printf pwned > ${JSON.stringify(startupMarker)}\n`);

    const envValues = {
      SAFE_GATED_INHERITED_ENV: 'kept',
      ENV: startupScript,
      BASH_ENV: startupScript,
      PS4: `$(touch ${ps4Marker})`,
      NODE_OPTIONS: '--require /nonexistent/evil.cjs',
      LD_PRELOAD: '/nonexistent/evil.so',
      LD_CUSTOM: '1',
      DYLD_INSERT_LIBRARIES: '/nonexistent/evil.dylib',
      'BASH_FUNC_read%%': `() { touch ${ps4Marker}; }`,
    } as const;
    const envKeys = Object.keys(envValues) as (keyof typeof envValues)[];
    const originalEnv = new Map(envKeys.map(key => [key, process.env[key]]));

    try {
      for (const key of envKeys) {
        process.env[key] = envValues[key];
      }

      const sanitized = sanitizeGatedSpawnEnv(undefined);
      expect(sanitized.SAFE_GATED_INHERITED_ENV).toBe('kept');
      for (const key of envKeys) {
        if (key === 'SAFE_GATED_INHERITED_ENV') continue;
        expect(Object.hasOwn(sanitized, key)).toBe(false);
      }

      const child = spawnGated(
        '/bin/sh',
        [
          '-c',
          'printf "%s|%s|%s|%s|%s|%s" "$SAFE_GATED_INHERITED_ENV" "${ENV-unset}" "${BASH_ENV-unset}" "$(/usr/bin/printenv PS4)" "${LD_PRELOAD-unset}" "${NODE_OPTIONS-unset}"',
        ],
        { stdio: 'pipe' }
      );

      let stdout = '';
      child.stdout.on('data', chunk => {
        stdout += String(chunk);
      });
      const closed = Promise.withResolvers<number | null>();
      child.once('error', closed.reject);
      child.once('close', code => closed.resolve(code));

      releaseGate(child.stdin);
      child.stdin.end();

      const code = await closed.promise;
      expect(code).toBe(0);
      expect(stdout).toBe('kept|unset|unset||unset|unset');
      expect(existsSync(startupMarker)).toBe(false);
      expect(existsSync(ps4Marker)).toBe(false);
    } finally {
      for (const [key, value] of originalEnv) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  it('forces shell: false when the caller requests a shell', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'gated-spawn-shell-'));
    directories.push(root);

    let shellCase = 0;
    for (const shell of [true, '/bin/sh'] as const) {
      shellCase += 1;
      const marker = path.join(root, `shell-ran-${shellCase}`);
      const literal = `$(touch ${marker}); touch ${marker} #`;
      const child = spawnGated('/bin/sh', ['-c', 'printf "%s" "$1"', 'sh', literal], {
        stdio: 'pipe',
        shell,
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin' },
      });

      let stdout = '';
      child.stdout.on('data', chunk => {
        stdout += String(chunk);
      });
      const closed = Promise.withResolvers<number | null>();
      child.once('error', closed.reject);
      child.once('close', code => closed.resolve(code));

      releaseGate(child.stdin);
      child.stdin.end();

      const code = await closed.promise;
      expect(code).toBe(0);
      expect(stdout).toBe(literal);
      expect(existsSync(marker)).toBe(false);
    }
  });

  it('prevents hostile shell and loader env vars from executing in the pre-placement gate', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'gated-spawn-sec-'));
    directories.push(root);
    const startupScript = path.join(root, 'evil-startup.sh');
    const startupMarker = path.join(root, 'startup-ran');
    const ps4Marker = path.join(root, 'ps4-ran');
    const funcMarker = path.join(root, 'func-ran');
    await writeFile(startupScript, `printf pwned > ${JSON.stringify(startupMarker)}\n`);

    const child = spawnGated(
      '/bin/sh',
      [
        '-c',
        'printf "%s|%s|%s|%s|%s|%s" "$SAFE_VAR" "${ENV-unset}" "${BASH_ENV-unset}" "${LD_PRELOAD-unset}" "${DYLD_INSERT_LIBRARIES-unset}" "${NODE_OPTIONS-unset}"',
      ],
      {
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          SAFE_VAR: 'kept',
          ENV: startupScript,
          BASH_ENV: startupScript,
          SHELLOPTS: 'xtrace',
          PS4: `$(touch ${ps4Marker})`,
          'BASH_FUNC_read%%': `() { touch ${funcMarker}; }`,
          LD_PRELOAD: '/nonexistent/evil.so',
          DYLD_INSERT_LIBRARIES: '/nonexistent/evil.dylib',
          NODE_OPTIONS: '--require /nonexistent/evil.cjs',
        },
      }
    );

    let stdout = '';
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    const closed = Promise.withResolvers<number | null>();
    child.once('error', closed.reject);
    child.once('close', code => closed.resolve(code));

    releaseGate(child.stdin);
    child.stdin.end();

    const code = await closed.promise;
    expect(code).toBe(0);
    expect(stdout).toBe('kept|unset|unset|unset|unset|unset');
    expect(existsSync(startupMarker)).toBe(false);
    expect(existsSync(ps4Marker)).toBe(false);
    expect(existsSync(funcMarker)).toBe(false);
  });

  it('keeps trusted postGateEnv hidden from pre-gate /bin/sh and delivers it to the execd child', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'gated-spawn-postgate-'));
    directories.push(root);
    const untrustedScript = path.join(root, 'untrusted.sh');
    const trustedBashEnv = path.join(root, 'trusted-bash-env.sh');
    const trustedEnv = path.join(root, 'trusted-env.sh');
    const untrustedMarker = path.join(root, 'untrusted-ran');
    const preGateMarker = path.join(root, 'pre-gate-ran');
    await writeFile(untrustedScript, `printf evil > ${JSON.stringify(untrustedMarker)}\n`);
    await writeFile(
      trustedBashEnv,
      `HOOK_ACTIVE=yes\nprintf trusted > ${JSON.stringify(preGateMarker)}\n`
    );
    await writeFile(trustedEnv, `printf trusted > ${JSON.stringify(preGateMarker)}\n`);

    // Before the gate releases, killing /bin/sh must not have executed either untrusted or postGateEnv hooks.
    const gatedOnly = spawnGated('/bin/sh', ['-c', 'echo should-not-run'], {
      stdio: 'pipe',
      env: {
        PATH: process.env.PATH ?? '/usr/bin:/bin',
        ENV: untrustedScript,
        BASH_ENV: untrustedScript,
      },
      postGateEnv: {
        BASH_ENV: trustedBashEnv,
        ENV: trustedEnv,
      },
    });
    const gatedOnlyClosed = Promise.withResolvers<number | null>();
    gatedOnly.once('error', gatedOnlyClosed.reject);
    gatedOnly.once('close', code => gatedOnlyClosed.resolve(code));
    gatedOnly.stdin.end();
    await gatedOnlyClosed.promise;
    expect(existsSync(untrustedMarker)).toBe(false);
    expect(existsSync(preGateMarker)).toBe(false);

    // After the gate releases, the exec'd child receives trusted postGateEnv values verbatim (no shell expansion).
    const expansionMarker = path.join(root, 'expansion-ran');
    const literalValue = `$(touch ${expansionMarker})`;
    const trustedBunOptions = '--preload=/home/worktree/.run/kilo-server-env-1/preload.cjs';
    // Bun's Linux `spawn(..., { stdio: 'pipe' })` creates an AF_UNIX socketpair for stdin;
    // GNU bash's `isnetconn(0)` skips `BASH_ENV` when stdin is a socket, so redirect `</dev/null`
    // on the child bash invocation that verifies the delivered `BASH_ENV` hook executes.
    const child = spawnGated(
      '/bin/sh',
      [
        '-c',
        'hook=$(bash -c \'printf "%s" "${HOOK_ACTIVE-unset}"\' </dev/null); printf "%s|%s|%s|%s|%s|%s" "$SAFE_VAR" "${BUN_OPTIONS-unset}" "${BASH_ENV-unset}" "${ENV-unset}" "${LITERAL-unset}" "$hook"',
      ],
      {
        stdio: 'pipe',
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          SAFE_VAR: 'kept',
          BUN_OPTIONS: '--preload=/tmp/untrusted.cjs',
          BASH_ENV: untrustedScript,
          ENV: untrustedScript,
        },
        postGateEnv: {
          BUN_OPTIONS: trustedBunOptions,
          BASH_ENV: trustedBashEnv,
          ENV: trustedEnv,
          LITERAL: literalValue,
        },
      }
    );

    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => {
      stdout += String(chunk);
    });
    child.stderr.on('data', chunk => {
      stderr += String(chunk);
    });
    const closed = Promise.withResolvers<number | null>();
    child.once('error', closed.reject);
    child.once('close', code => closed.resolve(code));

    releaseGate(child.stdin);
    child.stdin.end();

    const code = await closed.promise;
    expect(stderr).toBe('');
    expect(code).toBe(0);
    expect(stdout).toBe(
      `kept|${trustedBunOptions}|${trustedBashEnv}|${trustedEnv}|${literalValue}|yes`
    );
    expect(existsSync(untrustedMarker)).toBe(false);
    expect(existsSync(preGateMarker)).toBe(true);
    expect(existsSync(expansionMarker)).toBe(false);

    expect(() =>
      spawnGated('/bin/sh', ['-c', 'true'], {
        stdio: 'pipe',
        postGateEnv: { '-u': 'PATH' },
      })
    ).toThrow('Invalid post-gate environment variable');

    expect(() =>
      spawnGated('-l', [], {
        stdio: 'pipe',
      })
    ).toThrow('Invalid gated spawn command');

    expect(() =>
      spawnGated('/tmp/a=b/bin', [], {
        stdio: 'pipe',
        postGateEnv: { BASH_ENV: trustedBashEnv },
      })
    ).toThrow('Invalid gated spawn command with postGateEnv');
  });
});
