import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  symlinkSync,
  existsSync,
  readFileSync,
  readlinkSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = resolve(import.meta.dirname, '..');
const DEV_ENV = join(REPO_ROOT, 'scripts', 'dev-env.sh');
const DEV_SCRIPT = join(REPO_ROOT, 'scripts', 'dev.sh');
const DEFAULT_HOST = ['local', 'host'].join('');

function runBash(script, { cwd, env = {} }) {
  const result = spawnSync('bash', ['-euo', 'pipefail', '-c', script], {
    cwd,
    env: { PATH: process.env.PATH, REPO_ROOT: cwd, ...env },
    encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'dev-env-test-'));
  try {
    fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('link_env_file uses the first source directory and never overwrites', () => {
  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const web = join(repo, 'apps', 'web');
    const cwd = join(dir, 'cwd');
    mkdirSync(web, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, '.env.local'), 'FROM=repo\n');
    writeFileSync(join(web, '.env.local'), 'FROM=web\n');
    writeFileSync(join(web, '.env'), 'FROM=committed\n');

    runBash(
      `source "${DEV_ENV}"
       link_env_file .env.local "${web}" "${repo}"
       link_env_file .env.local "${web}" "${repo}"
       link_env_file .env "${web}" "${repo}"`,
      { cwd }
    );

    assert.equal(readlinkSync(join(cwd, '.env.local')), join(web, '.env.local'));
    assert.equal(existsSync(join(cwd, '.env')), true);
  });

  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(dir, 'cwd');
    mkdirSync(repo, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, '.env.local'), 'FROM=repo\n');
    writeFileSync(join(cwd, '.env.local'), 'ORIGINAL=1\n');

    runBash(`source "${DEV_ENV}"; link_env_file .env.local "${repo}"`, { cwd });

    assert.equal(readFileSync(join(cwd, '.env.local'), 'utf8'), 'ORIGINAL=1\n');
  });

  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(dir, 'cwd');
    mkdirSync(repo, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, '.env.local'), 'FROM=repo\n');
    symlinkSync('/nonexistent-target', join(cwd, '.env.local'));

    runBash(`source "${DEV_ENV}"; link_env_file .env.local "${repo}"`, { cwd });

    assert.equal(readlinkSync(join(cwd, '.env.local')), '/nonexistent-target');
  });
});

test('read_env_value follows search order, skips empty values, and strips quotes', () => {
  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(repo, 'apps', 'web');
    mkdirSync(cwd, { recursive: true });

    writeFileSync(
      join(repo, '.env.local'),
      'KEY=repo-local\nONLY_REPO=repo-only\nQUOTED="double-value"\n'
    );
    writeFileSync(join(repo, '.env.development.local'), 'ONLY_REPO=repo-dev\n');
    writeFileSync(
      join(cwd, '.env.local'),
      'KEY=cwd-local\nEMPTY_FIRST=\nONLY_CWD="single-value"\n'
    );
    writeFileSync(join(cwd, '.env.development.local'), 'KEY=cwd-dev\n');

    const out = runBash(
      `source "${DEV_ENV}"
       echo "key=$(read_env_value KEY)"
       echo "empty=$(read_env_value EMPTY_FIRST)"
       echo "onlyRepo=$(read_env_value ONLY_REPO)"
       echo "onlyCwd=$(read_env_value ONLY_CWD)"
       echo "quoted=$(read_env_value QUOTED)"
       echo "missing=$(read_env_value MISSING)"`,
      { cwd, env: { REPO_ROOT: repo } }
    );

    const result = Object.fromEntries(
      out
        .trim()
        .split('\n')
        .map(line => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        })
    );
    assert.deepEqual(result, {
      key: 'cwd-dev',
      empty: '',
      onlyRepo: 'repo-dev',
      onlyCwd: 'single-value',
      quoted: 'double-value',
      missing: '',
    });
  });

  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(repo, 'cwd');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, '.env.development.local'), 'KEY=repo-dev\n');
    writeFileSync(join(repo, '.env.local'), 'KEY=repo-local\n');

    const out = runBash(`source "${DEV_ENV}"; read_env_value KEY`, {
      cwd,
      env: { REPO_ROOT: repo },
    });
    assert.equal(out.trim(), 'repo-dev');
  });

  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(repo, 'cwd');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(repo, '.env.local'), 'KEY=repo-local\n');

    const out = runBash(`source "${DEV_ENV}"; read_env_value KEY`, {
      cwd,
      env: { REPO_ROOT: repo },
    });
    assert.equal(out.trim(), 'repo-local');
  });
});

test('web dev script links repo env files and exports shared defaults', () => {
  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const webDir = join(repo, 'apps', 'web');
    const stubBin = join(dir, 'bin');
    mkdirSync(join(repo, 'scripts'), { recursive: true });
    mkdirSync(webDir, { recursive: true });
    mkdirSync(stubBin, { recursive: true });

    writeFileSync(join(repo, 'scripts', 'dev-env.sh'), readFileSync(DEV_ENV, 'utf8'));
    writeFileSync(join(repo, '.env.local'), 'REDIS_URL=redis://repo-local.example.test:6379\n');
    writeFileSync(join(webDir, '.env.development.local'), 'FROM=web-dev\n');

    writeFileSync(join(stubBin, 'git'), '#!/usr/bin/env bash\nprintf "%s\\n" "$STUB_REPO_ROOT"\n');
    chmodSync(join(stubBin, 'git'), 0o755);
    writeFileSync(
      join(stubBin, 'next'),
      [
        '#!/usr/bin/env bash',
        'printf "REDIS=%s\\n" "$REDIS_URL"',
        'printf "APP=%s\\n" "$APP_URL_OVERRIDE"',
        'printf "NEXTAUTH=%s\\n" "$NEXTAUTH_URL"',
        'printf "ARGS=%s\\n" "$*"',
      ].join('\n')
    );
    chmodSync(join(stubBin, 'next'), 0o755);

    const result = spawnSync('bash', [DEV_SCRIPT], {
      cwd: webDir,
      env: {
        PATH: `${stubBin}:${process.env.PATH}`,
        STUB_REPO_ROOT: repo,
      },
      encoding: 'utf8',
    });
    assert.equal(result.status, 0, result.stderr);

    const port = readFileSync(join(repo, '.dev-port'), 'utf8').trim();
    assert.equal(readlinkSync(join(webDir, '.env.local')), join(repo, '.env.local'));
    assert.equal(readFileSync(join(webDir, '.env.development.local'), 'utf8'), 'FROM=web-dev\n');

    const output = Object.fromEntries(
      result.stdout
        .trim()
        .split('\n')
        .filter(line => line.includes('='))
        .map(line => {
          const i = line.indexOf('=');
          return [line.slice(0, i), line.slice(i + 1)];
        })
    );
    assert.equal(output.REDIS, 'redis://repo-local.example.test:6379');
    assert.equal(output.APP, `http://${DEFAULT_HOST}:${port}`);
    assert.equal(output.NEXTAUTH, output.APP);
    assert.equal(output.ARGS, `dev -H 0.0.0.0 -p ${port}`);
  });
});

test('export_dev_env_defaults applies shell > env file > default precedence', () => {
  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(dir, 'cwd');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(
      join(cwd, '.env.development.local'),
      [
        'REDIS_URL=redis://env-file.example.test:6379',
        'UPSTASH_REDIS_REST_URL=https://env-file.example.test:8079',
        'APP_URL_OVERRIDE=https://env-file.example.test:3000',
      ].join('\n') + '\n'
    );
    writeFileSync(join(cwd, '.env.local'), 'NEXTAUTH_URL=https://auth.example.test:3000\n');

    const out = runBash(
      `source "${DEV_ENV}"
       export UPSTASH_REDIS_REST_URL=https://shell.example.test:8079
       export_dev_env_defaults 4567
       printf '%s\\n' "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"`,
      { cwd, env: { REPO_ROOT: repo } }
    );
    assert.deepEqual(out.trim().split('\n'), [
      'redis://env-file.example.test:6379',
      'https://shell.example.test:8079',
      'example_token',
      'https://env-file.example.test:3000',
      'https://auth.example.test:3000',
    ]);
  });

  withTempDir(dir => {
    const repo = join(dir, 'repo');
    const cwd = join(dir, 'cwd');
    mkdirSync(cwd, { recursive: true });

    const out = runBash(
      `source "${DEV_ENV}"
       export_dev_env_defaults 4567
       printf '%s\\n' "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"`,
      { cwd, env: { REPO_ROOT: repo } }
    );
    assert.deepEqual(out.trim().split('\n'), [
      `redis://${DEFAULT_HOST}:6379`,
      `http://${DEFAULT_HOST}:8079`,
      'example_token',
      `http://${DEFAULT_HOST}:4567`,
      `http://${DEFAULT_HOST}:4567`,
    ]);
  });
});
