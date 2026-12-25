import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  extractAddedDiffLines,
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

const PINNED_TRUFFLEHOG_VERSION = '3.93.0';
const PINNED_TRUFFLEHOG_ASSETS = {
  x64: {
    asset: 'trufflehog_3.93.0_linux_amd64.tar.gz',
    sha256: '7e8f989913207141e4c6aa9c5596419cde1ac5d89f10662cc39939ae17c979ea',
  },
  arm64: {
    asset: 'trufflehog_3.93.0_linux_arm64.tar.gz',
    sha256: 'bc99f0d867d4f1780371a4755f421332104ed21eef993cdbcbffea1d92e758e9',
  },
};

function provisionPinnedTrufflehog(t) {
  if (process.platform !== 'linux') return null;
  const entry = PINNED_TRUFFLEHOG_ASSETS[process.arch];
  if (!entry) return null;
  const dir = mkdtempSync(join(tmpdir(), 'th-pinned-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const archive = join(dir, entry.asset);
  const url = `https://github.com/trufflesecurity/trufflehog/releases/download/v${PINNED_TRUFFLEHOG_VERSION}/${entry.asset}`;
  const download = spawnSync(
    'curl',
    ['-fsSL', '--retry', '3', '--retry-all-errors', url, '-o', archive],
    { encoding: 'utf8' }
  );
  if (download.error || download.status !== 0) {
    assert.fail(
      `failed to download trufflehog ${PINNED_TRUFFLEHOG_VERSION}: ${download.error?.message ?? download.stderr}`
    );
  }
  const digest = createHash('sha256').update(readFileSync(archive)).digest('hex');
  if (digest !== entry.sha256) {
    assert.fail(`trufflehog archive digest mismatch: ${digest}`);
  }
  const extract = spawnSync('tar', ['-xzf', archive, '-C', dir, 'trufflehog'], {
    encoding: 'utf8',
  });
  if (extract.error || extract.status !== 0) {
    assert.fail(`failed to extract trufflehog: ${extract.error?.message ?? extract.stderr}`);
  }
  const binary = join(dir, 'trufflehog');
  chmodSync(binary, 0o755);
  return binary;
}

function findRealTrufflehog(t) {
  if (spawnSync('trufflehog', ['--version']).status === 0) return 'trufflehog';
  if (spawnSync('/tmp/trufflehog', ['--version']).status === 0) return '/tmp/trufflehog';
  if (process.env.GITHUB_ACTIONS === 'true') return provisionPinnedTrufflehog(t);
  return null;
}

test('parseNumstatZ parses text and binary entries', () => {
  const raw = '3\t1\tsrc/app.ts\0-\t-\tassets/blob.bin\0';
  assert.deepEqual(parseNumstatZ(raw), [
    { path: 'src/app.ts', binary: false },
    { path: 'assets/blob.bin', binary: true },
  ]);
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

/** Main moved on and was merged into the branch, so a depth of 2 cuts off the branch commit. */
function makeShallowClone(t) {
  const origin = makeRepo(t);
  const run = (...args) =>
    execFileSync('git', ['-C', origin, ...args], { encoding: 'utf8' }).trim();
  const start = commitFile(origin, 'old/untouched.ts', 'export const old = 1;\n', 'init');
  const base = commitFile(origin, 'src/main.ts', 'export const main = 1;\n', 'main');
  run('checkout', '-q', '-b', 'feature', start);
  commitFile(origin, 'src/feature.ts', 'export const feature = 1;\n', 'feature');
  run('merge', '-q', '--no-ff', '-m', 'merge main', base);
  const head = run('rev-parse', 'HEAD');

  const dir = mkdtempSync(join(tmpdir(), 'th-shallow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clone = join(dir, 'clone');
  execFileSync('git', ['clone', '-q', '--depth=2', '--branch=feature', `file://${origin}`, clone]);
  const scanned = join(dir, 'scanned.txt');
  const trufflehogBin = join(dir, 'fake-trufflehog');
  writeFileSync(trufflehogBin, `#!/bin/sh\nfind . -type f | sort >> "${scanned}"\n`);
  chmodSync(trufflehogBin, 0o755);
  const args = {
    repoDir: clone,
    base,
    head,
    excludePaths: '',
    results: 'verified,unknown',
    noVerification: true,
    trufflehogBin,
  };
  return { origin, clone, args, scanned };
}

test('scanCommitRange scans only the range when a shallow clone cuts off a commit inside it', t => {
  const { args, scanned } = makeShallowClone(t);
  assert.equal(scanCommitRange(args), 0);
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
});

test('scanCommitRange fails when it cannot complete a shallow range', t => {
  const { origin, args } = makeShallowClone(t);
  rmSync(origin, { recursive: true, force: true });
  assert.throws(() => scanCommitRange(args));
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

function fakeContentScannerBin(
  t,
  {
    detectorName = 'Gitlab',
    decoderName = 'PLAIN',
    verified = false,
    patterns,
    failExitCode = 183,
    failSignal = null,
    callLog = null,
  }
) {
  const binDir = mkdtempSync(join(tmpdir(), 'th-fake-bin-'));
  t.after(() => rmSync(binDir, { recursive: true, force: true }));
  const fakeBin = join(binDir, 'trufflehog');
  writeFileSync(
    fakeBin,
    `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const hasFail = process.argv.includes('--fail');
const patterns = ${JSON.stringify(patterns)};
const callLog = ${JSON.stringify(callLog)};
function walk(dir, base = '') {
  let out = [];
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const rel = base ? base + '/' + e.name : e.name;
    if (e.isDirectory()) out = out.concat(walk(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out;
}
const files = walk(process.cwd()).sort();
if (callLog) {
  fs.appendFileSync(callLog, JSON.stringify({ fail: hasFail, files }) + '\\n');
}
let emitted = 0;
for (const file of files) {
  if (file === '.trufflehog-commit-metadata.txt') continue;
  const text = fs.readFileSync(file, 'utf8');
  for (const p of patterns) {
    if (p.require.every((needle) => text.includes(needle))) {
      process.stdout.write(JSON.stringify({
        DetectorName: p.detectorName ?? ${JSON.stringify(detectorName)},
        DecoderName: p.decoderName ?? ${JSON.stringify(decoderName)},
        Verified: hasFail ? ${JSON.stringify(verified)} : false,
        Raw: p.raw,
        RawV2: p.rawV2 ?? '',
        SourceMetadata: { Data: { Filesystem: { file, line: 1 } } },
      }) + '\\n');
      emitted++;
    }
  }
}
if (hasFail && ${JSON.stringify(failSignal)} !== null) {
  process.kill(process.pid, ${JSON.stringify(failSignal)});
}
if (hasFail && emitted > 0) {
  process.exit(${JSON.stringify(failExitCode)});
}
process.exit(0);
`,
    { mode: 0o755 }
  );
  return fakeBin;
}

const SAMPLE_IDENT = ['platform', 'integrations'].join('_');
const GL_KEYWORD = ['git', 'lab'].join('');

test('scanCommitRange suppresses unverified findings whose exact tuple already exists in the base file', t => {
  const repo = makeRepo(t);
  const base = commitFile(
    repo,
    'src/app.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const current = ${SAMPLE_IDENT};\n`,
    'init'
  );
  const head = commitFile(
    repo,
    'src/app.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const current = ${SAMPLE_IDENT};\nexport const next = ${SAMPLE_IDENT};\n`,
    'add duplicate identifier'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    0,
    'a finding with the same detector, Raw, and RawV2 at base is not introduced by the range'
  );
});

test('scanCommitRange stages all base paths for a single base scan', t => {
  const repo = makeRepo(t);
  commitFile(repo, 'src/one.ts', `export const one = ${SAMPLE_IDENT};\n`, 'init one');
  const base = commitFile(repo, 'src/two.ts', `export const two = ${SAMPLE_IDENT};\n`, 'init two');
  commitFile(
    repo,
    'src/one.ts',
    `export const one = ${SAMPLE_IDENT};\nexport const extraOne = ${SAMPLE_IDENT};\n`,
    'touch one'
  );
  const head = commitFile(
    repo,
    'src/two.ts',
    `export const two = ${SAMPLE_IDENT};\nexport const extraTwo = ${SAMPLE_IDENT};\n`,
    'touch two'
  );
  const logDir = mkdtempSync(join(tmpdir(), 'th-call-log-'));
  t.after(() => rmSync(logDir, { recursive: true, force: true }));
  const callLog = join(logDir, 'calls.log');
  const fakeBin = fakeContentScannerBin(t, {
    callLog,
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    0,
    'findings present in both base files must be suppressed'
  );
  const calls = readFileSync(callLog, 'utf8')
    .trim()
    .split('\n')
    .map(line => JSON.parse(line));
  const rangeScans = calls.filter(call => call.fail);
  const baseScans = calls.filter(call => !call.fail);
  assert.equal(rangeScans.length, 1, 'the staged range must be scanned once');
  assert.equal(baseScans.length, 1, 'all base paths must share one filesystem scan');
  assert.deepEqual(baseScans[0].files.toSorted(), ['src/one.ts', 'src/two.ts']);
});

test('scanCommitRange keeps unverified findings absent from the base file', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/app.ts', 'export const current = 1;\n', 'init');
  const head = commitFile(
    repo,
    'src/app.ts',
    `export const current = 1;\nexport const next = ${SAMPLE_IDENT};\n`,
    'add new identifier'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'new findings must still fail the scan'
  );
});

test('scanCommitRange suppresses generated snapshot findings inherited from the previous base snapshot', t => {
  const repo = makeRepo(t);
  const snapshotDir = 'packages/db/src/migrations/meta';
  const base = commitFile(
    repo,
    `${snapshotDir}/0568_snapshot.json`,
    `{"id":"previous","table":"${SAMPLE_IDENT}"}\n`,
    'add previous snapshot'
  );
  const head = commitFile(
    repo,
    `${snapshotDir}/0569_snapshot.json`,
    `{"id":"next","prevId":"previous","table":"${SAMPLE_IDENT}","added":true}\n`,
    'add next snapshot'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    0,
    'a finding repeated from the previous generated snapshot is pre-existing'
  );
});

test('scanCommitRange keeps generated snapshot findings absent from the previous base snapshot', t => {
  const repo = makeRepo(t);
  const snapshotDir = 'packages/db/src/migrations/meta';
  const base = commitFile(
    repo,
    `${snapshotDir}/0568_snapshot.json`,
    '{"id":"previous","table":"baseline"}\n',
    'add previous snapshot'
  );
  const head = commitFile(
    repo,
    `${snapshotDir}/0569_snapshot.json`,
    `{"id":"next","prevId":"previous","table":"${SAMPLE_IDENT}","added":true}\n`,
    'add next snapshot'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'a finding added by a generated snapshot must still fail the scan'
  );
});

test('scanCommitRange keeps multi-part findings when Raw exists in base but RawV2 introduces a new value', t => {
  const repo = makeRepo(t);
  const keyId = ['KEY', 'ID', '00001'].join('_');
  const oldVal = ['VAL', 'OLD', '11111'].join('_');
  const newVal = ['VAL', 'NEW', '22222'].join('_');

  // Case 1: Only identifier exists at base; accompanying value is added in commit range.
  const baseOnlyId = commitFile(repo, 'src/cloud.ts', `export const id = "${keyId}";\n`, 'init');
  const headWithVal = commitFile(
    repo,
    'src/cloud.ts',
    `export const id = "${keyId}";\nexport const val = "${newVal}";\n`,
    'add accompanying value'
  );
  const fakeBin = fakeContentScannerBin(t, {
    detectorName: 'MultiPart',
    patterns: [
      {
        require: [keyId, oldVal],
        raw: keyId,
        rawV2: `${keyId}:${oldVal}`,
      },
      {
        require: [newVal],
        raw: keyId,
        rawV2: `${keyId}:${newVal}`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: baseOnlyId,
      head: headWithVal,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'must not suppress a multi-part finding when RawV2 is not present in base'
  );

  // Case 2: Both identifier and an older value exist at base, but commit range adds a distinct RawV2.
  const baseWithOld = commitFile(
    repo,
    'src/cloud.ts',
    `export const id = "${keyId}";\nexport const val = "${oldVal}";\n`,
    'set old pair'
  );
  const headRotated = commitFile(
    repo,
    'src/cloud.ts',
    `export const id = "${keyId}";\nexport const val = "${newVal}";\n`,
    'replace with new value'
  );
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: baseWithOld,
      head: headRotated,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'must not suppress when base has a different RawV2 for the same Raw identifier'
  );
});

test('scanCommitRange never suppresses verified findings', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/app.ts', `export const current = ${SAMPLE_IDENT};\n`, 'init');
  const head = commitFile(
    repo,
    'src/app.ts',
    `export const current = ${SAMPLE_IDENT};\nexport const next = ${SAMPLE_IDENT};\n`,
    'add duplicate identifier'
  );
  const fakeBin = fakeContentScannerBin(t, {
    verified: true,
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'verified findings must still fail the scan'
  );
});

test('scanCommitRange preserves non-183 error codes and signal exits even when findings match base', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'src/app.ts', `export const current = ${SAMPLE_IDENT};\n`, 'init');
  const head = commitFile(
    repo,
    'src/app.ts',
    `export const current = ${SAMPLE_IDENT};\nexport const next = ${SAMPLE_IDENT};\n`,
    'add duplicate identifier'
  );
  const errorBin = fakeContentScannerBin(t, {
    failExitCode: 2,
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: errorBin,
    }),
    2,
    'non-183 exit code must not be converted to 0 when emitted findings are suppressed'
  );

  const signalBin = fakeContentScannerBin(t, {
    failSignal: 'SIGKILL',
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: signalBin,
    }),
    1,
    'signal termination must not be converted to 0 when emitted findings are suppressed'
  );
});

test('scanCommitRange ignores non-blob tree entries at base when a directory is replaced by a file', t => {
  const repo = makeRepo(t);
  const base = commitFile(
    repo,
    `src/entry/${SAMPLE_IDENT}.txt`,
    'export const nested = 1;\n',
    'init directory'
  );
  rmSync(join(repo, 'src/entry'), { recursive: true, force: true });
  const head = commitFile(
    repo,
    'src/entry',
    `export const next = ${SAMPLE_IDENT};\n`,
    'replace directory with file'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'a tree object at baseSha must not be read as base file content'
  );
});

test('scanCommitRange achieves full parity with real trufflehog (multi-line PEM, secret deletion, commit message, anchored exclude)', t => {
  const thBin = findRealTrufflehog(t);
  if (!thBin) {
    if (process.env.GITHUB_ACTIONS === 'true') {
      assert.fail('trufflehog binary must be available in GitHub Actions');
    }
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

  // 5. Pre-existing unverified GitLab identifier match at base is suppressed even though
  // TruffleHog populates RawV2 with the default instance URL.
  const glBase = commitFile(
    repo,
    `src/${GL_KEYWORD}-store.ts`,
    `const provider = "${GL_KEYWORD}";\nconst table = ${SAMPLE_IDENT};\n`,
    'add provider file'
  );
  const glHead = commitFile(
    repo,
    `src/${GL_KEYWORD}-store.ts`,
    `const provider = "${GL_KEYWORD}";\nconst table = ${SAMPLE_IDENT};\nconst query = { provider: "${GL_KEYWORD}", table: ${SAMPLE_IDENT} };\n`,
    'touch provider file'
  );
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: glBase,
      head: glHead,
      excludePaths: 'exclude.txt',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    0,
    'pre-existing unverified GitLab match present in base must be suppressed'
  );

  // 6. Multi-part AWS finding where only the key ID existed at base and the commit range
  // introduces the accompanying value MUST NOT be suppressed.
  const awsKeyId = ['AKIA', 'Z7X9K2M4P6Q8R1S3'].join('');
  const awsKeyVal = ['aB3cD4eF5gH6iJ7kL8mN', '9oP0qR1sT2uV3wX4yZ5+'].join('');
  const awsBase = commitFile(
    repo,
    'src/aws-config.ts',
    `export const awsAccessKeyId = "${awsKeyId}";\n`,
    'add key id only'
  );
  const awsHead = commitFile(
    repo,
    'src/aws-config.ts',
    `export const awsAccessKeyId = "${awsKeyId}";\nexport const awsAccessKeyIdCopy = "${awsKeyId}";\nexport const awsSecretAccessKey = "${awsKeyVal}";\n`,
    'add accompanying aws value'
  );
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: awsBase,
      head: awsHead,
      excludePaths: 'exclude.txt',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    183,
    'multi-part AWS finding with a new RawV2 value must still fail the scan'
  );
});
