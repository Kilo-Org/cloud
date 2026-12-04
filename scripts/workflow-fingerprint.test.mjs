// scripts/workflow-fingerprint.mjs hashes the staging workflow content at the
// revision that is actually running, so the app gate can refuse a deployment
// built by a different revision. These tests run it against real git objects and
// a stubbed `gh` (a shallow checkout has to read the revision through the API).
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const SCRIPT = fileURLToPath(new URL('./workflow-fingerprint.mjs', import.meta.url));
const PATH_UNDER_TEST = '.github/workflows/stage-vercel-deployment.yml';
const BASE = 'name: Stage Vercel Deployment\nversion: 1\n';
const CHANGED = 'name: Stage Vercel Deployment\nversion: 2\n';
const sha256 = text => createHash('sha256').update(text).digest('hex');
const frame = (path, text) => `${path}\0${Buffer.byteLength(text)}\0${text}`;

const GIT_ENV = {
  GIT_AUTHOR_NAME: 'fingerprint-test',
  GIT_AUTHOR_EMAIL: 'fingerprint-test@example.com',
  GIT_COMMITTER_NAME: 'fingerprint-test',
  GIT_COMMITTER_EMAIL: 'fingerprint-test@example.com',
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
};

function repository() {
  const directory = mkdtempSync(join(tmpdir(), 'workflow-fingerprint-'));
  mkdirSync(join(directory, '.github/workflows'), { recursive: true });
  const git = (...args) =>
    execFileSync('git', args, {
      cwd: directory,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV },
    }).trim();
  const commit = content => {
    writeFileSync(join(directory, PATH_UNDER_TEST), content);
    git('add', '-A');
    git('commit', '-q', '-m', 'workflow');
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q');
  return { directory, git, commit };
}

test('the fingerprint hashes the file path and content at the named revision', () => {
  const { directory, commit } = repository();
  try {
    const first = commit(BASE);
    const second = commit(CHANGED);
    assert.equal(readFileSync(join(directory, PATH_UNDER_TEST), 'utf8'), CHANGED);

    const run = (args, env = {}) =>
      spawnSync(process.execPath, [SCRIPT, ...args], {
        cwd: directory,
        encoding: 'utf8',
        env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '', ...env },
      });

    // The named revision, not the working tree: the old content and the new.
    assert.equal(
      run(['--path', PATH_UNDER_TEST, '--ref', first]).stdout.trim(),
      sha256(frame(PATH_UNDER_TEST, BASE))
    );
    assert.equal(
      run(['--path', PATH_UNDER_TEST, '--ref', second]).stdout.trim(),
      sha256(frame(PATH_UNDER_TEST, CHANGED))
    );
    // No revision hashes the file on disk.
    assert.equal(
      run(['--path', PATH_UNDER_TEST]).stdout.trim(),
      sha256(frame(PATH_UNDER_TEST, CHANGED))
    );

    // A revision the checkout does not contain, with no token for the API, has
    // no fingerprint at all.
    const unknown = run(['--path', PATH_UNDER_TEST, '--ref', 'f'.repeat(40)]);
    assert.equal(unknown.status, 1);
    assert.equal(unknown.stdout, '');
    assert.match(unknown.stderr, /no fingerprint/);

    // A missing path is the same.
    assert.equal(run(['--path', 'missing.yml', '--ref', first]).status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an installer-only revision changes the deployment fingerprint', () => {
  const { directory, commit } = repository();
  try {
    const installer = '.github/workflows/install-vercel-cli.yml';
    const oldPin = 'VERCEL_VERSION: 59.5.0\n';
    const newPin = 'VERCEL_VERSION: 59.5.1\n';
    const incomplete = commit(BASE);
    writeFileSync(join(directory, installer), oldPin);
    const before = commit(BASE);
    writeFileSync(join(directory, installer), newPin);
    const after = commit(BASE);
    const run = ref =>
      spawnSync(
        process.execPath,
        [SCRIPT, '--path', PATH_UNDER_TEST, '--path', installer, '--ref', ref],
        {
          cwd: directory,
          encoding: 'utf8',
          env: { ...process.env, GH_TOKEN: '', GITHUB_TOKEN: '' },
        }
      );
    const expected = pin => sha256(frame(PATH_UNDER_TEST, BASE) + frame(installer, pin));
    assert.equal(run(before).stdout.trim(), expected(oldPin));
    assert.equal(run(after).stdout.trim(), expected(newPin));
    const missing = run(incomplete);
    assert.equal(missing.status, 1);
    assert.equal(missing.stdout, '');
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a shallow checkout reads the revision through the GitHub API', () => {
  const { directory, commit } = repository();
  const bin = join(directory, 'bin');
  const encoded = Buffer.from(BASE, 'utf8').toString('base64');
  const endpointLog = join(directory, 'endpoint');
  try {
    commit(BASE);
    // A revision the shallow checkout does not contain: only the API can answer.
    const revision = 'f'.repeat(40);
    mkdirSync(bin, { recursive: true });
    // The stub answers the contents endpoint and records what it was asked for.
    writeFileSync(
      join(bin, 'gh'),
      [
        '#!/usr/bin/env bash',
        'printf \'%s\\n\' "$2" > "$ENDPOINT_LOG"',
        'printf \'%s\\n\' "$CONTENT"',
        '',
      ].join('\n'),
      { mode: 0o755 }
    );
    const result = spawnSync(
      process.execPath,
      [SCRIPT, '--path', PATH_UNDER_TEST, '--ref', revision],
      {
        cwd: directory,
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH}`,
          GH_TOKEN: 'test-token',
          GITHUB_REPOSITORY: 'Kilo-Org/cloud',
          // The API wraps its base64 payload; the script strips the whitespace.
          CONTENT: encoded.replace(/(.{20})/g, '$1\n'),
          ENDPOINT_LOG: endpointLog,
        },
      }
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), sha256(frame(PATH_UNDER_TEST, BASE)));
    assert.match(
      readFileSync(endpointLog, 'utf8'),
      new RegExp(`contents/${PATH_UNDER_TEST}\\?ref=`)
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
