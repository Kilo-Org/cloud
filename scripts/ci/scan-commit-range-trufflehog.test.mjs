import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseNumstatZ, scanCommitRange } from './scan-commit-range-trufflehog.mjs';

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

test('parseNumstatZ parses text and binary entries', () => {
  const raw = '3\t1\tsrc/app.ts\0-\t-\tassets/blob.bin\0';
  assert.deepEqual(parseNumstatZ(raw), [
    { path: 'src/app.ts', binary: false },
    { path: 'assets/blob.bin', binary: true },
  ]);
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

test('scanCommitRange handles file-to-directory collisions across commits by flushing batches', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/init.ts', 'export const x = 1;\n', 'init');
  // Commit 1 creates file `pkg/item`
  commitFile(repo, 'pkg/item', 'hello\n', 'add file');
  // Commit 2 removes file `pkg/item` and creates directory `pkg/item/child.ts`
  rmSync(join(repo, 'pkg/item'));
  const head = commitFile(repo, 'pkg/item/child.ts', 'world\n', 'replace with dir');

  // Fake trufflehog binary that records how many batches were scanned and checks paths.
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
  assert.equal(batches.length, 2, 'must flush into 2 batches on file/dir collision');
  assert.deepEqual(batches[0], ['pkg/item']);
  assert.deepEqual(batches[1], ['pkg/item/child.ts']);
});

test('scanCommitRange achieves detection and anchored exclude-paths parity with real trufflehog when installed', t => {
  const probe = spawnSync('trufflehog', ['--version']);
  const thBin =
    probe.status === 0
      ? 'trufflehog'
      : spawnSync('/tmp/trufflehog', ['--version']).status === 0
        ? '/tmp/trufflehog'
        : null;
  if (!thBin) {
    t.skip('trufflehog binary not installed in this environment');
    return;
  }

  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/a.ts', 'export const a = 1;\n', 'init');
  // Construct synthetic credential dynamically so this test file contains no literal URI.
  const proto = ['post', 'gres'].join('');
  const creds = ['admin', ':', 'S3cr3tP4ssw0rd99'].join('');
  const host = 'prod-db.example.com:5432/app';
  const syntheticLine = `export const url = "${proto}://${creds}@${host}";\n`;

  // Commit 1 adds synthetic secret in both an unscoped file and an excluded fixture path.
  writeFileSync(join(repo, 'exclude.txt'), '^packages/db/src/fixture\\.test\\.ts$\n');
  mkdirSync(join(repo, 'packages/db/src'), { recursive: true });
  writeFileSync(join(repo, 'packages/db/src/fixture.test.ts'), syntheticLine);
  commitFile(repo, 'src/leak.ts', syntheticLine, 'add secret');
  // Commit 2 removes secret from src/leak.ts (branch history must still be caught).
  const head = commitFile(repo, 'src/leak.ts', 'export const url = "";\n', 'remove secret');

  const rcFound = scanCommitRange({
    repoDir: repo,
    base,
    head,
    excludePaths: 'exclude.txt',
    results: 'verified,unknown',
    noVerification: true,
    trufflehogBin: thBin,
  });
  assert.equal(rcFound, 183, 'must catch secret added in commit 1 and deleted in commit 2');

  // Now exclude src/leak.ts too and confirm anchored exclude-paths exits 0.
  writeFileSync(
    join(repo, 'exclude.txt'),
    '^packages/db/src/fixture\\.test\\.ts$\n^src/leak\\.ts$\n'
  );
  const rcExcluded = scanCommitRange({
    repoDir: repo,
    base,
    head,
    excludePaths: 'exclude.txt',
    results: 'verified,unknown',
    noVerification: true,
    trufflehogBin: thBin,
  });
  assert.equal(rcExcluded, 0, 'anchored exclude-paths must exclude matching paths');
});
