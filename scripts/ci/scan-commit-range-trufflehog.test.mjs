import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  extractAddedDiffLines,
  isGeneratedMigrationSnapshot,
  parseNumstatZ,
  scanCommitRange,
} from './scan-commit-range-trufflehog.mjs';

function makeRepo(t) {
  const root = mkdtempSync(join(tmpdir(), 'th-scan-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'test']);
  return root;
}

function commitFile(repo, relPath, content, message) {
  const full = join(repo, relPath);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, content);
  execFileSync('git', ['-C', repo, 'add', '-A']);
  execFileSync('git', ['-C', repo, 'commit', '-q', '-m', message]);
  return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
}

function findRealTrufflehog() {
  if (spawnSync('trufflehog', ['--version']).status === 0) return 'trufflehog';
  if (spawnSync('/tmp/trufflehog', ['--version']).status === 0) return '/tmp/trufflehog';
  return null;
}

test('parseNumstatZ parses text and binary entries', () => {
  const raw = '3\t1\tsrc/app.ts\0-\t-\tassets/blob.bin\0';
  assert.deepEqual(parseNumstatZ(raw), [
    { path: 'src/app.ts', binary: false },
    { path: 'assets/blob.bin', binary: true },
  ]);
});

test('isGeneratedMigrationSnapshot matches only Drizzle migration snapshot paths', () => {
  assert.equal(
    isGeneratedMigrationSnapshot('packages/db/src/migrations/meta/0562_snapshot.json'),
    true
  );
  assert.equal(isGeneratedMigrationSnapshot('apps/mobile/drizzle/meta/0001_snapshot.json'), true);
  assert.equal(
    isGeneratedMigrationSnapshot('packages/db/src/migrations/meta/_journal.json'),
    false
  );
  assert.equal(isGeneratedMigrationSnapshot('packages/db/src/snapshot.json'), false);
  assert.equal(isGeneratedMigrationSnapshot('src/meta/0562_snapshot.json'), false);
});

test('extractAddedDiffLines strips leading + and omits diff headers and - removals', () => {
  const diff = [
    'diff --git a/key.pem b/key.pem',
    'index 111..222 100644',
    '--- a/key.pem',
    '+++ b/key.pem',
    '@@ -1,2 +1,3 @@',
    '-removed-secret-line',
    '+first-added-line',
    '+second-added-line',
  ].join('\n');
  assert.equal(extractAddedDiffLines(diff), 'first-added-line\nsecond-added-line\n');
});

test('scanCommitRange exits 0 without invoking trufflehog when base equals head', t => {
  const repo = makeRepo(t);
  const sha = commitFile(repo, 'src/a.ts', 'export const a = 1;\n', 'init');
  const rc = scanCommitRange({
    repoDir: repo,
    base: sha,
    head: sha,
    excludePaths: '',
    results: 'verified,unknown',
    noVerification: true,
    trufflehogBin: '/nonexistent/trufflehog',
  });
  assert.equal(rc, 0);
});

test('scanCommitRange flushes batches on file/dir collisions and repeat binary overwrites', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/init.ts', 'export const x = 1;\n', 'init');
  commitFile(repo, 'pkg/item', 'hello\n', 'add file');
  rmSync(join(repo, 'pkg/item'));
  commitFile(repo, 'pkg/item/child.ts', 'world\n', 'replace with dir');
  commitFile(repo, 'bin/data.bin', Buffer.from([0, 1, 2, 3, 4]), 'binary v1');
  const head = commitFile(repo, 'bin/data.bin', Buffer.from([0, 5, 6, 7, 8]), 'binary v2');

  const binDir = mkdtempSync(join(tmpdir(), 'th-fake-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const logFile = join(binDir, 'calls.log');
  const fakeBin = join(binDir, 'trufflehog');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
function walk(dir, base = '') {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(walk(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out;
}
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(walk(process.cwd()).sort()) + '\\n');
process.exit(0);
`,
    { mode: 0o755 }
  );

  const rc = scanCommitRange({
    repoDir: repo,
    base,
    head,
    excludePaths: '',
    results: 'verified,unknown',
    noVerification: true,
    trufflehogBin: fakeBin,
  });
  assert.equal(rc, 0);
  const batches = execFileSync('cat', [logFile], { encoding: 'utf8' })
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  assert.equal(batches.length, 3, 'must flush on file/dir collision and repeat binary overwrite');
  assert.ok(batches[0].includes('pkg/item'));
  assert.ok(batches[1].includes('pkg/item/child.ts'));
  assert.ok(batches[1].includes('bin/data.bin'));
  assert.ok(batches[2].includes('bin/data.bin'));
});

test('scanCommitRange skips generated Drizzle migration snapshots', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/init.ts', 'export const x = 1;\n', 'init');
  commitFile(
    repo,
    'packages/db/src/migrations/meta/0562_snapshot.json',
    '{\n  "x": "platform_integrations",\n  "y": "gitlab",\n  "z": "platform_integrations"\n}\n',
    'add snapshot'
  );
  const head = commitFile(repo, 'src/app.ts', 'export const app = 1;\n', 'add app');

  const binDir = mkdtempSync(join(tmpdir(), 'th-fake-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const logFile = join(binDir, 'calls.log');
  const fakeBin = join(binDir, 'trufflehog');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
function walk(dir, base = '') {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(walk(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out;
}
fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify(walk(process.cwd()).sort()) + '\\n');
process.exit(0);
`,
    { mode: 0o755 }
  );

  const rc = scanCommitRange({
    repoDir: repo,
    base,
    head,
    excludePaths: '',
    results: 'verified,unknown',
    noVerification: true,
    trufflehogBin: fakeBin,
  });
  assert.equal(rc, 0);
  const files = JSON.parse(execFileSync('cat', [logFile], { encoding: 'utf8' }).trim());
  assert.ok(files.includes('src/app.ts'));
  assert.ok(!files.includes('packages/db/src/migrations/meta/0562_snapshot.json'));
});

test('scanCommitRange achieves full parity with real trufflehog (multi-line PEM, secret deletion, commit message, anchored exclude)', t => {
  const thBin = findRealTrufflehog();
  if (!thBin) {
    t.skip('trufflehog binary not installed in this environment');
    return;
  }

  const repo = makeRepo(t);
  const proto = ['post', 'gres'].join('');
  const creds = ['admin', ':', 'S3cr3tP4ssw0rd99'].join('');
  const host = 'prod-db.example.com:5432/app';
  const syntheticUri = `${proto}://${creds}@${host}`;
  const { privateKey } = generateKeyPairSync('rsa', {
    modulusLength: 2048,
    privateKeyEncoding: { type: 'pkcs1', format: 'pem' },
    publicKeyEncoding: { type: 'spki', format: 'pem' },
  });

  // Pre-existing secret in base commit that PR will DELETE (must NOT false-positive on removal).
  const base = commitFile(repo, 'src/old.ts', `export const old = "${syntheticUri}";\n`, 'init');

  // 1. PR removing pre-existing secret must exit 0.
  const cleanHead = commitFile(repo, 'src/old.ts', 'export const old = "";\n', 'remove old secret');
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head: cleanHead,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    0,
    'deleting a pre-existing secret must not false-positive'
  );

  // 2. Multi-line PEM private key added in commit 1 and deleted in commit 2 MUST exit 183.
  commitFile(repo, 'src/leak.pem', privateKey, 'add pem');
  const pemHead = commitFile(repo, 'src/leak.pem', '', 'remove pem');
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: cleanHead,
      head: pemHead,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    183,
    'must catch multi-line PEM private key added and then deleted in branch history'
  );

  // 3. Anchored exclude-paths excludes src/leak.pem cleanly.
  writeFileSync(join(repo, 'exclude.txt'), '^src/leak\\.pem$\n');
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: cleanHead,
      head: pemHead,
      excludePaths: 'exclude.txt',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    0,
    'anchored exclude-paths must exclude matching paths'
  );

  // 4. Secret in commit message of an `--allow-empty` commit MUST exit 183.
  execFileSync('git', [
    '-C',
    repo,
    'commit',
    '--allow-empty',
    '-q',
    '-m',
    `leaked ${syntheticUri}`,
  ]);
  const msgHead = execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
    encoding: 'utf8',
  }).trim();
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: pemHead,
      head: msgHead,
      excludePaths: 'exclude.txt',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    183,
    'must catch secrets in commit messages including empty commits'
  );
});
