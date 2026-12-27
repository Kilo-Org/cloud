import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const helperPath = path.join(repoRoot, 'scripts', 'dev-env.sh');
const localHost = 'localhost';

function runBash(script, { cwd, env = {} }) {
  return execFileSync('bash', ['-euo', 'pipefail', '-c', script], {
    cwd,
    env: { ...process.env, ...env },
    encoding: 'utf8',
  });
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-env-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('read_env_value searches CWD then repo root in order', t => {
  const root = makeTempDir(t);
  const cwd = path.join(root, 'apps', 'web');
  fs.mkdirSync(cwd, { recursive: true });

  fs.writeFileSync(
    path.join(root, '.env.development.local'),
    'SHARED=root-dev\nROOT_KEY=root-only\n'
  );
  fs.writeFileSync(
    path.join(root, '.env.local'),
    'SHARED=root-local\nROOT_KEY=root-from-local\nLOCAL_ONLY=root-local-only\n'
  );
  fs.writeFileSync(path.join(cwd, '.env.development.local'), 'SHARED=cwd-dev\n');
  fs.writeFileSync(path.join(cwd, '.env.local'), 'CWD_KEY=cwd-local\n');

  const output = runBash(
    `source "${helperPath}"; echo "$(read_env_value SHARED)"; echo "$(read_env_value CWD_KEY)"; echo "$(read_env_value ROOT_KEY)"`,
    { cwd, env: { REPO_ROOT: root } }
  );
  assert.deepEqual(output.trim().split('\n'), ['cwd-dev', 'cwd-local', 'root-only']);

  fs.rmSync(path.join(cwd, '.env.development.local'));
  let output2 = runBash(`source "${helperPath}"; read_env_value SHARED`, {
    cwd,
    env: { REPO_ROOT: root },
  });
  assert.equal(output2.trim(), 'root-dev');

  fs.rmSync(path.join(cwd, '.env.local'));
  output2 = runBash(`source "${helperPath}"; read_env_value LOCAL_ONLY`, {
    cwd,
    env: { REPO_ROOT: root },
  });
  assert.equal(output2.trim(), 'root-local-only');
});

test('link_env_file uses the first existing source and never overwrites destinations', t => {
  const root = makeTempDir(t);
  const cwd = path.join(root, 'app');
  const first = path.join(root, 'first', '.env.local');
  const second = path.join(root, 'second', '.env.local');
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(path.dirname(first), { recursive: true });
  fs.mkdirSync(path.dirname(second), { recursive: true });
  fs.writeFileSync(first, 'FIRST=1\n');
  fs.writeFileSync(second, 'SECOND=1\n');

  runBash(`source "${helperPath}"; link_env_file .env.local "${first}" "${second}"`, {
    cwd,
    env: { REPO_ROOT: root },
  });
  assert.equal(fs.readlinkSync(path.join(cwd, '.env.local')), first);

  const existingFile = path.join(cwd, '.env.development.local');
  fs.writeFileSync(existingFile, 'KEEP=1\n');
  runBash(`source "${helperPath}"; link_env_file .env.development.local "${first}"`, {
    cwd,
    env: { REPO_ROOT: root },
  });
  assert.equal(fs.readFileSync(existingFile, 'utf8'), 'KEEP=1\n');
  assert.equal(fs.lstatSync(existingFile).isSymbolicLink(), false);

  const brokenLink = path.join(cwd, '.env.test');
  fs.symlinkSync(path.join(root, 'missing'), brokenLink);
  runBash(`source "${helperPath}"; link_env_file .env.test "${first}"`, {
    cwd,
    env: { REPO_ROOT: root },
  });
  assert.equal(fs.readlinkSync(brokenLink), path.join(root, 'missing'));
});

test('export_dev_env_defaults applies shell > env files > default precedence', t => {
  const root = makeTempDir(t);
  const cwd = path.join(root, 'app');
  fs.mkdirSync(cwd, { recursive: true });
  fs.writeFileSync(
    path.join(cwd, '.env.local'),
    [
      'REDIS_URL=redis://file:6379',
      'UPSTASH_REDIS_REST_URL=http://file:8079',
      'UPSTASH_REDIS_REST_TOKEN=file-token',
      'APP_URL_OVERRIDE=http://file:4000',
      'NEXTAUTH_URL=http://file-auth:4000',
      '',
    ].join('\n')
  );

  const printed = runBash(
    `source "${helperPath}"; export_dev_env_defaults "http://${localHost}:9999"; printf '%s\\n' "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"`,
    {
      cwd,
      env: {
        REPO_ROOT: root,
        REDIS_URL: 'redis://shell:6379',
        NEXTAUTH_URL: '',
      },
    }
  );
  assert.deepEqual(printed.trim().split('\n'), [
    'redis://shell:6379',
    'http://file:8079',
    'file-token',
    'http://file:4000',
    'http://file-auth:4000',
  ]);

  const defaults = runBash(
    `unset REDIS_URL UPSTASH_REDIS_REST_URL UPSTASH_REDIS_REST_TOKEN APP_URL_OVERRIDE NEXTAUTH_URL; source "${helperPath}"; export_dev_env_defaults "http://${localHost}:4321"; printf '%s\\n' "$REDIS_URL" "$UPSTASH_REDIS_REST_URL" "$UPSTASH_REDIS_REST_TOKEN" "$APP_URL_OVERRIDE" "$NEXTAUTH_URL"`,
    { cwd: root, env: { REPO_ROOT: root } }
  );
  assert.deepEqual(defaults.trim().split('\n'), [
    `redis://${localHost}:6379`,
    `http://${localHost}:8079`,
    'example_token',
    `http://${localHost}:4321`,
    `http://${localHost}:4321`,
  ]);
});

function setupScriptRepo(t) {
  const root = makeTempDir(t);
  const scriptsDir = path.join(root, 'scripts');
  const webDir = path.join(root, 'apps', 'web');
  const gatewayDir = path.join(root, 'apps', 'ai-gateway');
  const gatewayScriptsDir = path.join(gatewayDir, 'scripts');
  const binDir = path.join(root, 'bin');
  for (const dir of [scriptsDir, webDir, gatewayScriptsDir, binDir]) {
    fs.mkdirSync(dir, { recursive: true });
  }
  fs.copyFileSync(path.join(repoRoot, 'scripts', 'dev.sh'), path.join(scriptsDir, 'dev.sh'));
  fs.copyFileSync(helperPath, path.join(scriptsDir, 'dev-env.sh'));
  fs.copyFileSync(
    path.join(repoRoot, 'apps', 'ai-gateway', 'scripts', 'dev.sh'),
    path.join(gatewayScriptsDir, 'dev.sh')
  );
  fs.chmodSync(path.join(scriptsDir, 'dev.sh'), 0o755);
  fs.chmodSync(path.join(gatewayScriptsDir, 'dev.sh'), 0o755);

  execFileSync('git', ['init', '-q'], { cwd: root });

  const nextStub = path.join(binDir, 'next');
  fs.writeFileSync(
    nextStub,
    `#!/usr/bin/env bash
{
  printf 'REDIS_URL=%s\\n' "$REDIS_URL"
  printf 'UPSTASH_REDIS_REST_URL=%s\\n' "$UPSTASH_REDIS_REST_URL"
  printf 'UPSTASH_REDIS_REST_TOKEN=%s\\n' "$UPSTASH_REDIS_REST_TOKEN"
  printf 'APP_URL_OVERRIDE=%s\\n' "$APP_URL_OVERRIDE"
  printf 'NEXTAUTH_URL=%s\\n' "$NEXTAUTH_URL"
} > "$CAPTURE_FILE"
`
  );
  fs.chmodSync(nextStub, 0o755);

  // Root env file supplies values only reachable through the repo-root fallback.
  fs.writeFileSync(
    path.join(root, '.env.local'),
    [
      'REDIS_URL=redis://repo-root:6379',
      'UPSTASH_REDIS_REST_URL=http://repo-root:8079',
      'UPSTASH_REDIS_REST_TOKEN=repo-root-token',
      'APP_URL_OVERRIDE=http://repo-root:4100',
      'NEXTAUTH_URL=http://repo-root:4100/auth',
      '',
    ].join('\n')
  );

  return { root, webDir, gatewayDir, binDir, nextStub };
}

function runDevScript(t, { scriptPath, cwd, setupRepo, extraEnv = {} }) {
  const capture = path.join(setupRepo.root, `capture-${Date.now()}-${Math.random()}.env`);
  t.after(() => fs.rmSync(capture, { force: true }));
  // A local env file blocks symlinking the repo-root file so read_env_value
  // must reach the repo-root fallback. It intentionally omits the keys below.
  fs.writeFileSync(path.join(cwd, '.env.local'), 'UNRELATED=1\n');
  execFileSync('bash', [scriptPath], {
    cwd,
    env: {
      ...process.env,
      PATH: `${setupRepo.binDir}:${process.env.PATH}`,
      CAPTURE_FILE: capture,
      PORT: '0',
      ...extraEnv,
    },
    encoding: 'utf8',
  });
  return Object.fromEntries(
    fs
      .readFileSync(capture, 'utf8')
      .trim()
      .split('\n')
      .map(line => {
        const index = line.indexOf('=');
        return [line.slice(0, index), line.slice(index + 1)];
      })
  );
}

test('web dev script resolves repo-root env fallback', t => {
  const setupRepo = setupScriptRepo(t);
  const env = runDevScript(t, {
    scriptPath: path.join(setupRepo.root, 'scripts', 'dev.sh'),
    cwd: setupRepo.webDir,
    setupRepo,
    extraEnv: { NEXT_DEV_HOSTNAME: '' },
  });
  assert.equal(env.REDIS_URL, 'redis://repo-root:6379');
  assert.equal(env.UPSTASH_REDIS_REST_URL, 'http://repo-root:8079');
  assert.equal(env.UPSTASH_REDIS_REST_TOKEN, 'repo-root-token');
  assert.equal(env.APP_URL_OVERRIDE, 'http://repo-root:4100');
  assert.equal(env.NEXTAUTH_URL, 'http://repo-root:4100/auth');
});

test('ai-gateway dev script resolves repo-root env fallback', t => {
  const setupRepo = setupScriptRepo(t);
  const env = runDevScript(t, {
    scriptPath: path.join(setupRepo.gatewayDir, 'scripts', 'dev.sh'),
    cwd: setupRepo.gatewayDir,
    setupRepo,
    extraEnv: { AI_GATEWAY_WEB_PORT: '4100' },
  });
  assert.equal(env.REDIS_URL, 'redis://repo-root:6379');
  assert.equal(env.UPSTASH_REDIS_REST_URL, 'http://repo-root:8079');
  assert.equal(env.UPSTASH_REDIS_REST_TOKEN, 'repo-root-token');
  assert.equal(env.APP_URL_OVERRIDE, 'http://repo-root:4100');
  assert.equal(env.NEXTAUTH_URL, 'http://repo-root:4100/auth');
});
