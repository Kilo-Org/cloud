import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';

import { load } from 'js-yaml';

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
  execFileSync('curl', ['-fsSL', '--retry', '3', '--retry-all-errors', url, '-o', archive]);
  assert.equal(createHash('sha256').update(readFileSync(archive)).digest('hex'), entry.sha256);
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

const workflow = load(
  readFileSync(new URL('../../.github/workflows/trufflehog.yml', import.meta.url), 'utf8')
);

function runScheduledScan(repo, bin, env = {}) {
  const step = workflow.jobs.trufflehog.steps.find(
    item => item.name === 'Secret Scanning (full history schedule)'
  );
  return spawnSync('bash', ['-c', step.run], {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, ...step.env, ...env, PATH: `${bin}:${process.env.PATH}` },
  });
}

const gitParseFailures = [
  'failed to parse Git input. Recovering at the latest commit or diff...',
  'Failed to parse BinaryFileLine',
  'Failed to parse ToFileLine',
  'failed to write to diff',
  'failed to finalize diff',
];

test('scheduled history scan distinguishes verified findings from unknowns and errors', t => {
  const repo = makeRepo(t);
  const head = commitFile(repo, 'hello.txt', 'hello\n', 'init');
  const bin = mkdtempSync(join(tmpdir(), 'th-scheduled-'));
  t.after(() => rmSync(bin, { recursive: true, force: true }));
  const log = join(bin, 'calls');
  const sentinel = 'synthetic-finding-sentinel';
  writeFileSync(
    join(bin, 'trufflehog'),
    `#!/bin/bash
printf '%s\\n' "$@" >> "$LOG"
if [[ ! /dev/fd/1 -ef /dev/null ]]; then echo stdout-not-discarded >> "$LOG"; fi
if [[ "$FINDINGS" == yes ]]; then
  echo '{"Raw":"${sentinel}"}'
  if [[ " $* " == *" --fail "* ]]; then exit 183; fi
fi
printf '%s' "$DIAGNOSTICS" >&2
if [[ "$RESULT" == signal ]]; then kill -TERM "$$"; fi
exit "$RESULT"
`,
    { mode: 0o755 }
  );
  const expectedArgs = [
    'git',
    'file://.',
    '--no-update',
    '--json',
    '--log-level=2',
    '--results=verified,unknown',
    '--fail-on-scan-errors',
    '--exclude-paths=.github/trufflehog-exclude-paths.txt',
  ];
  const summary = (verified = 0, unknown = 0, chunks = 1) =>
    JSON.stringify({
      msg: 'finished scanning',
      chunks,
      verified_secrets: verified,
      unverified_secrets: unknown,
    }) + '\n';
  const noise = `${sentinel}: not JSON\n`;
  const hidden = count =>
    `::error::Malformed scanner diagnostics: ${count}; contents intentionally omitted\n`;
  const malformedOutput =
    `malformed diagnostic: length=${noise.length - 1} kind=plain-text first=letter\n` + hidden(1);
  const wrongMessage = JSON.stringify({ msg: 7, data: sentinel });
  const diagnostic = (level, msg, error = sentinel) => JSON.stringify({ level, msg, error }) + '\n';
  const binary = error => diagnostic('error', 'error handling binary file', error);
  const parse = diagnostic('error', gitParseFailures[0]);
  const wait = diagnostic('info-2', 'Error waiting for git command to complete.');
  const error = diagnostic('error', sentinel);
  const source = diagnostic('error', 'encountered errors during scan');
  const verified = '::error::Verified secret found in repository history\n';
  const crashed = '::error::the scanner exited unsuccessfully\n';
  const interrupted = '::error::the scanner exited with a signal status\n';
  const partial = '::error::the git history read did not complete\n';
  const scanError = '::error::the scanner reported scan errors\n';
  const missing = '::error::missing completion record\n';
  const invalid = '::error::invalid completion counts\n';
  const clean = 'Unknown results: 0\n';
  const binaryFailure = '::error::git could not read binary content\n';
  const parseFailure = '::error::git history parsing did not complete\n';
  const parseCounts = { errors: 1, parses: 1 };
  const binaryCounts = { errors: 1, binaries: 1 };
  const transport = diagnostic('error', 'Failed to check if tenant exists', 'connection refused');
  for (const [name, diagnostics, status, output, options = {}] of [
    ['unknown only', summary(0, 305), 0, 'Unknown results: 305\n'],
    ['clean', summary(), 0, clean],
    ['verified', summary(1), 183, clean, { found: true }],
    ['mixed', summary(1, 3), 183, 'Unknown results: 3\n', { found: true }],
    ['git wait failure', wait + summary(), 1, partial, { waits: 1 }],
    ['late git failures', summary() + wait + wait, 1, partial, { waits: 2 }],
    ...[
      'exit status 2',
      'signal: broken pipe',
      'signal: killed',
      'error running git cat-file:',
      'error starting git cat-file:',
      'git cat-file timeout',
      'context deadline exceeded',
      'context canceled',
    ].map(kind => [
      kind,
      binary(`${kind} ${sentinel}`) + summary(),
      1,
      binaryFailure,
      binaryCounts,
    ]),
    ['binary diagnostic', binary('warning') + summary(), 0, clean, { errors: 1 }],
    ['verified before git wait', wait + summary(1), 1, partial, { waits: 1, found: true }],
    [
      'verified before binary failure',
      binary('exit status 2') + summary(1),
      1,
      binaryFailure,
      { ...binaryCounts, found: true },
    ],
    ['verified before scanner exit', summary(1), 1, crashed, { result: '255', found: true }],
    [
      'verified before parse failure',
      summary(1) + parse,
      1,
      parseFailure,
      { ...parseCounts, found: true },
    ],
    [
      'verified before zero chunks',
      summary(1, 0, 0),
      1,
      '::error::zero chunks scanned\n',
      { found: true },
    ],
    [
      'verified before duplicate',
      summary(1) + summary(),
      1,
      '::error::repeated completion record\n',
      { found: true },
    ],
    ...gitParseFailures.map(msg => [
      msg,
      diagnostic('error', msg) + summary(),
      1,
      parseFailure,
      parseCounts,
    ]),
    [
      'date metadata',
      diagnostic('error', 'failed to parse commit date') + summary(),
      0,
      clean,
      { errors: 1 },
    ],
    ['nonfatal errors', error + summary() + error, 0, clean, { errors: 2 }],
    ['verification transport', transport + summary(0, 1), 0, 'Unknown results: 1\n', { errors: 1 }],
    ['source scan error', source, 1, scanError, { result: '1', errors: 1 }],
    ['scanner error', summary(), 1, crashed, { result: '2' }],
    ['scanner exit 183', summary(), 1, crashed, { result: '183' }],
    ['scanner exit 255', summary(), 1, crashed, { result: '255' }],
    ['signal', summary(), 1, interrupted, { result: 'signal' }],
    ['missing', '', 1, missing],
    ['duplicate', summary() + summary(), 1, '::error::repeated completion record\n'],
    ['zero chunks', summary(0, 0, 0), 1, '::error::zero chunks scanned\n'],
    ['fractional chunks', summary(0, 0, 1.5), 1, invalid],
    ['negative verified', summary(-1), 1, invalid],
    ['string unknown', summary(0, '3'), 1, invalid],
    ['missing counts', '{"msg":"finished scanning","chunks":1}\n', 1, invalid],
    ['blank lines', '\n   \n\t \r\n' + summary() + ' \n', 0, clean],
    ['noise before summary', noise + summary(), 1, malformedOutput, { malformed: 1 }],
    ['noise alone', noise, 1, malformedOutput, { malformed: 1 }],
    [
      'only lengths, kinds and first-character classes survive malformed diagnostics',
      `${wrongMessage}\n[]\nfalse\n7\n::error::${sentinel}\n{bad\n` + summary(),
      1,
      `malformed diagnostic: length=${wrongMessage.length} kind=json-without-string-msg first=object-open\n` +
        'malformed diagnostic: length=2 kind=json-without-string-msg first=array-open\n' +
        'malformed diagnostic: length=5 kind=json-without-string-msg first=letter\n' +
        'malformed diagnostic: length=1 kind=json-without-string-msg first=digit\n' +
        `malformed diagnostic: length=${9 + sentinel.length} kind=plain-text first=other\n` +
        'malformed diagnostic: length=4 kind=plain-text first=object-open\n' +
        hidden(6),
      { malformed: 6 },
    ],
    [
      'verified before noise',
      summary(1) + noise,
      1,
      malformedOutput,
      { malformed: 1, found: true },
    ],
    ['parser failure', noise, 1, '::error::could not parse scanner diagnostics\n'],
    ['shallow', summary(), 1, '::error::Incomplete history checkout\n'],
  ]) {
    const {
      result = '0',
      waits = 0,
      errors = 0,
      binaries = 0,
      parses = 0,
      malformed = 0,
      found = false,
    } = options;
    const shallow = name === 'shallow';
    const parserFailure = name === 'parser failure';
    if (shallow) writeFileSync(join(repo, '.git/shallow'), `${head}\n`);
    if (parserFailure) {
      writeFileSync(join(bin, 'jq'), '#!/bin/sh\ncat >&2\nexit 2\n', { mode: 0o755 });
    }
    writeFileSync(log, '');
    const scan = runScheduledScan(repo, bin, {
      LOG: log,
      FINDINGS: name === 'clean' ? 'no' : 'yes',
      DIAGNOSTICS: diagnostics,
      RESULT: result,
    });
    assert.equal(scan.status, status, name);
    assert.ok(!scan.stdout.includes(sentinel) && !scan.stderr.includes(sentinel), name);
    const scannerStatus = result === 'signal' ? 143 : result;
    const counts =
      shallow || parserFailure
        ? ''
        : `scanner exit status: ${scannerStatus}\n` +
          `git wait failures: ${waits}\nscanner error records: ${errors}\n` +
          `git binary read failures: ${binaries}\ngit parse failures: ${parses}\n` +
          `malformed scanner diagnostics: ${malformed}\n`;
    assert.equal(scan.stdout, (found ? verified : '') + counts + output, name);
    assert.equal(scan.stderr, '', name);
    assert.equal(readFileSync(log, 'utf8'), shallow ? '' : `${expectedArgs.join('\n')}\n`, name);
    if (parserFailure) rmSync(join(bin, 'jq'));
    if (shallow) rmSync(join(repo, '.git/shallow'));
  }
});

test('scheduled history scan with pinned TruffleHog', async t => {
  if (process.env.GITHUB_ACTIONS !== 'true') return t.skip('requires pinned Linux binary in CI');
  const binary = provisionPinnedTrufflehog(t);
  assert.ok(binary, 'expected a supported Linux architecture');
  const repo = makeRepo(t);
  const bin = dirname(binary);
  commitFile(repo, '.github/trufflehog-exclude-paths.txt', '^ignored/\n', 'exclusions');
  commitFile(repo, 'history.txt', 'sample\n'.repeat(30000), 'add history');
  commitFile(repo, 'hello.txt', 'hello from clean history\n', 'add greeting');
  commitFile(repo, 'binary.dat', Buffer.from([1, 0, 2, 3]), 'add binary');

  await t.test('shared installer rejects tampered executables before first use', () => {
    const installer = workflow.jobs.trufflehog.steps.find(
      step => step.name === 'Install native TruffleHog binary'
    );
    const temp = join(bin, 'runner');
    const tools = join(temp, 'tools');
    const cache = join(temp, 'trufflehog-bin');
    const cached = join(cache, 'trufflehog');
    const installed = join(tools, 'trufflehog');
    const pathFile = join(temp, 'path');
    mkdirSync(tools, { recursive: true });
    mkdirSync(cache);
    const tampered = '#!/bin/sh\n: > "$RUNNER_TEMP/executed"\necho "trufflehog 3.93.0"\n';
    const warning =
      '::warning::Cached TruffleHog executable checksum mismatch; removing the local copy\n';
    writeFileSync(installed, tampered, { mode: 0o755 });
    writeFileSync(cached, tampered, { mode: 0o755 });
    writeFileSync(join(tools, 'curl'), '#!/bin/bash\ncp "$ARCHIVE" "${@: -1}"\n', { mode: 0o755 });
    const install = (archive = '', path = `${tools}:/usr/bin:/bin`) => {
      writeFileSync(pathFile, '');
      const result = spawnSync('/bin/bash', ['-c', installer.run], {
        encoding: 'utf8',
        env: {
          PATH: path,
          RUNNER_TEMP: temp,
          GITHUB_PATH: pathFile,
          ARCHIVE: archive,
        },
      });
      assert.equal(existsSync(join(temp, 'executed')), false);
      return result;
    };
    const archive = join(bin, PINNED_TRUFFLEHOG_ASSETS[process.arch].asset);
    const replaced = install(archive);
    assert.equal(replaced.status, 0);
    assert.equal(replaced.stderr, warning);
    assert.equal(readFileSync(pathFile, 'utf8'), `${cache}\n`);
    assert.equal(spawnSync('cmp', ['-s', cached, binary]).status, 0);

    const missingTool = install('', tools);
    assert.equal(missingTool.status, 1);
    assert.equal(missingTool.stderr, '::error::sha256sum is required to verify TruffleHog\n');
    assert.equal(readFileSync(pathFile, 'utf8'), '');
    assert.equal(spawnSync('cmp', ['-s', cached, binary]).status, 0);

    const uname = join(tools, 'uname');
    writeFileSync(uname, '#!/bin/sh\necho unsupported\n', { mode: 0o755 });
    const unsupported = install();
    assert.equal(unsupported.status, 1);
    assert.equal(unsupported.stderr, '::error::Unsupported architecture: unsupported\n');
    assert.equal(readFileSync(pathFile, 'utf8'), '');
    rmSync(uname);

    const hit = install();
    assert.equal(hit.status, 0, 'a verified cache hit must not download');
    assert.equal(hit.stderr, '');
    assert.equal(readFileSync(pathFile, 'utf8'), `${cache}\n`);

    writeFileSync(cached, tampered);
    copyFileSync(binary, installed);
    assert.equal(install().status, 0, 'a verified preinstall must not download');
    assert.equal(existsSync(cached), false);
    assert.equal(readFileSync(pathFile, 'utf8'), '');

    writeFileSync(installed, tampered);
    const failedDownload = install();
    assert.equal(failedDownload.status, 1);
    assert.equal(failedDownload.stderr, '::error::TruffleHog release archive download failed\n');
    assert.equal(existsSync(cached), false);
    assert.equal(readFileSync(pathFile, 'utf8'), '');

    const changedArchive = join(temp, 'changed.tar.gz');
    copyFileSync(archive, changedArchive);
    appendFileSync(changedArchive, Buffer.alloc(1));
    assert.equal(
      install(changedArchive).status,
      1,
      'reject a changed archive even if it still extracts'
    );
    assert.equal(existsSync(cached), false);
    assert.equal(readFileSync(pathFile, 'utf8'), '');

    writeFileSync(cached, tampered, { mode: 0o755 });
    writeFileSync(
      join(tools, 'tar'),
      '#!/bin/bash\n/usr/bin/tar "$@" && echo changed >> "$RUNNER_TEMP/trufflehog-bin/trufflehog"\n',
      { mode: 0o755 }
    );
    const mismatch = install(archive);
    assert.equal(mismatch.status, 1, 'a mismatched extracted executable must fail');
    assert.match(
      mismatch.stdout,
      /^[^\n]+: OK\n::error::TruffleHog executable checksum mismatch\n$/
    );
    assert.equal(mismatch.stderr, warning);
    assert.equal(existsSync(cached), false);
    assert.equal(readFileSync(pathFile, 'utf8'), '');
  });

  await t.test('counts an out-of-range author date without failing the scan', t => {
    const dated = makeRepo(t);
    const exclusions = '.github/trufflehog-exclude-paths.txt';
    mkdirSync(join(dated, '.github'));
    writeFileSync(join(dated, exclusions), '^ignored/\n');
    writeFileSync(join(dated, 'file.txt'), 'hello\n');
    execFileSync('git', ['add', '.'], { cwd: dated });
    execFileSync('git', ['commit', '-qm', 'unusual date'], {
      cwd: dated,
      env: { ...process.env, GIT_AUTHOR_DATE: '@999999999999 +0000' },
    });
    execFileSync('git', ['fsck', '--strict'], { cwd: dated });
    const scan = runScheduledScan(dated, bin);
    assert.equal(scan.status, 0);
    assert.match(scan.stdout, /scanner error records: 1\n/);
    assert.match(scan.stdout, /git parse failures: 0\n/);
    assert.match(scan.stdout, /Unknown results: 0\n$/);
    assert.equal(scan.stderr, '');
  });

  await t.test('accepts a complete scan', () => {
    const scan = runScheduledScan(repo, bin);
    assert.equal(scan.status, 0);
    assert.equal(
      scan.stdout,
      'scanner exit status: 0\ngit wait failures: 0\nscanner error records: 0\n' +
        'git binary read failures: 0\ngit parse failures: 0\n' +
        'malformed scanner diagnostics: 0\nUnknown results: 0\n'
    );
    assert.equal(scan.stderr, '');
  });

  // TruffleHog sets a minimal environment for git log. Use the wrapper directory for the marker.
  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapper = script =>
    writeFileSync(
      join(bin, 'git'),
      `#!/bin/bash\ngit="${realGit}"\n${script}\nexec "$git" "$@"\n`,
      {
        mode: 0o755,
      }
    );
  await t.test('rejects git log killed after two commits', t => {
    // Git dies with SIGPIPE (141) only if it is still writing when awk exits
    // at the third commit. A patch smaller than the pipe capacity lets a
    // fast machine's git finish into the buffer and exit 0 first, so this
    // test uses its own repository whose third commit's patch is several
    // MiB: larger than any default pipe capacity (1 MiB on kernels with
    // 64 KiB pages), which makes git block on the full pipe until awk exits.
    const killed = makeRepo(t);
    commitFile(killed, '.github/trufflehog-exclude-paths.txt', '^ignored/\n', 'exclusions');
    commitFile(killed, 'history.txt', 'sample\n'.repeat(1_000_000), 'add history');
    commitFile(killed, 'hello.txt', 'hello from clean history\n', 'add greeting');
    commitFile(killed, 'binary.dat', Buffer.from([1, 0, 2, 3]), 'add binary');
    wrapper(`if [[ $3 == log && $4 == --patch ]]; then
  "$git" "$@" | awk '/^commit / && ++n == 3 {exit 42} {print}'
  echo "\${PIPESTATUS[*]}" > "\${0%/*}/status"
  kill -KILL $$
fi`);
    const scan = runScheduledScan(killed, bin);
    assert.equal(readFileSync(join(bin, 'status'), 'utf8'), '141 42\n');
    assert.equal(scan.status, 1);
    assert.match(scan.stdout, /scanner exit status: 0\ngit wait failures: 1\n/);
    assert.match(scan.stdout, /::error::the git history read did not complete\n$/);
    assert.equal(scan.stderr, '');
  });

  await t.test('rejects a failed binary read', () => {
    wrapper('if [[ $3 == cat-file && $4 == blob ]]; then exit 2; fi');
    const scan = runScheduledScan(repo, bin);
    assert.equal(scan.status, 1);
    assert.match(scan.stdout, /git binary read failures: 1\n/);
    assert.match(scan.stdout, /::error::git could not read binary content\n$/);
  });

  const rejectsSignalledGitChild = sendBlob => {
    wrapper(`if [[ $3 == cat-file && $4 == blob ]]; then
  ${sendBlob ? '"$git" "$@" || exit 2' : ''}
  echo signalled > "\${0%/*}/signal"
  kill -TERM $$
fi`);
    const marker = join(bin, 'signal');
    rmSync(marker, { force: true });
    const scan = runScheduledScan(repo, bin);
    assert.equal(readFileSync(marker, 'utf8'), 'signalled\n');
    assert.equal(scan.status, 1);
    assert.match(scan.stdout, /scanner exit status: 0\n/);
    assert.match(scan.stdout, /scanner error records: 1\ngit binary read failures: 1\n/);
    assert.match(scan.stdout, /::error::git could not read binary content\n$/);
    assert.equal(scan.stderr, '');
  };
  await t.test('rejects a Git child signalled before any binary output', () =>
    rejectsSignalledGitChild(false)
  );
  await t.test('deliberately rejects the same signal after the complete blob was sent', () =>
    rejectsSignalledGitChild(true)
  );

  await t.test('rejects a malformed diff even when the scanner recovers', () => {
    wrapper(`if [[ $3 == log && $4 == --patch ]]; then
  "$git" "$@" | sed '0,/^@@ /s/^@@ .*/invalid diff/'
  exit
fi`);
    const scan = runScheduledScan(repo, bin);
    assert.equal(scan.status, 1);
    assert.match(scan.stdout, /git parse failures: 1\n/);
    assert.match(scan.stdout, /::error::git history parsing did not complete\n$/);
  });
});

function runTrufflehogScanStep(t, { repo, prBaseSha }) {
  const step = workflow.jobs.trufflehog.steps.find(
    item => item.name === 'Secret Scanning (commit range diff)'
  );
  assert.ok(step, 'trufflehog commit range step must exist');
  assert.equal(step.if, "github.event_name == 'pull_request'");
  const root = mkdtempSync(join(tmpdir(), 'th-step-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const bin = join(root, 'bin');
  mkdirSync(bin);
  const scanLog = join(root, 'scan.log');
  writeFileSync(scanLog, '');
  const fullLog = join(root, 'full.log');
  writeFileSync(fullLog, '');
  writeFileSync(
    join(bin, 'node'),
    ['#!/bin/sh', 'printf \'%s\\n\' "$*" >> "$STUB_SCAN_LOG"', 'exit 0', ''].join('\n'),
    { mode: 0o755 }
  );
  writeFileSync(
    join(bin, 'trufflehog'),
    ['#!/bin/sh', 'printf \'%s\\n\' "$*" >> "$STUB_FULL_LOG"', 'exit 0', ''].join('\n'),
    { mode: 0o755 }
  );
  const stepEnv = Object.fromEntries(
    Object.entries(step.env ?? {}).map(([key, value]) => [
      key,
      String(value).replace(/\$\{\{[^}]*\}\}/g, 'fixture'),
    ])
  );
  execFileSync('bash', ['-e', '-o', 'pipefail', '-c', step.run], {
    cwd: repo,
    encoding: 'utf8',
    env: {
      ...process.env,
      ...stepEnv,
      GITHUB_EVENT_NAME: 'pull_request',
      PR_BASE_SHA: prBaseSha,
      STUB_SCAN_LOG: scanLog,
      STUB_FULL_LOG: fullLog,
      PATH: `${bin}:${process.env.PATH}`,
    },
  });
  return {
    scan: readFileSync(scanLog, 'utf8').trim(),
    full: readFileSync(fullLog, 'utf8').trim(),
  };
}

test('the trufflehog pull request step scans the PR branch commits from their merge base', t => {
  const repo = makeRepo(t);
  const fork = commitFile(repo, 'a.txt', 'base\n', 'base');
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-b', 'feature']);
  const feature = commitFile(repo, 'b.txt', 'feature\n', 'feature');
  execFileSync('git', ['-C', repo, 'checkout', '-q', '-']);
  const mainTip = commitFile(repo, 'c.txt', 'main\n', 'main advance');
  execFileSync('git', ['-C', repo, 'merge', '-q', '--no-ff', '-m', 'merge feature', 'feature']);
  const result = runTrufflehogScanStep(t, { repo, prBaseSha: mainTip });
  assert.match(
    result.scan,
    new RegExp(`^scripts/ci/scan-commit-range-trufflehog\\.mjs --base ${fork} --head ${feature} `)
  );
  assert.equal(result.full, '');
});

test('the trufflehog pull request step scans a single-parent PR from its base SHA', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'a.txt', 'base\n', 'base');
  commitFile(repo, 'b.txt', 'head\n', 'head');
  const result = runTrufflehogScanStep(t, { repo, prBaseSha: base });
  assert.match(
    result.scan,
    new RegExp(`^scripts/ci/scan-commit-range-trufflehog\\.mjs --base ${base} --head HEAD `)
  );
  assert.equal(result.full, '');
});

test('the trufflehog pull request step scans full history when the base SHA is missing', t => {
  const repo = makeRepo(t);
  commitFile(repo, 'a.txt', 'base\n', 'base');
  const result = runTrufflehogScanStep(t, { repo, prBaseSha: '' });
  assert.equal(result.scan, '');
  assert.match(result.full, /^git file:\/\/\. /);
});

/** Main moved on and was merged into the branch, so a depth of 2 cuts off the branch commit. */
function makeShallowClone(
  t,
  { oldCommits = 0, mainCommits = 1, featureCommits = 1, merged = true } = {}
) {
  const origin = makeRepo(t);
  const run = (...args) =>
    execFileSync('git', ['-C', origin, ...args], { encoding: 'utf8' }).trim();
  for (let index = 0; index < oldCommits; index += 1) {
    commitFile(origin, 'old/history.ts', `export const old = ${index};\n`, `old ${index}`);
  }
  const start = commitFile(origin, 'old/untouched.ts', 'export const old = 1;\n', 'init');
  let base = start;
  for (let index = 0; index < mainCommits; index += 1) {
    base = commitFile(
      origin,
      'src/main.ts',
      `export const main = ${index + 1};\n`,
      index === 0 ? 'main' : `main ${index + 1}`
    );
  }
  run('checkout', '-q', '-b', 'feature', start);
  for (let index = 0; index < featureCommits; index += 1) {
    commitFile(
      origin,
      'src/feature.ts',
      `export const feature = ${index + 1};\n`,
      index === 0 ? 'feature' : `feature ${index + 1}`
    );
  }
  if (merged) run('merge', '-q', '--no-ff', '-m', 'merge main', base);
  const head = run('rev-parse', 'HEAD');

  const dir = mkdtempSync(join(tmpdir(), 'th-shallow-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clone = join(dir, 'clone');
  execFileSync('git', [
    'clone',
    '-q',
    '--depth=2',
    '--branch=feature',
    ...(merged ? [] : ['--no-single-branch']),
    `file://${origin}`,
    clone,
  ]);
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

test('scanCommitRange deepens only the history needed to complete a shallow range', t => {
  const { origin, clone, args, scanned } = makeShallowClone(t, { oldCommits: 90 });
  const fullCount = Number(
    execFileSync('git', ['-C', origin, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
  );
  assert.equal(scanCommitRange(args), 0);
  assert.equal(
    execFileSync('git', ['-C', clone, 'rev-parse', '--is-shallow-repository'], {
      encoding: 'utf8',
    }).trim(),
    'true',
    'the scan unshallowed the full repository instead of deepening the needed history'
  );
  const deepenedCount = Number(
    execFileSync('git', ['-C', clone, 'rev-list', '--count', 'HEAD'], { encoding: 'utf8' }).trim()
  );
  assert.ok(
    deepenedCount < fullCount,
    `the scan fetched the full history (${deepenedCount} of ${fullCount} commits)`
  );
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(!files.includes('./old/history.ts'), 'pre-fork history was scanned');
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
});

test('scanCommitRange deepens repeatedly across more than 64 branch commits', t => {
  const { args, scanned } = makeShallowClone(t, { oldCommits: 5, featureCommits: 70 });
  assert.equal(scanCommitRange(args), 0);
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(!files.includes('./old/history.ts'), 'pre-fork history was scanned');
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
});

test('scanCommitRange deepens a long base history when the branch reaches the root', t => {
  const { args, scanned } = makeShallowClone(t, { oldCommits: 5, mainCommits: 70 });
  assert.equal(scanCommitRange(args), 0);
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(files.includes('./src/main.ts'));
  assert.ok(!files.includes('./old/history.ts'), 'pre-fork history was scanned');
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
});

test('scanCommitRange deepens both endpoints for an unmerged branch', t => {
  const { args, scanned } = makeShallowClone(t, {
    oldCommits: 5,
    mainCommits: 70,
    merged: false,
  });
  assert.equal(scanCommitRange(args), 0);
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(!files.includes('./src/main.ts'), 'base branch files are outside the range');
  assert.ok(!files.includes('./old/history.ts'), 'pre-fork history was scanned');
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
});

test('scanCommitRange fails when it cannot complete a shallow range', t => {
  const { origin, args } = makeShallowClone(t);
  rmSync(origin, { recursive: true, force: true });
  assert.throws(() => scanCommitRange(args));
});

/**
 * Main advances 100 commits and merges a one-commit side branch forked from
 * `start`. The feature branch forks from an older main commit and either stays
 * unmerged or merges main's tip, so a depth-2 clone plus a 64-commit deepen
 * leaves main's boundary hidden behind a shorter merge-diamond side path.
 */
function makeShallowDiamondClone(t, { merged }) {
  const origin = makeRepo(t);
  const run = (...args) =>
    execFileSync('git', ['-C', origin, ...args], { encoding: 'utf8' }).trim();
  for (let index = 0; index < 100; index += 1) {
    commitFile(origin, 'old/history.ts', `export const old = ${index};\n`, `old ${index}`);
  }
  const start = commitFile(origin, 'old/untouched.ts', 'export const old = 1;\n', 'init');
  let mainHead = start;
  let forkPoint = start;
  for (let index = 1; index <= 100; index += 1) {
    if (index <= 35) {
      mkdirSync(join(origin, 'src'), { recursive: true });
      writeFileSync(join(origin, 'src/history-only.ts'), `export const history = ${index};\n`);
    } else if (index === 36) {
      rmSync(join(origin, 'src/history-only.ts'));
    }
    mainHead = commitFile(
      origin,
      'src/main.ts',
      `export const main = ${index};\n`,
      `main ${index}`
    );
    if (index === 35) forkPoint = mainHead;
  }
  run('checkout', '-q', '-b', 'side', start);
  commitFile(origin, 'src/side.ts', 'export const side = 1;\n', 'side');
  run('checkout', '-q', '-');
  run('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
  const base = run('rev-parse', 'HEAD');

  run('checkout', '-q', '-b', 'feature', forkPoint);
  commitFile(origin, 'src/feature.ts', 'export const feature = 1;\n', 'feature');
  if (merged) run('merge', '-q', '--no-ff', '-m', 'merge main', base);
  const head = run('rev-parse', 'HEAD');

  const dir = mkdtempSync(join(tmpdir(), 'th-shallow-diamond-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const clone = join(dir, 'clone');
  execFileSync('git', [
    'clone',
    '-q',
    '--depth=2',
    '--branch=feature',
    '--no-single-branch',
    `file://${origin}`,
    clone,
  ]);
  const scanned = join(dir, 'scanned.txt');
  const trufflehogBin = join(dir, 'fake-trufflehog');
  writeFileSync(trufflehogBin, `#!/bin/sh\nfind . -type f | sort >> "${scanned}"\n`);
  chmodSync(trufflehogBin, 0o755);
  return {
    args: {
      repoDir: clone,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin,
    },
    scanned,
  };
}

test('scanCommitRange excludes historical main commits behind a merge-diamond base boundary', t => {
  const { args, scanned } = makeShallowDiamondClone(t, { merged: false });
  assert.equal(scanCommitRange(args), 0);
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(!files.includes('./src/history-only.ts'), 'historical main commits were scanned');
  assert.ok(!files.includes('./src/main.ts'), 'historical main commits were scanned');
  assert.ok(!files.includes('./src/side.ts'), 'side branch commits were scanned');
  assert.ok(!files.includes('./old/history.ts'), 'pre-fork history was scanned');
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
});

test('scanCommitRange excludes historical main commits when feature merges the base merge commit', t => {
  const { args, scanned } = makeShallowDiamondClone(t, { merged: true });
  assert.equal(scanCommitRange(args), 0);
  const files = readFileSync(scanned, 'utf8').split('\n');
  assert.ok(files.includes('./src/feature.ts'));
  assert.ok(!files.includes('./src/history-only.ts'), 'historical main commits were scanned');
  assert.ok(!files.includes('./old/history.ts'), 'pre-fork history was scanned');
  assert.ok(!files.includes('./old/untouched.ts'), 'a file outside the range was scanned');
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

test('scanCommitRange inherits added schema snapshot findings from the latest base snapshot', t => {
  const repo = makeRepo(t);
  const olderIdent = ['older', 'coverage', 'identifier'].join('_');
  commitFile(
    repo,
    'packages/db/src/migrations/meta/0590_snapshot.json',
    `{"table": "${olderIdent}"}\n`,
    'add oldest snapshot'
  );
  const base = commitFile(
    repo,
    'packages/db/src/migrations/meta/0591_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}"}\n`,
    'add previous snapshot'
  );
  const head = commitFile(
    repo,
    'packages/db/src/migrations/meta/0592_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}", "added": "index"}\n`,
    'add next snapshot'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, SAMPLE_IDENT],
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
    'unchanged findings copied from the latest base snapshot must be suppressed'
  );
});

test('scanCommitRange keeps findings new to an added schema snapshot', t => {
  const repo = makeRepo(t);
  const newIdent = ['added', 'provider', 'identifier'].join('_');
  const base = commitFile(
    repo,
    'packages/db/src/migrations/meta/0591_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}"}\n`,
    'add previous snapshot'
  );
  const head = commitFile(
    repo,
    'packages/db/src/migrations/meta/0592_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}", "added": "${newIdent}"}\n`,
    'add next snapshot with new identifier'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
      {
        require: [newIdent],
        raw: newIdent,
        rawV2: `${newIdent}https://example.test`,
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
    'findings absent from the latest base snapshot must still fail the scan'
  );
});

test('scanCommitRange keeps findings in an added schema snapshot without a base sibling', t => {
  const repo = makeRepo(t);
  const base = commitFile(repo, 'README.md', 'base\n', 'init');
  const head = commitFile(
    repo,
    'packages/db/src/migrations/meta/0592_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}"}\n`,
    'add first snapshot'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, SAMPLE_IDENT],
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
    'an added snapshot with no previous base snapshot has no inherited findings'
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

test('scanCommitRange ignores unverified GitLab findings that are only source identifiers', t => {
  const identifier = ['Git', 'Lab', 'Forge', 'Grant', 'State'].join('');
  const repo = makeRepo(t);
  const base = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const identifierHead = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const providerName = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\n`,
    'add identifier'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
      },
    ],
  });
  const scanArgs = {
    repoDir: repo,
    excludePaths: '',
    results: 'verified,unknown',
    noVerification: true,
  };
  assert.equal(
    scanCommitRange({ ...scanArgs, base, head: identifierHead, trufflehogBin: fakeBin }),
    0,
    'a bare TypeScript identifier is not a credential literal'
  );

  const stringHead = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const providerName = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\nexport const ${GL_KEYWORD}Token = "${identifier}";\n`,
    'assign identifier to string'
  );
  assert.equal(
    scanCommitRange({
      ...scanArgs,
      base,
      head: stringHead,
      trufflehogBin: fakeBin,
    }),
    183,
    'a matching identifier inside a string literal must still fail the scan'
  );

  const verifiedRepo = makeRepo(t);
  const verifiedBase = commitFile(
    verifiedRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const verifiedHead = commitFile(
    verifiedRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const providerName = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\n`,
    'add identifier'
  );
  const verifiedBin = fakeContentScannerBin(t, {
    verified: true,
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      ...scanArgs,
      repoDir: verifiedRepo,
      base: verifiedBase,
      head: verifiedHead,
      trufflehogBin: verifiedBin,
    }),
    183,
    'verified findings must never be suppressed'
  );

  const textRepo = makeRepo(t);
  const textBase = commitFile(textRepo, 'src/provider.txt', `${GL_KEYWORD} provider\n`, 'init');
  const textHead = commitFile(
    textRepo,
    'src/provider.txt',
    `${GL_KEYWORD} provider\nproviderName = ${GL_KEYWORD} ${identifier}\n`,
    'add identifier'
  );
  assert.equal(
    scanCommitRange({
      ...scanArgs,
      repoDir: textRepo,
      base: textBase,
      head: textHead,
      trufflehogBin: fakeBin,
    }),
    183,
    'non-source files must not use the source-identifier exemption'
  );

  const encodedRepo = makeRepo(t);
  const encodedBase = commitFile(
    encodedRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const encodedHead = commitFile(
    encodedRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const providerName = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\n`,
    'add identifier'
  );
  const encodedBin = fakeContentScannerBin(t, {
    decoderName: 'BASE64',
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
      },
    ],
  });
  assert.equal(
    scanCommitRange({
      ...scanArgs,
      repoDir: encodedRepo,
      base: encodedBase,
      head: encodedHead,
      trufflehogBin: encodedBin,
    }),
    183,
    'non-PLAIN decoder findings must not use the source-identifier exemption'
  );

  const invalidRepo = makeRepo(t);
  const invalidBase = commitFile(
    invalidRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const invalidHead = commitFile(
    invalidRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const providerName = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = ;\n`,
    'add unparseable identifier'
  );
  assert.equal(
    scanCommitRange({
      ...scanArgs,
      repoDir: invalidRepo,
      base: invalidBase,
      head: invalidHead,
      trufflehogBin: fakeBin,
    }),
    183,
    'unparseable source must not use the source-identifier exemption'
  );
});

test('scanCommitRange keeps unverified GitLab findings in comments', t => {
  const identifier = ['Git', 'Lab', 'Forge', 'Grant', 'State'].join('');
  const repo = makeRepo(t);
  const base = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const head = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\nexport const providerName = "${GL_KEYWORD}";\n` +
      `// ${GL_KEYWORD} ${identifier}\n`,
    'add identifier comment'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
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
    'a matching identifier in a comment must still fail the scan'
  );

  const blockRepo = makeRepo(t);
  const blockBase = commitFile(
    blockRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n/*\n*/\n`,
    'init'
  );
  const blockHead = commitFile(
    blockRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n/*\n${GL_KEYWORD}\n${identifier}\n*/\n`,
    'add identifier in block comment'
  );
  assert.equal(
    scanCommitRange({
      repoDir: blockRepo,
      base: blockBase,
      head: blockHead,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    }),
    183,
    'an added bare identifier line inside a block comment must still fail the scan'
  );
});

test('scanCommitRange ignores unverified GitLab findings embedded in schema snapshot identifiers', t => {
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  const scan = (repoDir, base, head, trufflehogBin = fakeBin) =>
    scanCommitRange({
      repoDir,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin,
    });

  const embeddedRepo = makeRepo(t);
  const embeddedBase = commitFile(embeddedRepo, 'README.md', 'base\n', 'init');
  const embeddedHead = commitFile(
    embeddedRepo,
    'packages/db/src/migrations/meta/0592_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "constraint": "UQ_table_${SAMPLE_IDENT}_id"}\n`,
    'add schema snapshot with embedded identifier'
  );
  assert.equal(
    scan(embeddedRepo, embeddedBase, embeddedHead),
    0,
    'a snake_case token embedded in a longer schema identifier is not a credential'
  );

  const standaloneRepo = makeRepo(t);
  const standaloneBase = commitFile(standaloneRepo, 'README.md', 'base\n', 'init');
  const standaloneHead = commitFile(
    standaloneRepo,
    'packages/db/src/migrations/meta/0592_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "value": "${SAMPLE_IDENT}"}\n`,
    'add schema snapshot with standalone token'
  );
  assert.equal(
    scan(standaloneRepo, standaloneBase, standaloneHead),
    183,
    'a standalone token in a schema snapshot must still fail the scan'
  );

  const otherJsonRepo = makeRepo(t);
  const otherJsonBase = commitFile(otherJsonRepo, 'README.md', 'base\n', 'init');
  const otherJsonHead = commitFile(
    otherJsonRepo,
    'config/schema.json',
    `{"provider": "${GL_KEYWORD}", "constraint": "UQ_table_${SAMPLE_IDENT}_id"}\n`,
    'add non-migration json'
  );
  assert.equal(
    scan(otherJsonRepo, otherJsonBase, otherJsonHead),
    183,
    'non-snapshot JSON must not use the snapshot-identifier exemption'
  );

  const verifiedBin = fakeContentScannerBin(t, {
    verified: true,
    patterns: [
      {
        require: [GL_KEYWORD, SAMPLE_IDENT],
        raw: SAMPLE_IDENT,
        rawV2: `${SAMPLE_IDENT}https://example.test`,
      },
    ],
  });
  assert.equal(
    scan(embeddedRepo, embeddedBase, embeddedHead, verifiedBin),
    183,
    'verified findings must never be suppressed'
  );
});

test('scanCommitRange classifies identifiers using parser-aware lexical context', t => {
  const identifier = ['Git', 'Lab', 'Forge', 'Grant', 'State'].join('');
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
      },
    ],
  });
  const scan = (repoDir, base, head) =>
    scanCommitRange({
      repoDir,
      base,
      head,
      excludePaths: '',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: fakeBin,
    });

  const regexRepo = makeRepo(t);
  const regexBase = commitFile(
    regexRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const regexHead = commitFile(
    regexRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `const re = /"/;\n` +
      `export type ${identifier} = 'absent';\n` +
      `export const ${GL_KEYWORD} = true;\n`,
    'add bare identifier after regex'
  );
  assert.equal(
    scan(regexRepo, regexBase, regexHead),
    0,
    'a quote in a regex literal must not reclassify a bare identifier'
  );
  const regexStringHead = commitFile(
    regexRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `const re = /"/;\n` +
      `export type ${identifier} = 'absent';\n` +
      `export const ${GL_KEYWORD} = true;\n` +
      `export const ${GL_KEYWORD}Token = "${identifier}";\n`,
    'add string literal after regex'
  );
  assert.equal(
    scan(regexRepo, regexBase, regexStringHead),
    183,
    'a string literal after a regex quote must still fail the scan'
  );

  const jsxRepo = makeRepo(t);
  const jsxBase = commitFile(
    jsxRepo,
    'src/provider.tsx',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const jsxHead = commitFile(
    jsxRepo,
    'src/provider.tsx',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\n` +
      `export const ${GL_KEYWORD} = true;\n` +
      `export const view = <p>don't</p>;\n`,
    'add bare identifier with JSX apostrophe'
  );
  assert.equal(
    scan(jsxRepo, jsxBase, jsxHead),
    0,
    'an apostrophe in JSX text must not reclassify a bare identifier'
  );
  const jsxStringHead = commitFile(
    jsxRepo,
    'src/provider.tsx',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\n` +
      `export const ${GL_KEYWORD} = true;\n` +
      `export const view = <p>don't</p>;\n` +
      `export const ${GL_KEYWORD}Token = '${identifier}';\n`,
    'add string literal after JSX apostrophe'
  );
  assert.equal(
    scan(jsxRepo, jsxBase, jsxStringHead),
    183,
    'a string literal after JSX apostrophe text must still fail the scan'
  );

  const templateRepo = makeRepo(t);
  const templateBase = commitFile(
    templateRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  const templateHead = commitFile(
    templateRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export const nested = \`a \${${identifier}} b\`;\n` +
      `export const ${GL_KEYWORD} = true;\n`,
    'add bare identifier in template expression'
  );
  assert.equal(
    scan(templateRepo, templateBase, templateHead),
    0,
    'an identifier inside a template expression is code, not template text'
  );
  const templateStringHead = commitFile(
    templateRepo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export const ${GL_KEYWORD} = true;\n` +
      `export const ${GL_KEYWORD}Nested = \`a \${"${identifier}"} b\`;\n`,
    'add string literal in template expression'
  );
  assert.equal(
    scan(templateRepo, templateBase, templateStringHead),
    183,
    'a string literal inside a template expression must still fail the scan'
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

  // 7. A new generated schema snapshot copies the previous snapshot, so its
  // pre-existing unverified identifiers are inherited and suppressed.
  const snapshotBase = commitFile(
    repo,
    'packages/db/src/migrations/meta/0591_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}"}\n`,
    'add previous schema snapshot'
  );
  const snapshotHead = commitFile(
    repo,
    'packages/db/src/migrations/meta/0592_snapshot.json',
    `{"provider": "${GL_KEYWORD}", "table": "${SAMPLE_IDENT}", "added": "index"}\n`,
    'add next schema snapshot'
  );
  assert.equal(
    scanCommitRange({
      repoDir: repo,
      base: snapshotBase,
      head: snapshotHead,
      excludePaths: 'exclude.txt',
      results: 'verified,unknown',
      noVerification: true,
      trufflehogBin: thBin,
    }),
    0,
    'findings inherited by a new schema snapshot from the previous base snapshot must be suppressed'
  );
});

function makeFallbackScanner(t) {
  const dir = mkdtempSync(join(tmpdir(), 'th-fallback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = join(dir, 'scan-commit-range-trufflehog.mjs');
  copyFileSync(new URL('./scan-commit-range-trufflehog.mjs', import.meta.url), script);
  return script;
}

function runFallbackScan(script, repo, base, head, trufflehogBin) {
  return spawnSync(
    process.execPath,
    [
      script,
      '--base',
      base,
      '--head',
      head,
      '--repo',
      repo,
      '--trufflehog-bin',
      trufflehogBin,
      '--exclude-paths',
      '',
      '--results',
      'verified,unknown',
      '--no-verification',
    ],
    { encoding: 'utf8' }
  );
}

test('scanCommitRange lexical fallback classifies JSX, comments, regex, and templates without oxc-parser', t => {
  const identifier = ['Git', 'Lab', 'Forge', 'Grant', 'State'].join('');
  const script = makeFallbackScanner(t);
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
      },
    ],
  });
  const scanCase = (relPath, addedLines, expected, message) => {
    const repo = makeRepo(t);
    const base = commitFile(repo, relPath, `export const provider = "${GL_KEYWORD}";\n`, 'init');
    const head = commitFile(
      repo,
      relPath,
      `export const provider = "${GL_KEYWORD}";\n${addedLines}`,
      'add case'
    );
    const result = runFallbackScan(script, repo, base, head, fakeBin);
    assert.equal(result.status, expected, `${message}: ${result.stderr}`);
  };

  scanCase(
    'src/provider.tsx',
    `const view = <p>${identifier}</p>;\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a token in single-line JSX text must not be exempted'
  );
  scanCase(
    'src/provider.tsx',
    `const view = (\n  <div>\n    ${identifier}\n  </div>\n);\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a token in multi-line JSX text must not be exempted'
  );
  scanCase(
    'src/provider.tsx',
    `export type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\nconst view = <p>don't</p>;\n`,
    0,
    'a code identifier in TSX with JSX apostrophe text must still be exempted'
  );
  for (const [label, expression] of [
    ['postfix increment', 'const x = a++ / 2;'],
    ['member keyword', 'const x = obj.return / 2;'],
    ['object literal brace', 'const x = { a: 1 } / 2;'],
  ]) {
    scanCase(
      'src/provider.ts',
      `${expression} /*\n${identifier}\n*/\nexport const ${GL_KEYWORD} = true;\n`,
      183,
      `a block comment after ${label} must not be treated as code`
    );
  }
  scanCase(
    'src/provider.ts',
    `const re = /"/;\nexport type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\n`,
    0,
    'a bare identifier after a regex quote must still be exempted'
  );
  scanCase(
    'src/provider.ts',
    `const re = /"/;\nexport const ${GL_KEYWORD}Token = "${identifier}";\n`,
    183,
    'a string literal after a regex quote must not be exempted'
  );
  scanCase(
    'src/provider.ts',
    `export const nested = \`a \${${identifier}} b\`;\nexport const ${GL_KEYWORD} = true;\n`,
    0,
    'a template expression identifier must still be exempted'
  );
  scanCase(
    'src/provider.ts',
    `export const ${GL_KEYWORD}Nested = \`a \${"${identifier}"} b\`;\n`,
    183,
    'a string literal inside a template expression must not be exempted'
  );
  scanCase(
    'src/provider.ts',
    `export const tagged = tag\`\${/${identifier}/}\`;\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a regex literal in a tagged template interpolation must not be exempted'
  );
  scanCase(
    'src/provider.ts',
    `export const chained = \`\${a} \${/${identifier}/}\`;\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a regex literal in a second template interpolation must not be exempted'
  );
  scanCase(
    'src/provider.tsx',
    `const view = <div a={x} b={/${identifier}/} />;\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a regex literal in a second JSX attribute expression must not be exempted'
  );
  scanCase(
    'src/provider.tsx',
    `const view = <div>{x}{/${identifier}/}</div>;\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a regex literal in a second JSX child expression must not be exempted'
  );
  scanCase(
    'src/provider.ts',
    `export const value = \`\${a} \${{ k: 1 } / 2}\`;\n` +
      `export type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\n`,
    0,
    'an immediate object literal in a nested template interpolation must still be classified'
  );
  scanCase(
    'src/provider.tsx',
    `const view = <Comp<T> prop={x} />;\n` +
      `export type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'a generic JSX opening tag must fail closed'
  );
  scanCase(
    'src/provider.ts',
    `const x = 1);\nexport type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'an unmatched closing parenthesis must fail closed'
  );
  for (const [label, addedLines] of [
    [
      'regex after export default',
      `export default /${identifier}/g;\nexport const ${GL_KEYWORD} = true;\n`,
    ],
    [
      'regex after control-flow header',
      `if (cond) /${identifier}/.test(x);\nexport const ${GL_KEYWORD} = true;\n`,
    ],
    [
      'regex after for-await header',
      `async function run(items) {\n  for await (const item of items) /${identifier}/.test(item);\n}\nexport const ${GL_KEYWORD} = true;\n`,
    ],
    [
      'regex after spread operator',
      `const matches = [.../${identifier}/g.exec(value)];\nexport const ${GL_KEYWORD} = true;\n`,
    ],
    [
      'division after object literal following a logical operator',
      `const x = cond && { a: 1 } / 2;\nconst y = /${identifier}/g;\nexport const ${GL_KEYWORD} = true;\n`,
    ],
    [
      'division after TypeScript postfix assertion',
      `const x = a! / 2;\nconst y = /${identifier}/g;\nexport const ${GL_KEYWORD} = true;\n`,
    ],
  ]) {
    scanCase(
      'src/provider.ts',
      addedLines,
      183,
      `${label} must not exempt identifiers inside regex literals`
    );
  }
  scanCase(
    'src/provider.ts',
    `type Box = Array<string>;\n` +
      `interface Loader { load(): Promise<void>; }\n` +
      `export type ${identifier} = string;\nexport const ${GL_KEYWORD} = true;\n`,
    0,
    'TypeScript generic signatures must not disable source-identifier classification'
  );
  scanCase(
    'src/provider.ts',
    `export const ${GL_KEYWORD}Token = "${identifier};\n`,
    183,
    'unterminated string source must fail closed'
  );
  scanCase(
    'src/provider.ts',
    `export type ${identifier} = ;\nexport const ${GL_KEYWORD} = true;\n`,
    183,
    'invalid initializer source must fail closed'
  );
});

test('scanCommitRange does not exempt a token that was non-code in an earlier same-batch commit', t => {
  const identifier = ['Git', 'Lab', 'Forge', 'Grant', 'State'].join('');
  const repo = makeRepo(t);
  const base = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export const ${GL_KEYWORD}Token = "${identifier}";\n`,
    'add token in string'
  );
  const head = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\n`,
    'replace with bare identifier'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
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
    'an earlier commit that added the token as non-code must prevent exemption'
  );
});

test('scanCommitRange clears staged source commits between flushed batches', t => {
  const identifier = ['Git', 'Lab', 'Forge', 'Grant', 'State'].join('');
  const repo = makeRepo(t);
  const base = commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n`,
    'init'
  );
  commitFile(
    repo,
    'src/provider.ts',
    `export const provider = "${GL_KEYWORD}";\n` +
      `export type ${identifier} = 'absent';\nexport const ${GL_KEYWORD} = true;\n`,
    'add bare identifier'
  );
  const head = commitFile(
    repo,
    'src/provider.ts',
    Buffer.from(`\0${GL_KEYWORD} ${identifier}\n`),
    'overwrite with binary'
  );
  const fakeBin = fakeContentScannerBin(t, {
    patterns: [
      {
        require: [GL_KEYWORD, identifier],
        raw: identifier,
        rawV2: `${identifier}https://example.test`,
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
    'a flushed batch must not reuse stale source commits for a later batch'
  );
});
