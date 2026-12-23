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
      LD_PRELOAD: '/tmp/evil.so',
      LD_LIBRARY_PATH: '/tmp/evil',
      LD_CUSTOM: '1',
      DYLD_INSERT_LIBRARIES: '/tmp/evil.dylib',
      'BASH_FUNC_read%%': '() { echo pwned; }',
    });

    expect(sanitized).toEqual({
      PATH: '/usr/local/bin:/usr/bin:/bin',
      HOME: '/home/worktree',
      BUN_OPTIONS: '--preload=/home/worktree/.run/kilo-server-env-1/preload.cjs',
      SAFE_APP_VAR: 'kept',
    });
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
});
